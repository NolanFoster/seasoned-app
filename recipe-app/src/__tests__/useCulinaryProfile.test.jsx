import { act, renderHook, waitFor } from '@testing-library/react'

process.env.VITE_USER_MANAGEMENT_URL = 'https://users.example.com'
const { useCulinaryProfile } = require('../useCulinaryProfile')

describe('useCulinaryProfile', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('loads profile on mount and silently refreshes on focus and visibilitychange', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { spice_level: 3 } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { spice_level: 5 } }),
      })

    const { result } = renderHook(() => useCulinaryProfile('token-123', true))

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.profile?.spice_level).toBe(3)
    })

    // Focus event triggers silent refresh
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })

    await waitFor(() => {
      expect(result.current.profile?.spice_level).toBe(5)
    })
    expect(global.fetch).toHaveBeenCalledTimes(2)

    // Immediate second focus within 2000ms is debounced
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('handles fetch errors on load', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => ({ success: false, message: 'Server error' }),
    })

    const { result } = renderHook(() => useCulinaryProfile('token-123', true))

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('Server error')
    })
  })

  it('does not reuse or accept a prior account profile after the token changes', async () => {
    let resolveA
    global.fetch = jest.fn().mockImplementation((_url, options) => {
      if (options.headers.Authorization === 'Bearer a') {
        return new Promise((resolve) => { resolveA = resolve })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: { consent_flags: { learn_from_activity: false } } }) })
    })
    const { result, rerender } = renderHook(({ token }) => useCulinaryProfile(token, true), { initialProps: { token: 'a' } })
    rerender({ token: 'b' })
    await waitFor(() => expect(result.current.profile?.consent_flags?.learn_from_activity).toBe(false))
    await act(async () => { resolveA({ ok: true, json: async () => ({ success: true, data: { consent_flags: { learn_from_activity: true } } }) }) })
    expect(result.current.profile.consent_flags.learn_from_activity).toBe(false)
  })

})
