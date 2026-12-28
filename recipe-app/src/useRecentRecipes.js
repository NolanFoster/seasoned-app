import { useCallback, useEffect, useRef, useState } from 'react'

const STORAGE_KEY = 'seasoned_recent_recipes'
const MAX_ENTRIES = 10

export function recentRecipesStorageKey(userId) {
  const scope = userId ? String(userId).trim() : ''
  return scope ? `${STORAGE_KEY}::${scope}` : STORAGE_KEY
}

function readRecents(key) {
  if (typeof localStorage === 'undefined') return []
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function useRecentRecipes(userId = null) {
  const key = recentRecipesStorageKey(userId)
  const keyRef = useRef(key)
  keyRef.current = key

  const [state, setState] = useState(() => ({
    key,
    items: readRecents(key),
  }))

  useEffect(() => {
    setState((prev) => (prev.key === key ? prev : { key, items: readRecents(key) }))
  }, [key])

  const recents = state.key === key ? state.items : readRecents(key)

  const add = useCallback((recipe) => {
    if (!recipe || typeof recipe !== 'object') return
    const activeKey = keyRef.current
    setState((prev) => {
      const base = prev.key === activeKey ? prev.items : readRecents(activeKey)
      const filtered = base.filter((r) => r.id !== recipe.id)
      const next = [recipe, ...filtered].slice(0, MAX_ENTRIES)
      try {
        localStorage.setItem(activeKey, JSON.stringify(next))
      } catch {
        // Best effort
      }
      return { key: activeKey, items: next }
    })
  }, [])

  const clear = useCallback(() => {
    const activeKey = keyRef.current
    try {
      localStorage.removeItem(activeKey)
    } catch {
      // Best effort
    }
    setState({ key: activeKey, items: [] })
  }, [])

  const remove = useCallback((recipeId) => {
    const activeKey = keyRef.current
    setState((prev) => {
      const base = prev.key === activeKey ? prev.items : readRecents(activeKey)
      const next = base.filter((r) => r.id !== recipeId)
      try {
        localStorage.setItem(activeKey, JSON.stringify(next))
      } catch {
        // Best effort
      }
      return { key: activeKey, items: next }
    })
  }, [])

  return [recents, add, clear, remove]
}
