import React, { useState, useRef, useEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import CookingNavigator from './CookingNavigator.jsx'
import { useFlag } from './flaggly.js'
import RecipeCardDisplay, { parseDuration } from './RecipeCardDisplay.jsx'
import DaySelector from './DaySelector.jsx'
import { useMealPlan } from './MealPlanContext.jsx'
import usePairedSides from './usePairedSides.js'
import { parseServings, scaleRecipe } from '../../shared/recipe-scale.js'
import { toLocalDateString } from './utils/localDate.js'

export { parseDuration }

function parseDurationToMinutes(val) {
  if (!val) return 0
  if (typeof val === 'number') return val
  const str = String(val).trim().toUpperCase()
  if (!str.startsWith('PT') && !str.startsWith('P')) return 0
  let mins = 0
  const h = str.match(/(\d+)H/); if (h) mins += parseInt(h[1]) * 60
  const m = str.match(/(\d+)M/); if (m) mins += parseInt(m[1])
  return mins
}

export default function RecipeCard({
  recipe,
  onClose,
  onElevate,
  onRevertElevation,
  onAdapt,
  onGoalAdapt,
  profileDietary = [],
  isElevating,
  isAdapting = false,
  onSave,
  saveState,
  shareUrl,
  onEdit,
  onArchive,
  archiveRecipeId,
  onOpenNotes,
  onRecipePlanned,
  noteCount = 0,
  pantryItems = [],
  pantryPlannerEnabled = false,
  onDepletePantry,
  onProposePantry,
  onRegenerateImage,
}) {
  const elevateRecipeEnabled = useFlag('elevate-recipe')
  const recipeAdaptEnabled = useFlag('recipe-adapt')
  const mealPlannerEnabled = useFlag('meal-planner')
  const recipeEditingEnabled = useFlag('recipe-editing')
  const recipeNotesEnabled = useFlag('recipe-notes')
  const uncertaintyGuardsEnabled = useFlag('uncertainty_guards_v1')
  const completeMealEnabled = useFlag('complete-meal-composer')
  const aiPairingsEnabled = useFlag('complete-meal-ai-pairings')
  const pairings = usePairedSides(recipe, completeMealEnabled && aiPairingsEnabled)
  const [shareCopied, setShareCopied] = useState(false)
  const [isCooking, setIsCooking] = useState(false)
  const [multiCookRecipes, setMultiCookRecipes] = useState(null)
  const [viewingSideRecipe, setViewingSideRecipe] = useState(null)
  const [viewingTransformRecipe, setViewingTransformRecipe] = useState(null)
  const [plannedTransformIds, setPlannedTransformIds] = useState([])
  const [cookBlocked, setCookBlocked] = useState(false)
  const [wakeLockActive, setWakeLockActive] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  // null | 'confirming' | 'archiving'; archiveError holds the last failure to show in the dialog
  const [archiveState, setArchiveState] = useState(null)
  const [archiveError, setArchiveError] = useState('')
  const [showDaySelector, setShowDaySelector] = useState(false)
  // null | 'success' | 'error' | 'blocked' | 'process-blocked' | 'uncertainty-blocked'
  const [plannerFeedback, setPlannerFeedback] = useState(null)
  // Same-ID edits (new image, nutrition, ingredients) keep the id, so the content itself drives the resync.
  const recipeContentKey = recipe ? JSON.stringify(recipe) : ''
  const recipeKeyRef = useRef(recipeContentKey)
  const [displayRecipe, setDisplayRecipe] = useState(recipe)
  const [servingTarget, setServingTarget] = useState(() => parseServings(recipe?.recipe_yield) || '')
  const [scaleNotice, setScaleNotice] = useState('')
  // null | 'working' | 'error' — progress of the "New image" action
  const [imageRegenState, setImageRegenState] = useState(null)
  const imageRegenTimerRef = useRef(null)
  const plannerFeedbackTimerRef = useRef(null)
  const cookBlockedTimerRef = useRef(null)
  const wakeLockRef = useRef(null)
  const wakeLockTimerRef = useRef(null)
  const menuContainerRef = useRef(null)
  const menuTriggerRef = useRef(null)
  const menuIdPrefix = useId()

  const mealPlanContext = useMealPlan()
  const hardAllergens = recipe?.appliedConstraints?.hardAllergens
    || recipe?.appliedConstraints?.hard_allergens
    || []
  const hasUnresolvedAllergenConflict = hardAllergens.length > 0
    && recipe?.allergenSummary
    && recipe.allergenSummary.safe === false
  // A blocked or template-gated technique cannot be cooked from these
  // instructions, so it cannot be planned as a meal either.
  const processCookGate = recipe?.processSafetySummary?.cook_gate || 'allow'
  const hasBlockedProcessHazard = processCookGate === 'block'
  const allergenUncertaintyLevel = recipe?.uncertaintySummary?.dimensions?.allergen_coverage?.level
  const processUncertaintyLevel = recipe?.uncertaintySummary?.dimensions?.process_safety?.level
  const uncertainSafety = uncertaintyGuardsEnabled
    && [allergenUncertaintyLevel, processUncertaintyLevel].some((level) => ['low', 'abstain'].includes(level))
  const canAddToPlanner = Boolean(
    mealPlannerEnabled
      && mealPlanContext
      && recipe?.id
      && recipe?.name
      && !hasUnresolvedAllergenConflict
      && !hasBlockedProcessHazard
      && !uncertainSafety
  )

  // Both actions address a recipe by id in a backing store, so they only make
  // sense once the recipe is actually saved there.
  const isStored = Boolean(recipe?.id) && saveState !== 'saving'
  const canEdit = Boolean(recipeEditingEnabled && onEdit && isStored)
  const canAnnotate = Boolean(recipeNotesEnabled && onOpenNotes && isStored)
  const showAdaptAction = Boolean(recipeAdaptEnabled && onAdapt)
  const showEditAction = Boolean(recipeEditingEnabled && onEdit)
  const showNotesAction = Boolean(recipeNotesEnabled && onOpenNotes)
  // Temporary ids (clipped or generated, not yet saved) have nothing in the catalog to archive.
  // After a save the display id can still be clip-/ai-, so eligibility uses the
  // resolved stored id from the host when it is provided.
  const resolvedArchiveId = archiveRecipeId !== undefined
    ? archiveRecipeId
    : (recipe?.id && !/^(clip|ai)-/.test(String(recipe.id)) ? recipe.id : null)
  const canArchive = Boolean(recipeEditingEnabled && onArchive && isStored && resolvedArchiveId)
  const showArchiveAction = Boolean(recipeEditingEnabled && onArchive)
  const showImageAction = typeof onRegenerateImage === 'function'
  const isRegeneratingImage = imageRegenState === 'working'
  const hasCustomizeGroup = Boolean(
    elevateRecipeEnabled || showAdaptAction || showEditAction || showNotesAction || showArchiveAction || showImageAction
  )
  const hasWakeLock = typeof navigator !== 'undefined' && 'wakeLock' in navigator

  const recipeDurationMins =
    parseDurationToMinutes(recipe.prep_time) + parseDurationToMinutes(recipe.cook_time)

  function cancelArchive() {
    if (archiveState === 'archiving') return
    setArchiveState(null)
    setArchiveError('')
  }

  async function confirmArchive() {
    if (archiveState === 'archiving') return
    setArchiveState('archiving')
    setArchiveError('')
    try {
      // On success the app closes this card, so there is nothing to reset here.
      await onArchive()
    } catch (error) {
      setArchiveError(error?.message || 'Could not archive this recipe. Try again.')
      setArchiveState('confirming')
    }
  }

  async function handleRegenerateImage() {
    if (isRegeneratingImage) return
    clearTimeout(imageRegenTimerRef.current)
    setImageRegenState('working')
    try {
      await onRegenerateImage()
      setImageRegenState(null)
    } catch {
      setImageRegenState('error')
      imageRegenTimerRef.current = setTimeout(() => setImageRegenState(null), 5000)
    }
  }

  useEffect(() => () => clearTimeout(imageRegenTimerRef.current), [])

  async function acquireWakeLock(autoOffMinutes = 0) {
    try {
      if (!('wakeLock' in navigator)) return
      wakeLockRef.current = await navigator.wakeLock.request('screen')
      setWakeLockActive(true)
      wakeLockRef.current.addEventListener('release', () => {
        setWakeLockActive(false)
        wakeLockRef.current = null
      })
      if (autoOffMinutes > 0) {
        clearTimeout(wakeLockTimerRef.current)
        wakeLockTimerRef.current = setTimeout(() => releaseWakeLock(), autoOffMinutes * 60 * 1000)
      }
    } catch {
      // Permission denied or API unavailable
    }
  }

  function releaseWakeLock() {
    clearTimeout(wakeLockTimerRef.current)
    wakeLockTimerRef.current = null
    if (wakeLockRef.current) {
      wakeLockRef.current.release()
      wakeLockRef.current = null
    }
    setWakeLockActive(false)
  }

  function handleWakeLockToggle() {
    if (wakeLockActive) {
      releaseWakeLock()
    } else {
      const autoOff = recipeDurationMins > 0 ? recipeDurationMins + 15 : 0
      acquireWakeLock(autoOff)
    }
  }

  // Release on unmount; clear feedback timers
  useEffect(() => () => {
    releaseWakeLock()
    clearTimeout(plannerFeedbackTimerRef.current)
    clearTimeout(cookBlockedTimerRef.current)
  }, [])

  // Re-acquire after tab switch
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && wakeLockActive && !wakeLockRef.current) {
        acquireWakeLock()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [wakeLockActive])

  useEffect(() => {
    if (!mealPlannerEnabled) setShowDaySelector(false)
  }, [mealPlannerEnabled])

  useEffect(() => {
    if (recipeKeyRef.current === recipeContentKey) return
    recipeKeyRef.current = recipeContentKey
    setDisplayRecipe(recipe)
    setServingTarget(parseServings(recipe?.recipe_yield) || '')
    setScaleNotice('')
    setViewingSideRecipe(null)
    setViewingTransformRecipe(null)
    setPlannedTransformIds([])
  }, [recipeContentKey, recipe])

  useEffect(() => {
    if (!viewingSideRecipe && !viewingTransformRecipe) return undefined
    function handleModalEscape(event) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (viewingTransformRecipe) setViewingTransformRecipe(null)
      if (viewingSideRecipe) setViewingSideRecipe(null)
    }
    document.addEventListener('keydown', handleModalEscape)
    return () => document.removeEventListener('keydown', handleModalEscape)
  }, [viewingSideRecipe, viewingTransformRecipe])

  function applyScale() {
    const result = scaleRecipe(displayRecipe, servingTarget)
    if (!result.ok) {
      setScaleNotice('Enter a guest count from 1 to 48. Quantities scale only when the recipe already says how many it serves.')
      return
    }
    setDisplayRecipe(result.recipe)
    setServingTarget(result.recipe.scaledToServings)
    mealPlanContext?.updateRecipeInPlan?.(displayRecipe, result.recipe)
    const missed = result.unscaled.length
      ? ` Left as written: ${result.unscaled.slice(0, 3).join('; ')}.`
      : ''
    setScaleNotice(`${result.recipe.scaleNote || 'Servings updated.'}${missed} Add it to the planner, then regenerate the grocery list.`)
  }

  function handleCookClick() {
    if (hasBlockedProcessHazard) {
      setCookBlocked(true)
      clearTimeout(cookBlockedTimerRef.current)
      cookBlockedTimerRef.current = setTimeout(() => setCookBlocked(false), 4000)
      return
    }
    setIsCooking(true)
  }

  function handleDaySelected(dateString, mealType) {
    setShowDaySelector(false)
    setMenuOpen(false)
    if (hasUnresolvedAllergenConflict || hasBlockedProcessHazard || uncertainSafety) {
      setPlannerFeedback(hasUnresolvedAllergenConflict ? 'blocked' : hasBlockedProcessHazard ? 'process-blocked' : 'uncertainty-blocked')
    } else {
      try {
        mealPlanContext.addMeal(dateString, mealType, displayRecipe)
        onRecipePlanned?.(displayRecipe)
        setPlannerFeedback('success')
      } catch {
        setPlannerFeedback('error')
      }
    }
    clearTimeout(plannerFeedbackTimerRef.current)
    plannerFeedbackTimerRef.current = setTimeout(() => setPlannerFeedback(null), 2500)
  }

  function handlePlanTransform(remixRecipe, transformId) {
    if (!canAddToPlanner || !remixRecipe) return
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    const dateString = toLocalDateString(tomorrow)
    try {
      mealPlanContext.addMeal(dateString, 'dinner', remixRecipe)
      onRecipePlanned?.(remixRecipe)
      if (transformId) {
        setPlannedTransformIds((prev) => (prev.includes(transformId) ? prev : [...prev, transformId]))
      }
      setPlannerFeedback('success')
    } catch {
      setPlannerFeedback('error')
    }
    clearTimeout(plannerFeedbackTimerRef.current)
    plannerFeedbackTimerRef.current = setTimeout(() => setPlannerFeedback(null), 2500)
  }

  function closeMenu({ restoreFocus = false } = {}) {
    setMenuOpen(false)
    if (restoreFocus) menuTriggerRef.current?.focus()
  }

  function handleMenuKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault()
      closeMenu({ restoreFocus: true })
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const items = [...(e.currentTarget.querySelectorAll('[role="menuitem"]:not(:disabled)') || [])]
    if (!items.length) return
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

  // Close menu on outside click and move focus to the first enabled item.
  useEffect(() => {
    if (!menuOpen) return
    function handleClick(e) {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target)) {
        closeMenu()
      }
    }
    document.addEventListener('mousedown', handleClick)
    const firstItem = menuContainerRef.current?.querySelector('[role="menuitem"]:not(:disabled)')
    firstItem?.focus()
    return () => document.removeEventListener('mousedown', handleClick)
  }, [menuOpen])

  const primaryActions = (
    <button
      type="button"
      className={`recipe-save-btn${saveState === 'saved' ? ' saved' : saveState === 'saving' ? ' saving' : saveState === 'error' ? ' error' : ''}`}
      onClick={() => { if (saveState !== 'saving' && saveState !== 'saved' && onSave) onSave() }}
      disabled={saveState === 'saving' || saveState === 'saved'}
      title={saveState === 'saved' ? 'Recipe saved' : 'Save recipe'}
      aria-label={saveState === 'saved' ? 'Recipe saved' : saveState === 'saving' ? 'Saving recipe' : 'Save recipe'}
      aria-pressed={saveState === 'saved'}
    >
      {saveState === 'saving' ? (
        <svg className="spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M21 12a9 9 0 11-6.219-8.56"/>
        </svg>
      ) : saveState === 'saved' ? (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M5 3a2 2 0 00-2 2v16l9-4 9 4V5a2 2 0 00-2-2H5z"/>
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M19 21l-7-3-7 3V5a2 2 0 012-2h10a2 2 0 012 2v16z"/>
        </svg>
      )}
      <span>{saveState === 'saved' ? 'Saved' : saveState === 'saving' ? 'Saving…' : 'Save'}</span>
    </button>
  )

  const utilityActions = (
    <>
      <div className="action-menu" ref={menuContainerRef}>
        <button
          ref={menuTriggerRef}
          type="button"
          className="action-menu-btn"
          onClick={() => setMenuOpen((open) => !open)}
          title="More options"
          aria-label="More recipe options"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? `${menuIdPrefix}-options-menu` : undefined}
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>
          </svg>
        </button>
        {menuOpen && (
          <div
            id={`${menuIdPrefix}-options-menu`}
            className="action-menu-dropdown action-menu-dropdown--grouped"
            role="menu"
            aria-label="Recipe actions"
            onKeyDown={handleMenuKeyDown}
          >
            {/* Group 1: Plan, share, and print */}
            <button
              type="button"
              className="action-menu-item"
              role="menuitem"
              onClick={() => { closeMenu({ restoreFocus: true }); setShowDaySelector(true) }}
              disabled={!canAddToPlanner}
              title={
                canAddToPlanner
                  ? 'Add to meal planner'
                  : hasUnresolvedAllergenConflict
                    ? 'Resolve the allergen warning before adding to the planner'
                    : hasBlockedProcessHazard
                      ? 'This technique is blocked by the food-process safety check'
                      : uncertainSafety
                        ? 'Review the recipe safety information before planning it'
                        : !mealPlannerEnabled
                          ? 'Meal planner is off'
                          : 'Meal planner unavailable'
              }
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
                <line x1="16" y1="2" x2="16" y2="6"/>
                <line x1="8" y1="2" x2="8" y2="6"/>
                <line x1="3" y1="10" x2="21" y2="10"/>
                <line x1="12" y1="14" x2="12" y2="18"/>
                <line x1="10" y1="16" x2="14" y2="16"/>
              </svg>
              Add to Planner
            </button>
            {shareUrl && (
              <button
                type="button"
                className={`action-menu-item${shareCopied ? ' copied' : ''}`}
                role="menuitem"
                onClick={() => {
                  const copyToClipboard = () => {
                    navigator.clipboard.writeText(shareUrl).then(() => {
                      setShareCopied(true)
                      setTimeout(() => setShareCopied(false), 2000)
                    })
                  }
                  if (navigator.share) {
                    navigator.share({ title: recipe.name, url: shareUrl }).catch(copyToClipboard)
                  } else {
                    copyToClipboard()
                  }
                }}
                title={shareCopied ? 'Copied!' : 'Share recipe'}
              >
                {shareCopied ? (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                    <path d="M20 6L9 17l-5-5"/>
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8M16 6l-4-4-4 4M12 2v13"/>
                  </svg>
                )}
                {shareCopied ? 'Copied!' : 'Share'}
              </button>
            )}
            <button
              type="button"
              className="action-menu-item"
              role="menuitem"
              onClick={() => {
                closeMenu({ restoreFocus: true })
                window.print()
              }}
              title="Print this recipe"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <polyline points="6 9 6 2 18 2 18 9"/>
                <path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/>
                <rect x="6" y="14" width="12" height="8"/>
              </svg>
              Print
            </button>

            {/* Group 2: AI remix, edit, and notes */}
            {hasCustomizeGroup && (
              <>
                <div className="action-menu-divider" role="separator" />
                {elevateRecipeEnabled && (
                  <button
                    type="button"
                    className="action-menu-item elevate-item"
                    role="menuitem"
                    onClick={() => { if (!isElevating) { onElevate?.(); closeMenu({ restoreFocus: true }); } }}
                    disabled={isElevating}
                    title="Elevate this recipe with AI — improve instructions, suggest variations, add tips"
                  >
                    {isElevating ? (
                      <svg className="spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M21 12a9 9 0 11-6.219-8.56"/>
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path d="M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2z"/>
                      </svg>
                    )}
                    {isElevating ? 'Elevating…' : 'Elevate'}
                  </button>
                )}
                {showAdaptAction && (
                  <button
                    type="button"
                    className="action-menu-item adapt-item"
                    role="menuitem"
                    onClick={() => { if (!isAdapting) { onAdapt(); closeMenu({ restoreFocus: true }); } }}
                    disabled={isAdapting}
                    title="Adapt this recipe to your diet, time, or equipment"
                  >
                    {isAdapting ? (
                      <svg className="spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M21 12a9 9 0 11-6.219-8.56"/>
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M4 7h16M4 12h10M4 17h16"/>
                        <circle cx="17" cy="12" r="2"/>
                      </svg>
                    )}
                    {isAdapting ? 'Adapting…' : 'Adapt'}
                  </button>
                )}
                {showImageAction && (
                  <button
                    type="button"
                    className="action-menu-item regenerate-image-item"
                    role="menuitem"
                    onClick={() => { closeMenu({ restoreFocus: true }); handleRegenerateImage() }}
                    disabled={isRegeneratingImage}
                    title="Make a new picture for this recipe"
                  >
                    {isRegeneratingImage ? (
                      <svg className="spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M21 12a9 9 0 11-6.219-8.56"/>
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="2"/>
                        <circle cx="8.5" cy="8.5" r="1.5"/>
                        <path d="M21 15l-5-5L5 21"/>
                      </svg>
                    )}
                    {isRegeneratingImage ? 'Making image…' : 'New image'}
                  </button>
                )}
                {showEditAction && (
                  <button
                    type="button"
                    className="action-menu-item"
                    role="menuitem"
                    onClick={() => { closeMenu({ restoreFocus: true }); onEdit() }}
                    disabled={!canEdit}
                    title={canEdit ? 'Edit this recipe' : 'Save this recipe before editing it'}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
                      <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                    </svg>
                    Edit
                  </button>
                )}
                {showNotesAction && (
                  <button
                    type="button"
                    className="action-menu-item"
                    role="menuitem"
                    onClick={() => { closeMenu({ restoreFocus: true }); onOpenNotes() }}
                    disabled={!canAnnotate}
                    title={canAnnotate ? 'Your private notes on this recipe' : 'Save this recipe before adding notes'}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                      <path d="M14 2v6h6M8 13h8M8 17h5"/>
                    </svg>
                    Notes
                    {noteCount > 0 && <span className="action-menu-count">{noteCount}</span>}
                  </button>
                )}
                {showArchiveAction && (
                  <button
                    type="button"
                    className="action-menu-item"
                    role="menuitem"
                    onClick={() => { closeMenu({ restoreFocus: true }); setArchiveError(''); setArchiveState('confirming') }}
                    disabled={!canArchive}
                    title={canArchive ? 'Hide this recipe from search and your lists (you can undo it)' : 'Save this recipe before archiving it'}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M21 8v13H3V8M1 3h22v5H1zM10 12h4"/>
                    </svg>
                    Archive
                  </button>
                )}
              </>
            )}

            {/* Group 3: Display preference */}
            {hasWakeLock && (
              <>
                <div className="action-menu-divider" role="separator" />
                <button
                  type="button"
                  className={`action-menu-item${wakeLockActive ? ' active' : ''}`}
                  role="menuitem"
                  onClick={handleWakeLockToggle}
                  title={wakeLockActive ? 'Screen is staying on – tap to disable' : 'Keep screen on while cooking'}
                >
                  {wakeLockActive ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <circle cx="12" cy="12" r="4"/>
                      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/>
                    </svg>
                  )}
                  {wakeLockActive ? (
                    <>
                      Screen on
                      {recipeDurationMins > 0 && <span className="wake-lock-label">{recipeDurationMins + 15}m</span>}
                    </>
                  ) : 'Keep awake'}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      <button
        type="button"
        className="recipe-close-btn"
        onClick={onClose}
        title="Close"
        aria-label="Close recipe"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M18 6L6 18M6 6l12 12"/>
        </svg>
      </button>
    </>
  )

  const toastPortal = (cookBlocked || plannerFeedback || imageRegenState === 'error' || archiveState) ? (
    <>
      {cookBlocked && (
        <div className="planner-feedback planner-feedback--process-blocked" role="alert">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12"/>
          </svg>
          <span>Cooking mode is unavailable: follow a tested process from the safety notice above.</span>
          <button
            type="button"
            className="planner-feedback-dismiss"
            onClick={() => setCookBlocked(false)}
            aria-label="Dismiss alert"
          >×</button>
        </div>
      )}

      {archiveState && (
        <div
          className="recipe-archive-backdrop"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget) cancelArchive() }}
          onKeyDown={(event) => { if (event.key === 'Escape') cancelArchive() }}
        >
          <div
            className="recipe-archive-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="recipe-archive-title"
            aria-describedby="recipe-archive-description"
          >
            <h2 id="recipe-archive-title">Archive this recipe?</h2>
            <p id="recipe-archive-description">
              &ldquo;{recipe.name}&rdquo; will be hidden from search and your recipe lists. Nothing is deleted:
              meals already on your plan keep working, and you can undo this right after.
            </p>
            {archiveError && <p className="recipe-archive-error" role="alert">{archiveError}</p>}
            <div className="recipe-archive-actions">
              <button
                type="button"
                onClick={cancelArchive}
                disabled={archiveState === 'archiving'}
                autoFocus
              >
                Cancel
              </button>
              <button
                type="button"
                className="recipe-archive-confirm"
                onClick={confirmArchive}
                disabled={archiveState === 'archiving'}
              >
                {archiveState === 'archiving' ? 'Archiving…' : 'Archive recipe'}
              </button>
            </div>
          </div>
        </div>
      )}

      {imageRegenState === 'error' && (
        <div className="planner-feedback planner-feedback--blocked" role="alert">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12"/>
          </svg>
          <span>Could not make a new image. Try again.</span>
          <button
            type="button"
            className="planner-feedback-dismiss"
            onClick={() => setImageRegenState(null)}
            aria-label="Dismiss alert"
          >×</button>
        </div>
      )}

      {plannerFeedback && (
        <div
          className={`planner-feedback planner-feedback--${plannerFeedback}`}
          role="status"
          aria-live="polite"
        >
          {plannerFeedback === 'success' ? (
            <>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
                <path d="M20 6L9 17l-5-5"/>
              </svg>
              <span>Added to planner</span>
            </>
          ) : plannerFeedback === 'blocked' ? (
            <>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
                <path d="M18 6L6 18M6 6l12 12"/>
              </svg>
              <span>Resolve the allergen warning before planning this recipe</span>
            </>
          ) : plannerFeedback === 'process-blocked' ? (
            <>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
                <path d="M18 6L6 18M6 6l12 12"/>
              </svg>
              <span>This technique is blocked by the food-process safety check</span>
            </>
          ) : plannerFeedback === 'uncertainty-blocked' ? (
            <>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
                <path d="M12 9v4M12 17h.01"/>
                <path d="M10.3 3.8 2.7 17a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 3.8a2 2 0 0 0-3.4 0z"/>
              </svg>
              <span>Review the recipe safety information before planning it</span>
            </>
          ) : (
            <>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="16" height="16" aria-hidden="true">
                <path d="M18 6L6 18M6 6l12 12"/>
              </svg>
              <span>Could not add to planner</span>
            </>
          )}
          <button
            type="button"
            className="planner-feedback-dismiss"
            onClick={() => setPlannerFeedback(null)}
            aria-label="Dismiss notification"
          >×</button>
        </div>
      )}
    </>
  ) : null

  return (
    <div className="recipe-card">
      {Array.isArray(displayRecipe?.ingredients) && displayRecipe.ingredients.length > 0 && (
        <form
          className="recipe-scale"
          onSubmit={(event) => {
            event.preventDefault()
            applyScale()
          }}
        >
          <label htmlFor={`${menuIdPrefix}-servings`}>
            Servings
            <input
              id={`${menuIdPrefix}-servings`}
              type="number"
              min="1"
              max="48"
              inputMode="numeric"
              aria-label="Guest count"
              value={servingTarget}
              onChange={(event) => setServingTarget(event.target.value)}
            />
          </label>
          <button type="submit">Scale</button>
          {scaleNotice && <p className="recipe-scale-note" role="status">{scaleNotice}</p>}
        </form>
      )}

      <RecipeCardDisplay
        recipe={displayRecipe}
        onCookClick={handleCookClick}
        onRevertElevation={onRevertElevation}
        primaryActions={primaryActions}
        utilityActions={utilityActions}
        onSelectSide={(sideRecipe) => setViewingSideRecipe(sideRecipe)}
        pairedSides={pairings.sides}
        pairingsPending={pairings.pending}
        pairingsSectionRef={pairings.sectionRef}
        onCookTogether={(allRecipes) => {
          setMultiCookRecipes(allRecipes)
          setIsCooking(true)
        }}
        onGoalAdaptClick={recipeAdaptEnabled ? (onGoalAdapt || onAdapt) : undefined}
        profileDietary={profileDietary}
        onSelectTransform={(remixRecipe) => setViewingTransformRecipe(remixRecipe)}
        onPlanTransform={canAddToPlanner ? handlePlanTransform : undefined}
        plannedTransformIds={plannedTransformIds}
      />

      {viewingSideRecipe && (
        <div
          className="side-recipe-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="side-recipe-title"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setViewingSideRecipe(null) }}
        >
          <div className="side-recipe-modal-card">
            <div className="side-recipe-modal-header">
              <div>
                <span className="side-recipe-badge">🍽️ Pairing Recipe</span>
                <h2 id="side-recipe-title">{viewingSideRecipe.name}</h2>
              </div>
              <button
                type="button"
                className="side-recipe-close-btn"
                onClick={() => setViewingSideRecipe(null)}
                aria-label="Close pairing recipe"
              >
                ✕
              </button>
            </div>
            <div className="side-recipe-modal-body">
              <RecipeCardDisplay
                recipe={viewingSideRecipe}
                onCookClick={() => {
                  setViewingSideRecipe(null)
                  setMultiCookRecipes([recipe, viewingSideRecipe])
                  setIsCooking(true)
                }}
              />
            </div>
          </div>
        </div>
      )}

      {viewingTransformRecipe && (() => {
        const transformId = viewingTransformRecipe.id?.replace(/^remix-/, '')
        const isPlanned = transformId && plannedTransformIds.includes(transformId)
        return (
          <div
            className="side-recipe-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby="remix-recipe-title"
            onMouseDown={(event) => { if (event.target === event.currentTarget) setViewingTransformRecipe(null) }}
          >
            <div className="side-recipe-modal-card">
              <div className="side-recipe-modal-header">
                <div>
                  <span className="side-recipe-badge">🔄 Next-Day Remix</span>
                  <h2 id="remix-recipe-title">{viewingTransformRecipe.name}</h2>
                </div>
                <button
                  type="button"
                  className="side-recipe-close-btn"
                  onClick={() => setViewingTransformRecipe(null)}
                  aria-label="Close remix recipe"
                >
                  ✕
                </button>
              </div>
              <div className="side-recipe-modal-body">
                <RecipeCardDisplay
                  recipe={viewingTransformRecipe}
                  onCookClick={() => {
                    const target = viewingTransformRecipe
                    setViewingTransformRecipe(null)
                    setMultiCookRecipes([target])
                    setIsCooking(true)
                  }}
                  primaryActions={canAddToPlanner ? (
                    <button
                      type="button"
                      className={`leftover-cascade-btn leftover-cascade-btn--plan${isPlanned ? ' is-planned' : ''}`}
                      onClick={() => handlePlanTransform(viewingTransformRecipe, transformId)}
                    >
                      {isPlanned ? 'Planned for Tomorrow ✓' : 'Plan for Tomorrow'}
                    </button>
                  ) : null}
                />
              </div>
            </div>
          </div>
        )
      })()}

      {isCooking && (
        <CookingNavigator
          recipe={multiCookRecipes?.[0] || displayRecipe}
          recipes={multiCookRecipes || [displayRecipe]}
          onClose={() => {
            setIsCooking(false)
            setMultiCookRecipes(null)
          }}
          pantryItems={pantryItems}
          pantryPlannerEnabled={pantryPlannerEnabled}
          onDepletePantry={onDepletePantry}
          onProposePantry={onProposePantry}
        />
      )}

      {mealPlannerEnabled && showDaySelector && (
        <DaySelector
          recipe={displayRecipe}
          onDaySelected={handleDaySelected}
          onClose={() => setShowDaySelector(false)}
        />
      )}

      {toastPortal && (typeof document !== 'undefined' ? createPortal(toastPortal, document.body) : toastPortal)}
    </div>
  )
}
