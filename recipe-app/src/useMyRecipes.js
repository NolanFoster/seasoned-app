import { useCallback, useEffect, useRef, useState } from 'react'
import { normalizeCatalogRecipe } from './utils/catalogRecipe.js'

const API_URL = import.meta.env.VITE_API_URL
const PAGE_SIZE = 24
const EMPTY = { recipes: [], nextOffset: null, loading: false, error: '', available: true }

/**
 * The signed-in user's saved recipes, newest first. `available` turns false
 * when the save worker does not have the endpoint yet, so the app can ship
 * ahead of the worker without showing an error.
 */
export function useMyRecipes(token, userId, enabled = true, apiUrl = API_URL) {
  const active = Boolean(token && userId && enabled && apiUrl)
  const [state, setState] = useState({ ...EMPTY, loading: active })
  const requestRef = useRef(0)

  const load = useCallback(async (offset) => {
    const request = ++requestRef.current
    if (!active) {
      setState(EMPTY)
      return
    }
    setState((current) => ({ ...current, loading: true, error: '' }))
    try {
      const response = await fetch(`${apiUrl}/api/my-recipes?limit=${PAGE_SIZE}&offset=${offset}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (request !== requestRef.current) return
      if (response.status === 404) {
        setState({ ...EMPTY, available: false })
        return
      }
      const body = await response.json()
      if (request !== requestRef.current) return
      if (!response.ok || !Array.isArray(body.recipes)) throw new Error(body.error || `My recipes failed: ${response.status}`)
      const page = body.recipes.map((recipe) => normalizeCatalogRecipe(recipe.id, recipe))
      setState((current) => {
        const previous = offset === 0 ? [] : current.recipes
        const seen = new Set(previous.map((recipe) => recipe.id))
        return {
          ...EMPTY,
          recipes: [...previous, ...page.filter((recipe) => !seen.has(recipe.id))],
          nextOffset: typeof body.nextOffset === 'number' ? body.nextOffset : null,
        }
      })
    } catch (error) {
      if (request !== requestRef.current) return
      console.error('Loading saved recipes failed:', error)
      setState((current) => ({ ...current, loading: false, error: 'We couldn’t load your recipes.' }))
    }
  }, [active, apiUrl, token])

  const refresh = useCallback(() => load(0), [load])

  // Never carry one account's recipes over to the next.
  useEffect(() => {
    setState({ ...EMPTY, loading: active })
    void load(0)
    return () => { requestRef.current += 1 }
  }, [active, load, userId])

  return {
    recipes: state.recipes,
    loading: state.loading,
    error: state.error,
    available: active && state.available,
    hasMore: state.nextOffset !== null,
    refresh,
    loadMore: () => load(state.nextOffset ?? 0),
  }
}
