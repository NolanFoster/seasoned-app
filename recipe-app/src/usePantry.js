import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildPantryDebitProposal, buildPantryWasteEvent } from '../../shared/pantry-ledger.js'
import { defaultPantryExpiry } from '../../shared/pantry-expiry.js'

const USER_MANAGEMENT_URL = import.meta.env.VITE_USER_MANAGEMENT_URL
const CACHE_PREFIX = 'seasoned_pantry_'

export const PANTRY_LOCATIONS = ['fridge', 'freezer', 'pantry', 'other']

function cacheKey(userId) {
  return `${CACHE_PREFIX}${encodeURIComponent(String(userId || 'guest'))}`
}

function readCache(userId) {
  if (typeof localStorage === 'undefined') return []
  try {
    const value = JSON.parse(localStorage.getItem(cacheKey(userId)) || '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function writeCache(userId, items) {
  if (typeof localStorage === 'undefined') return
  try { localStorage.setItem(cacheKey(userId), JSON.stringify(items)) } catch { /* storage is best effort */ }
}

/** Today's calendar date in the user's own time zone, as YYYY-MM-DD. */
export function localIsoDate(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function itemPayload(item, { partial = false } = {}) {
  const payload = {}
  const has = (key) => Object.prototype.hasOwnProperty.call(item || {}, key)
  const hasExpiry = has('expiresOn') || has('expires_on')

  if (!partial || has('name')) payload.name = item?.name
  if (!partial || has('quantity')) payload.quantity = item?.quantity === '' ? null : item?.quantity ?? null
  if (!partial || has('unit')) payload.unit = item?.unit || null
  // No location is sent unless the user chose one, so the backend can infer it from the name
  // (ice cream -> freezer) the same way it does for MCP adds. Local-only items remember that
  // they were never given one (`autoLocation`), so they stay unchosen when they sync later.
  if ((!partial || has('location')) && item?.location && !item?.autoLocation) payload.location = item.location
  if (!partial || hasExpiry) payload.expiresOn = item?.expiresOn || item?.expires_on || null
  if (!partial || has('tags')) payload.tags = Array.isArray(item?.tags) ? item.tags : []
  return payload
}

function normalizeItem(item) {
  return {
    ...item,
    id: item.id ?? `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    quantity: item.quantity === '' || item.quantity === undefined ? null : item.quantity,
    unit: item.unit || null,
    location: PANTRY_LOCATIONS.includes(item.location) ? item.location : 'pantry',
    expiresOn: item.expiresOn || item.expires_on || null,
    tags: Array.isArray(item.tags) ? item.tags : [],
  }
}

function errorMessage(error, fallback = 'Pantry sync is unavailable') {
  return error instanceof Error ? error.message : fallback
}

function isOfflineError(error) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  if (error?.isHttpError || typeof error?.status === 'number') return false
  return true
}

function applyLocalLedgerOperations(items, operations) {
  const byId = new Map((Array.isArray(items) ? items : []).map((item) => [String(item.id), item]))
  for (const operation of Array.isArray(operations) ? operations : []) {
    const id = String(operation.pantryItemId)
    const item = byId.get(id)
    if (!item || operation.action === 'skip') continue
    if (operation.action === 'remove' || operation.remainingQuantity === null || operation.remainingQuantity === undefined) {
      byId.delete(id)
    } else {
      byId.set(id, { ...item, quantity: operation.remainingQuantity })
    }
  }
  return [...byId.values()]
}

export function sortPantryItems(items) {
  return [...items].sort((a, b) => {
    if (!a.expiresOn && !a.expires_on) return !b.expiresOn && !b.expires_on ? 0 : 1
    if (!b.expiresOn && !b.expires_on) return -1
    return String(a.expiresOn || a.expires_on).localeCompare(String(b.expiresOn || b.expires_on))
  })
}

export function usePantry(token, userId, enabled = true, apiUrl = USER_MANAGEMENT_URL) {
  const initialItems = useMemo(() => readCache(userId), [userId])
  const [items, setItems] = useState(initialItems)
  const itemsRef = useRef(initialItems)
  const [loading, setLoading] = useState(Boolean(token && userId && enabled && apiUrl))
  const [syncError, setSyncError] = useState('')

  const persist = useCallback((nextItems) => {
    itemsRef.current = nextItems
    setItems(nextItems)
    writeCache(userId, nextItems)
  }, [userId])

  const request = useCallback(async (path, options = {}) => {
    if (!apiUrl || !token) throw new Error('Pantry sync is unavailable')
    const isMultipart = typeof FormData !== 'undefined' && options.body instanceof FormData
    const headers = {
      ...(isMultipart ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    }
    const response = await fetch(`${apiUrl}${path}`, {
      ...options,
      headers,
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || !body.success) {
      const err = new Error(body.message || `Pantry request failed: ${response.status}`)
      err.status = response.status
      err.isHttpError = true
      throw err
    }
    return body
  }, [apiUrl, token])

  const refresh = useCallback(async () => {
    if (!enabled || !token || !userId || !apiUrl) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const body = await request('/me/pantry-items')
      persist((body.data || []).map(normalizeItem))
      setSyncError('')
    } catch (error) {
      setSyncError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [apiUrl, enabled, persist, request, token, userId])

  const syncPendingItems = useCallback(async () => {
    if (!enabled || !token || !userId || !apiUrl) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    const pendingLocal = itemsRef.current.filter((item) => String(item.id).startsWith('local-'))
    if (pendingLocal.length > 0) {
      let lastError = ''
      for (const localItem of pendingLocal) {
        try {
          const body = await request('/me/pantry-items', {
            method: 'POST',
            body: JSON.stringify(itemPayload(localItem)),
          })
          const saved = normalizeItem(body.data || localItem)
          persist(itemsRef.current.map((item) => (item.id === localItem.id ? saved : item)))
        } catch (error) {
          lastError = errorMessage(error)
          if (isOfflineError(error)) {
            setSyncError(`Working offline: ${lastError}`)
            return
          }
          if (error?.status >= 400 && error?.status < 500) {
            persist(itemsRef.current.filter((item) => item.id !== localItem.id))
          }
        }
      }
      setSyncError(lastError)
    }
    await refresh()
  }, [apiUrl, enabled, persist, refresh, request, token, userId])

  useEffect(() => {
    const cached = readCache(userId)
    itemsRef.current = cached
    setItems(cached)
    void refresh()
  }, [refresh, userId])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    let lastFocusRefresh = 0
    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastFocusRefresh < 2000) return
      lastFocusRefresh = now
      void syncPendingItems()
    }
    const handleOnline = () => { void syncPendingItems() }
    window.addEventListener('online', handleOnline)
    window.addEventListener('focus', refreshIfVisible)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('focus', refreshIfVisible)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [syncPendingItems])

  const addItem = useCallback(async (input) => {
    const optimistic = { ...normalizeItem(itemPayload(input)), ...(input?.location ? {} : { autoLocation: true }) }
    // The server fills in an estimated expiry for perishables, so a saved item comes back with one.
    // Do the same for the local copy, which may have to wait offline, but only when the location was
    // chosen: with "Auto" the server decides the location (milk -> fridge), and the estimate depends on it.
    if (!optimistic.expiresOn && input?.location) {
      optimistic.expiresOn = defaultPantryExpiry({ name: optimistic.name, location: input.location, today: localIsoDate() })
    }
    persist([optimistic, ...itemsRef.current])
    if (!token || !apiUrl) return optimistic
    try {
      const body = await request('/me/pantry-items', { method: 'POST', body: JSON.stringify(itemPayload(input)) })
      const saved = normalizeItem(body.data || optimistic)
      persist([saved, ...itemsRef.current.filter((item) => item.id !== optimistic.id)])
      setSyncError('')
      return saved
    } catch (error) {
      if (isOfflineError(error)) {
        setSyncError(`Working offline: ${errorMessage(error)}`)
        return optimistic
      }
      persist(itemsRef.current.filter((item) => item.id !== optimistic.id))
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  const updateItem = useCallback(async (id, input) => {
    const previousItem = itemsRef.current.find((item) => item.id === id)
    const nextItem = normalizeItem({ ...previousItem, ...input, id, ...(input?.location ? { autoLocation: false } : {}) })
    persist(itemsRef.current.map((item) => item.id === id ? nextItem : item))
    if (!token || !apiUrl || String(id).startsWith('local-')) return nextItem
    try {
      const body = await request(`/me/pantry-items/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(itemPayload(input, { partial: true })),
      })
      const saved = normalizeItem(body.data || nextItem)
      persist(itemsRef.current.map((item) => item.id === id ? saved : item))
      setSyncError('')
      return saved
    } catch (error) {
      if (previousItem) persist(itemsRef.current.map((item) => item.id === id ? previousItem : item))
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  const proposeDebit = useCallback(async ({ recipeId, cookSessionId, operations, source = 'navigator' } = {}) => {
    const proposal = buildPantryDebitProposal({ recipeId, cookSessionId, operations, source })
    if (!proposal.lines.length) return { proposal, items: itemsRef.current }
    if (!token || !apiUrl) return { proposal, items: itemsRef.current }
    const body = await request('/me/pantry-ledger/propose', {
      method: 'POST',
      body: JSON.stringify(proposal),
    })
    return body.data || { proposal, items: itemsRef.current }
  }, [apiUrl, request, token])

  const confirmDebit = useCallback(async ({ recipeId, cookSessionId, operations, source = 'navigator' } = {}) => {
    const proposal = buildPantryDebitProposal({ recipeId, cookSessionId, operations, source })
    if (!proposal.lines.length) return { items: itemsRef.current, event: null }
    if (!token || !apiUrl) {
      const nextItems = applyLocalLedgerOperations(itemsRef.current, operations)
      persist(nextItems)
      return { items: nextItems, event: null, offline: true }
    }
    try {
      const body = await request('/me/pantry-ledger/confirm', {
        method: 'POST',
        body: JSON.stringify(proposal),
      })
      const nextItems = Array.isArray(body.data?.items)
        ? body.data.items.map(normalizeItem)
        : applyLocalLedgerOperations(itemsRef.current, operations)
      persist(nextItems)
      setSyncError('')
      return { ...(body.data || {}), items: nextItems }
    } catch (error) {
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  const recordWaste = useCallback(async ({ lines, cookSessionId = null, source = 'pantry' } = {}) => {
    const event = buildPantryWasteEvent({ lines, cookSessionId, source })
    if (!event.lines.length) return { items: itemsRef.current, event: null }
    if (!token || !apiUrl) {
      const nextItems = applyLocalLedgerOperations(itemsRef.current, lines)
      persist(nextItems)
      return { items: nextItems, event: null, offline: true }
    }
    try {
      const body = await request('/me/pantry-ledger/waste', {
        method: 'POST',
        body: JSON.stringify(event),
      })
      const nextItems = Array.isArray(body.data?.items)
        ? body.data.items.map(normalizeItem)
        : applyLocalLedgerOperations(itemsRef.current, lines)
      persist(nextItems)
      setSyncError('')
      return { ...(body.data || {}), items: nextItems }
    } catch (error) {
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  const scanPhoto = useCallback(async (file, mode = 'photo') => {
    if (!apiUrl || !token) throw new Error('Pantry photo scan is unavailable')
    if (typeof FormData === 'undefined') throw new Error('Pantry photo scan is unavailable in this browser')
    const formData = new FormData()
    formData.append('image', file)
    if (mode === 'receipt') formData.append('mode', 'receipt')
    const body = await request('/me/pantry-scan', { method: 'POST', body: formData })
    return Array.isArray(body.data?.items) ? body.data.items : []
  }, [apiUrl, request, token])

  const lookupBarcode = useCallback(async (rawCode) => {
    const code = String(rawCode || '').trim().replace(/[\s-]+/g, '')
    if (!/^\d{8,14}$/.test(code)) throw new Error('Enter an 8 to 14 digit barcode.')
    if (!apiUrl || !token) throw new Error('Sign in to look up barcodes.')
    const response = await fetch(`${apiUrl}/me/pantry-barcode/${encodeURIComponent(code)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    })
    const body = await response.json().catch(() => ({}))
    if (response.status === 404) return null
    if (!response.ok || !body.success) throw new Error(body.message || `Barcode lookup failed: ${response.status}`)
    return body.data || null
  }, [apiUrl, token])

  const removeItem = useCallback(async (id) => {
    const previousItem = itemsRef.current.find((item) => item.id === id)
    persist(itemsRef.current.filter((item) => item.id !== id))
    if (!token || !apiUrl || String(id).startsWith('local-')) return
    try {
      await request(`/me/pantry-items/${encodeURIComponent(id)}`, { method: 'DELETE' })
      setSyncError('')
    } catch (error) {
      if (previousItem && !itemsRef.current.some((item) => item.id === id)) persist([...itemsRef.current, previousItem])
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  return {
    items: sortPantryItems(items),
    loading,
    syncError,
    refresh,
    addItem,
    updateItem,
    removeItem,
    proposeDebit,
    confirmDebit,
    recordWaste,
    scanPhoto,
    lookupBarcode,
    ledgerAvailable: Boolean(enabled && (apiUrl || !token)),
    available: Boolean(enabled && (apiUrl || !token)),
  }
}
