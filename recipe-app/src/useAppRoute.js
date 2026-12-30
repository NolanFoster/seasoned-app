import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Hash routes for the views a person would expect Back, refresh, and bookmarks
 * to respect. Hashes (rather than paths) keep the build's relative asset URLs
 * working and need no server rewrite.
 *
 *   #/recipe/:id        an open recipe
 *   #/recipe/:id/cook   that recipe in cooking mode
 *   #/planner           the meal planner drawer
 *   #/recipes           the full "My recipes" list
 */
export function parseRoute(hash) {
  const [view, id, mode] = String(hash || '').replace(/^#\/?/, '').split('/')
  if (view === 'recipe' && id) {
    try {
      return { view: 'recipe', id: decodeURIComponent(id), cook: mode === 'cook' }
    } catch {
      return { view: 'home' }
    }
  }
  if (view === 'planner' || view === 'recipes') return { view }
  return { view: 'home' }
}

export function buildHash(route) {
  if (route?.view === 'recipe' && route.id) {
    return `#/recipe/${encodeURIComponent(route.id)}${route.cook ? '/cook' : ''}`
  }
  if (route?.view === 'planner' || route?.view === 'recipes') return `#/${route.view}`
  return ''
}

function urlFor(hash) {
  return `${window.location.pathname}${window.location.search}${hash}`
}

/** Forget the current view, e.g. on sign-out, without adding a history entry. */
export function clearRoute() {
  window.history.replaceState(null, '', urlFor(''))
}

/**
 * Keeps the address bar and `route` (derived from app state) in step.
 *
 * State changes push an entry, except that returning to the view we came from
 * goes back instead, so closing a recipe does not leave it behind the Back
 * button. Browser navigation calls `onNavigate(route)`, which may be async and
 * returns false when that view cannot be opened.
 */
export function useAppRoute({ ready, route, onNavigate }) {
  const hash = buildHash(route)
  const hashRef = useRef(hash)
  hashRef.current = hash
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  const navigationRef = useRef(0) // id of the latest onNavigate call
  const navigatingRef = useRef(false)
  const goingBackRef = useRef(false)
  const [, setSettled] = useState(0)
  const settledRef = useRef(0)
  const settle = useCallback(() => setSettled(++settledRef.current), [])

  useEffect(() => {
    if (!ready) return undefined

    async function navigate() {
      const navigation = ++navigationRef.current
      navigatingRef.current = true
      let opened = false
      try {
        opened = await onNavigateRef.current(parseRoute(window.location.hash))
      } finally {
        if (navigation === navigationRef.current) {
          navigatingRef.current = false
          if (opened === false) window.history.replaceState(window.history.state, '', urlFor(hashRef.current))
          settle()
        }
      }
    }

    function handlePopState() {
      if (goingBackRef.current) {
        // Our own history.back(): the state already shows this view.
        goingBackRef.current = false
        settle()
        return
      }
      void navigate()
    }

    window.addEventListener('popstate', handlePopState)
    const requested = buildHash(parseRoute(window.location.hash))
    if (requested && requested !== hashRef.current) void navigate()
    return () => {
      window.removeEventListener('popstate', handlePopState)
      navigationRef.current += 1
      navigatingRef.current = false
      goingBackRef.current = false
    }
  }, [ready, settle])

  // Runs after every render: cheap, and it also covers changes made while a
  // navigation was still settling.
  useEffect(() => {
    if (!ready || navigatingRef.current || goingBackRef.current) return
    const current = buildHash(parseRoute(window.location.hash))
    if (current === hash) return
    if (window.history.state?.seasonedFrom === hash) {
      goingBackRef.current = true
      window.history.back()
    } else {
      window.history.pushState({ seasonedFrom: current }, '', urlFor(hash))
    }
  })
}
