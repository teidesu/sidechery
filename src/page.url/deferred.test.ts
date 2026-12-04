import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { openDeferredTab } from './deferred'

const url = 'https://example.com/restored'

describe('deferred snapshot tab', () => {
  const getCurrent = vi.fn()
  const update = vi.fn()
  const onActivated = { addListener: vi.fn(), removeListener: vi.fn() }
  let hidden: boolean

  beforeEach(() => {
    hidden = true
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    vi.stubGlobal('browser', { ...browser, tabs: { getCurrent, update, onActivated } })
    getCurrent.mockResolvedValue({ id: 12, active: true })
    update.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  test('does not navigate from a hidden tab and opens its target in place on selection', async () => {
    const opened = openDeferredTab(url)
    await Promise.resolve()
    expect(getCurrent).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()

    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await expect(opened).resolves.toBe(true)
    expect(update).toHaveBeenCalledExactlyOnceWith(12, { url })
  })

  test('waits for native activation when visibility is ahead of the active tab state', async () => {
    hidden = false
    getCurrent.mockResolvedValue({ id: 12, active: false })
    const opened = openDeferredTab(url)
    await vi.waitFor(() => expect(getCurrent).toHaveBeenCalledTimes(2))
    const [listener] = onActivated.addListener.mock.calls[0]
    expect(update).not.toHaveBeenCalled()
    listener({ tabId: 99 })
    expect(getCurrent).toHaveBeenCalledTimes(2)

    getCurrent.mockResolvedValue({ id: 12, active: true })
    listener({ tabId: 12 })
    await expect(opened).resolves.toBe(true)
    expect(update).toHaveBeenCalledExactlyOnceWith(12, { url })
    expect(onActivated.removeListener).toHaveBeenCalledExactlyOnceWith(listener)
  })

  test('leaves the placeholder available if Chrome rejects the target', async () => {
    hidden = false
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    update.mockRejectedValue(new Error('Navigation denied'))
    await expect(openDeferredTab(url)).resolves.toBe(false)
  })
})
