import { useCallback, useEffect, useRef, useState } from 'react'

const USER_MANAGEMENT_URL = import.meta.env.VITE_USER_MANAGEMENT_URL

export const EMPTY_CULINARY_PROFILE = {
  diet_tags: [],
  hard_allergens: [],
  soft_avoids: [],
  cuisine_likes: [],
  cuisine_dislikes: [],
  spice_level: 2,
  skill_level: 'intermediate',
  default_servings: 4,
  max_cook_time_min: 60,
  equipment: [],
  nutrition_goals: { focus: null, targets: {} },
  units_pref: 'us',
  exclude_ingredients: [],
  notes_freeform: '',
  consent_flags: { learn_from_activity: false, share_anon_evals: false },
  lifestyle_modes: [],
  budget_band: 'flexible',
  meal_budget_usd: null,
  seasonality: { enabled: false, hemisphere: 'n', climate_bias: 'off' },
}

function profileUrl() {
  return `${USER_MANAGEMENT_URL}/me/culinary-profile`
}

export function useCulinaryProfile(token, enabled = true) {
  const [profile, setProfile] = useState(null)
  const [loading, setLoading] = useState(Boolean(token && enabled && USER_MANAGEMENT_URL))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const profileTokenRef = useRef(null)
  const currentAuthRef = useRef({ token, enabled })
  currentAuthRef.current = { token, enabled }
  const requestVersionRef = useRef(0)

  const refreshProfile = useCallback(async ({ silent = false } = {}) => {
    const version = ++requestVersionRef.current
    if (!token || !enabled || !USER_MANAGEMENT_URL) {
      setLoading(false)
      profileTokenRef.current = null
      setProfile(null)
      return
    }
    if (!silent) setLoading(true)
    setError('')
    try {
      const response = await fetch(profileUrl(), { headers: { Authorization: `Bearer ${token}` } })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || !data.success) throw new Error(data.message || 'Unable to load kitchen profile')
      if (version !== requestVersionRef.current || currentAuthRef.current.token !== token || !currentAuthRef.current.enabled) return
      profileTokenRef.current = token
      setProfile({ ...EMPTY_CULINARY_PROFILE, ...(data.data || {}) })
    } catch (reason) {
      if (version === requestVersionRef.current && currentAuthRef.current.token === token) setError(reason.message || 'Unable to load kitchen profile')
    } finally {
      if (version === requestVersionRef.current && currentAuthRef.current.token === token) setLoading(false)
    }
  }, [token, enabled])

  useEffect(() => {
    void refreshProfile()
  }, [refreshProfile])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    let lastFocusRefresh = 0
    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastFocusRefresh < 2000) return
      lastFocusRefresh = now
      void refreshProfile({ silent: true })
    }
    window.addEventListener('focus', refreshIfVisible)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.removeEventListener('focus', refreshIfVisible)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [refreshProfile])

  const saveProfile = useCallback(async (nextProfile) => {
    if (!token || !USER_MANAGEMENT_URL) throw new Error('Kitchen profile is unavailable')
    setSaving(true)
    setError('')
    try {
      const response = await fetch(profileUrl(), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(nextProfile),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || !data.success) throw new Error(data.message || 'Unable to save kitchen profile')
      const saved = { ...EMPTY_CULINARY_PROFILE, ...(data.data || nextProfile) }
      if (currentAuthRef.current.token === token && currentAuthRef.current.enabled) {
        requestVersionRef.current += 1
        profileTokenRef.current = token
        setProfile(saved)
        setLoading(false)
      }
      return saved
    } catch (reason) {
      const message = reason.message || 'Unable to save kitchen profile'
      setError(message)
      throw reason
    } finally {
      setSaving(false)
    }
  }, [token])

  return { profile: enabled && token && profileTokenRef.current === token ? profile : null, setProfile, loading, saving, error, saveProfile, available: Boolean(USER_MANAGEMENT_URL) }
}
