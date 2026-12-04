import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createPlaceholderUrl } from 'src/utils'
import type { Stored, TabCache } from 'src/types'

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
  { id: 3, url: c },
]
const query = vi.fn()
const getWindow = vi.fn()
let stored: Stored
let Tabs: typeof import('src/services/tabs.bg')
let sessionIds: Map<ID, ID>

function native(windowId: ID, urls: string[]) {
  return urls.map((url, index) => ({
    id: Number(windowId) * 100 + index,
    windowId,
    index,
    url,
    pinned: false,
  }))
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.useFakeTimers()
  stored = { tabsDataCache: [structuredClone(oldCache)] }
  sessionIds = new Map()
  mocks.getWindowValue.mockImplementation(async id => sessionIds.get(id))
  mocks.setWindowValue.mockImplementation(async (id, _, value) => {
    sessionIds.set(id, value)
  })
  mocks.set.mockImplementation(async (value: Stored) => {
    stored = structuredClone(value)
  })
  query.mockResolvedValue([])
  getWindow.mockImplementation(async id => ({ id }))
  vi.stubGlobal('browser', {
    ...browser,
    storage: { local: { get: vi.fn(async () => structuredClone(stored)) } },
    tabs: { query },
    windows: { get: getWindow },
  })
  Tabs = await import('src/services/tabs.bg')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('keeps unclaimed windows even when the only live window is a crash startup New Tab', async () => {
  query.mockResolvedValueOnce(native(1, [newtab]))
  await expect(Tabs.getChromiumTabsCache(1, 'startup')).resolves.toBeUndefined()
  const shell = [{ id: 100, url: newtab, uniqWinId: 'startup' }]
  Tabs.cacheTabsData(1, shell, 0)
  await vi.runAllTimersAsync()
  expect(stored.tabsDataCache).toEqual([shell, oldCache])

  // Chrome restores in the shell after the user accepts the native prompt.
  query.mockResolvedValueOnce(native(1, [newtab, a, b, c]))
  await expect(Tabs.getChromiumTabsCache(1, 'startup', 100)).resolves.toMatchObject({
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
  expect(partial).toBeUndefined()
  expect(full?.[200]).toMatchObject({ id: 200, panelId: 'tree' })
  expect(stored.tabsDataCache).toHaveLength(1)
  expect(stored.tabsDataCache?.[0][0]).toMatchObject({ id: 200, uniqWinId: 'full' })

  vi.resetModules()
  Tabs = await import('src/services/tabs.bg')
  sessionIds.set(2, 'full')
  await expect(Tabs.getChromiumTabsCache(1, 'partial')).resolves.toBeUndefined()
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
