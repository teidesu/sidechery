import { NOID } from 'src/defaults'
import type { NativeTab, TabCache } from 'src/types'
import { restoreUrl } from 'src/utils'

function groupByUrl<T>(
  tabs: readonly T[],
  getUrl: (tab: T) => string | undefined,
  isPinned: (tab: T) => boolean
) {
  const groups = new Map<string, T[]>()
  for (const tab of tabs) {
    let url = restoreUrl(getUrl(tab))
    if (!url) continue
    if (url === 'about:newtab') url = 'chrome://newtab/'
    const key = `${isPinned(tab)}:${url}`
    if (!groups.has(key)) groups.set(key, [tab])
    else groups.get(key)?.push(tab)
  }
  return groups
}

export function findChromiumTabCache(
  tabs: readonly Readonly<NativeTab>[],
  caches: TabCache[][],
  uniqWinId?: ID
): { cache: TabCache[]; tabs: Record<ID, TabCache>; matches: number } | undefined {
  if (!tabs.length) return

  // storage.session survives a service worker restart, but not a browser restart.
  // Only trust native tab IDs when the unique window ID still matches.
  if (uniqWinId && uniqWinId !== NOID) {
    const cache = caches.find(cache => cache[0]?.uniqWinId === uniqWinId)
    if (cache) {
      const ids = new Set(tabs.map(tab => tab.id))
      const matched = cache.filter(entry => ids.has(entry.id))
      return {
        cache,
        tabs: Object.fromEntries(matched.map(entry => [entry.id, entry])),
        matches: matched.length,
      }
    }
  }

  // After a browser restart Chrome gives the restored tabs new IDs. Match URLs
  // and pin state, allowing missing/new tabs without discarding the entire cache.
  const nativeGroups = groupByUrl(
    tabs,
    tab => tab.pendingUrl || tab.url,
    tab => tab.pinned
  )
  let best: ReturnType<typeof findChromiumTabCache>
  let tied = false
  for (const cache of caches) {
    const cachedGroups = groupByUrl(
      cache,
      entry => entry.url,
      entry => !!entry.pin
    )
    const matched: Record<ID, TabCache> = {}
    let matches = 0
    for (const [key, nativeGroup] of nativeGroups) {
      const cachedGroup = cachedGroups.get(key)
      // An insertion or removal of a duplicate makes its identity ambiguous.
      if (cachedGroup?.length !== nativeGroup.length) continue
      nativeGroup.forEach((tab, index) => (matched[tab.id] = cachedGroup[index]))
      matches += nativeGroup.length
    }
    if (matches <= Math.max(cache.length, tabs.length) / 2) continue
    if (best?.matches === matches) tied = true
    else if (!best || matches > best.matches) {
      best = { cache, tabs: matched, matches }
      tied = false
    }
  }
  if (!tied) return best
}
