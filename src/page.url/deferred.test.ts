import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { openDeferredTab } from './deferred'

const url = 'https://example.com/restored'

describe('deferred snapshot tab', () => {
  const getCurrent = vi.fn()
  const update = vi.fn()
  let hidden: boolean

  beforeEach(() => {
    hidden = true
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    vi.stubGlobal('browser', { ...browser, tabs: { getCurrent, update } })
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

  test('leaves the placeholder available if Chrome rejects the target', async () => {
    hidden = false
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    update.mockRejectedValue(new Error('Navigation denied'))
    await expect(openDeferredTab(url)).resolves.toBe(false)
  })
})
