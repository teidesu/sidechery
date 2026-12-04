import { describe, expect, test } from 'vitest'
import { createGroupUrl, createPlaceholderUrl } from 'src/utils'
import { findChromiumTabCache } from 'src/services/tabs-cache'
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
