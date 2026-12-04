import * as Logs from './url.logs'

export async function openDeferredTab(url: string): Promise<boolean> {
  while (document.hidden) {
    await new Promise<void>(resolve => {
      document.addEventListener('visibilitychange', () => resolve(), { once: true })
    })
  }
  try {
    const tab = await browser.tabs.getCurrent()
    if (document.hidden) return openDeferredTab(url)
    if (!tab?.active) return false
    await browser.tabs.update(tab.id, { url })
    return true
  } catch (err) {
    Logs.warn('Cannot open deferred tab', err)
    return false
  }
}
