import { afterEach, expect, test, vi } from 'vitest'
import * as Tabs from 'src/services/tabs.bg'
import * as Store from 'src/services/storage.bg'
import type { TabCache } from 'src/types'

vi.mock('src/services/info', async importOriginal => ({
  ...(await importOriginal<typeof import('src/services/info')>()),
  isChromium: true,
  isFirefox: false,
}))
vi.mock('src/services/session-values', () => ({
  getWindowValue: vi.fn(async id => (id === 3 ? 'same-session' : undefined)),
}))
vi.mock('src/services/storage.bg', () => ({ set: vi.fn().mockResolvedValue(undefined) }))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('the first write after a Chromium worker wake keeps unopened windows and updates its own entry', async () => {
  vi.useFakeTimers()
  const fresh: TabCache[] = [{ id: 100, url: 'https://one.test/', panelId: 'edited' }]
  const previous: TabCache[] = [{ id: 1, url: fresh[0].url, panelId: 'previous' }]
  const unopened: TabCache[] = [{ id: 2, url: 'https://two.test/', panelId: 'saved' }]
  const sameSession: TabCache[] = [
    { id: 3, url: 'https://three.test/', uniqWinId: 'same-session', panelId: 'saved-3' },
  ]
  vi.stubGlobal('browser', {
    ...browser,
    storage: {
      local: {
        get: vi.fn().mockResolvedValue({ tabsDataCache: [previous, unopened, sameSession] }),
      },
    },
    tabs: {
      query: vi.fn().mockResolvedValue([
        { id: 100, windowId: 1, url: fresh[0].url, index: 0, pinned: false },
        { id: 200, windowId: 2, pendingUrl: unopened[0].url, index: 0, pinned: false },
        { id: 3, windowId: 3, url: 'https://navigated.test/', index: 0, pinned: false },
      ]),
    },
  })

  Tabs.cacheTabsData(1, fresh, 0)
  await vi.runAllTimersAsync()

  expect(Store.set).toHaveBeenCalledExactlyOnceWith({
    tabsDataCache: [fresh, unopened, sameSession],
  })
})
