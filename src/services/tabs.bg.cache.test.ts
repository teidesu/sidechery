import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createPlaceholderUrl } from 'src/utils'
import { NOID } from 'src/defaults'
import {
  CHROMIUM_RESTORE_TIMEOUT,
  getChromiumStartupTabId,
  watchChromiumCache,
} from 'src/services/tabs-cache'
import type { NativeTab, Stored, TabCache } from 'src/types'

const mocks = vi.hoisted(() => ({
  set: vi.fn(),
  getWindowValue: vi.fn(),
  setWindowValue: vi.fn(),
}))
vi.mock('src/services/info', async importOriginal => ({
  ...(await importOriginal<typeof import('src/services/info')>()),
  isChromium: true,
  isFirefox: false,
}))
vi.mock('src/services/session-values', () => ({
  getWindowValue: mocks.getWindowValue,
  setWindowValue: mocks.setWindowValue,
}))
vi.mock('src/services/storage.bg', () => ({ set: mocks.set }))

const a = 'https://one.test/'
const b = 'https://two.test/'
const c = 'https://three.test/'
const newtab = 'chrome://newtab/'
const oldCache: TabCache[] = [
  { id: 1, url: a, uniqWinId: 'previous-session', panelId: 'tree' },
  { id: 2, url: b, parentId: 1, panelId: 'tree', folded: true },
  { id: 3, url: c, parentId: 2, panelId: 'tree', customTitle: 'Late child' },
]
const query = vi.fn()
const getWindow = vi.fn()
const getAllWindows = vi.fn()
const onRemoved = { addListener: vi.fn() }
let stored: Stored
let Tabs: typeof import('src/services/tabs.bg')
let sessionIds: Map<ID, ID>
let sessionStorage: Record<string, ID[]>

function native(windowId: ID, urls: string[]) {
  return urls.map((url, index) => ({
    id: Number(windowId) * 100 + index,
    windowId,
    index,
    url,
    pinned: false,
  })) as NativeTab[]
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.useFakeTimers()
  stored = { tabsDataCache: [structuredClone(oldCache)] }
  sessionIds = new Map()
  sessionStorage = {}
  mocks.getWindowValue.mockImplementation(async id => sessionIds.get(id))
  mocks.setWindowValue.mockImplementation(async (id, _, value) => {
    sessionIds.set(id, value)
  })
  mocks.set.mockImplementation(async (value: Stored) => {
    stored = structuredClone(value)
  })
  query.mockResolvedValue([])
  getWindow.mockImplementation(async id => ({ id }))
  getAllWindows.mockImplementation(async () =>
    Object.keys(Tabs.cacheByWin).map(id => ({ id: Number(id), incognito: false }))
  )
  vi.stubGlobal('browser', {
    ...browser,
    storage: {
      local: { get: vi.fn(async () => structuredClone(stored)) },
      session: {
        get: vi.fn(async () => structuredClone(sessionStorage)),
        set: vi.fn(async value => {
          Object.assign(sessionStorage, value)
        }),
      },
    },
    tabs: { query },
    windows: {
      get: getWindow,
      getAll: getAllWindows,
      onCreated: { addListener: vi.fn() },
      onRemoved,
      onFocusChanged: { addListener: vi.fn() },
    },
  })
  Tabs = await import('src/services/tabs.bg')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('keeps unclaimed windows even when the only live window is a crash startup New Tab', async () => {
  query.mockResolvedValueOnce(native(1, [newtab]))
  await expect(Tabs.getChromiumTabsCache(1, 'startup')).resolves.toBeNull()
  const shell = [{ id: 100, url: newtab, uniqWinId: 'startup' }]
  Tabs.cacheTabsData(1, shell, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([shell, oldCache])

  // Chrome restores in the shell after the user accepts the native prompt.
  query.mockResolvedValueOnce(native(1, [newtab, a, b, c]))
  await expect(Tabs.getChromiumTabsCache(1, 'startup', 100, false)).resolves.toMatchObject({
    101: { id: 101, panelId: 'tree', uniqWinId: 'startup' },
    102: { id: 102, parentId: 101, panelId: 'tree', folded: true },
  })
  expect(stored.tabsDataCache).toHaveLength(1)
  expect(stored.tabsDataCache?.[0][0].id).toBe(101)
})

test('late windows can claim their old data after several saves or a worker restart', async () => {
  const first = [{ id: 100, url: 'https://unrelated.test/', uniqWinId: 'first' }]
  Tabs.cacheTabsData(1, first, 0)
  await vi.runAllTimersAsync()
  Tabs.cacheTabsData(1, first, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([first, oldCache])

  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  query.mockResolvedValueOnce([...native(1, [first[0].url]), ...native(2, [a, b, c])])
  sessionIds.set(1, 'first')
  await expect(Tabs.getChromiumTabsCache(2, 'late')).resolves.toMatchObject({
    201: { parentId: 200, panelId: 'tree' },
  })
  expect(stored.tabsDataCache?.[1]).toEqual(first)
})

test('a newly cached snapshot sharing the URLs does not compete for the old window cache', async () => {
  const created: TabCache[] = [{ id: 200, url: a, panelId: 'new-snapshot' }]
  const sameUrls = [a, b, c].map(url => createPlaceholderUrl({ url, deferred: true }))
  query.mockResolvedValue([...native(1, [a, b, c]), ...native(2, sameUrls)])
  Tabs.cacheTabsData(2, created, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toContainEqual(oldCache)
  expect(mocks.setWindowValue).toHaveBeenCalledWith(2, 'uniqWinId', expect.any(String))
  await expect(Tabs.getChromiumTabsCache(1, 'restored')).resolves.toMatchObject({
    100: { panelId: 'tree' },
  })
  await expect(Tabs.getChromiumTabsCache(2, 'snapshot')).resolves.toEqual({ 200: created[0] })
})

test('two concurrent sidebar reads cannot claim the same previous cache', async () => {
  query.mockResolvedValue([...native(1, [a, b]), ...native(2, [a, b, c])])
  const [partial, full] = await Promise.all([
    Tabs.getChromiumTabsCache(1, 'partial'),
    Tabs.getChromiumTabsCache(2, 'full'),
  ])
  expect(partial).toBeNull()
  expect(full?.[200]).toMatchObject({ id: 200, panelId: 'tree' })
  expect(stored.tabsDataCache).toHaveLength(1)
  expect(stored.tabsDataCache?.[0][0]).toMatchObject({ id: 200, uniqWinId: 'full' })

  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  sessionIds.set(2, 'full')
  await expect(Tabs.getChromiumTabsCache(1, 'partial', NOID, true)).resolves.toBeUndefined()
})

test('can retry a claim after persistence fails without consuming the old cache', async () => {
  query.mockResolvedValue(native(1, [a, b, c]))
  mocks.set.mockRejectedValueOnce(new Error('Write failed'))
  await expect(Tabs.getChromiumTabsCache(1, 'retry')).rejects.toThrow('Write failed')
  expect(stored.tabsDataCache).toEqual([oldCache])
  expect(Tabs.cacheByWin[1]).toBeUndefined()
  await expect(Tabs.getChromiumTabsCache(1, 'retry')).resolves.toMatchObject({
    100: { id: 100, panelId: 'tree' },
  })
})

test('a single restored tab still matches when Chrome keeps the original New Tab open', async () => {
  stored.tabsDataCache = [[oldCache[0]]]
  query.mockResolvedValueOnce(native(1, [newtab, a]))
  await expect(Tabs.getChromiumTabsCache(1, 'startup', 100)).resolves.toMatchObject({
    101: { id: 101, panelId: 'tree' },
  })
})

test('does not claim a cache if the candidate window closed during lookup', async () => {
  query.mockResolvedValueOnce(native(1, [a, b, c]))
  getWindow.mockRejectedValueOnce(new Error('No window with id: 1'))
  await expect(Tabs.getChromiumTabsCache(1, 'closing')).resolves.toBeUndefined()
  expect(Tabs.cacheByWin[1]).toBeUndefined()
  expect(mocks.set).not.toHaveBeenCalled()
  expect(stored.tabsDataCache).toEqual([oldCache])
})

test('does not claim history when the original Ctrl+N tab navigates to a saved URL', async () => {
  stored.tabsDataCache = [[oldCache[0]]]
  query.mockResolvedValueOnce(native(1, [newtab]))
  await expect(Tabs.getChromiumTabsCache(1, 'new-window')).resolves.toBeNull()
  query.mockResolvedValueOnce(native(1, [a]))
  await expect(Tabs.getChromiumTabsCache(1, 'new-window', 100)).resolves.toBeUndefined()
  expect(mocks.set).not.toHaveBeenCalled()
  expect(stored.tabsDataCache).toEqual([[oldCache[0]]])
})

test('keeps a partial cache until the missing URL can restore its saved parent and panel', async () => {
  query.mockResolvedValueOnce(native(1, [a, b, '']))
  await expect(Tabs.getChromiumTabsCache(1, 'restoring')).resolves.toBeNull()
  expect(Tabs.cacheByWin[1]).toBeUndefined()
  expect(mocks.set).not.toHaveBeenCalled()

  // A provisional sidebar save must not consume the earlier complete cache.
  const provisional = [
    { id: 100, url: a, uniqWinId: 'restoring' },
    { id: 101, url: b },
    { id: 102, url: '' },
  ]
  Tabs.cacheTabsData(1, provisional, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([provisional, oldCache])

  query.mockResolvedValueOnce(native(1, [a, b, c]))
  await expect(Tabs.getChromiumTabsCache(1, 'restoring', NOID, false)).resolves.toMatchObject({
    101: { parentId: 100, panelId: 'tree' },
    102: { parentId: 101, panelId: 'tree', customTitle: 'Late child' },
  })
  expect(stored.tabsDataCache).toHaveLength(1)
})

test('an early partial window cannot take the cache of a later complete window', async () => {
  const rest = ['https://d.test/', 'https://e.test/', 'https://f.test/']
  const earlyUrls = [a, b, ...rest]
  const early = earlyUrls.map((url, i) => ({ id: 10 + i, url, panelId: 'early' }))
  stored.tabsDataCache = [oldCache, early]
  query.mockResolvedValueOnce(native(1, [a, b]))
  await expect(Tabs.getChromiumTabsCache(1, 'early-window')).resolves.toBeNull()
  expect(stored.tabsDataCache).toEqual([oldCache, early])

  query.mockResolvedValueOnce([...native(1, [a, b]), ...native(2, [a, b, c])])
  await expect(Tabs.getChromiumTabsCache(2, 'late-window')).resolves.toMatchObject({
    200: { id: 200, panelId: 'tree' },
  })
  query.mockResolvedValueOnce([...native(1, earlyUrls), ...native(2, [a, b, c])])
  await expect(Tabs.getChromiumTabsCache(1, 'early-window', NOID)).resolves.toMatchObject({
    100: { id: 100, panelId: 'early' },
  })
})

test('a cold worker marks closed caches and only a subsequent live save prunes disk', async () => {
  const open = [{ id: 9, url: b, uniqWinId: 'still-open' }]
  stored.tabsDataCache = [oldCache, open]
  sessionIds.set(1, 'previous-session')
  getAllWindows.mockResolvedValue([{ id: 2, incognito: false }])
  const Windows = await import('src/services/windows.bg')
  expect(Windows.byId.size).toBe(0)
  Windows.setupWindowsListeners()
  const [close] = onRemoved.addListener.mock.calls[0]
  close(1)
  await vi.waitFor(() => expect(Object.values(sessionStorage).flat()).toEqual(['previous-session']))
  expect(stored.tabsDataCache).toEqual([oldCache, open])
  expect(mocks.getWindowValue).toHaveBeenCalledWith(1, 'uniqWinId')

  // A new worker must not rematch the closed window, or delete its disk backup
  // merely because it claims another cache.
  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  query.mockResolvedValueOnce(native(3, [a, b, c]))
  await expect(Tabs.getChromiumTabsCache(3, 'new-window', NOID, true)).resolves.toBeUndefined()
  query.mockResolvedValueOnce(native(2, [b]))
  await expect(Tabs.getChromiumTabsCache(2, 'live-window')).resolves.toMatchObject({
    200: { url: b },
  })
  expect(stored.tabsDataCache).toContainEqual(oldCache)
  const live = [{ id: 200, url: b, uniqWinId: 'live-window' }]
  Tabs.cacheTabsData(2, live, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([live])
})

test('the final close expires in this browser session but keeps the fallback across a real restart', async () => {
  sessionIds.set(1, 'previous-session')
  await Tabs.removeChromiumWindowCache(1)
  expect(stored.tabsDataCache).toEqual([oldCache])
  expect(mocks.set).not.toHaveBeenCalled()

  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  query.mockResolvedValue(native(2, [a, b, c]))
  await expect(Tabs.getChromiumTabsCache(2, 'same-browser')).resolves.toBeUndefined()

  sessionStorage = {}
  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  await expect(Tabs.getChromiumTabsCache(2, 'browser-restart')).resolves.toMatchObject({
    200: { panelId: 'tree' },
  })
})

test('caps the unmatched tail across worker lifetimes without dropping the fresh live cache', async () => {
  const retained = Array.from({ length: 68 }, (_, i) => [
    { id: i + 1, url: `https://historical-${i}.test/`, uniqWinId: `historical-${i}` },
  ])
  stored.tabsDataCache = retained
  const first = [{ id: 1000, url: a, uniqWinId: 'first-live' }]
  Tabs.cacheTabsData(10, first, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([first, ...retained.slice(0, 64)])

  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  const second = [{ id: 2000, url: b, uniqWinId: 'second-live' }]
  Tabs.cacheTabsData(20, second, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([second, first, ...retained.slice(0, 63)])
})

test('same-session native IDs recover the surviving tree after a tab closes and the worker restarts', async () => {
  const current = oldCache.map((entry, i) => ({
    ...entry,
    id: 100 + i,
    parentId: i ? 99 + i : undefined,
    uniqWinId: i ? undefined : 'previous-session',
  }))
  Tabs.cacheTabsData(1, current, 0)
  await vi.runAllTimersAsync()
  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  query.mockResolvedValueOnce(native(1, ['https://navigated.test/', b]))
  const restored = await Tabs.getChromiumTabsCache(1, 'previous-session')
  expect(restored).toMatchObject({
    100: { panelId: 'tree' },
    101: { parentId: 100, panelId: 'tree' },
  })
  expect(restored).not.toHaveProperty('102')
})

test.each([
  ['permanently missing', [a, b]],
  ['new native', [a, b, c, 'https://new.test/']],
])('restores a useful subset for a stable window with a %s tab', async (_, urls) => {
  const tabs = native(1, urls)
  query.mockResolvedValue(tabs)
  await expect(Tabs.getChromiumTabsCache(1, 'restored')).resolves.toBeNull()
  const check = watchChromiumCache(tabs, 0)
  expect(check(tabs, 1000)).toBeUndefined()
  const retry = check(tabs, CHROMIUM_RESTORE_TIMEOUT)
  if (!retry) throw Error('Expected a settled check')
  const result = await Tabs.getChromiumTabsCache(1, 'restored', retry.startupTabId, retry.settled)
  expect(result).toMatchObject({
    100: { panelId: 'tree', id: 100 },
    101: { parentId: 100, panelId: 'tree' },
  })
  expect(result).not.toHaveProperty('103')
  if (urls.length === 2) expect(stored.tabsDataCache).toContainEqual(oldCache)
})

test.each([oldCache[0].uniqWinId, undefined])(
  'does not reassign a retained partial backup in the same browser session (source ID: %s)',
  async sourceId => {
    stored.tabsDataCache = [[{ ...oldCache[0], uniqWinId: sourceId }, ...oldCache.slice(1)]]
    query.mockResolvedValue(native(1, [a, b]))
    await expect(Tabs.getChromiumTabsCache(1, 'partial', NOID, true)).resolves.toMatchObject({
      101: { parentId: 100, panelId: 'tree' },
    })
    const backup = stored.tabsDataCache?.[1]
    expect(backup?.map(tab => tab.url)).toEqual([a, b, c])
    expect(Object.values(sessionStorage).flat()).toContain(backup?.[0].uniqWinId)

    query.mockResolvedValue([...native(1, [a, b]), ...native(2, [a, b, c])])
    sessionIds.set(1, 'partial')
    await expect(Tabs.getChromiumTabsCache(2, 'second-window')).resolves.toBeUndefined()

    vi.resetModules()
    Tabs = await import('src/services/tabs.bg')
    await expect(Tabs.getChromiumTabsCache(2, 'second-window', NOID, true)).resolves.toBeUndefined()
    expect(stored.tabsDataCache).toContainEqual(backup)

    sessionStorage = {}
    query.mockResolvedValue(native(2, [a, b, c]))
    vi.resetModules()
    Tabs = await import('src/services/tabs.bg')
    await expect(Tabs.getChromiumTabsCache(2, 'browser-restart')).resolves.toMatchObject({
      202: { parentId: 201, panelId: 'tree', customTitle: 'Late child' },
    })
  }
)

test('a failed partial claim releases the source marker and can be retried', async () => {
  query.mockResolvedValue(native(1, [a, b]))
  mocks.set.mockRejectedValueOnce(new Error('Write failed'))
  await expect(Tabs.getChromiumTabsCache(1, 'partial', NOID, true)).rejects.toThrow('Write failed')
  expect(Object.values(sessionStorage).flat()).toEqual([])
  expect(stored.tabsDataCache).toEqual([oldCache])
  expect(Tabs.cacheByWin[1]).toBeUndefined()
  await expect(Tabs.getChromiumTabsCache(1, 'partial', NOID, true)).resolves.toMatchObject({
    101: { parentId: 100, panelId: 'tree' },
  })
})

test.each([false, true])(
  'watches a sub-threshold initial batch even without a New Tab shell (later batch: %s)',
  async completes => {
    const first = native(1, [a])
    query.mockResolvedValue(first)
    await expect(Tabs.getChromiumTabsCache(1, 'restoring')).resolves.toBeNull()
    expect(mocks.set).not.toHaveBeenCalled()

    const check = watchChromiumCache(first, 0)
    const later = completes ? native(1, [a, b, c]) : first
    const retry = check(later, completes ? 1000 : CHROMIUM_RESTORE_TIMEOUT)
    if (!retry) throw Error('Expected a restore check')
    query.mockResolvedValue(later)
    const result = Tabs.getChromiumTabsCache(1, 'restoring', retry.startupTabId, retry.settled)
    if (completes) {
      await expect(result).resolves.toMatchObject({
        101: { parentId: 100, panelId: 'tree' },
        102: { parentId: 101, panelId: 'tree' },
      })
    } else {
      await expect(result).resolves.toBeUndefined()
      expect(mocks.set).not.toHaveBeenCalled()
    }
  }
)

test('an unresolved first tab remains a candidate when the restored batch gets its URLs', async () => {
  const initial = native(1, [''])
  query.mockResolvedValue(initial)
  const shellId = getChromiumStartupTabId(initial)
  expect(shellId).toBeUndefined()
  await expect(Tabs.getChromiumTabsCache(1, 'restoring', shellId)).resolves.toBeNull()
  expect(mocks.set).not.toHaveBeenCalled()

  const complete = native(1, [a, b, c])
  const check = watchChromiumCache(initial, 0)
  expect(check(initial, 500)).toBeUndefined()
  const retry = check(complete, 1000)
  if (!retry) throw Error('Expected a restore check')
  query.mockResolvedValue(complete)
  await expect(
    Tabs.getChromiumTabsCache(1, 'restoring', retry.startupTabId, retry.settled)
  ).resolves.toMatchObject({
    100: { panelId: 'tree' },
    101: { parentId: 100, panelId: 'tree' },
    102: { parentId: 101, panelId: 'tree' },
  })
})

test('restores the other tabs when the known shell navigates before the first background claim', async () => {
  query.mockResolvedValue(native(1, [a, a, b, c]))
  const result = await Tabs.getChromiumTabsCache(1, 'restoring', 100)
  expect(result).toMatchObject({
    101: { panelId: 'tree' },
    102: { parentId: 101, panelId: 'tree' },
    103: { parentId: 102, panelId: 'tree' },
  })
  expect(result).not.toHaveProperty('100')
})

test('rechecks the shell seen by the sidebar before the first background claim', async () => {
  stored.tabsDataCache = [[oldCache[0]]]
  query.mockResolvedValueOnce(native(1, [newtab])).mockResolvedValueOnce(native(1, [a]))
  await expect(Tabs.getChromiumTabsCache(1, 'ordinary-window', 100)).resolves.toBeNull()
  await expect(Tabs.getChromiumTabsCache(1, 'ordinary-window', 100)).resolves.toBeUndefined()
  expect(stored.tabsDataCache).toEqual([[oldCache[0]]])
  expect(mocks.set).not.toHaveBeenCalled()
})

test('does not settle a weak cache while another restoring window is competing for it', async () => {
  const extra = 'https://new.test/'
  query.mockResolvedValue([...native(1, [a, b, c, extra]), ...native(2, [a, b])])
  await expect(Tabs.getChromiumTabsCache(1, 'settled', NOID, true)).resolves.toBeUndefined()
  expect(stored.tabsDataCache).toEqual([oldCache])
  expect(mocks.set).not.toHaveBeenCalled()
})

test('a sub-threshold crash batch keeps the sidebar watching until later tabs arrive', async () => {
  const shell = native(1, [newtab])
  query.mockResolvedValueOnce(shell)
  await expect(Tabs.getChromiumTabsCache(1, 'crash-window')).resolves.toBeNull()
  const check = watchChromiumCache(shell, 0)
  const first = native(1, [newtab, a])
  const firstRetry = check(first, 1000)
  if (!firstRetry) throw Error('Expected the first restore batch')
  query.mockResolvedValueOnce(first)
  await expect(
    Tabs.getChromiumTabsCache(1, 'crash-window', firstRetry.startupTabId, firstRetry.settled)
  ).resolves.toBeNull()
  expect(mocks.set).not.toHaveBeenCalled()
  const complete = native(1, [newtab, a, b, c])
  const nextRetry = check(complete, 6000)
  if (!nextRetry) throw Error('Expected the later restore batch')
  query.mockResolvedValueOnce(complete)
  await expect(
    Tabs.getChromiumTabsCache(1, 'crash-window', nextRetry.startupTabId, nextRetry.settled)
  ).resolves.toMatchObject({
    102: { parentId: 101, panelId: 'tree' },
    103: { parentId: 102, customTitle: 'Late child' },
  })
})

test('keeps every restart cache during sequential Quit close events, including a pre-quit debounce', async () => {
  const first = [{ id: 100, url: a, uniqWinId: 'first' }]
  const second = [{ id: 200, url: b, uniqWinId: 'second' }]
  stored.tabsDataCache = []
  Tabs.cacheTabsData(1, first, 0)
  Tabs.cacheTabsData(2, second, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([first, second])
  mocks.set.mockClear()

  const Windows = await import('src/services/windows.bg')
  Windows.setupWindowsListeners()
  const [close] = onRemoved.addListener.mock.calls[0]
  Tabs.cacheTabsData(2, second, 300)
  getAllWindows.mockResolvedValue([{ id: 2, incognito: false }])
  close(1)
  await vi.runAllTimersAsync()
  expect(Object.values(sessionStorage).flat()).toEqual(['first'])
  expect(stored.tabsDataCache).toEqual([first, second])
  getAllWindows.mockResolvedValue([])
  close(2)
  await vi.runAllTimersAsync()
  expect(Object.values(sessionStorage).flat()).toEqual(['second', 'first'])
  expect(stored.tabsDataCache).toEqual([first, second])
  expect(mocks.set).not.toHaveBeenCalled()
})

test.each([false, true])(
  'does not flush a pending cache when the final live window is gone (close event: %s)',
  async notifyClose => {
    Tabs.cacheTabsData(1, [{ id: 100, url: a, uniqWinId: 'working' }], 300)
    if (notifyClose) await Tabs.removeChromiumWindowCache(1)
    getAllWindows.mockResolvedValue([{ id: 2, incognito: true }])
    await vi.runAllTimersAsync()
    expect(stored.tabsDataCache).toEqual([oldCache])
    expect(mocks.set).not.toHaveBeenCalled()
  }
)
