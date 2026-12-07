import * as Logs from './url.logs'

export async function openDeferredTab(url: string): Promise<boolean> {
  let tabId: ID | undefined
  let watchingActivation = false
  let changes = 0
  let resume: (() => void) | undefined
  const signal = () => {
    changes++
    resume?.()
    resume = undefined
  }
  const onActivated = (info: browser.tabs.ActiveInfo) => {
    if (info.tabId === tabId) signal()
  }

  document.addEventListener('visibilitychange', signal)
  try {
    while (true) {
      const before = changes
      if (!document.hidden) {
        const tab = await browser.tabs.getCurrent()
        if (!tab) return false
        tabId = tab.id
        if (tab.active && !document.hidden) {
          await browser.tabs.update(tab.id, { url })
          return true
        }
        if (!tab.active && !watchingActivation) {
          // Native activation can change before document visibility catches up.
          browser.tabs.onActivated.addListener(onActivated)
          watchingActivation = true
          continue
        }
      }
      if (changes === before) await new Promise<void>(resolve => (resume = resolve))
    }
  } catch (err) {
    Logs.warn('Cannot open deferred tab', err)
    return false
  } finally {
    document.removeEventListener('visibilitychange', signal)
    if (watchingActivation) browser.tabs.onActivated.removeListener(onActivated)
  }
}
