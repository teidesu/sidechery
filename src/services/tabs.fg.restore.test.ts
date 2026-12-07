import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { DEFAULT_CONTAINER_ID, NOID } from 'src/defaults'
import { createGroupUrl, createPlaceholderUrl } from 'src/utils'
import { MTab } from 'src/defaults/mocks.tabs.fg'
import * as Tabs from 'src/services/tabs.fg'
import * as Sidebar from 'src/services/sidebar.fg'
import * as Favicons from 'src/services/favicons.fg'
import * as IPC from 'src/services/ipc'
import * as SessionValues from 'src/services/session-values'
import * as Windows from 'src/services/windows.fg'
import { CHROMIUM_RESTORE_TIMEOUT, findChromiumTabCache } from 'src/services/tabs-cache'
import type { TabCache } from 'src/types'

const browserFamily = vi.hoisted(() => ({ firefox: false }))
vi.mock('src/services/info', async importOriginal => ({
  ...(await importOriginal<typeof import('src/services/info')>()),
  get isFirefox() {
    return browserFamily.firefox
  },
  get isChromium() {
    return !browserFamily.firefox
  },
}))

describe('Tabs.restoreTab()', () => {
  beforeEach(() => {
    browserFamily.firefox = false
    Tabs.setById({ 1: new MTab({ id: 1 }) })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    Tabs.setById({})
    vi.restoreAllMocks()
  })

  test.each<[string, TabCache | undefined]>([
    ['missing saved data', undefined],
    ['cached root', { id: 2, url: 'https://example.com' }],
    ['explicit root', { id: 2, url: 'https://example.com', parentId: NOID }],
    ['missing saved parent', { id: 2, url: 'https://example.com', parentId: 99 }],
  ])('does not resurrect opener nesting for %s on Chromium', (_, data) => {
    const tab = Tabs.TESTING.restoreTab(new MTab({ id: 2, openerTabId: 1 }), { 1: 1 }, NOID, data)
    expect(tab.parentId).toBe(NOID)
  })

  test('restores the saved parent instead of the historical opener', () => {
    const tab = Tabs.TESTING.restoreTab(new MTab({ id: 2, openerTabId: 1 }), { 99: 3 }, NOID, {
      id: 2,
      url: 'https://example.com',
      parentId: 99,
    })
    expect(tab.parentId).toBe(3)
  })

  test('keeps native tabs and remaps a partial Chrome restart tree into its saved panel', () => {
    const fallback = Sidebar.createTabsPanel({ id: 'fallback' })
    const tree = Sidebar.createTabsPanel({ id: 'tree' })
    Sidebar.setPanelsById({ [fallback.id]: fallback, [tree.id]: tree })
    try {
      const rootUrl = 'https://example.com/root'
      const childUrl = 'https://example.com/child'
      const nativeTabs = [
        new MTab({ id: 10, index: 0, url: undefined, pendingUrl: rootUrl }),
        new MTab({ id: 11, index: 1, url: childUrl }),
        new MTab({ id: 12, index: 2, url: 'chrome://newtab/' }),
      ]
      const cache: TabCache[] = [
        { id: 1, url: rootUrl, panelId: tree.id, folded: true },
        { id: 2, url: childUrl, parentId: 1, panelId: tree.id },
        { id: 3, url: 'https://not-restored.example/' },
      ]
      const match = findChromiumTabCache(nativeTabs, [cache])
      const restored = Tabs.TESTING.restoreTabsFromCache(nativeTabs, match?.tabs ?? {}, fallback, [
        undefined,
        undefined,
        { id: 12, parentId: NOID, panelId: fallback.id, folded: false },
      ])
      expect(restored.map(tab => [tab.id, tab.parentId, tab.panelId])).toEqual([
        [10, NOID, tree.id],
        [11, 10, tree.id],
        [12, NOID, fallback.id],
      ])
      expect(restored[0].folded).toBe(true)
    } finally {
      Sidebar.setPanelsById({})
    }
  })

  test('keeps a group bound to a pinned tab with a deferred target URL', () => {
    const target = 'https://example.com/pinned'
    const pinned = new MTab({
      id: 10,
      pinned: true,
      cookieStoreId: DEFAULT_CONTAINER_ID,
      url: '',
      pendingUrl: createPlaceholderUrl({ url: target, deferred: true }),
    })
    const url = createGroupUrl('Group', target, DEFAULT_CONTAINER_ID)
    const group = new MTab({ id: 11, url })
    const update = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('browser', { ...browser, tabs: { ...browser.tabs, update } })
    try {
      Tabs.linkGroupWithPinnedTab(group, [pinned, group])
      expect(pinned.relGroupId).toBe(group.id)
      expect(group.url).toBe(url)
      expect(update).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('reports the real pinned-tab title and URL to a restored group page', async () => {
    vi.spyOn(Tabs, 'waitForTabsReady').mockResolvedValue(undefined)
    vi.spyOn(Favicons, 'waitForFaviconsReady').mockResolvedValue(undefined)
    const target = 'https://example.com/pin'
    const pinned = new MTab({
      id: 10,
      pinned: true,
      cookieStoreId: DEFAULT_CONTAINER_ID,
      url: createPlaceholderUrl({ url: target, title: 'Pinned page', deferred: true }),
    })
    const group = new MTab({
      id: 11,
      index: 1,
      url: createGroupUrl('Group', target, DEFAULT_CONTAINER_ID),
    })
    Tabs.setById({ 10: pinned, 11: group })
    Tabs.setList([pinned, group])
    try {
      await expect(Tabs.getGroupInfo(group.id)).resolves.toMatchObject({
        pin: { id: pinned.id, title: 'Pinned page', url: target },
      })
    } finally {
      Tabs.setList([])
    }
  })

  test.each([
    [true, false],
    [true, true],
    [false, true],
  ])(
    'loads tabs restored between queries (shell: %s, new batch: %s)',
    async (hasShell, hasBatch) => {
      const shell = new MTab({ id: 40, url: 'chrome://newtab/' })
      const root = new MTab({ id: 41, index: hasShell ? 1 : 0, url: 'https://example.com/root' })
      const child = new MTab({ id: 42, index: root.index + 1, url: 'https://example.com/child' })
      const panel = Sidebar.createTabsPanel({ id: 'tree' })
      const fallback = Sidebar.createTabsPanel({ id: 'fallback' })
      const initial = hasShell ? [shell] : [root]
      const restored = hasShell ? [shell, root, child] : [root, child]
      const query = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(restored)
      vi.stubGlobal('browser', {
        ...browser,
        tabs: { ...browser.tabs, query, update: vi.fn().mockResolvedValue(undefined) },
      })
      const cache = {
        41: { id: 41, url: root.url, panelId: panel.id },
        42: { id: 42, url: child.url, parentId: 41, panelId: panel.id },
      }
      const request = vi.spyOn(IPC, 'bg').mockResolvedValue(hasBatch ? cache : undefined)
      const session = vi.spyOn(SessionValues, 'getTabValue')
      session.mockImplementation(async id => {
        if (id === root.id) {
          return { id, panelId: panel.id, parentId: NOID, customTitle: 'Current title' }
        }
        if (id === child.id) return { id, panelId: fallback.id, parentId: NOID }
      })
      vi.spyOn(Tabs, 'listenersAreSet', 'get').mockReturnValue(true)
      Sidebar.setPanels([fallback, panel])
      Sidebar.setPanelsById({ [fallback.id]: fallback, [panel.id]: panel })
      vi.spyOn(Sidebar, 'hasTabs', 'get').mockReturnValue(true)
      try {
        await Tabs.TESTING.restoreTabsState(undefined, true)
        expect(query).toHaveBeenCalledWith({ windowId: Windows.id })
        expect(request).toHaveBeenCalledWith(
          'getChromiumTabsCache',
          Windows.id,
          Windows.uniqWinId,
          ...(hasShell ? [shell.id] : [])
        )
        expect(query).toHaveBeenCalledTimes(hasBatch ? 2 : 1)
        expect(Tabs.list.map(tab => tab.id)).toEqual(
          (hasBatch ? restored : initial).map(tab => tab.id)
        )
        if (hasBatch) expect(Tabs.byId[42]).toMatchObject({ parentId: 41, panelId: panel.id })
        if (!hasShell) expect(Tabs.byId[41]).toMatchObject({ customTitle: 'Current title' })
      } finally {
        vi.unstubAllGlobals()
        Tabs.setList([])
        Sidebar.setPanels([])
        Sidebar.setPanelsById({})
      }
    }
  )

  test.each([false, true])(
    'settles at the sidebar timer despite a slow wall clock (IPC in flight: %s)',
    async inFlight => {
      vi.useFakeTimers()
      vi.spyOn(Date, 'now').mockReturnValue(1000)
      vi.spyOn(Tabs, 'ready', 'get').mockReturnValue(true)
      const first = Promise.withResolvers<null>()
      if (!inFlight) first.resolve(null)
      const request = vi
        .spyOn(IPC, 'bg')
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue(undefined)
      const shell = new MTab({ id: 40, url: 'chrome://newtab/' })
      try {
        Tabs.TESTING.startChromiumCacheWatch([shell])
        Tabs.setList([shell, new MTab({ id: 41, url: 'https://example.com/restoring' })])
        Tabs.cacheTabsData(0)
        await vi.advanceTimersByTimeAsync(1)
        expect(request.mock.calls).toEqual([
          ['getChromiumTabsCache', Windows.id, Windows.uniqWinId, shell.id, false],
        ])

        // No tab event is needed for the final check, even if the early IPC is pending.
        await vi.advanceTimersByTimeAsync(CHROMIUM_RESTORE_TIMEOUT)
        if (inFlight) {
          expect(request).toHaveBeenCalledTimes(1)
          first.resolve(null)
          await vi.advanceTimersByTimeAsync(1)
        }
        expect(request.mock.calls[1]).toEqual([
          'getChromiumTabsCache',
          Windows.id,
          Windows.uniqWinId,
          shell.id,
          true,
        ])
        expect(request.mock.calls[2]?.[0]).toBe('cacheTabsData')
        expect(request).toHaveBeenCalledTimes(3)
      } finally {
        Tabs.cancelCachingTabsData()
        Tabs.setList([])
        vi.useRealTimers()
      }
    }
  )

  test('preserves the Firefox opener fallback', () => {
    browserFamily.firefox = true
    const tab = Tabs.TESTING.restoreTab(new MTab({ id: 2, openerTabId: 1 }), {}, NOID)
    expect(tab.parentId).toBe(1)
  })
})
