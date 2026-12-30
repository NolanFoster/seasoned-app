import { useCallback, useEffect, useRef, useState } from 'react'
import { enqueueSyncAction, flushSyncQueue, removeQueuedSyncActions } from './utils/offlineSyncQueue.js'

const USER_MANAGEMENT_URL = import.meta.env.VITE_USER_MANAGEMENT_URL

export const EMPTY_INFERRED_PREFERENCES = {
  top_cuisines: [],
  top_ingredients: [],
  top_cooking_methods: [],
  avg_prep_time_min: null,
  avg_cook_time_min: null,
  feedback_summary: {
    average_rating: null,
    tags_count: {},
  },
  total_events: 0,
  recent_events_count: 0,
}

export function useCulinaryEvents(token, enabled = true, consentGiven = false, apiUrl = USER_MANAGEMENT_URL, userId = null) {
  const normalizedUserId = userId ? String(userId).trim() || null : null
  const [inferredPreferences, setInferredPreferences] = useState(EMPTY_INFERRED_PREFERENCES)
  const [loading, setLoading] = useState(false)
  const tokenRef = useRef(token)
  tokenRef.current = token
  const userIdRef = useRef(normalizedUserId)
  userIdRef.current = normalizedUserId
  const allowedRef = useRef(false)
  allowedRef.current = enabled && consentGiven === true
  const clearingRef = useRef(false)
  const inFlightRef = useRef(new Set())
  const flushRef = useRef(null)
  const inferenceVersionRef = useRef(0)

  const track = useCallback((promise) => {
    inFlightRef.current.add(promise)
    promise.finally(() => inFlightRef.current.delete(promise)).catch(() => {})
    return promise
  }, [])

  const postEvent = useCallback(async (payload, activeToken) => {
    const res = await fetch(`${apiUrl}/me/culinary-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) throw new Error(`Culinary event failed: ${res.status}`)
  }, [apiUrl])

  const flushQueuedEvents = useCallback(() => {
    const activeToken = tokenRef.current
    const activeUserId = userIdRef.current
    if (!activeToken || !allowedRef.current || clearingRef.current || !apiUrl) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    if (flushRef.current) {
      return flushRef.current.then(() => {
        if (tokenRef.current === activeToken && userIdRef.current === activeUserId && allowedRef.current && !clearingRef.current) {
          return flushQueuedEvents()
        }
      })
    }
    const work = flushSyncQueue(async (item) => {
      if (!allowedRef.current || clearingRef.current || tokenRef.current !== activeToken || userIdRef.current !== activeUserId) return false
      if (item.type !== 'culinary_event') return false
      await postEvent(item.payload, activeToken)
      return true
    }, { userId: activeUserId })
    flushRef.current = work
    work.finally(() => { if (flushRef.current === work) flushRef.current = null }).catch(() => {})
    return track(work)
  }, [apiUrl, enabled, consentGiven, normalizedUserId, postEvent, track])

  const fetchInferred = useCallback(async () => {
    const version = ++inferenceVersionRef.current
    if (!token || !allowedRef.current || clearingRef.current || !apiUrl) {
      setInferredPreferences(EMPTY_INFERRED_PREFERENCES)
      setLoading(false)
      return
    }
    const requestToken = token
    const requestUserId = normalizedUserId
    setLoading(true)
    try {
      const res = await fetch(`${apiUrl}/me/inferred-preferences`, {
        headers: { Authorization: `Bearer ${requestToken}` },
      })
      const data = await res.json().catch(() => ({}))
      if (version !== inferenceVersionRef.current || !allowedRef.current || clearingRef.current || tokenRef.current !== requestToken || userIdRef.current !== requestUserId) return
      if (res.ok && data.success && data.data) {
        setInferredPreferences(data.data)
      }
    } catch {
      // Best-effort
    } finally {
      if (version === inferenceVersionRef.current && tokenRef.current === requestToken && userIdRef.current === requestUserId) {
        setLoading(false)
      }
    }
  }, [apiUrl, token, enabled, consentGiven, normalizedUserId])

  useEffect(() => {
    void fetchInferred()
    void flushQueuedEvents()
  }, [fetchInferred, flushQueuedEvents])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const handleOnline = () => {
      void flushQueuedEvents()
      void fetchInferred()
    }
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [flushQueuedEvents, fetchInferred])

  const recordEvent = useCallback(async (eventType, recipe, features = {}) => {
    if (!token || !allowedRef.current || clearingRef.current || !apiUrl) return

    const activeUserId = userIdRef.current
    const cuisines = []
    if (recipe?.cuisine) cuisines.push(recipe.cuisine)
    if (Array.isArray(recipe?.cuisines)) cuisines.push(...recipe.cuisines)

    const keyIngredients = []
    if (Array.isArray(recipe?.ingredients)) {
      for (const ing of recipe.ingredients.slice(0, 8)) {
        const name = typeof ing === 'string' ? ing : ing.name || ''
        if (name) keyIngredients.push(name)
      }
    }

    const payload = {
      event_type: eventType,
      recipe_id: recipe?.id || null,
      recipe_name: recipe?.name || null,
      features: {
        cuisines: cuisines.filter(Boolean),
        key_ingredients: keyIngredients,
        source: recipe?.source || null,
        ...features,
      },
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      enqueueSyncAction({ type: 'culinary_event', userId: activeUserId, payload })
      return
    }

    const work = (async () => {
      try {
        await postEvent(payload, token)
      } catch {
        // Do not queue activity after consent has been withdrawn or history is being cleared.
        if (allowedRef.current && !clearingRef.current && tokenRef.current === token && userIdRef.current === activeUserId) {
          enqueueSyncAction({ type: 'culinary_event', userId: activeUserId, payload })
        }
      }
    })()
    await track(work)
  }, [apiUrl, token, enabled, consentGiven, postEvent, track])

  const clearEvents = useCallback(async () => {
    if (!token || !apiUrl || clearingRef.current) throw new Error('Cannot clear history right now')
    const activeUserId = userIdRef.current
    clearingRef.current = true
    inferenceVersionRef.current += 1
    setLoading(false)
    try {
      // Finish any already-started uploads before deleting server history.
      await Promise.allSettled([...inFlightRef.current])
      if (tokenRef.current !== token || userIdRef.current !== activeUserId) throw new Error('Account changed')
      const response = await fetch(`${apiUrl}/me/culinary-events`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!response.ok) throw new Error(`Unable to clear history: ${response.status}`)
      removeQueuedSyncActions('culinary_event', activeUserId)
      if (tokenRef.current === token && userIdRef.current === activeUserId) {
        setInferredPreferences(EMPTY_INFERRED_PREFERENCES)
      }
    } finally {
      clearingRef.current = false
    }
  }, [apiUrl, token])

  return {
    inferredPreferences,
    recordEvent,
    clearEvents,
    refreshInferred: fetchInferred,
    flushQueuedEvents,
    loading,
    available: Boolean(apiUrl),
  }
}
