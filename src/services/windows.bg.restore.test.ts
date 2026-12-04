import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createGroupUrl, createPlaceholderUrl, getDeferredTabInfo } from 'src/utils'
import { createWithTabs, isWindowTabsLocked } from 'src/services/windows.bg'
import * as Tabs from 'src/services/tabs.bg'
import type { ItemInfo } from 'src/types'

const family = vi.hoisted(() => ({ firefox: false }))
vi.mock('src/services/info', async importOriginal => ({
  ...(await importOriginal<typeof import('src/services/info')>()),
  isBg: true,
  get isFirefox() {
    return family.firefox
  },
  get isChromium() {
    return !family.firefox
  },
}))
vi.mock('src/services/tabs.bg', () => ({ cacheTabsData: vi.fn() }))
vi.mock('src/services/session-values', () => ({
  setTabValue: vi.fn().mockResolvedValue(undefined),
}))

describe('creating snapshot windows', () => {
  const windowId = 15
  const create = vi.fn(async (conf: browser.tabs.CreateProperties) => ({
    id: Number(conf.index) + 100,
  }))
  const activeUrl = 'https://example.com/active'
  const childUrl = 'https://example.com/child'
  const groupUrl = createGroupUrl('Group')
  const unavailable = createPlaceholderUrl({ url: 'javascript:alert(1)' })

  beforeEach(() => {
    family.firefox = false
    vi.stubGlobal('browser', {
      ...browser,
      tabs: {
        ...browser.tabs,
        create,
        update: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      windows: {
        ...browser.windows,
        create: vi.fn().mockResolvedValue({ id: windowId, tabs: [{ id: 1 }] }),
      },
    })
  })

  afterEach(() => {
    isWindowTabsLocked(windowId)
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  const items = (): ItemInfo[] => [
    { id: 10, url: activeUrl },
    { id: 11, url: childUrl, title: 'Child', parentId: 10, panelId: 'panel', folded: true },
    { id: 12, url: 'https://example.com/pinned', pinned: true },
    { id: 13, url: groupUrl },
    { id: 14, url: unavailable },
  ]

  test('keeps inactive Chromium content unloaded, including pins, and preserves tree cache data', async () => {
    await expect(createWithTabs(items(), {}, true)).resolves.toBe(true)
    const options = create.mock.calls.map(([conf]) => conf)
    expect(options.map(conf => conf.active)).toEqual([true, false, false, false, false])
    expect(options[0].url).toBe(activeUrl)
    expect(getDeferredTabInfo(options[1].url)).toEqual({
      url: childUrl,
      title: 'Child',
      deferred: true,
    })
    expect(getDeferredTabInfo(options[2].url)?.url).toBe('https://example.com/pinned')
    expect(options[2].pinned).toBe(true)
    expect(options[3].url).toBe(groupUrl)
    expect(options[4].url).toBe(unavailable)
    expect(options.every(conf => !('discarded' in conf))).toBe(true)
    expect(Tabs.cacheTabsData).toHaveBeenCalledWith(
      windowId,
      expect.arrayContaining([
        expect.objectContaining({
          id: 101,
          url: childUrl,
          parentId: 100,
          panelId: 'panel',
          folded: true,
        }),
      ]),
      0
    )
  })

  test('keeps Firefox native discarded creation', async () => {
    family.firefox = true
    const snapshotItems = items()
    snapshotItems[0].active = true
    await createWithTabs(snapshotItems, {}, true)
    expect(create.mock.calls[1][0]).toMatchObject({
      url: childUrl,
      active: false,
      title: 'Child',
      discarded: true,
    })
    expect(create.mock.calls[2][0]).not.toHaveProperty('discarded')
  })

  test('opens targets directly in Chromium spanning-mode private snapshot windows', async () => {
    await expect(createWithTabs(items().slice(0, 3), { incognito: true }, true)).resolves.toBe(true)
    const options = create.mock.calls.map(([conf]) => conf)
    expect(options.map(conf => conf.url)).toEqual([
      activeUrl,
      childUrl,
      'https://example.com/pinned',
    ])
    expect(options[0].active).toBe(true)
    expect(Tabs.cacheTabsData).not.toHaveBeenCalled()
  })

  test('does not defer ordinary Chromium window creation', async () => {
    await createWithTabs(items())
    expect(create.mock.calls[1][0].url).toBe(childUrl)
  })
})
