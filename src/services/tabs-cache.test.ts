import { describe, expect, test } from 'vitest'
import { createGroupUrl, createPlaceholderUrl } from 'src/utils'
import {
  findChromiumTabCache,
  matchChromiumWindowCaches,
  watchChromiumCache,
} from 'src/services/tabs-cache'
import type { NativeTab, TabCache } from 'src/types'

function tab(id: ID, url?: string, props?: Partial<NativeTab>): NativeTab {
  return { id, url, pinned: false, ...props } as NativeTab
}

const root = 'https://example.com/root'
const child = 'https://example.com/child'
const other = 'https://example.org/'

describe('Chromium restart cache', () => {
  test('recovers a partial window despite new IDs, added and missing tabs', () => {
    const cache: TabCache[] = [
      { id: 1, url: root, folded: true, panelId: 'tree' },
      { id: 2, url: child, parentId: 1, panelId: 'tree' },
      { id: 3, url: other },
    ]
    const match = findChromiumTabCache(
      [tab(20, undefined, { pendingUrl: root }), tab(21, 'chrome://newtab/'), tab(22, child)],
      [cache]
    )
    expect(match?.cache).toBe(cache)
    expect(match?.tabs).toEqual({ 20: cache[0], 22: cache[1] })
  })

  test('uses the known window and native IDs within the same browser session', () => {
    const cache = [{ id: 1, url: root, uniqWinId: 'window', panelId: 'tree' }]
    expect(findChromiumTabCache([tab(1, other)], [cache], 'window')?.tabs[1]).toBe(cache[0])
    expect(findChromiumTabCache([tab(1, other)], [cache])).toBeUndefined()
  })

  test('supports a single native tab and normalizes internal and deferred URLs', () => {
    const group = createGroupUrl('Project')
    const groupCache = [{ id: 1, url: group }]
    expect(findChromiumTabCache([tab(2, group + '~!123456789abc!ch!~')], [groupCache])?.cache).toBe(
      groupCache
    )
    const cache = [{ id: 1, url: root }]
    const deferred = createPlaceholderUrl({ url: root, deferred: true })
    expect(findChromiumTabCache([tab(2, deferred)], [cache])?.cache).toBe(cache)
  })

  test('rejects tied windows, weak overlap, and mixed pin states', () => {
    const cache = [
      { id: 1, url: root },
      { id: 2, url: child },
    ]
    expect(findChromiumTabCache([tab(3, root), tab(4, other)], [cache])).toBeUndefined()
    expect(findChromiumTabCache([tab(3, root, { pinned: true })], [[cache[0]]])).toBeUndefined()
    expect(findChromiumTabCache([tab(3, root)], [[cache[0]], [{ ...cache[0] }]])).toBeUndefined()
  })

  test('uses the full order to distinguish windows with the same set of URLs', () => {
    const a = [
      { id: 1, url: root },
      { id: 2, url: child },
      { id: 3, url: other },
    ]
    const b = [
      { id: 4, url: other },
      { id: 5, url: child },
      { id: 6, url: root },
    ]
    const matches = matchChromiumWindowCaches(
      [
        { id: 101, tabs: [tab(11, root), tab(12, child), tab(13, other)] },
        { id: 102, tabs: [tab(21, other), tab(22, child), tab(23, root)] },
      ],
      [b, a]
    )
    expect(matches.get(101)?.cache).toBe(a)
    expect(matches.get(102)?.cache).toBe(b)
  })

  test('reserves a complete match before a similar partial window can take its cache', () => {
    const a = [
      { id: 1, url: root },
      { id: 2, url: child },
      { id: 3, url: other },
    ]
    const windows = [
      { id: 101, tabs: [tab(11, root), tab(12, child)] },
      { id: 102, tabs: [tab(21, root), tab(22, child), tab(23, other)] },
    ]
    const matches = matchChromiumWindowCaches(windows, [a])
    expect(matches.has(101)).toBe(false)
    expect(matches.get(102)?.cache).toBe(a)
    expect(
      matchChromiumWindowCaches(
        [windows[0], { id: 103, tabs: [tab(31, root), tab(32, child)] }],
        [a]
      ).size
    ).toBe(0)
  })

  test('matches duplicate URLs in order only when their counts agree', () => {
    const cache = [
      { id: 1, url: root },
      { id: 2, url: root },
      { id: 3, url: child },
    ]
    expect(
      findChromiumTabCache([tab(4, root), tab(5, root), tab(6, child)], [cache])?.tabs
    ).toEqual({
      4: cache[0],
      5: cache[1],
      6: cache[2],
    })
    expect(findChromiumTabCache([tab(4, root), tab(6, child)], [cache])).toBeUndefined()
  })
})

describe('Chromium startup cache watch', () => {
  const shell = tab(1, 'chrome://newtab/')

  test('ends on normal navigation of the original shell without requesting a retry', () => {
    const check = watchChromiumCache([shell], 0)
    expect(check([shell], 500)).toBeUndefined()
    expect(check([tab(1, root)], 600)).toBe(false)
  })

  test('retries only on new or newly resolved tabs, then allows one settled check', () => {
    const check = watchChromiumCache([shell], 0)
    expect(check([shell, tab(2)], 500)).toBeUndefined()
    expect(check([tab(2), shell], 700)).toBeUndefined()
    const early = { startupTabId: 1, settled: false }
    expect(check([shell, tab(2, root)], 800)).toEqual(early)
    expect(check([shell, tab(2, root), tab(3, child)], 900)).toEqual(early)
    const last = [shell, tab(2, root), tab(3, child), tab(4, other)]
    expect(check(last, 1000)).toEqual(early)
    expect(check([...last, tab(5, child)], 1100)).toBeUndefined()
    expect(check(last, 60_000)).toEqual({ startupTabId: 1, settled: true })
  })

  test('still refuses in-place New Tab navigation at the settled check if the shell is alone', () => {
    const check = watchChromiumCache([shell], 0)
    expect(check([shell, tab(2, root)], 1000)).toBeTruthy()
    expect(check([tab(1, other)], 60_000)).toBe(false)
  })

  test('keeps watching other tabs when the original shell navigates', () => {
    const check = watchChromiumCache([shell], 0)
    const tabs = [tab(1, other), tab(2, root), tab(3, child)]
    expect(check(tabs, 1000)).toEqual({ startupTabId: 1, settled: false })
    expect(check(tabs, 60_000)).toEqual({ startupTabId: 1, settled: true })
  })

  test('does not start watching a new batch after the deadline', () => {
    const check = watchChromiumCache([shell], 0)
    expect(check([shell, tab(2, root)], 60_000)).toBe(false)
  })
})
