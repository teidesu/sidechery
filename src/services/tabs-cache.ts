import { NOID } from 'src/defaults'
import type { NativeTab, TabCache } from 'src/types'
import { restoreUrl } from 'src/utils'

type CacheWindow = { id: ID; tabs: readonly Readonly<NativeTab>[]; uniqWinId?: ID }
type Match = { cache: TabCache[]; tabs: Record<ID, TabCache>; matches: number; rank: number }

function tabKey(url: string | undefined, pinned: boolean): string | undefined {
  url = restoreUrl(url)
  if (!url) return
  if (url === 'about:newtab') url = 'chrome://newtab/'
  return `${pinned}:${url}`
}

export function isChromiumStartupTab(tab?: Readonly<NativeTab>): boolean {
  if (!tab || tab.pinned) return false
  const url = tab.pendingUrl || tab.url
  return url === 'about:blank' || url === 'about:newtab' || url === 'chrome://newtab/'
}

export function chromiumRestoreCandidates<T extends Readonly<NativeTab>>(
  tabs: readonly T[],
  startupTabId: ID
): T[] | undefined {
  const shell = tabs.find(tab => tab.id === startupTabId)
  // Navigating the original New Tab alone is not evidence of a restore.
  if (shell && tabs.length === 1 && !isChromiumStartupTab(shell)) return
  return tabs.filter(tab => tab !== shell)
}

export const CHROMIUM_RESTORE_TIMEOUT = 60_000
const CHROMIUM_RESTORE_RETRIES = 3

export function getChromiumStartupTabId(tabs: readonly Readonly<NativeTab>[]): ID | undefined {
  if (tabs.length === 1 && isChromiumStartupTab(tabs[0])) return tabs[0].id
}

// Return false to cancel, undefined to keep observing, or a request for another
// match. The deadline permits one settled check even when the tab list is quiet.
export function watchChromiumCache(tabs: readonly Readonly<NativeTab>[], now = Date.now()) {
  const startupTabId = getChromiumStartupTabId(tabs) ?? NOID
  const expires = now + CHROMIUM_RESTORE_TIMEOUT
  let remaining = CHROMIUM_RESTORE_RETRIES
  const key = (tabs: readonly Readonly<NativeTab>[]) =>
    JSON.stringify(tabs.map(tab => JSON.stringify([tab.id, tab.pendingUrl || tab.url])).sort())
  let previous = key(chromiumRestoreCandidates(tabs, startupTabId) ?? [])

  return (current: readonly Readonly<NativeTab>[], at = Date.now(), expired = false) => {
    const candidates = chromiumRestoreCandidates(current, startupTabId)
    if (!candidates) return false
    const complete = candidates.length && candidates.every(tab => tab.url || tab.pendingUrl)
    if (expired || at >= expires) {
      if (!complete || (startupTabId !== NOID && remaining === CHROMIUM_RESTORE_RETRIES))
        return false
      return { startupTabId, settled: true }
    }
    if (!complete || !remaining) return
    const next = key(candidates)
    if (next === previous) return
    previous = next
    remaining--
    return { startupTabId, settled: false }
  }
}

export function hasChromiumCacheOverlap(
  tabs: readonly Readonly<NativeTab>[],
  caches: TabCache[][]
): boolean {
  const keys = new Set(
    tabs.map(tab => tabKey(tab.pendingUrl || tab.url, tab.pinned)).filter(Boolean)
  )
  return caches.some(cache => cache.some(tab => keys.has(tabKey(tab.url, !!tab.pin))))
}

function groupIndexes(keys: (string | undefined)[]) {
  const groups = new Map<string, number[]>()
  keys.forEach((key, index) => {
    if (!key) return
    const group = groups.get(key)
    if (group) group.push(index)
    else groups.set(key, [index])
  })
  return groups
}

function matchCache(win: CacheWindow, cache: TabCache[]): Match | undefined {
  const { tabs, uniqWinId } = win
  if (!tabs.length || !cache.length) return
  if (uniqWinId && uniqWinId !== NOID && cache[0].uniqWinId === uniqWinId) {
    const ids = new Set(tabs.map(tab => tab.id))
    const entries = cache.filter(entry => ids.has(entry.id))
    return {
      cache,
      tabs: Object.fromEntries(entries.map(entry => [entry.id, entry])),
      matches: entries.length,
      rank: 3,
    }
  }

  const nativeKeys = tabs.map(tab => tabKey(tab.pendingUrl || tab.url, tab.pinned))
  const cachedKeys = cache.map(entry => tabKey(entry.url, !!entry.pin))
  if (
    nativeKeys.length === cachedKeys.length &&
    nativeKeys.every((key, index) => key && key === cachedKeys[index])
  ) {
    return {
      cache,
      tabs: Object.fromEntries(tabs.map((tab, index) => [tab.id, cache[index]])),
      matches: tabs.length,
      rank: 2,
    }
  }

  // Otherwise match URL and pin state. Unequal counts make duplicates ambiguous.
  const cachedGroups = groupIndexes(cachedKeys)
  const matched: Record<ID, TabCache> = {}
  let matches = 0
  for (const [key, nativeGroup] of groupIndexes(nativeKeys)) {
    const cachedGroup = cachedGroups.get(key)
    if (cachedGroup?.length !== nativeGroup.length) continue
    nativeGroup.forEach(
      (tabIndex, index) => (matched[tabs[tabIndex].id] = cache[cachedGroup[index]])
    )
    matches += nativeGroup.length
  }
  if (matches <= Math.max(cache.length, tabs.length) / 2) return
  return {
    cache,
    tabs: matched,
    matches,
    rank: matches === tabs.length && matches === cache.length ? 1 : 0,
  }
}

function compare(a: Match, b: Match): number {
  return a.rank - b.rank || a.matches - b.matches
}

/** Match all live windows together; only unambiguous best matches get a cache. */
export function matchChromiumWindowCaches(
  windows: CacheWindow[],
  caches: TabCache[][]
): Map<ID, Match> {
  let pairs = windows.flatMap(win =>
    caches.flatMap(cache => {
      const match = matchCache(win, cache)
      return match ? [{ id: win.id, match }] : []
    })
  )
  const result = new Map<ID, Match>()
  while (pairs.length) {
    const winners = pairs.filter(
      pair =>
        !pairs.some(
          other =>
            other !== pair &&
            (other.id === pair.id || other.match.cache === pair.match.cache) &&
            compare(other.match, pair.match) >= 0
        )
    )
    if (!winners.length) break
    const claimed = new Set(winners.map(pair => pair.match.cache))
    for (const pair of winners) result.set(pair.id, pair.match)
    pairs = pairs.filter(pair => !result.has(pair.id) && !claimed.has(pair.match.cache))
  }
  return result
}

export function findChromiumTabCache(
  tabs: readonly Readonly<NativeTab>[],
  caches: TabCache[][],
  uniqWinId?: ID
): Match | undefined {
  return matchChromiumWindowCaches([{ id: 0, tabs, uniqWinId }], caches).get(0)
}
