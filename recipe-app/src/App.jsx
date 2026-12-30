import React, { useState, useRef, useEffect, useCallback, useId } from 'react'
import RecipeCard, { parseDuration } from './RecipeCard.jsx'
import GeneratingCard from './GeneratingCard.jsx'
import AuthScreen from './AuthScreen.jsx'
import PWAInstallPrompt from './PWAInstallPrompt.jsx'
import MealPlanner from './MealPlanner.jsx'
import { useRecentRecipes } from './useRecentRecipes.js'
import { useAuth } from './useAuth.js'
import { useMealPlan } from './MealPlanContext.jsx'
import { syncFlagglyUser, useFlag } from './flaggly.js'
import CulinaryProfile from './CulinaryProfile.jsx'
import McpSetupModal from './McpSetupModal.jsx'
import GenerationComposer from './GenerationComposer.jsx'
import AutoFillMealPlan from './AutoFillMealPlan.jsx'
import BulkScheduleMeals from './BulkScheduleMeals.jsx'
import AdaptComposer from './AdaptComposer.jsx'
import ElevateComposer from './ElevateComposer.jsx'
import { useCulinaryProfile } from './useCulinaryProfile.js'
import { useCulinaryEvents } from './useCulinaryEvents.js'
import { usePantry } from './usePantry.js'
import PantryModal from './PantryModal.jsx'
import RecipeEditor from './RecipeEditor.jsx'
import RecipeNotesModal from './RecipeNotesModal.jsx'
import { useRecipeNotes } from './useRecipeNotes.js'
import { withAllergenSummary } from '../../shared/allergen-graph.js'
import { analyzeProcessSafety } from '../../shared/food-process-safety.js'
import { getExpiringPantryItems, isPantryItemExpired } from '../../shared/pantry-planning.js'
import { buildRecipeUncertainty, refreshUncertaintyNutrition } from '../../shared/uncertainty.js'
import { cacheRecipe, cacheRecipes, collectPlannedRecipes, getCachedRecipes, searchCachedRecipes } from './utils/offlineRecipeCache.js'
import { isTemporaryRecipeId, normalizeCatalogRecipe } from './utils/catalogRecipe.js'
import { describeRequestError, requestError } from './utils/requestError.js'
import { toLocalDateString } from './utils/localDate.js'
import { clearRoute, useAppRoute } from './useAppRoute.js'
import { useMyRecipes } from './useMyRecipes.js'
import HomeOverview from './HomeOverview.jsx'

const SEARCH_DB_URL = import.meta.env.VITE_SEARCH_DB_URL
const CLIPPER_API_URL = import.meta.env.VITE_CLIPPER_API_URL
const RECIPE_GENERATION_URL = import.meta.env.VITE_RECIPE_GENERATION_URL
const API_URL = import.meta.env.VITE_API_URL
const RECIPE_VIEW_URL = import.meta.env.VITE_RECIPE_VIEW_URL

// Fail fast in dev if backend URLs are not configured (e.g. missing .env.development)
if (import.meta.env.DEV && [SEARCH_DB_URL, CLIPPER_API_URL, RECIPE_GENERATION_URL, API_URL].some((u) => !u || u === 'undefined')) {
  console.error(
    'Recipe app: missing backend URLs. Copy recipe-app/.env.example to .env.development or .env.local and set VITE_API_URL, VITE_SEARCH_DB_URL, VITE_CLIPPER_API_URL, VITE_RECIPE_GENERATION_URL to your Cloudflare Worker URLs.'
  )
}

function isValidUrl(str) {
  try {
    const url = new URL(str)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function isYouTubeUrl(str) {
  try {
    const host = new URL(str).hostname.toLowerCase()
    return (
      host === 'youtube.com' ||
      host === 'www.youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtu.be'
    )
  } catch {
    return false
  }
}

// Debounce helper — cancels pending timer on unmount to prevent leaks
function useDebounce(fn, delay) {
  const timer = useRef(null)
  const fnRef = useRef(fn)

  useEffect(() => {
    fnRef.current = fn
  }, [fn])

  const cancel = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = null
  }, [])

  const schedule = useCallback((...args) => {
    cancel()
    timer.current = setTimeout(() => fnRef.current(...args), delay)
  }, [cancel, delay])

  useEffect(() => cancel, [cancel])
  return [schedule, cancel]
}

/** Opacity for the floating top-right buttons, which fade as the page scrolls. */
function useScrollFade() {
  const [opacity, setOpacity] = useState(1)
  useEffect(() => {
    function handleScroll() {
      setOpacity(Math.max(0, 1 - window.scrollY / 150))
    }
    window.addEventListener('scroll', handleScroll, { passive: true })
    return () => window.removeEventListener('scroll', handleScroll)
  }, [])
  return opacity
}

/** `hidden` while the planner is open: the button would cover "Clear plan". */
function PantryHomeButton({ label, hidden, onClick }) {
  const opacity = useScrollFade()
  return (
    <button
      type="button"
      className="pantry-home-entry"
      onClick={onClick}
      aria-haspopup="dialog"
      aria-label={label}
      title="My pantry"
      data-testid="home-pantry-entry"
      style={{
        opacity,
        pointerEvents: opacity === 0 ? 'none' : undefined,
        visibility: hidden ? 'hidden' : undefined,
      }}
    >
      <svg className="pantry-home-entry-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="4" y="3" width="16" height="18" rx="2" />
        <path d="M4 9h16M4 15h16" />
        <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />
      </svg>
    </button>
  )
}

function UserMenu({ user, onSignOut, onRegisterPasskey, onOpenProfile, onOpenPantry, onOpenMcp }) {
  const [open, setOpen] = useState(false)
  const opacity = useScrollFade()
  const [passkeyStatus, setPasskeyStatus] = useState('idle')
  const menuRef = useRef(null)
  const triggerRef = useRef(null)

  function closeMenu({ restoreFocus = false } = {}) {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }

  useEffect(() => {
    function handleClick(e) {
      if (menuRef.current && !menuRef.current.contains(e.target)) closeMenu()
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  useEffect(() => {
    if (!open) return
    const firstItem = menuRef.current?.querySelector('[role="menuitem"]')
    firstItem?.focus()
  }, [open])

  function handleMenuKeyDown(e) {
    const items = [...(menuRef.current?.querySelectorAll('[role="menuitem"]') || [])]
    if (e.key === 'Escape') {
      e.preventDefault()
      closeMenu({ restoreFocus: true })
      return
    }
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const currentIndex = items.indexOf(document.activeElement)
    const nextIndex = e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : e.key === 'ArrowDown'
          ? (currentIndex + 1) % items.length
          : (currentIndex <= 0 ? items.length - 1 : currentIndex - 1)
    items[nextIndex].focus()
  }

  const initial = user?.email ? user.email[0] : '?'
  const resolvedOpacity = open ? 1 : opacity
  const hidden = resolvedOpacity === 0

  return (
    <div
      className="user-menu"
      ref={menuRef}
      style={{ opacity: resolvedOpacity, pointerEvents: hidden ? 'none' : undefined }}
    >
      <button
        ref={triggerRef}
        className="user-avatar-btn"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
          }
        }}
        title={user?.email || 'Account'}
        aria-label="Account menu"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {initial}
      </button>
      {open && (
        <div className="user-menu-dropdown" role="menu" aria-label="Account options" onKeyDown={handleMenuKeyDown}>
          <div className="user-menu-info">
            <div className="user-menu-email">{user?.email}</div>
          </div>
          {onOpenProfile && (
            <button className="user-menu-item" role="menuitem" onClick={() => { closeMenu({ restoreFocus: true }); onOpenProfile() }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 3a9 9 0 100 18 9 9 0 000-18Z"/>
                <path d="M8 12h8M12 8v8"/>
              </svg>
              Kitchen profile
            </button>
          )}
          {onOpenPantry && (
            <button className="user-menu-item" role="menuitem" onClick={() => { closeMenu({ restoreFocus: true }); onOpenPantry() }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M4 6h16M4 12h16M4 18h16" />
                <path d="M7 4v4M17 10v4M10 16v4" />
              </svg>
              My pantry
            </button>
          )}
          {onOpenMcp && (
            <button className="user-menu-item" role="menuitem" onClick={() => { closeMenu({ restoreFocus: true }); onOpenMcp() }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
                <circle cx="12" cy="12" r="3" />
              </svg>
              Connect AI agent (MCP)
            </button>
          )}
          {onRegisterPasskey && (
            <button
              className="user-menu-item"
              role="menuitem"
              disabled={passkeyStatus === 'loading'}
              onClick={async () => {
                setPasskeyStatus('loading')
                try {
                  await onRegisterPasskey()
                  setPasskeyStatus('success')
                  setTimeout(() => setPasskeyStatus('idle'), 2500)
                } catch {
                  setPasskeyStatus('error')
                  setTimeout(() => setPasskeyStatus('idle'), 3000)
                }
              }}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="8" r="3"/>
                <path d="M6 21v-1a6 6 0 0112 0v1M18 15l2 2 4-4"/>
              </svg>
              {passkeyStatus === 'loading' ? 'Adding passkey…'
                : passkeyStatus === 'success' ? 'Passkey added!'
                  : passkeyStatus === 'error' ? 'Passkey failed — try again'
                    : 'Add a passkey'}
            </button>
          )}
          <button className="user-menu-item" role="menuitem" onClick={() => { closeMenu({ restoreFocus: true }); onSignOut() }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/>
            </svg>
            Sign out
          </button>
        </div>
      )}
    </div>
  )
}

export function buildGenerationRequest({
  dishName,
  elevate = false,
  profile = null,
  inferredPreferences = null,
  overrides = null,
  baseIngredients = null,
  pantryItems = [],
  pantryPlannerEnabled = false,
}) {
  const body = {
    recipeName: dishName,
    generateImage: true,
    elevate,
  }
  if (profile) body.culinaryProfile = profile
  if (inferredPreferences) body.inferredPreferences = inferredPreferences
  if (overrides) {
    Object.assign(body, overrides)
    if (!overrides.ingredients?.length) delete body.ingredients
  }
  if (elevate && baseIngredients) body.ingredients = baseIngredients
  if (overrides?.usePantry && pantryPlannerEnabled) {
    body.usePantry = true
    const safePantryItems = (Array.isArray(pantryItems) ? pantryItems : [])
      .filter((item) => !isPantryItemExpired(item))
    const expiring = overrides.prioritizeExpiring
      ? getExpiringPantryItems(safePantryItems, 7)
      : []
    const orderedPantry = expiring.length > 0
      ? [...expiring, ...safePantryItems.filter((item) => !expiring.includes(item))]
      : safePantryItems
    body.pantryIngredients = orderedPantry
      .filter((item) => item?.name)
      .slice(0, 50)
      .map((item) => ({
        name: item.name,
        quantity: item.quantity ?? null,
        unit: item.unit || null,
        expiresOn: item.expiresOn || item.expires_on || null,
      }))
    if (overrides.prioritizeExpiring && expiring.length > 0) body.prioritizeExpiring = true
  }
  return body
}

/**
 * The stored id to write a recipe change back to, or null when the open
 * recipe is not the one that was saved. A generated or clipped recipe keeps
 * its temporary id after saving, so savedFromId records which temporary id
 * the save came from; any other recipe (for example a meal plan entry opened
 * while an earlier recipe's save state is still set) gets null.
 */
export function storedIdFor(recipe, saveState, savedRecipeId, savedFromId = null) {
  if (saveState !== 'saved' || !savedRecipeId || !recipe?.id) return null
  if (recipe.id === savedRecipeId) return savedRecipeId
  return savedFromId && recipe.id === savedFromId ? savedRecipeId : null
}

/**
 * Catalog id archive can act on, or null when the open recipe is not stored
 * yet. A just-saved clip or generated recipe keeps its temporary display id,
 * so eligibility follows the persistent id from the save rather than clip-/ai-.
 * Catalog recipes opened from the meal plan still archive by their own id.
 */
export function storedIdForArchive(recipe, saveState, savedRecipeId, savedFromId = null) {
  const savedId = storedIdFor(recipe, saveState, savedRecipeId, savedFromId)
  if (savedId) return savedId
  if (!recipe?.id) return null
  return /^(clip|ai)-/.test(String(recipe.id)) ? null : String(recipe.id)
}

export function buildAdaptRequest({ baseRecipe, profile = null, overrides = null }) {
  const body = { baseRecipe }
  if (profile) body.culinaryProfile = profile
  if (overrides) body.constraints = overrides
  return body
}

export function buildElevateRequest({
  baseRecipe,
  elevationStyle = 'chef_polish',
  elevationFocus = '',
  profile = null,
  equipment = null,
  pantryItems = [],
}) {
  const body = {
    baseRecipe,
    elevationStyle: elevationStyle || 'chef_polish',
  }
  if (elevationFocus && elevationFocus.trim()) body.elevationFocus = elevationFocus.trim()
  if (profile) body.culinaryProfile = profile
  if (Array.isArray(equipment) && equipment.length > 0) body.equipment = equipment
  const safePantry = (Array.isArray(pantryItems) ? pantryItems : [])
    .filter((item) => item?.name && !isPantryItemExpired(item))
    .slice(0, 50)
    .map((item) => ({
      name: item.name,
      quantity: item.quantity ?? null,
      unit: item.unit || null,
    }))
  if (safePantry.length > 0) body.pantryIngredients = safePantry
  return body
}

function getRecipeSourceLabel(recipe) {
  if (recipe.source === 'elevated') return 'Elevated'
  if (recipe.source === 'ai_generated' || recipe.id?.startsWith('ai-')) return 'AI'
  if (recipe.source === 'adapted' || recipe.id?.startsWith('adapt-')) return 'Adapted'
  if (recipe.source === 'youtube' || isYouTubeUrl(recipe.source_url || '')) return 'YouTube'
  if (recipe.source === 'clipped') return 'Clipped'

  try {
    return new URL(recipe.source_url).hostname.replace(/^www\./, '')
  } catch {
    return 'Recipe'
  }
}

/**
 * Annotate a recipe the app did not generate — a search result or a clipped
 * page — with the safety summaries the generation worker adds server-side.
 *
 * Process hazards are analyzed rather than rewritten here: a clipped recipe is
 * someone else's published text, so the app labels it and gates cook mode
 * instead of editing their steps.
 */
export function annotateRecipeForProfile(recipe, profile, uncertaintyEnabled = false) {
  const processSafetySummary = recipe.processSafetySummary || analyzeProcessSafety(recipe)
  const withProcess = { ...recipe, processSafetySummary }
  const hardAllergens = profile?.hard_allergens || profile?.hardAllergens || []
  const withAllergens = Array.isArray(hardAllergens) && hardAllergens.length > 0
    ? withAllergenSummary({
      ...withProcess,
      appliedConstraints: {
        ...(recipe.appliedConstraints || {}),
        hardAllergens,
      },
    }, hardAllergens)
    : withProcess
  return uncertaintyEnabled
    ? {
      ...withAllergens,
      uncertaintySummary: buildRecipeUncertainty(withAllergens, {
        hardAllergens,
        allergenSummary: withAllergens.allergenSummary,
        processSafetySummary,
      }),
    }
    : withAllergens
}

export default function App() {
  const auth = useAuth()
  const { activeRecipe, setActiveRecipe, clearActiveRecipe, setSyncIdentity, loadedUserId, mealPlan, upNext, updateMealImage } = useMealPlan()
  const mealPlannerEnabled = useFlag('meal-planner')
  const culinaryProfileEnabled = useFlag('culinary-profile')
  const constraintGenerateEnabled = useFlag('constraint-generate')
  const recipeAdaptEnabled = useFlag('recipe-adapt')
  const uncertaintyGuardsEnabled = useFlag('uncertainty_guards_v1')
  const [profileOpen, setProfileOpen] = useState(false)
  const [pantryOpen, setPantryOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [generationComposerOpen, setGenerationComposerOpen] = useState(false)
  const [adaptComposerOpen, setAdaptComposerOpen] = useState(false)
  const [elevateComposerOpen, setElevateComposerOpen] = useState(false)
  const [preElevationRecipe, setPreElevationRecipe] = useState(null)
  const preferenceLearningEnabled = useFlag('preference-learning')
  const culinaryProfile = useCulinaryProfile(auth.token, culinaryProfileEnabled)
  const pantryEnabled = useFlag('pantry')
  const pantryPlannerEnabled = useFlag('pantry-planner')
  const pantryScanEnabled = useFlag('pantry-scan')
  const pantryLedgerEnabled = useFlag('pantry_ledger_v1')
  const mealPlanAutofillEnabled = useFlag('meal-plan-autofill')
  const mealPlanBulkScheduleEnabled = useFlag('meal-plan-bulk-schedule')
  const planMigrationEnabled = useFlag('plan_migration_v1')
  const pantryUserId = auth.user?.id || auth.user?.user_id || auth.user?.email || ''
  const activeUserId = auth.isAuthenticated ? pantryUserId : ''
  const culinaryEvents = useCulinaryEvents(
    auth.token,
    preferenceLearningEnabled,
    culinaryProfile.profile?.consent_flags?.learn_from_activity !== false,
    undefined,
    activeUserId
  )
  const pantry = usePantry(auth.token, pantryUserId, pantryEnabled)
  const usablePantryItems = pantry.items.filter((item) => !isPantryItemExpired(item))
  const expiringPantryItems = getExpiringPantryItems(usablePantryItems, 7)

  const pantryPlanningAvailable = Boolean(pantryEnabled && pantryPlannerEnabled && pantry.available)
  const pantryLedgerAvailable = Boolean(pantryPlanningAvailable && pantryLedgerEnabled && pantry.ledgerAvailable)
  const depletePantry = useCallback(async (operations, { recipeId, cookSessionId } = {}) => {
    let result = null
    if (pantryLedgerAvailable) {
      result = await pantry.confirmDebit({ recipeId, cookSessionId, operations, source: 'navigator' })
    } else {
      for (const operation of operations) {
        if (operation.action === 'remove') await pantry.removeItem(operation.pantryItemId)
        else await pantry.updateItem(operation.pantryItemId, { quantity: operation.remainingQuantity })
      }
    }
    if (activeRecipe?.generationTraceId && (!recipeId || recipeId === activeRecipe.id)) {
      cookedReportedTraceRef.current = activeRecipe.generationTraceId
      reportGenerationFeedback(activeRecipe, 'recipe_cooked', { recipeId: recipeId || activeRecipe.id })
    }
    return result
  }, [activeRecipe, pantry.confirmDebit, pantry.removeItem, pantry.updateItem, pantryLedgerAvailable])
  const recipeEditingEnabled = useFlag('recipe-editing')
  const recipeNotesEnabled = useFlag('recipe-notes')
  const myRecipes = useMyRecipes(auth.token, activeUserId, useFlag('my-recipes'))
  const [editorOpen, setEditorOpen] = useState(false)
  // { recipeId, name, status: 'archived' | 'restoring' | 'restored' | 'restore-failed' } | null
  const [archiveNotice, setArchiveNotice] = useState(null)

  // The notice is a snackbar: it clears itself unless the undo is still pending.
  useEffect(() => {
    if (!archiveNotice || archiveNotice.status === 'restoring') return undefined
    const timer = setTimeout(() => setArchiveNotice(null), archiveNotice.status === 'archived' ? 15000 : 6000)
    return () => clearTimeout(timer)
  }, [archiveNotice])
  const [notesOpen, setNotesOpen] = useState(false)
  const recipeNotes = useRecipeNotes(auth.token, pantryUserId, activeRecipe?.id || '', recipeNotesEnabled)

  // Both sheets hold a draft for the recipe they were opened on, so switching
  // recipes underneath them closes them rather than retargeting the draft.
  useEffect(() => {
    setEditorOpen(false)
    setNotesOpen(false)
    setElevateComposerOpen(false)
  }, [activeRecipe?.id])

  useEffect(() => {
    if (auth.loading) return
    void syncFlagglyUser(auth.user ?? null)
  }, [auth.loading, auth.user])

  // Hand the planner the signed-in account so the plan and grocery list are
  // stored server side rather than only in this browser. Signing out hands back
  // null, which returns the planner to its local guest copy.
  useEffect(() => {
    if (auth.loading) return
    setSyncIdentity?.(auth.token && pantryUserId ? { token: auth.token, userId: pantryUserId } : null)
  }, [auth.loading, auth.token, pantryUserId, setSyncIdentity])
  const [isDrawerOpen, setIsDrawerOpen] = useState(false)
  const [isCooking, setIsCooking] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [autofillOpen, setAutofillOpen] = useState(false)
  const [bulkScheduleOpen, setBulkScheduleOpen] = useState(false)
  const [input, setInput] = useState('')
  const [status, setStatus] = useState('idle') // idle | searching | opening | clipping | generating | elevating | adapting | error
  const [errorMsg, setErrorMsg] = useState('')
  const [retryAction, setRetryAction] = useState(null)
  const [searchResults, setSearchResults] = useState([])
  const [lastSearchQuery, setLastSearchQuery] = useState('')
  const [offlineSearchNotice, setOfflineSearchNotice] = useState(false)
  const [showDropdown, setShowDropdown] = useState(false)
  const [activeOptionKey, setActiveOptionKey] = useState(null)
  const [saveState, setSaveState] = useState('idle') // idle | saving | saved | error
  const [savedRecipeId, setSavedRecipeId] = useState(null) // persisted KV id for share URL
  // Id of the open recipe that produced savedRecipeId (a temporary ai-/clip- id
  // before saving), so a later change is only written back to that recipe.
  const savedFromIdRef = useRef(null)
  const cookedReportedTraceRef = useRef(null)
  const [generatingName, setGeneratingName] = useState('')
  const [clippingFromYouTube, setClippingFromYouTube] = useState(false)
  // { controller, input, saveState } for the generation in flight, so it can be
  // cancelled (or fail) without losing what was typed or the recipe's saved state.
  const generationRef = useRef(null)
  const openRequestRef = useRef(0)
  // Focus set by the app should not drop the suggestions over the home screen.
  const programmaticFocusRef = useRef(false)
  const inputRef = useRef(null)
  const dropdownRef = useRef(null)
  const listboxId = useId()
  const latestInputRef = useRef('')
  const searchRequestIdRef = useRef(0)
  const authGenerationRef = useRef(0)
  const prevAuthUserIdRef = useRef(auth.loading ? undefined : activeUserId)
  const [recentRecipes, addRecentRecipe, clearRecentRecipes, removeRecentRecipe] = useRecentRecipes(activeUserId)

  const isUrl = isValidUrl(input.trim())
  const hasText = input.trim().length >= 2 && !isUrl

  // Determine the action the primary button will take
  function getPrimaryAction() {
    if (isUrl) return 'clip'
    if (hasText) return 'search'
    return 'idle'
  }

  function searchOfflineRecipes(normalizedQuery) {
    const localPool = [...recentRecipes, ...collectPlannedRecipes(mealPlan, upNext)]
    const localMatches = searchCachedRecipes(normalizedQuery, localPool, activeUserId)
    setSearchResults(localMatches)
    setLastSearchQuery(normalizedQuery)
    setOfflineSearchNotice(true)
    setRetryAction(null)
    setStatus('idle')
    setShowDropdown(true)
  }

  // --- Search ---
  async function doSearch(query) {
    const normalizedQuery = query?.trim() || ''
    const requestId = ++searchRequestIdRef.current
    const requestUserId = activeUserId
    const sessionGen = authGenerationRef.current

    if (normalizedQuery.length < 2 || isValidUrl(normalizedQuery)) {
      setSearchResults([])
      setOfflineSearchNotice(false)
      setShowDropdown(false)
      setActiveOptionKey(null)
      return
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setActiveOptionKey(null)
      searchOfflineRecipes(normalizedQuery)
      return
    }
    setStatus('searching')
    setOfflineSearchNotice(false)
    setRetryAction({ mode: 'search', query: normalizedQuery })
    setShowDropdown(true)
    setActiveOptionKey(null)
    try {
      const res = await fetch(`${SEARCH_DB_URL}/api/search?q=${encodeURIComponent(normalizedQuery)}&type=recipe&limit=10`)
      if (!res.ok) throw await requestError('Search', res)
      const data = await res.json()

      // Fetch full recipe data for each result
      const results = await Promise.all(
        (data.results || []).map(async (node) => {
          try {
            const r = await fetch(`${API_URL}/api/recipes/${node.id}`)
            if (!r.ok) return null
            const full = await r.json()
            const searchRecipe = normalizeCatalogRecipe(node.id, full.data || full)
            return annotateRecipeForProfile(searchRecipe, culinaryProfile.profile, uncertaintyGuardsEnabled)
          } catch {
            return null
          }
        })
      )
      if (
        sessionGen !== authGenerationRef.current ||
        requestId !== searchRequestIdRef.current ||
        latestInputRef.current.trim() !== normalizedQuery
      ) return

      const validResults = results.filter(Boolean)
      cacheRecipes(validResults, requestUserId)
      setSearchResults(validResults)
      setLastSearchQuery(normalizedQuery)
      setRetryAction(null)
    } catch (e) {
      if (sessionGen !== authGenerationRef.current || requestId !== searchRequestIdRef.current) return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        searchOfflineRecipes(normalizedQuery)
        return
      }
      setSearchResults([])
      setOfflineSearchNotice(false)
      setShowDropdown(false)
      setActiveOptionKey(null)
      setRetryAction({ mode: 'search', query: normalizedQuery })
      showRequestError('search', e)
      return
    }
    if (requestId === searchRequestIdRef.current) setStatus('idle')
  }

  const [debouncedSearch, cancelDebouncedSearch] = useDebounce(doSearch, 300)

  const invalidateSearch = useCallback(() => {
    cancelDebouncedSearch()
    searchRequestIdRef.current += 1
    setStatus((current) => current === 'searching' ? 'idle' : current)
  }, [cancelDebouncedSearch])

  const resetSessionUiState = useCallback(() => {
    authGenerationRef.current += 1
    invalidateSearch()
    generationRef.current?.controller.abort()
    generationRef.current = null
    openRequestRef.current += 1
    latestInputRef.current = ''
    clearActiveRecipe()
    setIsCooking(false)
    setLibraryOpen(false)
    setPreElevationRecipe(null)
    setSavedRecipeId(null)
    savedFromIdRef.current = null
    setSaveState('idle')
    setInput('')
    setSearchResults([])
    setLastSearchQuery('')
    setOfflineSearchNotice(false)
    setShowDropdown(false)
    setActiveOptionKey(null)
    setStatus('idle')
    setErrorMsg('')
    setRetryAction(null)
    setGeneratingName('')
    setClippingFromYouTube(false)
    setProfileOpen(false)
    setPantryOpen(false)
    setMcpOpen(false)
    setEditorOpen(false)
    setNotesOpen(false)
    setArchiveNotice(null)
    setIsDrawerOpen(false)
    setAutofillOpen(false)
    setBulkScheduleOpen(false)
    setGenerationComposerOpen(false)
    setAdaptComposerOpen(false)
    setElevateComposerOpen(false)
  }, [clearActiveRecipe, invalidateSearch])

  const handleSignOut = useCallback(() => {
    resetSessionUiState()
    setSyncIdentity?.(null)
    clearRoute()
    auth.signOut()
  }, [auth.signOut, resetSessionUiState, setSyncIdentity])

  // Close dropdown on outside click
  useEffect(() => {
    function handleClick(e) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target) &&
          inputRef.current && !inputRef.current.contains(e.target)) {
        invalidateSearch()
        setShowDropdown(false)
        setActiveOptionKey(null)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [cancelDebouncedSearch])

  const busy = status === 'searching' || status === 'opening' || status === 'clipping' || status === 'generating' || status === 'elevating' || status === 'adapting'
  const inputBusy = status === 'clipping' || status === 'generating' || status === 'elevating' || status === 'adapting'

  // Restore focus after a blocking async action completes, but don't steal focus
  // from elements the user has intentionally focused.
  const focusInput = useCallback(() => {
    programmaticFocusRef.current = true
    inputRef.current?.focus()
    programmaticFocusRef.current = false
  }, [])
  const signedIn = !auth.loading && auth.isAuthenticated

  useEffect(() => {
    if (signedIn && !inputBusy && !activeRecipe) {
      const active = document.activeElement
      if (!active || active === document.body) focusInput()
    }
  }, [signedIn, inputBusy, activeRecipe, focusInput])

  // When a recipe is selected from the MealPlannerDrawer (via DayCard calling
  // setActiveRecipe), automatically close the drawer so the RecipeCard is visible.
  // Only fires on non-null values — clearing activeRecipe does not re-open the drawer.
  useEffect(() => {
    if (activeRecipe) {
      if (auth.isAuthenticated && prevAuthUserIdRef.current === activeUserId) {
        cacheRecipe(activeRecipe, activeUserId)
      }
      setIsDrawerOpen(false)
      setShowDropdown(false)
      setActiveOptionKey(null)
    }
  }, [activeRecipe])

  useEffect(() => {
    if (auth.loading) return
    if (prevAuthUserIdRef.current !== undefined && prevAuthUserIdRef.current !== activeUserId) {
      resetSessionUiState()
    }
    prevAuthUserIdRef.current = activeUserId
  }, [auth.loading, activeUserId, resetSessionUiState])

  // A restored recipe is checked against the allergen profile, so wait for the
  // profile to load (or fail) before opening what the URL asks for.
  const profileSettled = !culinaryProfileEnabled || !culinaryProfile.available
    || Boolean(culinaryProfile.profile || culinaryProfile.error)
  const planSettled = loadedUserId === (auth.token && pantryUserId ? String(pantryUserId) : null)
  useAppRoute({
    ready: signedIn && profileSettled && planSettled,
    route: isDrawerOpen
      ? { view: 'planner' }
      : activeRecipe?.id
        ? { view: 'recipe', id: String(activeRecipe.id), cook: isCooking }
        : { view: libraryOpen ? 'recipes' : 'home' },
    onNavigate: openRoute,
  })

  useEffect(() => {
    if (!mealPlannerEnabled) setIsDrawerOpen(false)
  }, [mealPlannerEnabled])

  const isSearchView = hasText
  const searchResultsMatchInput = isSearchView && lastSearchQuery === input.trim()
  const isBrowseView = input.trim().length === 0
  const dropdownVisible = showDropdown && (!activeRecipe || isSearchView)
  const isHome = !activeRecipe && !busy && !input.trim()
  const isEmptyState = isHome && !libraryOpen && status !== 'error' && !dropdownVisible
    && !myRecipes.loading && myRecipes.recipes.length === 0
  const visibleOptions = (searchResultsMatchInput
    ? searchResults.map((recipe, index) => ({
        key: `search-${recipe.id || index}-${index}`,
        kind: 'search',
        recipe,
      }))
    : isBrowseView
      ? [
        ...recentRecipes.map((recipe, index) => ({
          key: `recent-${recipe.id || index}-${index}`,
          kind: 'recent',
          recipe,
        })),
        ...searchResults.map((recipe, index) => ({
          key: `last-search-${recipe.id || index}-${index}`,
          kind: 'search',
          recipe,
        })),
      ]
      : []
  ).map((option, index) => ({ ...option, domId: `${listboxId}-option-${index}` }))

  const activeOption = visibleOptions.find((option) => option.key === activeOptionKey)
  const activeOptionDomId = activeOption?.domId

  useEffect(() => {
    if (!activeOptionDomId) return
    document.getElementById(activeOptionDomId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeOptionDomId])

  useEffect(() => () => {
    searchRequestIdRef.current += 1
  }, [])

  // --- Auth gates (after all hooks) ---

  if (auth.loading) {
    return (
      <div className="auth-screen">
        <div className="auth-card" style={{ textAlign: 'center' }}>
          <div className="auth-brand">
            <svg className="auth-brand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2z"/>
              <path d="M8 12c0-2.2 1.8-4 4-4s4 1.8 4 4-1.8 4-4 4"/>
              <path d="M12 8v1M12 15v1M8.5 9.5l.7.7M14.8 14.8l.7.7M8 12H7M17 12h-1M8.5 14.5l.7-.7M14.8 9.2l.7-.7"/>
            </svg>
            <span className="auth-brand-name">Seasoned</span>
          </div>
          <svg className="auth-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ color: 'var(--accent)', width: 28, height: 28 }}>
            <path d="M21 12a9 9 0 11-6.219-8.56"/>
          </svg>
        </div>
      </div>
    )
  }

  if (!auth.isAuthenticated) {
    return <AuthScreen onRequestOTP={auth.requestOTP} onVerifyOTP={auth.verifyOTP} onSignInWithPasskey={auth.signInWithPasskey} />
  }

  /** Open the view the URL names. Returns false when it cannot be opened. */
  async function openRoute(route) {
    const request = ++openRequestRef.current
    if (generationRef.current) cancelGeneration()
    setStatus((current) => (current === 'opening' ? 'idle' : current))
    setIsDrawerOpen(route.view === 'planner' && mealPlannerEnabled)
    if (route.view === 'planner') {
      setIsCooking(false)
      return mealPlannerEnabled
    }
    if (route.view !== 'recipe') {
      setLibraryOpen(route.view === 'recipes')
      if (activeRecipe) handleClose()
      return true
    }

    setIsCooking(route.cook)
    if (String(activeRecipe?.id) === route.id) return true

    const local = [
      ...recentRecipes,
      ...collectPlannedRecipes(mealPlan, upNext),
      ...myRecipes.recipes,
      ...getCachedRecipes(activeUserId),
    ].find((recipe) => String(recipe?.id) === route.id)
    if (local) {
      openKnownRecipe(annotateRecipeForProfile(local, culinaryProfile.profile, uncertaintyGuardsEnabled))
      return true
    }

    if (activeRecipe) handleClose()
    try {
      if (isTemporaryRecipeId(route.id)) throw new Error('This recipe was never saved')
      setStatus('opening')
      const response = await fetch(`${API_URL}/api/recipes/${encodeURIComponent(route.id)}`)
      if (!response.ok) throw await requestError('Open', response)
      const body = await response.json()
      if (request !== openRequestRef.current) return true
      openKnownRecipe(annotateRecipeForProfile(
        normalizeCatalogRecipe(route.id, body.data || body), culinaryProfile.profile, uncertaintyGuardsEnabled
      ))
      setIsCooking(route.cook)
      setStatus('idle')
      return true
    } catch (error) {
      if (request !== openRequestRef.current) return true
      setIsCooking(false)
      setRetryAction(null)
      showRequestError('open', error)
      return false
    }
  }

  function showRequestError(action, error) {
    console.error(`Recipe ${action} failed:`, error)
    setErrorMsg(describeRequestError(action, error))
    setStatus('error')
  }

  /** Track a generate/adapt/elevate call so it can be cancelled. */
  function startGeneration(typed = '') {
    generationRef.current?.controller.abort()
    const generation = { controller: new AbortController(), input: typed, saveState }
    generationRef.current = generation
    return generation
  }

  /** Put back what the generation replaced: the typed text and saved state. */
  function restoreAfterGeneration(generation) {
    generationRef.current = null
    latestInputRef.current = generation.input
    setInput(generation.input)
    setSaveState(generation.saveState)
    setGeneratingName('')
  }

  function cancelGeneration() {
    const generation = generationRef.current
    if (!generation) return
    generation.controller.abort()
    restoreAfterGeneration(generation)
    setRetryAction(null)
    setStatus('idle')
  }

  function handleInputChange(e) {
    const val = e.target.value
    latestInputRef.current = val
    setInput(val)
    setErrorMsg('')
    setRetryAction(null)
    setActiveOptionKey(null)
    searchRequestIdRef.current += 1
    if (!isValidUrl(val.trim()) && val.trim().length >= 2) {
      if (val.trim() !== lastSearchQuery) setShowDropdown(false)
      debouncedSearch(val.trim())
    } else {
      cancelDebouncedSearch()
      if (status === 'searching') setStatus('idle')
      // Don't re-open the dropdown if a generation/clip/elevate is in
      // flight — clearing the input during those flows would otherwise
      // cause the dropdown to pop back up over the recipe/generating card
      const inFlight = status === 'generating' || status === 'elevating' || status === 'clipping'
      setShowDropdown(!inFlight && val.trim().length === 0 && (recentRecipes.length > 0 || searchResults.length > 0))
    }
  }

  // --- Clip ---
  async function doClip(url) {
    const sessionGen = authGenerationRef.current
    setRetryAction({ mode: 'clip', url })
    invalidateSearch()
    latestInputRef.current = ''
    setStatus('clipping')
    setClippingFromYouTube(isYouTubeUrl(url))
    setShowDropdown(false)
    clearActiveRecipe()
    setSaveState('idle')
    try {
      const res = await fetch(`${CLIPPER_API_URL}/clip`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
        },
        body: JSON.stringify({ url }),
      })
      if (!res.ok) throw await requestError('Clip', res)
      const data = await res.json()
      if (sessionGen !== authGenerationRef.current) return
      const d = data.recipe || data
      const isYouTube = d.sourceType === 'youtube' || isYouTubeUrl(url)
      const clippedRecipe = annotateRecipeForProfile({
        id: `clip-${Date.now()}`,
        source: isYouTube ? 'youtube' : 'clipped',
        name: d.name || d.title || 'Clipped Recipe',
        description: d.description || '',
        image: d.image || d.imageUrl || d.image_url || '',
        prep_time: d.prepTime || d.prep_time || null,
        cook_time: d.cookTime || d.cook_time || null,
        recipe_yield: d.servings || d.recipeYield || d.recipe_yield || null,
        ingredients: d.ingredients || d.recipeIngredient || [],
        instructions: d.instructions || d.recipeInstructions || [],
        source_url: url,
        allergenSummary: d.allergenSummary || null,
      }, culinaryProfile.profile, uncertaintyGuardsEnabled)
      setActiveRecipe(clippedRecipe)
      addRecentRecipe(clippedRecipe)
      setInput('')
      setRetryAction(null)
    } catch (e) {
      if (sessionGen !== authGenerationRef.current) return
      showRequestError('clip', e)
      setClippingFromYouTube(false)
      return
    }
    setStatus('idle')
    setClippingFromYouTube(false)
  }

  // --- Generate ---
  async function doGenerate(query, { elevate = false, baseRecipe = null, overrides = null } = {}) {
    const sessionGen = authGenerationRef.current
    if (activeRecipe?.generationTraceId && saveState !== 'saved' && !elevate) {
      reportGenerationFeedback(activeRecipe, 'recipe_regenerated')
    }
    invalidateSearch()
    setRetryAction({ mode: 'generate', query, options: { elevate, baseRecipe, overrides } })
    latestInputRef.current = ''
    const dishName = elevate && baseRecipe ? baseRecipe.name : query
    const generation = startGeneration(elevate ? '' : query)
    setGeneratingName(dishName)
    setInput('')
    setStatus(elevate ? 'elevating' : 'generating')
    setShowDropdown(false)
    setSaveState('idle')
    try {
      const body = buildGenerationRequest({
        dishName,
        elevate,
        // Hard-allergen enforcement is safety-critical and must not depend on
        // the optional Tune/composer flag.
        profile: culinaryProfileEnabled ? culinaryProfile.profile : null,
        inferredPreferences: preferenceLearningEnabled && culinaryProfile.profile?.consent_flags?.learn_from_activity !== false
          ? culinaryEvents.inferredPreferences
          : null,
        overrides,
        baseIngredients: baseRecipe?.ingredients || null,
        pantryItems: pantry.items,
        pantryPlannerEnabled: pantryPlanningAvailable,
      })

      const res = await fetch(`${RECIPE_GENERATION_URL}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: generation.controller.signal,
      })
      if (!res.ok) throw await requestError('Generation', res)
      const data = await res.json()
      if (sessionGen !== authGenerationRef.current || generation.controller.signal.aborted) return
      if (!data.success || !data.recipe) throw new Error(data.error || 'Generation returned no recipe')

      const r = data.recipe
      if (r.imageGenerationError) console.warn('Recipe image generation failed:', r.imageGenerationError)
      const generatedRecipeData = {
        id: `ai-${Date.now()}`,
        source: elevate ? 'elevated' : 'ai_generated',
        name: r.name,
        description: r.description || '',
        image: r.image_url || '',
        imageGenerationError: r.imageGenerationError || null,
        prep_time: r.prepTime || null,
        cook_time: r.cookTime || null,
        total_time: r.totalTime || null,
        recipe_yield: r.servings || null,
        ingredients: r.ingredients || [],
        instructions: r.instructions || [],
        appliedConstraints: data.appliedConstraints || r.appliedConstraints || null,
        allergenSummary: r.allergenSummary || data.allergenSummary || null,
        allergenValidation: r.allergenValidation || data.allergenValidation || null,
        processSafetySummary: r.processSafetySummary || data.processSafetySummary || null,
        processSafetyValidation: r.processSafetyValidation || null,
        uncertaintySummary: r.uncertaintySummary || data.uncertaintySummary || null,
        qualityBar: r.qualityBar || null,
        provenance: r.provenance || null,
        nutrition: r.nutrition || null,
        // Opik trace behind this generation, sent back as positive feedback if
        // the user saves the recipe.
        generationTraceId: data.traceId || r.traceId || null,
      }
      const generatedRecipe = uncertaintyGuardsEnabled
        ? annotateRecipeForProfile(generatedRecipeData, culinaryProfile.profile, true)
        : generatedRecipeData
      setActiveRecipe(generatedRecipe)
      addRecentRecipe(generatedRecipe)
      void culinaryEvents.recordEvent('generate_accepted', generatedRecipe)
      setRetryAction(null)
      setGeneratingName('')
    } catch (e) {
      if (sessionGen !== authGenerationRef.current || generation.controller.signal.aborted) return
      void culinaryEvents.recordEvent('generate_discarded', { name: dishName })
      restoreAfterGeneration(generation)
      showRequestError('generate', e)
      return
    }
    generationRef.current = null
    setStatus('idle')
  }

  async function doAdapt(baseRecipe, overrides = null) {
    const sessionGen = authGenerationRef.current
    invalidateSearch()
    setRetryAction({ mode: 'adapt', recipe: baseRecipe, overrides })
    const generation = startGeneration()
    latestInputRef.current = ''
    setGeneratingName(baseRecipe.name)
    setInput('')
    setStatus('adapting')
    setShowDropdown(false)
    setSaveState('idle')
    try {
      const body = buildAdaptRequest({
        baseRecipe,
        profile: culinaryProfileEnabled ? culinaryProfile.profile : null,
        overrides,
      })
      const res = await fetch(`${RECIPE_GENERATION_URL}/adapt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: generation.controller.signal,
      })
      if (!res.ok) throw await requestError('Adaptation', res)
      const data = await res.json()
      if (sessionGen !== authGenerationRef.current || generation.controller.signal.aborted) return
      if (!data.success || !data.recipe) throw new Error(data.error || 'Adaptation returned no recipe')

      const r = data.recipe
      const adaptedRecipeData = {
        id: `adapt-${Date.now()}`,
        source: 'adapted',
        name: r.name || baseRecipe.name,
        description: r.description || baseRecipe.description || '',
        image: r.image_url || r.image || baseRecipe.image || '',
        prep_time: r.prepTime || r.prep_time || baseRecipe.prep_time || null,
        cook_time: r.cookTime || r.cook_time || baseRecipe.cook_time || null,
        total_time: r.totalTime || r.total_time || baseRecipe.total_time || null,
        recipe_yield: r.servings || r.recipe_yield || baseRecipe.recipe_yield || null,
        ingredients: r.ingredients || baseRecipe.ingredients || [],
        instructions: r.instructions || baseRecipe.instructions || [],
        source_url: r.source_url || baseRecipe.source_url || '',
        dietary: r.dietary || baseRecipe.dietary || [],
        appliedConstraints: data.appliedConstraints || r.appliedConstraints || null,
        allergenSummary: r.allergenSummary || null,
        processSafetySummary: r.processSafetySummary || data.processSafetySummary || null,
        processSafetyValidation: r.processSafetyValidation || null,
        uncertaintySummary: r.uncertaintySummary || data.uncertaintySummary || null,
        qualityBar: r.qualityBar || null,
        provenance: r.provenance || null,
        nutrition: r.nutrition || null,
        adapted_from: r.adapted_from || baseRecipe.id || baseRecipe.source_url || null,
        adaptation_constraints: r.adaptation_constraints || data.appliedConstraints || null,
        substitutions: r.substitutions || [],
        adaptationNotes: r.adaptationNotes || [],
      }
      const adaptedRecipe = uncertaintyGuardsEnabled
        ? annotateRecipeForProfile(adaptedRecipeData, culinaryProfile.profile, true)
        : adaptedRecipeData
      setActiveRecipe(adaptedRecipe)
      addRecentRecipe(adaptedRecipe)
      void culinaryEvents.recordEvent('recipe_adapted', adaptedRecipe)
      setRetryAction(null)
      setGeneratingName('')
    } catch (e) {
      if (sessionGen !== authGenerationRef.current || generation.controller.signal.aborted) return
      restoreAfterGeneration(generation)
      showRequestError('adapt', e)
      return
    }
    generationRef.current = null
    setStatus('idle')
  }

  function handleAdapt(overrides) {
    setAdaptComposerOpen(false)
    if (activeRecipe) doAdapt(activeRecipe, overrides)
  }

  async function doElevate(baseRecipe, options = {}) {
    const sessionGen = authGenerationRef.current
    invalidateSearch()
    setRetryAction({ mode: 'elevate', recipe: baseRecipe, options })
    const generation = startGeneration()
    latestInputRef.current = ''
    setGeneratingName(baseRecipe.name)
    setInput('')
    setStatus('elevating')
    setShowDropdown(false)
    setSaveState('idle')
    try {
      const body = buildElevateRequest({
        baseRecipe,
        elevationStyle: options.elevationStyle || 'chef_polish',
        elevationFocus: options.elevationFocus || '',
        profile: culinaryProfileEnabled ? culinaryProfile.profile : null,
        equipment: options.equipment || null,
        pantryItems: pantryPlanningAvailable ? pantry.items : [],
      })
      const res = await fetch(`${RECIPE_GENERATION_URL}/elevate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: generation.controller.signal,
      })
      if (!res.ok) throw await requestError('Elevation', res)
      const data = await res.json()
      if (sessionGen !== authGenerationRef.current || generation.controller.signal.aborted) return
      if (!data.success || !data.recipe) throw new Error(data.error || 'Elevation returned no recipe')

      const r = data.recipe
      const elevatedRecipeData = {
        id: `elevate-${Date.now()}`,
        source: 'elevated',
        name: r.name || baseRecipe.name,
        description: r.description || baseRecipe.description || '',
        image: r.image_url || r.image || baseRecipe.image || '',
        prep_time: r.prepTime || r.prep_time || baseRecipe.prep_time || null,
        cook_time: r.cookTime || r.cook_time || baseRecipe.cook_time || null,
        recipe_yield: r.servings || r.recipe_yield || baseRecipe.recipe_yield || null,
        ingredients: r.ingredients || baseRecipe.ingredients || [],
        instructions: r.instructions || baseRecipe.instructions || [],
        source_url: r.source_url || baseRecipe.source_url || '',
        dietary: r.dietary || baseRecipe.dietary || [],
        tips: r.tips || baseRecipe.tips || [],
        appliedConstraints: data.appliedConstraints || r.appliedConstraints || null,
        allergenSummary: r.allergenSummary || null,
        processSafetySummary: r.processSafetySummary || data.processSafetySummary || null,
        processSafetyValidation: r.processSafetyValidation || null,
        uncertaintySummary: r.uncertaintySummary || data.uncertaintySummary || null,
        qualityBar: r.qualityBar || null,
        provenance: r.provenance || null,
        nutrition: r.nutrition || null,
        elevationStyle: r.elevationStyle || options.elevationStyle || 'chef_polish',
        elevationSummary: r.elevationSummary || '',
        elevationChanges: Array.isArray(r.elevationChanges) ? r.elevationChanges : [],
        elevationMetadata: data.elevationMetadata || r.elevationMetadata || null,
        generationTraceId: data.traceId || r.traceId || null,
      }
      const elevatedRecipe = uncertaintyGuardsEnabled
        ? annotateRecipeForProfile(elevatedRecipeData, culinaryProfile.profile, true)
        : elevatedRecipeData
      setPreElevationRecipe(baseRecipe)
      setActiveRecipe(elevatedRecipe)
      addRecentRecipe(elevatedRecipe)
      void culinaryEvents.recordEvent('generate_accepted', elevatedRecipe)
      setRetryAction(null)
      setGeneratingName('')
    } catch (e) {
      if (sessionGen !== authGenerationRef.current || generation.controller.signal.aborted) return
      restoreAfterGeneration(generation)
      showRequestError('elevate', e)
      return
    }
    generationRef.current = null
    setStatus('idle')
  }

  function handleElevate(options) {
    setElevateComposerOpen(false)
    if (activeRecipe) doElevate(activeRecipe, options)
  }

  function handleRevertElevation() {
    if (!preElevationRecipe) return
    setActiveRecipe(preElevationRecipe)
    setPreElevationRecipe(null)
    setSaveState('idle')
  }

  function handleTunedGenerate(overrides) {
    setGenerationComposerOpen(false)
    doGenerate(input.trim(), { overrides })
  }

  // --- Primary action on Enter / button click ---
  function handleSubmit() {
    const action = getPrimaryAction()
    if (action === 'clip') doClip(input.trim())
    else if (action === 'search') {
      cancelDebouncedSearch()
      doSearch(input.trim())
    }
  }

  function selectOption(option) {
    if (option.kind === 'recent') handleRecentSelect(option.recipe)
    else handleResultSelect(option.recipe)
  }

  function handleKeyDown(e) {
    if (e.nativeEvent?.isComposing) return

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (status === 'searching' || visibleOptions.length === 0) return
      e.preventDefault()
      setShowDropdown(true)
      setActiveOptionKey((currentKey) => {
        const currentIndex = visibleOptions.findIndex((option) => option.key === currentKey)
        if (e.key === 'ArrowDown') {
          return visibleOptions[(currentIndex + 1) % visibleOptions.length].key
        }
        const previousIndex = currentIndex <= 0 ? visibleOptions.length - 1 : currentIndex - 1
        return visibleOptions[previousIndex].key
      })
      return
    }

    if (e.key === 'Enter') {
      if (dropdownVisible && activeOption) {
        e.preventDefault()
        selectOption(activeOption)
      } else {
        handleSubmit()
      }
      return
    }

    if (e.key === 'Escape') {
      e.preventDefault()
      setShowDropdown(false)
      setActiveOptionKey(null)
      setSearchResults([])
      setLastSearchQuery('')
    }
  }

  function handleResultSelect(result) {
    invalidateSearch()
    latestInputRef.current = ''
    setActiveRecipe(result)
    addRecentRecipe(result)
    setSaveState('saved')
    setSavedRecipeId(result.id)
    savedFromIdRef.current = null
    setShowDropdown(false)
    setActiveOptionKey(null)
    setInput('')
  }

  function handleRecentSelect(r) {
    setIsCooking(false)
    openKnownRecipe(r)
  }

  /** Open a recipe this browser already has, from any list or the URL. */
  function openKnownRecipe(r) {
    invalidateSearch()
    latestInputRef.current = ''
    setErrorMsg('')
    setStatus('idle')
    setActiveRecipe(r)
    setShowDropdown(false)
    setActiveOptionKey(null)
    setInput('')
    // Only mark as saved for real DB recipes, not ones still on a temporary id
    if (r.id && !isTemporaryRecipeId(r.id)) {
      setSaveState('saved')
      setSavedRecipeId(r.id)
      savedFromIdRef.current = null
    } else {
      setSaveState('idle')
    }
  }

  function handleInputFocus() {
    if (programmaticFocusRef.current) return
    setActiveOptionKey(null)
    if (!input.trim() && (recentRecipes.length > 0 || searchResults.length > 0)) setShowDropdown(true)
  }

  function handleClearRecentRecipes() {
    clearRecentRecipes()
    setActiveOptionKey(null)
    if (searchResults.length === 0) setShowDropdown(false)
    focusInput()
  }

  function renderOption(option) {
    const isActive = option.key === activeOptionKey
    const r = option.recipe
    return (
      <button
        key={option.key}
        id={option.domId}
        type="button"
        role="option"
        aria-selected={isActive}
        tabIndex={-1}
        className="dropdown-item"
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => setActiveOptionKey(option.key)}
        onClick={() => selectOption(option)}
      >
        {r.image ? (
          <img className="dropdown-thumbnail" src={r.image} alt="" loading="lazy" />
        ) : (
          <span className="dropdown-thumbnail dropdown-thumbnail--placeholder" aria-hidden="true" />
        )}
        <span className="dropdown-item-content">
          <span className="dropdown-name">{r.name}</span>
          <span className="dropdown-meta">
            <span className="dropdown-pill dropdown-source-pill">{getRecipeSourceLabel(r)}</span>
            {r.prep_time && <span className="dropdown-pill">Prep: {parseDuration(r.prep_time)}</span>}
            {r.cook_time && <span className="dropdown-pill">Cook: {parseDuration(r.cook_time)}</span>}
            {r.recipe_yield && <span className="dropdown-pill">Serves: {r.recipe_yield}</span>}
          </span>
        </span>
      </button>
    )
  }

  function applySuggestion(suggestion) {
    latestInputRef.current = suggestion
    setInput(suggestion)
    setErrorMsg('')
    setRetryAction(null)
    setActiveOptionKey(null)
    setShowDropdown(false)
    focusInput()
  }

  // --- Save & Generation Feedback ---
  // Behavioral outcomes (saved, discarded, regenerated, edited, cooked) are
  // logged back onto the Opik generation trace as feedback scores. Fire and
  // forget: observability must never affect the action the user asked for.
  function reportGenerationFeedback(recipe, event, { recipeId = null } = {}) {
    const traceId = recipe?.generationTraceId
    if (!traceId || !RECIPE_GENERATION_URL) return
    if (recipe.source !== 'ai_generated' && recipe.source !== 'elevated') return
    fetch(`${RECIPE_GENERATION_URL}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        traceId,
        event,
        ...(recipeId ? { recipeId } : {}),
      }),
    }).catch(() => {})
  }

  async function doSave(r) {
    const sessionGen = authGenerationRef.current
    setSaveState('saving')
    const recipeUrl = r.source === 'adapted'
      ? `https://seasoned.app/adapted/${r.id}`
      : r.source_url || `https://seasoned.app/ai/${r.id}`
    try {
      const res = await fetch(`${API_URL}/recipe/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
        },
        body: JSON.stringify({
          recipe: {
            url: recipeUrl,
            title: r.name,
            description: r.description || '',
            imageUrl: r.image || '',
            prepTime: r.prep_time || null,
            cookTime: r.cook_time || null,
            totalTime: r.total_time || null,
            servings: r.recipe_yield || null,
            ingredients: r.ingredients || [],
            instructions: r.instructions || [],
            source: r.source || null,
            adapted_from: r.adapted_from || null,
            adaptation_constraints: r.adaptation_constraints || null,
            substitutions: r.substitutions || [],
            adaptationNotes: r.adaptationNotes || [],
            uncertaintySummary: r.uncertaintySummary || null,
            qualityBar: r.qualityBar || null,
            provenance: r.provenance || null,
            nutrition: r.nutrition || null,
          },
          options: { overwrite: false },
        }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        if (sessionGen !== authGenerationRef.current) return
        // 409 = already exists — treat as saved
        if (res.status === 409) {
          if (body.id) {
            setSavedRecipeId(body.id)
            savedFromIdRef.current = r.id || null
          }
          if (body.data) {
            setActiveRecipe({
              ...activeRecipe,
              ...body.data,
              image: body.data.imageUrl || body.data.image || activeRecipe.image
            })
          }
          setSaveState('saved')
          void myRecipes.refresh()
          return
        }
        throw new Error(body.error || `Save failed: ${res.status}`)
      }
      const data = await res.json().catch(() => ({}))
      if (sessionGen !== authGenerationRef.current) return
      if (data.id) {
        setSavedRecipeId(data.id)
        savedFromIdRef.current = r.id || null
      }
      if (data.data) {
        setActiveRecipe({
          ...activeRecipe,
          ...data.data,
          image: data.data.imageUrl || data.data.image || activeRecipe.image,
          generationTraceId: activeRecipe?.generationTraceId || r.generationTraceId || null,
        })
      } else if (data.recipe) {
        // The save worker answers with the stored record, which now carries
        // the nutrition it calculated. The uncertainty summary was built
        // before that existed, so re-assess its nutrition dimension; left
        // stale, it keeps reporting "not calculated" for good.
        const stored = data.recipe
        const nutrition = stored.nutrition || r.nutrition || null
        const nutritionProvenance = stored.nutritionProvenance || r.nutritionProvenance || null
        if (nutrition) {
          const withNutrition = { ...r, nutrition, nutritionProvenance }
          const refreshed = {
            ...withNutrition,
            uncertaintySummary: refreshUncertaintyNutrition(r.uncertaintySummary, withNutrition),
          }
          setActiveRecipe(refreshed)
          addRecentRecipe(refreshed)
        }
      }
      setSaveState('saved')
      void myRecipes.refresh()
      void culinaryEvents.recordEvent('recipe_saved', r)
      reportGenerationFeedback(r, 'recipe_saved', { recipeId: data.id || null })
    } catch (e) {
      if (sessionGen !== authGenerationRef.current) return
      setSaveState('error')
    }
  }

  // --- Edit ---
  // The stored record uses the save worker's camelCase schema while the card
  // works in the display shape, so the patch is translated on the way out and
  // applied to the open card on the way back.
  async function doUpdate(patch) {
    const sessionGen = authGenerationRef.current
    if (!activeRecipe?.id) throw new Error('Save this recipe before editing it')
    const res = await fetch(`${API_URL}/recipe/update`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
      },
      body: JSON.stringify({
        recipeId: activeRecipe.id,
        updates: {
          title: patch.name,
          description: patch.description,
          imageUrl: patch.image,
          prepTime: patch.prep_time,
          cookTime: patch.cook_time,
          servings: patch.recipe_yield,
          ingredients: patch.ingredients,
          instructions: patch.instructions,
        },
      }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `Could not save your changes: ${res.status}`)
    }
    if (sessionGen !== authGenerationRef.current) return
    reportGenerationFeedback(activeRecipe, 'recipe_edited', { recipeId: activeRecipe.id })
    setActiveRecipe(annotateRecipeForProfile({ ...activeRecipe, ...patch }, culinaryProfile.profile))
    setEditorOpen(false)
    void myRecipes.refresh()
  }

  // --- Archive ---
  // Archiving hides a saved recipe from search and lists without deleting it,
  // so it can be undone: meals already on the plan keep their copy, and the
  // notice shown afterwards offers to restore it.
  async function doArchive() {
    const sessionGen = authGenerationRef.current
    const target = activeRecipe
    // Like editing, this works on any recipe that has a catalog id, including
    // ones opened from the meal plan; temporary clip-/ai- ids are not stored yet.
    const storedId = storedIdForArchive(target, saveState, savedRecipeId, savedFromIdRef.current)
    if (!storedId) throw new Error('Save this recipe before archiving it')
    const res = await fetch(`${API_URL}/recipe/archive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
      },
      body: JSON.stringify({ recipeId: storedId }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      if (res.status === 403) throw new Error('Only the person who saved this recipe can archive it.')
      throw new Error(body.error || `Could not archive this recipe: ${res.status}`)
    }
    if (sessionGen !== authGenerationRef.current) return
    removeRecentRecipe(target.id)
    if (storedId !== target.id) removeRecentRecipe(storedId)
    // Cached Last Search results would otherwise put the archived recipe back
    // in the dropdown, and selecting it would add it to Recently Viewed again.
    setSearchResults((current) => current.filter((recipe) => {
      const id = recipe?.id
      return id !== storedId && id !== target?.id
    }))
    handleClose()
    void myRecipes.refresh()
    setArchiveNotice({ recipeId: storedId, name: target.name || 'Recipe', status: 'archived' })
  }

  async function undoArchive() {
    const notice = archiveNotice
    if (!notice || !['archived', 'restore-failed'].includes(notice.status)) return
    setArchiveNotice({ ...notice, status: 'restoring' })
    try {
      const res = await fetch(`${API_URL}/recipe/restore`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
        },
        body: JSON.stringify({ recipeId: notice.recipeId }),
      })
      setArchiveNotice({ ...notice, status: res.ok ? 'restored' : 'restore-failed' })
      if (res.ok) void myRecipes.refresh()
    } catch {
      setArchiveNotice({ ...notice, status: 'restore-failed' })
    }
  }

  // --- New image ---
  // Asks the generation worker for a fresh picture of the open recipe. A
  // stored recipe also gets the picture written back, so it sticks after a
  // reload; the save worker copies it to permanent storage and answers with
  // that permanent address.
  async function handleRegenerateImage() {
    const sessionGen = authGenerationRef.current
    const target = activeRecipe
    if (!target?.name) throw new Error('No recipe is open')
    const res = await fetch(`${RECIPE_GENERATION_URL}/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipe: {
          name: target.name,
          description: target.description || '',
          ingredients: target.ingredients || [],
          ...(target.cuisine ? { cuisine: target.cuisine } : {}),
        },
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.success || !data.imageUrl) {
      throw new Error(data.error || `Image generation failed: ${res.status}`)
    }
    if (sessionGen !== authGenerationRef.current) return

    let image = data.imageUrl
    const storedId = storedIdFor(target, saveState, savedRecipeId, savedFromIdRef.current)
    if (storedId) {
      try {
        const update = await fetch(`${API_URL}/recipe/update`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
          },
          body: JSON.stringify({ recipeId: storedId, updates: { imageUrl: image } }),
        })
        if (update.ok) {
          const body = await update.json().catch(() => ({}))
          image = body?.recipe?.imageUrl || image
        }
      } catch {
        // The new picture still shows; it just is not stored with the recipe.
      }
      if (sessionGen !== authGenerationRef.current) return
    }

    setActiveRecipe((current) => (current && current.id === target.id ? { ...current, image } : current))
    // Refresh the Recently Viewed thumbnail, without adding planner entries
    // (which carry their own per-entry ids) to that list.
    if (recentRecipes.some((r) => r?.id === target.id)) addRecentRecipe({ ...target, image })
    updateMealImage?.(target.id, image)
  }

  function handleClose() {
    if (activeRecipe?.generationTraceId && saveState !== 'saved') {
      reportGenerationFeedback(activeRecipe, 'recipe_discarded')
    }
    setEditorOpen(false)
    setNotesOpen(false)
    setIsCooking(false)
    // Dialogs return focus to the search box, which can arm this unseen.
    setShowDropdown(false)
    clearActiveRecipe()
    setGeneratingName('')
    setErrorMsg('')
    setRetryAction(null)
    setStatus('idle')
    setSaveState('idle')
    setSavedRecipeId(null)
    savedFromIdRef.current = null
  }

  const shareUrl = savedRecipeId && RECIPE_VIEW_URL
    ? `${RECIPE_VIEW_URL}/recipe/${savedRecipeId}`
    : null

  return (
    <div className="app">
      <PWAInstallPrompt />
      {mealPlannerEnabled && (
        <MealPlanner
          key={`meal-planner-${activeUserId || 'guest'}`}
          isOpen={isDrawerOpen}
          onToggle={() => setIsDrawerOpen((prev) => !prev)}
          onClose={() => setIsDrawerOpen(false)}
          pantryItems={pantryPlanningAvailable ? pantry.items : []}
          pantryPlannerEnabled={pantryPlanningAvailable}
          onOpenPantry={pantryPlanningAvailable ? () => { setIsDrawerOpen(false); setPantryOpen(true) } : undefined}
          autofillEnabled={mealPlanAutofillEnabled}
          onOpenAutofill={() => setAutofillOpen(true)}
          bulkScheduleEnabled={mealPlanBulkScheduleEnabled}
          onOpenBulkSchedule={() => setBulkScheduleOpen(true)}
          recentRecipes={recentRecipes}
          planMigrationEnabled={planMigrationEnabled}
          hardAllergens={culinaryProfileEnabled ? culinaryProfile.profile?.hard_allergens || [] : []}
        />
      )}
      {mealPlanBulkScheduleEnabled && (
        <BulkScheduleMeals
          open={bulkScheduleOpen}
          onClose={() => setBulkScheduleOpen(false)}
        />
      )}
      {mealPlanAutofillEnabled && (
        <AutoFillMealPlan
          open={autofillOpen}
          onClose={() => setAutofillOpen(false)}
          profile={culinaryProfileEnabled ? culinaryProfile.profile : null}
          usePantry={pantryPlanningAvailable}
          pantryIngredients={pantryPlanningAvailable ? usablePantryItems : []}
          prioritizeExpiring={false}
        />
      )}
      <UserMenu
        key={`user-menu-${activeUserId || 'guest'}`}
        user={auth.user}
        onSignOut={handleSignOut}
        onRegisterPasskey={auth.registerPasskey}
        onOpenProfile={culinaryProfileEnabled && culinaryProfile.available ? () => setProfileOpen(true) : undefined}
        onOpenPantry={pantryEnabled && pantry.available ? () => setPantryOpen(true) : undefined}
        onOpenMcp={auth.token ? () => setMcpOpen(true) : undefined}
      />
      {pantryEnabled && pantry.available && (
        <PantryHomeButton
          label={pantryPlanningAvailable
            ? `My pantry, ${usablePantryItems.length} item${usablePantryItems.length === 1 ? '' : 's'}`
            : 'My pantry'}
          hidden={isDrawerOpen}
          onClick={() => setPantryOpen(true)}
        />
      )}

      <div className="omnibox-wrapper">
        <div className="brand">
          <div className="brand-header">
            <svg className="brand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2z"/>
              <path d="M8 12c0-2.2 1.8-4 4-4s4 1.8 4 4-1.8 4-4 4"/>
              <path d="M12 8v1M12 15v1M8.5 9.5l.7.7M14.8 14.8l.7.7M8 12H7M17 12h-1M8.5 14.5l.7-.7M14.8 9.2l.7-.7"/>
            </svg>
            <span className="brand-name">Seasoned</span>
          </div>
          <span className="brand-tagline">Clip, Organize, Season Every Recipe to Your Taste</span>
        </div>

        {culinaryProfileEnabled && culinaryProfile.available && culinaryProfile.profile && (
          <button type="button" className="culinary-profile-summary" onClick={() => setProfileOpen(true)}>
            <span className="culinary-profile-summary-label">Kitchen profile</span>
            {culinaryProfile.profile.diet_tags.slice(0, 3).map((tag) => (
              <span key={tag} className="culinary-profile-chip">{tag.replace(/_/g, ' ')}</span>
            ))}
            {culinaryProfile.profile.hard_allergens.length > 0 && (
              <span className="culinary-profile-chip culinary-profile-chip--safety">{culinaryProfile.profile.hard_allergens.length} allergen{culinaryProfile.profile.hard_allergens.length === 1 ? '' : 's'} saved</span>
            )}
            <span className="culinary-profile-summary-edit">Edit</span>
          </button>
        )}

        <div className="omnibox">
          <div className={`omnibox-inner ${busy ? 'busy' : ''} ${status === 'error' ? 'has-error' : ''}`}>
            <label className="sr-only" htmlFor="recipe-omnibox-input">
              Search, clip, or generate a recipe
            </label>
            <span id="omnibox-instructions" className="sr-only">
              Type to search saved recipes, paste a link to clip, or describe a dish to generate one. Use the up and down arrow keys to review suggestions, then press Enter to open one.
            </span>
            <input
              id="recipe-omnibox-input"
              ref={inputRef}
              className="omnibox-input"
              type="text"
              role="combobox"
              placeholder="Search recipes, paste a link, or describe a dish…"
              value={input}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              onFocus={handleInputFocus}
              onClick={handleInputFocus}
              disabled={inputBusy}
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={dropdownVisible}
              aria-controls={dropdownVisible ? listboxId : undefined}
              aria-activedescendant={dropdownVisible && activeOption ? activeOption.domId : undefined}
              aria-busy={status === 'searching'}
              aria-describedby={`omnibox-instructions omnibox-helper${status === 'error' && errorMsg ? ' omnibox-error' : ''}`}
              autoComplete="off"
              spellCheck="false"
            />

            <div className={`omnibox-actions ${isUrl ? 'omnibox-actions--clip' : ''}`}>
              {/* Search is the contextual primary for text queries; generation stays secondary. */}
              {hasText && (
                <>
                  <button
                    className="action-btn primary-btn search-btn"
                    title="Search saved recipes"
                    onClick={handleSubmit}
                    disabled={busy}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m16.5 16.5 4 4" />
                    </svg>
                    <span>Search</span>
                  </button>
                  {constraintGenerateEnabled && (
                    <button
                      className="action-btn tune-btn"
                      title="Tune generation constraints"
                      onClick={() => setGenerationComposerOpen(true)}
                      disabled={inputBusy}
                    >
                      <span>Tune</span>
                      <span className="sr-only">generation constraints</span>
                    </button>
                  )}
                  <button
                    className="action-btn generate-btn"
                    title="Generate AI recipe"
                    onClick={() => doGenerate(input.trim())}
                    disabled={inputBusy}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 107.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"/>
                    </svg>
                    <span>Generate</span>
                  </button>
                </>
              )}

              {/* Primary action button — only shown for URL clipping */}
              {isUrl && (
                <button
                  className={`action-btn primary-btn clip`}
                  title="Clip recipe from URL"
                  onClick={handleSubmit}
                  disabled={busy}
                >
                  {busy ? (
                    <svg className="spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M21 12a9 9 0 11-6.219-8.56"/>
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>
                      <path d="M20 4H8.12a2 2 0 00-1.99 1.78c-.07.81.83 2.22.83 2.22"/>
                      <path d="M14 12l-2.5 2.5L9 12"/>
                      <path d="M20 20H8.12a2 2 0 01-1.99-1.78c-.07-.81.83-2.22.83-2.22"/>
                    </svg>
                  )}
                  <span>Clip</span>
                </button>
              )}
            </div>
          </div>
          <p id="omnibox-helper" className="omnibox-helper">
            Paste a recipe link to clip · type to search · describe a dish to generate
          </p>

          {/* Loading label — for search/clip only; generate/elevate use GeneratingCard */}
          {busy && (status === 'searching' || status === 'opening' || status === 'clipping') && (
            <div className="status-label" role="status" aria-live="polite">
              {status === 'searching' && 'Searching…'}
              {status === 'opening' && 'Opening recipe…'}
              {status === 'clipping' && (clippingFromYouTube ? 'Clipping recipe from YouTube…' : 'Clipping recipe…')}
            </div>
          )}

          {/* Error */}
          {status === 'error' && errorMsg && (
            <div id="omnibox-error" className="error-label" role="alert">
              <span>{errorMsg}</span>
              {retryAction && (
                <button
                  type="button"
                  className="error-retry"
                  onClick={() => {
                    if (retryAction.mode === 'search') doSearch(retryAction.query)
                    else if (retryAction.mode === 'clip') doClip(retryAction.url)
                    else if (retryAction.mode === 'adapt') doAdapt(retryAction.recipe, retryAction.overrides)
                    else if (retryAction.mode === 'elevate') doElevate(retryAction.recipe, retryAction.options)
                    else doGenerate(retryAction.query, retryAction.options)
                  }}
                >
                  {retryAction.mode === 'generate' || retryAction.mode === 'adapt' || retryAction.mode === 'elevate' ? 'Retry generation' : 'Retry'}
                </button>
              )}
            </div>
          )}

          {/* Search dropdown */}
          {dropdownVisible && (
            <div className="dropdown" ref={dropdownRef}>
              {offlineSearchNotice && isSearchView && (
                <div className="dropdown-offline-note" role="status">
                  Offline — searching saved &amp; cached recipes
                </div>
              )}
              {!isSearchView && recentRecipes.length > 0 && (
                <div className="dropdown-section-label">
                  <span id="recent-recipes-label">Recently Viewed</span>
                  <button
                    type="button"
                    className="dropdown-clear-btn"
                    aria-label="Clear recently viewed recipes"
                    onClick={handleClearRecentRecipes}
                  >
                    Clear
                  </button>
                </div>
              )}

              <div
                id={listboxId}
                role="listbox"
                aria-label="Recipe suggestions"
                aria-busy={status === 'searching'}
              >
                {status !== 'searching' && searchResultsMatchInput && visibleOptions.length > 0 && (
                  <div role="group" aria-label="Search results">
                    {visibleOptions.map(renderOption)}
                  </div>
                )}
                {status !== 'searching' && isBrowseView && (
                  <>
                    {recentRecipes.length > 0 && (
                      <div role="group" aria-labelledby="recent-recipes-label">
                        {visibleOptions
                          .filter((option) => option.kind === 'recent')
                          .map(renderOption)}
                      </div>
                    )}
                    {searchResults.length > 0 && (
                      <div
                        role="group"
                        aria-label={lastSearchQuery ? `Last search: ${lastSearchQuery}` : 'Last search'}
                        className="dropdown-option-group dropdown-option-group--labeled"
                        data-label={lastSearchQuery ? `Last Search: “${lastSearchQuery}”` : 'Last Search'}
                      >
                        {visibleOptions
                          .filter((option) => option.kind === 'search')
                          .map(renderOption)}
                      </div>
                    )}
                  </>
                )}
              </div>

              {status === 'searching' && (
                <div aria-hidden="true">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="skeleton-item">
                      <div className="skeleton-line title" />
                      <div className="skeleton-line meta" />
                    </div>
                  ))}
                </div>
              )}

              {status !== 'searching' && searchResultsMatchInput && visibleOptions.length === 0 && (
                <div className="dropdown-empty">
                  <span role="status">No recipes found for "{input}"</span>
                  {!offlineSearchNotice && (
                    <button type="button" className="dropdown-generate-btn" onClick={() => doGenerate(input.trim())}>
                      Generate “{input.trim()}”
                    </button>
                  )}
                </div>
              )}

              {status !== 'searching' && visibleOptions.length > 0 && (
                <div className="dropdown-shortcuts" aria-hidden="true">
                  <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
                  <span><kbd>Enter</kbd> Open</span>
                  <span><kbd>Esc</kbd> Close</span>
                </div>
              )}
            </div>
          )}
        </div>

        {isEmptyState && (
          <section className="omnibox-empty-state" aria-labelledby="omnibox-empty-title">
            <h2 id="omnibox-empty-title">Start with a recipe idea</h2>
            <p>Search your collection, clip a favorite link, or let Seasoned shape a dish around your constraints.</p>
            <div className="omnibox-suggestions" aria-label="Recipe ideas">
              <button type="button" className="suggestion-chip" onClick={() => applySuggestion('20-minute vegetarian dinner')}>
                20-minute vegetarian dinner
              </button>
              <button type="button" className="suggestion-chip" onClick={() => applySuggestion('high-protein weeknight pasta')}>
                High-protein weeknight pasta
              </button>
              <button type="button" className="suggestion-chip" onClick={() => applySuggestion('cozy one-pot meal')}>
                Cozy one-pot meal
              </button>
            </div>
          </section>
        )}

        {isHome && (
          <HomeOverview
            today={mealPlan?.[toLocalDateString()]}
            expiringItems={pantryPlanningAvailable ? expiringPantryItems : []}
            library={myRecipes}
            showAll={libraryOpen}
            onShowAllChange={setLibraryOpen}
            onOpenPlanned={(recipe) => setActiveRecipe(recipe)}
            onOpenSaved={(recipe) => handleResultSelect(
              annotateRecipeForProfile(recipe, culinaryProfile.profile, uncertaintyGuardsEnabled)
            )}
            onOpenPlanner={() => setIsDrawerOpen(true)}
            onOpenPantry={() => setPantryOpen(true)}
          />
        )}

        {/* GeneratingCard — shown while generate/elevate is in-flight */}
        <GenerationComposer
          open={generationComposerOpen && constraintGenerateEnabled && hasText}
          profile={culinaryProfile.profile}
          query={input.trim()}
          busy={inputBusy}
          onClose={() => setGenerationComposerOpen(false)}
          onGenerate={handleTunedGenerate}
          pantryItems={usablePantryItems}
          expiringPantryItems={expiringPantryItems}
          pantryPlannerEnabled={pantryPlanningAvailable}
        />

        <AdaptComposer
          open={adaptComposerOpen && recipeAdaptEnabled && Boolean(activeRecipe)}
          recipe={activeRecipe}
          profile={culinaryProfile.profile}
          busy={status === 'adapting'}
          onClose={() => setAdaptComposerOpen(false)}
          onAdapt={handleAdapt}
        />

        <ElevateComposer
          open={elevateComposerOpen && Boolean(activeRecipe)}
          recipe={activeRecipe}
          profile={culinaryProfile.profile}
          pantryCount={pantryPlanningAvailable ? usablePantryItems.length : 0}
          busy={status === 'elevating'}
          onClose={() => setElevateComposerOpen(false)}
          onElevate={handleElevate}
        />

        {(status === 'generating' || status === 'elevating' || status === 'adapting') && generatingName && (
          <GeneratingCard dishName={generatingName} onCancel={cancelGeneration} />
        )}

        {/* Recipe card */}
        {activeRecipe && !['generating', 'adapting', 'elevating'].includes(status) && !(dropdownVisible && isSearchView) && (
          <RecipeCard
            recipe={activeRecipe}
            onClose={handleClose}
            cooking={isCooking}
            onCookingChange={setIsCooking}
            onRegenerateImage={handleRegenerateImage}
            onElevate={() => setElevateComposerOpen(true)}
            onRevertElevation={preElevationRecipe && activeRecipe?.source === 'elevated' ? handleRevertElevation : undefined}
            onAdapt={recipeAdaptEnabled ? () => setAdaptComposerOpen(true) : undefined}
            isElevating={status === 'elevating'}
            isAdapting={status === 'adapting'}
            onSave={() => doSave(activeRecipe)}
            saveState={saveState}
            shareUrl={shareUrl}
            onEdit={recipeEditingEnabled ? () => setEditorOpen(true) : undefined}
            onArchive={recipeEditingEnabled ? doArchive : undefined}
            archiveRecipeId={storedIdForArchive(activeRecipe, saveState, savedRecipeId, savedFromIdRef.current)}
            onOpenNotes={recipeNotesEnabled ? () => setNotesOpen(true) : undefined}
            onRecipePlanned={(plannedRecipe) => reportGenerationFeedback(plannedRecipe, 'recipe_planned', { recipeId: plannedRecipe?.id || null })}
            noteCount={recipeNotes.notes.length}
            pantryItems={usablePantryItems}
            pantryPlannerEnabled={pantryPlanningAvailable}
            onProposePantry={pantryLedgerAvailable ? pantry.proposeDebit : undefined}
            onDepletePantry={pantryPlanningAvailable ? depletePantry : undefined}
            onCookFeedback={({ rating, tags }) => {
              void culinaryEvents.recordEvent('recipe_cooked_completed', activeRecipe, { rating, tags })
              if (rating) void culinaryEvents.recordEvent('feedback_rating', activeRecipe, { rating })
              if (tags?.length) void culinaryEvents.recordEvent('feedback_tag', activeRecipe, { tags })
              if (activeRecipe?.generationTraceId && cookedReportedTraceRef.current !== activeRecipe.generationTraceId) {
                cookedReportedTraceRef.current = activeRecipe.generationTraceId
                reportGenerationFeedback(activeRecipe, 'recipe_cooked', { recipeId: activeRecipe?.id || null })
              }
            }}
          />
        )}

        {archiveNotice && (
          <div
            className={`planner-feedback ${archiveNotice.status === 'restore-failed' ? 'planner-feedback--error' : 'planner-feedback--success'}`}
            role="status"
            aria-live="polite"
          >
            <span>
              {archiveNotice.status === 'archived' && `Archived \u201c${archiveNotice.name}\u201d`}
              {archiveNotice.status === 'restoring' && 'Restoring\u2026'}
              {archiveNotice.status === 'restored' && `Restored \u201c${archiveNotice.name}\u201d`}
              {archiveNotice.status === 'restore-failed' && 'Could not restore the recipe. Try again.'}
            </span>
            {(archiveNotice.status === 'archived' || archiveNotice.status === 'restore-failed') && (
              <button type="button" className="planner-feedback-action" onClick={undoArchive}>
                {archiveNotice.status === 'archived' ? 'Undo' : 'Retry'}
              </button>
            )}
            <button
              type="button"
              className="planner-feedback-dismiss"
              onClick={() => setArchiveNotice(null)}
              aria-label="Dismiss notification"
            >×</button>
          </div>
        )}

        {editorOpen && activeRecipe && recipeEditingEnabled && (
          <RecipeEditor
            recipe={activeRecipe}
            onSave={doUpdate}
            onClose={() => setEditorOpen(false)}
          />
        )}

        {notesOpen && activeRecipe && recipeNotesEnabled && (
          <RecipeNotesModal
            recipe={activeRecipe}
            notes={recipeNotes.notes}
            loading={recipeNotes.loading}
            syncError={recipeNotes.syncError}
            onAdd={recipeNotes.addNote}
            onUpdate={recipeNotes.updateNote}
            onRemove={recipeNotes.removeNote}
            onClose={() => setNotesOpen(false)}
          />
        )}

        <CulinaryProfile
          open={profileOpen && culinaryProfileEnabled && culinaryProfile.available}
          profile={culinaryProfile.profile}
          loading={culinaryProfile.loading}
          saving={culinaryProfile.saving}
          error={culinaryProfile.error}
          onSave={culinaryProfile.saveProfile}
          onClose={() => setProfileOpen(false)}
        />
        <PantryModal
          open={pantryOpen && pantryEnabled && pantry.available}
          items={pantry.items}
          loading={pantry.loading}
          syncError={pantry.syncError}
          activeRecipe={activeRecipe}
          onAdd={pantry.addItem}
          onUpdate={pantry.updateItem}
          onRemove={pantry.removeItem}
          onWaste={pantryLedgerAvailable ? pantry.recordWaste : undefined}
          scannerEnabled={pantryScanEnabled}
          onScan={pantry.scanPhoto}
          onLookupBarcode={pantry.lookupBarcode}
          onClose={() => setPantryOpen(false)}
        />
        <McpSetupModal
          open={mcpOpen && Boolean(auth.token)}
          token={auth.token}
          userEmail={auth.user?.email}
          onClose={() => setMcpOpen(false)}
        />
      </div>
    </div>
  )
}
