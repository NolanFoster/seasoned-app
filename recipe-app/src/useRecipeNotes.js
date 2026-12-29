import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

const USER_MANAGEMENT_URL = import.meta.env.VITE_USER_MANAGEMENT_URL
const CACHE_PREFIX = 'seasoned_recipe_notes_'

function cacheKey(userId, recipeId) {
  return `${CACHE_PREFIX}${encodeURIComponent(String(userId || 'guest'))}_${encodeURIComponent(String(recipeId || ''))}`
}

function readCache(userId, recipeId) {
  if (typeof localStorage === 'undefined') return []
  try {
    const value = JSON.parse(localStorage.getItem(cacheKey(userId, recipeId)) || '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function writeCache(userId, recipeId, notes) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(cacheKey(userId, recipeId), JSON.stringify(notes))
  } catch { /* storage is best effort */ }
}

function normalizeNote(note) {
  return {
    ...note,
    id: note.id ?? `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    recipeId: note.recipeId || note.recipe_id || '',
    recipeTitle: note.recipeTitle || note.recipe_title || null,
    body: typeof note.body === 'string' ? note.body : '',
    createdAt: note.createdAt || note.created_at || new Date().toISOString(),
    updatedAt: note.updatedAt || note.updated_at || note.createdAt || note.created_at || new Date().toISOString(),
  }
}

function errorMessage(error, fallback = 'Notes sync is unavailable') {
  return error instanceof Error ? error.message : fallback
}

function isOfflineError(error) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  if (error && typeof error.status === 'number') return false
  return error instanceof TypeError || /offline|unavailable|network|failed to fetch/i.test(String(error?.message || ''))
}

/** Newest first, matching the order the worker returns. */
export function sortNotes(notes) {
  return [...notes].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

/**
 * Private per-user notes for one recipe. Notes live beside the user's other
 * data in the user-management worker, so writing one never mutates the shared
 * recipe record and never changes what anyone else sees.
 */
export function useRecipeNotes(token, userId, recipeId, enabled = true, apiUrl = USER_MANAGEMENT_URL) {
  const initialNotes = useMemo(() => readCache(userId, recipeId), [userId, recipeId])
  const [notes, setNotes] = useState(initialNotes)
  const notesRef = useRef(initialNotes)
  const [loading, setLoading] = useState(Boolean(token && userId && recipeId && enabled && apiUrl))
  const [syncError, setSyncError] = useState('')

  const persist = useCallback((nextNotes) => {
    notesRef.current = nextNotes
    setNotes(nextNotes)
    writeCache(userId, recipeId, nextNotes)
  }, [userId, recipeId])

  const request = useCallback(async (path, options = {}) => {
    if (!apiUrl || !token) throw new Error('Notes sync is unavailable')
    const response = await fetch(`${apiUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || !body.success) {
      const err = new Error(body.message || `Notes request failed: ${response.status}`)
      err.status = response.status
      throw err
    }
    return body
  }, [apiUrl, token])

  const refresh = useCallback(async () => {
    if (!enabled || !token || !userId || !recipeId || !apiUrl) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const body = await request(`/me/recipe-notes?recipeId=${encodeURIComponent(recipeId)}`)
      persist((body.data || []).map(normalizeNote))
      setSyncError('')
    } catch (error) {
      setSyncError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [apiUrl, enabled, persist, recipeId, request, token, userId])

  const syncPendingNotes = useCallback(async () => {
    if (!enabled || !token || !userId || !recipeId || !apiUrl) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    const cached = readCache(userId, recipeId)
    const pendingLocal = cached.filter((note) => String(note.id).startsWith('local-'))
    if (pendingLocal.length > 0) {
      let current = cached
      for (const localNote of pendingLocal) {
        try {
          const saved = await request('/me/recipe-notes', {
            method: 'POST',
            body: JSON.stringify({
              recipeId,
              recipeTitle: localNote.recipeTitle || null,
              body: localNote.body,
            }),
          })
          const normalized = normalizeNote(saved.data || localNote)
          current = current.map((n) => (n.id === localNote.id ? normalized : n))
          persist(current)
          setSyncError('')
        } catch (error) {
          setSyncError(errorMessage(error))
          return
        }
      }
    }
    await refresh()
  }, [apiUrl, enabled, persist, recipeId, refresh, request, token, userId])

  useEffect(() => {
    const cached = readCache(userId, recipeId)
    notesRef.current = cached
    setNotes(cached)
    void refresh()
  }, [refresh, userId, recipeId])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    let lastFocusRefresh = 0
    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastFocusRefresh < 2000) return
      lastFocusRefresh = now
      void syncPendingNotes()
    }
    const handleOnline = () => { void syncPendingNotes() }
    window.addEventListener('online', handleOnline)
    window.addEventListener('focus', refreshIfVisible)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('focus', refreshIfVisible)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [syncPendingNotes])

  const addNote = useCallback(async (body, recipeTitle) => {
    const text = String(body || '').trim()
    if (!text) throw new Error('A note needs some text')
    const optimistic = normalizeNote({ recipeId, recipeTitle: recipeTitle || null, body: text })
    const previous = notesRef.current
    persist([optimistic, ...previous])
    if (!token || !apiUrl) return optimistic
    try {
      const saved = await request('/me/recipe-notes', {
        method: 'POST',
        body: JSON.stringify({ recipeId, recipeTitle: recipeTitle || null, body: text }),
      })
      const note = normalizeNote(saved.data || optimistic)
      persist([note, ...notesRef.current.filter((existing) => existing.id !== optimistic.id)])
      setSyncError('')
      return note
    } catch (error) {
      if (isOfflineError(error)) {
        setSyncError(`Working offline: ${errorMessage(error)}`)
        return optimistic
      }
      persist(previous)
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, recipeId, request, token])

  const updateNote = useCallback(async (id, body) => {
    const text = String(body || '').trim()
    if (!text) throw new Error('A note needs some text')
    const previous = notesRef.current
    const nextNote = normalizeNote({ ...previous.find((note) => note.id === id), body: text, id })
    persist(previous.map((note) => note.id === id ? nextNote : note))
    if (!token || !apiUrl || String(id).startsWith('local-')) return nextNote
    try {
      const saved = await request(`/me/recipe-notes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ body: text }),
      })
      const note = normalizeNote(saved.data || nextNote)
      persist(notesRef.current.map((existing) => existing.id === id ? note : existing))
      setSyncError('')
      return note
    } catch (error) {
      persist(previous)
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  const removeNote = useCallback(async (id) => {
    const previous = notesRef.current
    persist(previous.filter((note) => note.id !== id))
    if (!token || !apiUrl || String(id).startsWith('local-')) return
    try {
      await request(`/me/recipe-notes/${encodeURIComponent(id)}`, { method: 'DELETE' })
      setSyncError('')
    } catch (error) {
      persist(previous)
      setSyncError(errorMessage(error))
      throw error
    }
  }, [apiUrl, persist, request, token])

  return {
    notes: sortNotes(notes),
    loading,
    syncError,
    refresh,
    addNote,
    updateNote,
    removeNote,
    available: Boolean(enabled && recipeId && (apiUrl || !token)),
  }
}
