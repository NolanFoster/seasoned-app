import React, { useState, useEffect, useRef, useCallback } from 'react'
import { useFlag } from './flaggly.js'
import useGestureMode from './useGestureMode.js'
import useNaturalVoice from './useNaturalVoice.js'
import RecipeCardDisplay, { AllergenSafetyNotice, ProcessSafetyNotice } from './RecipeCardDisplay.jsx'
import UncertaintyBanner from './UncertaintyBanner.jsx'
import { buildPantryDepletionPlan } from '../../shared/pantry-planning.js'
import { formatIngredientLine, parseIngredientHeader } from '../../shared/ingredient-sections.js'
import { getNavigatorSteps } from '../../shared/recipe-process-graph.js'
import { inferStepVisionHint, formatVisionFeedback } from '../../shared/vision-coach.js'
import { detectEquipmentConflicts, normalizeMultiDishSession } from '../../shared/multi-dish.js'
import { useMealPlan } from './MealPlanContext.jsx'
import { loadCookSession, saveCookSession, clearCookSession } from './utils/cookSession.js'
import IngredientStateBoard from './IngredientStateBoard.jsx'
import {
  createIngredientStateTracker,
  applyStepTransition,
  patchEntityState,
  validateAction,
} from '../../shared/ingredient-state.js'

// ── Normalization helpers ─────────────────────────────────────────────────────

function normalizeIngredientEntries(ingredients) {
  if (!Array.isArray(ingredients)) return []
  const entries = []
  ingredients.forEach((ing, sourceIndex) => {
    if (ing === null || ing === undefined) return
    if (parseIngredientHeader(ing)) return
    const text = formatIngredientLine(ing).trim()
    if (text) entries.push({ text, sourceIndex })
  })
  return entries
}

function normalizeIngredients(ingredients) {
  return normalizeIngredientEntries(ingredients).map((entry) => entry.text)
}

function normalizeInstructions(instructions) {
  if (!Array.isArray(instructions)) return []
  return instructions.map((inst) => {
    if (typeof inst === 'string') return inst
    return inst.text || inst.name || JSON.stringify(inst)
  })
}

// ── Gesture emoji map ─────────────────────────────────────────────────────────

const GESTURE_EMOJI = {
  Victory:     '✌️',
  Thumb_Up:    '👍',
  Thumb_Down:  '👎',
  Pointing_Up: '☝️',
}

// ── Timer parsing ─────────────────────────────────────────────────────────────

const TIME_REGEX = /(\d+)(?:-(\d+))?\s*(second|minute|min|hour|hr)s?/gi

function parseTimeToSeconds(value, rangeMax, unit) {
  const n = rangeMax != null ? parseInt(rangeMax) : parseInt(value)
  const u = unit.toLowerCase()
  if (u === 'second') return n
  if (u === 'minute' || u === 'min') return n * 60
  if (u === 'hour' || u === 'hr') return n * 3600
  return n * 60
}

// Returns [{startIndex, endIndex, label, seconds}]
function parseStepTimers(stepText) {
  const results = []
  TIME_REGEX.lastIndex = 0
  let m
  while ((m = TIME_REGEX.exec(stepText)) !== null) {
    const [full, val, rangeMax, unit] = m
    const seconds = parseTimeToSeconds(val, rangeMax || null, unit)
    results.push({
      startIndex: m.index,
      endIndex: m.index + full.length,
      label: full,
      seconds,
    })
  }
  return results
}

// Returns React nodes — text split around timer <button> elements
function renderStepWithTimers(stepText, stepIndex, activeTimers, onTimerStart) {
  const timers = parseStepTimers(stepText)
  if (timers.length === 0) return stepText

  const nodes = []
  let cursor = 0
  timers.forEach((t, matchIdx) => {
    if (t.startIndex > cursor) {
      nodes.push(stepText.slice(cursor, t.startIndex))
    }
    const id = `timer-${stepIndex}-${matchIdx}`
    const isActive = id in activeTimers
    nodes.push(
      <button
        key={id}
        id={id}
        className={`cn-timer-btn${isActive ? ' cn-timer-btn--active' : ''}`}
        disabled={isActive}
        onClick={() => !isActive && onTimerStart(id, t.label, t.seconds)}
        title={isActive ? 'Timer running' : `Start ${t.label} timer`}
        aria-label={isActive ? `${t.label} timer running` : `Start ${t.label} timer`}
      >
        <span aria-hidden="true">⏱</span> {t.label}
      </button>
    )
    cursor = t.endIndex
  })
  if (cursor < stepText.length) {
    nodes.push(stepText.slice(cursor))
  }
  return nodes
}

// ── Ingredient matching ───────────────────────────────────────────────────────

const QUANTITY_TOKENS = /^(\d+[\d/.,]*|[¼½¾⅓⅔⅛⅜⅝⅞]|tbsp|tsp|cup|oz|lb|g|kg|ml|l|liter|litre|tablespoon|teaspoon|pinch|handful|bunch|clove|cloves|can|cans|slice|slices|piece|pieces|sprig|sprigs)s?$/i

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Parse a single token to a numeric quantity value, or return null.
function parseQuantityToken(token) {
  const unicode = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1/3, '⅔': 2/3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875 }
  if (Object.prototype.hasOwnProperty.call(unicode, token)) return unicode[token]
  const frac = token.match(/^(\d+)\/(\d+)$/)
  if (frac) return parseInt(frac[1]) / parseInt(frac[2])
  // Handles "0.5", ".5", ".25", "200", "2", etc.
  const n = parseFloat(token)
  return isNaN(n) ? null : n
}

// Return the first numeric quantity found in an ingredient's token list, or null.
function extractIngredientQuantity(tokens) {
  for (const t of tokens) {
    const q = parseQuantityToken(t)
    if (q !== null) return q
  }
  return null
}

// Return the set of all numeric quantities mentioned in a step's text.
function extractStepQuantities(stepText) {
  const quantities = new Set()
  const unicode = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1/3, '⅔': 2/3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875 }
  for (const [ch, val] of Object.entries(unicode)) {
    if (stepText.includes(ch)) quantities.add(val)
  }
  // Match fractions (1/2), dot-led decimals (.5), and regular numbers (200, 2.5)
  const re = /\d+\/\d+|\.\d+|\d+(?:\.\d+)?/g
  let m
  while ((m = re.exec(stepText)) !== null) {
    const q = parseQuantityToken(m[0])
    if (q !== null) quantities.add(q)
  }
  return quantities
}

function matchIngredientsToStep(ingredients, stepText) {
  const lower = stepText.toLowerCase()
  const stepQuantities = extractStepQuantities(lower)
  return ingredients.map((ing) => {
    const tokens = ing.toLowerCase().split(/\s+/)
    // Drop leading quantity/unit tokens to get the ingredient name
    const nameTokens = tokens.filter((t) => !QUANTITY_TOKENS.test(t))
    const nameMatch =
      nameTokens.length > 0 &&
      nameTokens.some((token) => token.length > 2 && new RegExp(`\\b${escapeRegex(token)}\\b`).test(lower))
    if (!nameMatch) return { text: ing, relevant: false }
    // When the ingredient has a quantity AND the step mentions quantities,
    // only match if the ingredient's quantity appears among the step's quantities.
    // If the step mentions no quantities at all, accept all name matches (e.g. "add the sugar").
    const ingQuantity = extractIngredientQuantity(tokens)
    if (ingQuantity !== null && stepQuantities.size > 0) {
      const found = [...stepQuantities].some(q => Math.abs(q - ingQuantity) < 0.01)
      if (!found) return { text: ing, relevant: false }
    }
    return { text: ing, relevant: true }
  })
}

// ── Equipment extraction ──────────────────────────────────────────────────────

const EQUIPMENT_KEYWORDS = [
  'oven', 'microwave', 'stove', 'stovetop', 'grill', 'broiler',
  'bowl', 'mixing bowl', 'large bowl', 'small bowl', 'medium bowl',
  'pan', 'skillet', 'frying pan', 'saucepan', 'baking pan', 'sheet pan', 'baking sheet',
  'pot', 'stockpot', 'dutch oven',
  'whisk', 'spatula', 'wooden spoon', 'ladle',
  'knife', 'cutting board', 'chopping board',
  'colander', 'strainer', 'sieve',
  'blender', 'food processor', 'stand mixer', 'hand mixer',
  'grater', 'zester', 'peeler',
  'measuring cup', 'measuring spoon',
  'wire rack', 'cooling rack',
  'roasting pan', 'casserole dish', 'baking dish',
  'thermometer',
]

function extractEquipment(instructions) {
  const allText = instructions.join(' ').toLowerCase()
  return EQUIPMENT_KEYWORDS.filter((eq) => allText.includes(eq))
}

// ── Ingredient categorization ─────────────────────────────────────────────────

const INGREDIENT_CATEGORIES = [
  {
    label: 'Chop / dice / mince',
    keywords: [
      'onion', 'shallot', 'garlic', 'leek', 'scallion', 'green onion', 'chive',
      'celery', 'carrot', 'tomato', 'cherry tomato',
      'zucchini', 'courgette', 'squash', 'pumpkin',
      'mushroom', 'shiitake', 'portobello', 'cremini',
      'bell pepper', 'jalapeño', 'jalapeno', 'serrano', 'habanero', 'poblano',
      'chili pepper', 'chilli pepper',
      'ginger', 'fennel', 'cucumber', 'eggplant', 'aubergine',
      'broccoli', 'cauliflower', 'broccolini',
      'brussels sprout', 'asparagus',
      'green bean', 'string bean', 'corn',
      'avocado', 'mango', 'pineapple', 'apple', 'pear',
      'beet', 'beetroot', 'turnip', 'parsnip',
      'cabbage', 'bok choy', 'kale', 'collard', 'chard', 'spinach',
      'parsley', 'cilantro', 'coriander leaf', 'basil', 'mint',
      'dill', 'tarragon', 'chives',
      'walnut', 'almond', 'pecan', 'cashew', 'pistachio', 'hazelnut', 'peanut',
      'chocolate', 'sun-dried tomato', 'artichoke', 'radish',
    ],
  },
  {
    label: 'Peel',
    keywords: [
      'potato', 'sweet potato', 'yam',
      'rutabaga', 'celeriac', 'kohlrabi',
    ],
  },
  {
    label: 'Wash & dry',
    keywords: [
      'lettuce', 'romaine', 'iceberg', 'arugula', 'watercress',
      'endive', 'radicchio', 'frisée',
      'berry', 'berries', 'strawberry', 'blueberry', 'raspberry',
      'blackberry', 'cranberry', 'grape', 'cherry',
    ],
  },
  {
    label: 'Marinate / temper',
    keywords: [
      'chicken', 'beef', 'pork', 'lamb', 'turkey', 'veal', 'duck',
      'fish', 'salmon', 'tuna', 'cod', 'halibut', 'tilapia', 'trout',
      'bass', 'snapper', 'swordfish', 'mackerel',
      'shrimp', 'prawn', 'scallop', 'crab', 'lobster', 'clam', 'mussel',
      'tofu', 'tempeh', 'seitan',
      'steak', 'tenderloin', 'fillet', 'loin', 'breast', 'thigh',
      'ground beef', 'ground pork', 'ground turkey', 'ground chicken',
      'egg',
    ],
  },
  {
    label: 'Measure',
    keywords: [
      'flour', 'sugar', 'brown sugar', 'powdered sugar',
      'salt', 'oil', 'olive oil', 'butter',
      'milk', 'cream', 'buttermilk', 'coconut milk', 'almond milk',
      'broth', 'stock',
      'vinegar', 'balsamic', 'soy sauce', 'fish sauce', 'worcestershire',
      'hot sauce', 'hoisin', 'oyster sauce', 'teriyaki',
      'vanilla', 'extract',
      'baking soda', 'baking powder', 'yeast',
      'honey', 'maple syrup', 'molasses', 'corn syrup',
      'water', 'wine', 'beer', 'juice',
      'cumin', 'paprika', 'turmeric', 'coriander', 'cinnamon',
      'cardamom', 'nutmeg', 'allspice', 'cayenne', 'pepper flakes',
      'chili powder', 'curry powder', 'garam masala', "za'atar",
      'bay leaf', 'star anise', 'fennel seed',
      'sauce', 'paste', 'powder', 'syrup',
    ],
  },
]

const CATEGORY_PREP_MINUTES = {
  'Chop / dice / mince': 3,
  'Peel':                2,
  'Wash & dry':          1,
  'Marinate / temper':   5,
  'Measure':             0.5,
  'Other':               1,
}

function estimatePrepMinutes(ingredients) {
  const total = ingredients.reduce((sum, ing) => {
    const label = categorizeIngredient(ing)
    return sum + (CATEGORY_PREP_MINUTES[label] ?? 1)
  }, 0)
  return Math.max(1, Math.round(total))
}

function categorizeIngredient(text) {
  const lower = text.toLowerCase()
  for (const { label, keywords } of INGREDIENT_CATEGORIES) {
    if (keywords.some((kw) => lower.includes(kw))) return label
  }
  const hasUnit = lower.split(/\s+/).some((t) => QUANTITY_TOKENS.test(t))
  return hasUnit ? 'Measure' : 'Other'
}

function groupIngredients(ingredients) {
  const buckets = new Map()
  ingredients.forEach((text, index) => {
    const label = categorizeIngredient(text)
    if (!buckets.has(label)) buckets.set(label, [])
    buckets.get(label).push({ text, index })
  })
  const order = [...INGREDIENT_CATEGORIES.map((c) => c.label), 'Other']
  return order.filter((label) => buckets.has(label)).map((label) => ({
    label,
    items: buckets.get(label),
  }))
}

// ── Utility ───────────────────────────────────────────────────────────────────

function formatTime(secs) {
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

// ── Component ─────────────────────────────────────────────────────────────────

function matchGraphIngredients(graph, graphSteps, ingredients, stepIndex, fallbackText, sourceIndices = null) {
  const graphStep = graphSteps[stepIndex]
  if (!graphStep || !Array.isArray(graphStep.ingredientRefs) || graphStep.ingredientRefs.length === 0) {
    return matchIngredientsToStep(ingredients, fallbackText)
  }

  const refs = new Set(graphStep.ingredientRefs)
  const graphIngredients = graphStep.ingredients || []
  return ingredients.map((text, index) => {
    const originalIndex = Array.isArray(sourceIndices) ? sourceIndices[index] : index
    const relevant = graphIngredients.some((ingredient) => (
      refs.has(ingredient.id) && (
        ingredient.sourceIndex === originalIndex
        || ingredient.line === text
        || ingredient.name === text
        || (ingredient.name && text.toLocaleLowerCase().includes(ingredient.name.toLocaleLowerCase()))
      )
    ))
    return { text, relevant, index }
  })
}

export default function CookingNavigator({
  recipe,
  recipes: multiRecipesProp,
  onClose,
  pantryItems = [],
  pantryPlannerEnabled = false,
  onDepletePantry,
  onProposePantry,
  onCookFeedback,
}) {
  const multiDishEnabled = useFlag('multi-dish-navigator')
  const dishes = multiDishEnabled && Array.isArray(multiRecipesProp) && multiRecipesProp.length > 0
    ? normalizeMultiDishSession(multiRecipesProp)
    : normalizeMultiDishSession([recipe])

  const cookSessionStore = typeof window !== 'undefined' ? window.localStorage : null
  const savedCookSessionRef = useRef(undefined)
  if (savedCookSessionRef.current === undefined) {
    savedCookSessionRef.current = loadCookSession(cookSessionStore, recipe, dishes.length)
  }
  const savedCookSession = savedCookSessionRef.current
  const abandonCookSessionRef = useRef(false)
  const exitCookingRef = useRef(() => {})

  const [activeDishIndex, setActiveDishIndex] = useState(() => {
    const idx = savedCookSession?.activeDishIndex ?? 0
    return idx >= 0 && idx < dishes.length ? idx : 0
  })
  const [dishProgress, setDishProgress] = useState(() => (
    savedCookSession?.dishProgress || dishes.map(() => -1)
  )) // current step per dish

  const activeDish = dishes[activeDishIndex] || dishes[0]
  const processGraphFeatureEnabled = useFlag('recipe-process-graph-v1')
  const ingredientEntries = normalizeIngredientEntries(activeDish.ingredients)
  const ingredients = ingredientEntries.map((entry) => entry.text)
  const ingredientSourceIndices = ingredientEntries.map((entry) => entry.sourceIndex)
  // The API emits processGraph only for the server rollout, and the client
  // flag independently gates consumption. Legacy recipes retain the existing
  // text matcher and never pay a migration cost in the browser.
  const processGraphSteps = processGraphFeatureEnabled
    && activeDish.processGraph
    && activeDish.graphConfidence !== 'low'
    ? getNavigatorSteps(activeDish.processGraph)
    : []
  const instructions = processGraphSteps.length > 0
    ? processGraphSteps.map((step) => step.text)
    : normalizeInstructions(activeDish.instructions)
  const matchIngredientsForStep = (stepIndex, fallbackText) => matchGraphIngredients(
    activeDish.processGraph,
    processGraphSteps,
    ingredients,
    stepIndex,
    fallbackText,
    ingredientSourceIndices,
  )
  const hardAllergens = activeDish.appliedConstraints?.hardAllergens
    || activeDish.appliedConstraints?.hard_allergens
    || recipe?.appliedConstraints?.hardAllergens
    || []
  const total = instructions.length
  const mealPlanContext = useMealPlan() // Might be null if outside planner

  const currentStep = dishProgress[activeDishIndex] ?? -1
  const setCurrentStep = useCallback((valOrFn) => {
    setDishProgress((prev) => {
      const next = [...prev]
      const current = next[activeDishIndex] ?? -1
      const updated = typeof valOrFn === 'function' ? valOrFn(current) : valOrFn
      next[activeDishIndex] = updated
      return next
    })
  }, [activeDishIndex])

  const [usedIngredients, setUsedIngredients] = useState(() => new Set(savedCookSession?.usedIngredients || []))
  const [activeTimers, setActiveTimers] = useState(() => savedCookSession?.timers || {}) // { id: { label, totalSeconds, remainingSeconds, isPaused, isDone, endsAt } }
  const timerIntervalsRef = useRef({}) // { id: countdownIntervalId }
  const soundIntervalsRef = useRef({})  // { id: soundRepeatIntervalId }
  const soundTimeoutsRef = useRef({})   // { id: soundAutoStopTimeoutId }
  const audioCtxRef = useRef(null)
  const alarmedTimerIdsRef = useRef(new Set())
  const originalTitleRef = useRef(typeof document !== 'undefined' ? document.title : '')

  const voiceControlEnabled = useFlag('voice-control')
  const gestureSupportEnabled = useFlag('gesture-support')
  const dictationEnabled = useFlag('dictation')
  const visionAssistEnabled = useFlag('navigator-vision-assist')
  const liveIngredientStateEnabled = useFlag('live-ingredient-state') || useFlag('live_ingredient_state_v1')

  const [ingredientTrackers, setIngredientTrackers] = useState(() => {
    return dishes.map((d) =>
      createIngredientStateTracker({
        recipe: { ...d, ingredients: normalizeIngredients(d.ingredients) },
        ingredients: normalizeIngredients(d.ingredients),
        steps: d.instructions,
        equipment: extractEquipment(normalizeInstructions(d.instructions)),
      })
    )
  })
  const [isStateBoardCollapsed, setIsStateBoardCollapsed] = useState(false)
  const currentTracker = ingredientTrackers[activeDishIndex] || ingredientTrackers[0]

  useEffect(() => {
    if (liveIngredientStateEnabled && currentStep >= 0 && currentStep < total) {
      const stepText = instructions[currentStep] || ''
      setIngredientTrackers((prev) => {
        const next = [...prev]
        const active = next[activeDishIndex]
        if (active) {
          next[activeDishIndex] = applyStepTransition(active, currentStep, stepText)
        }
        return next
      })
    }
  }, [currentStep, activeDishIndex, liveIngredientStateEnabled])

  const stepActionWarning = (() => {
    if (!liveIngredientStateEnabled || currentStep < 0 || !currentTracker) return null
    const stepText = instructions[currentStep] || ''
    const lower = stepText.toLowerCase()
    let action = ''
    if (/\b(sear|seared|brown|browned)\b/.test(lower)) action = 'sear'
    else if (/\b(plate|plated|serve|served)\b/.test(lower)) action = 'plate'
    else if (/\b(slice|carve)\b/.test(lower)) action = 'slice'
    else if (/\b(cook|bake|roast|fry)\b/.test(lower)) action = 'cook'

    if (!action) return null
    const res = validateAction(currentTracker, { action })
    return res.valid ? null : res
  })()

  const handlePatchEntityState = useCallback((entityId, patch) => {
    setIngredientTrackers((prev) => {
      const next = [...prev]
      const active = next[activeDishIndex]
      if (active) {
        next[activeDishIndex] = patchEntityState(active, entityId, patch, 'user')
      }
      return next
    })
  }, [activeDishIndex])

  const handleAddStateEntity = useCallback((entity) => {
    setIngredientTrackers((prev) => {
      const next = [...prev]
      const active = next[activeDishIndex]
      if (active) {
        next[activeDishIndex] = {
          ...active,
          entities: [...active.entities, entity],
          history: [
            ...(active.history || []),
            {
              stepIndex: currentStep,
              stepText: 'user_added_entity',
              timestamp: Date.now(),
              changes: [
                {
                  entityId: entity.id,
                  name: entity.name,
                  type: entity.type,
                  previousState: null,
                  nextState: entity.state,
                  source: 'user',
                },
              ],
            },
          ],
        }
      }
      return next
    })
  }, [activeDishIndex, currentStep])

  const [visionAssistActive, setVisionAssistActive] = useState(false)
  const [visionCameraActive, setVisionCameraActive] = useState(false)
  const [visionStatus, setVisionStatus] = useState('idle') // 'idle' | 'analyzing' | 'done' | 'error'
  const [visionFeedback, setVisionFeedback] = useState(null) // { status, coaching, safety }
  const [visionOptInDismissed, setVisionOptInDismissed] = useState(false)
  const visionVideoRef = useRef(null)
  const visionStreamRef = useRef(null)

  const [handsFreeModeActive, setHandsFreeModeActive] = useState(false)
  const [voiceStatus, setVoiceStatus] = useState('idle') // 'idle' | 'listening' | 'unsupported'
  const recognitionRef = useRef(null)
  const {
    supported: speechSupported,
    voices: naturalVoices,
    voice: naturalVoice,
    selectVoice,
    speak,
    stop: stopSpeaking,
    isSpeaking,
  } = useNaturalVoice()
  const currentStepRef = useRef(currentStep)
  useEffect(() => { currentStepRef.current = currentStep }, [currentStep])

  const [gestureModeActive, setGestureModeActive] = useState(false)

  const [cookMenuOpen, setCookMenuOpen] = useState(false)
  const cookMenuRef = useRef(null)
  const cookMenuTriggerRef = useRef(null)
  const [showRecipe, setShowRecipe] = useState(false)
  const [completionOpen, setCompletionOpen] = useState(false)
  const [scheduleLeftover, setScheduleLeftover] = useState(false)
  const [depletionWorking, setDepletionWorking] = useState(false)
  const [depletionError, setDepletionError] = useState('')
  const [depletionEdits, setDepletionEdits] = useState({})
  const [cookRating, setCookRating] = useState(0)
  const [cookTags, setCookTags] = useState([])
  const cookSessionIdRef = useRef(null)
  if (!cookSessionIdRef.current) {
    const randomId = globalThis.crypto?.randomUUID?.()
    cookSessionIdRef.current = randomId || `cook-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
  const overlayRef = useRef(null)
  const previousFocusRef = useRef(null)
  const onCloseRef = useRef(onClose)
  const cookMenuOpenRef = useRef(cookMenuOpen)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])
  useEffect(() => { cookMenuOpenRef.current = cookMenuOpen }, [cookMenuOpen])

  // Treat cooking mode as a modal: move focus inside on entry, keep Tab
  // inside the overlay, and return focus to the control that opened it.
  useEffect(() => {
    previousFocusRef.current = document.activeElement
    const overlay = overlayRef.current
    const getFocusable = () => [...(overlay?.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ) || [])]
    const firstFocusable = getFocusable()[0]
    if (firstFocusable) firstFocusable.focus()
    else overlay?.focus()

    function handleDialogKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (cookMenuOpenRef.current) {
          closeCookMenu()
        }
        else exitCookingRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const focusable = getFocusable()
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleDialogKeyDown)
    return () => {
      document.removeEventListener('keydown', handleDialogKeyDown)
      const previous = previousFocusRef.current
      if (previous && document.contains(previous) && !overlay?.contains(previous)) previous.focus()
    }
    // This effect intentionally installs one modal-level listener per mount.
    // The ref keeps the latest close callback without resetting focus on renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const TEXT_SIZES = ['normal', 'large', 'xl']
  const [textSize, setTextSize] = useState(() => {
    const saved = localStorage.getItem('cn-text-size')
    return TEXT_SIZES.includes(saved) ? saved : 'normal'
  })
  function cycleTextSize() {
    setTextSize((prev) => {
      const next = TEXT_SIZES[(TEXT_SIZES.indexOf(prev) + 1) % TEXT_SIZES.length]
      localStorage.setItem('cn-text-size', next)
      return next
    })
  }
  const videoRef = useRef(null)
  const { isSupported: gestureSupported, status: gestureStatus, start: startGesture,
          stop: stopGesture, gestureProgress } =
    useGestureMode({
      videoRef,
      onNext: () => { autoMarkCurrentStepIngredients(); setCurrentStep((s) => Math.min(s + 1, total - 1)); playBeep() },
      onPrev: () => { setCurrentStep((s) => Math.max(s - 1, -1)); playBeepBack() },
    })

  useEffect(() => {
    if (!cookMenuOpen) return
    function handleClick(e) {
      if (cookMenuRef.current && !cookMenuRef.current.contains(e.target)) {
        setCookMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [cookMenuOpen])

  function handleIngredientToggle(index) {
    setUsedIngredients((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  function autoMarkCurrentStepIngredients() {
    const chips = matchIngredientsForStep(currentStepRef.current, instructions[currentStepRef.current] || '')
    const relevantIndices = chips.reduce((acc, chip, index) => {
      if (chip.relevant) acc.push(chip.index ?? index)
      return acc
    }, [])
    if (relevantIndices.length > 0) {
      setUsedIngredients((prev) => {
        const next = new Set(prev)
        relevantIndices.forEach((i) => next.add(i))
        return next
      })
    }
  }

  function closeCookMenu() {
    setCookMenuOpen(false)
    cookMenuTriggerRef.current?.focus()
  }

  const depletionPlan = pantryPlannerEnabled
    ? buildPantryDepletionPlan(recipe, pantryItems)
    : []

  function openCompletionReview() {
    const initialEdits = Object.fromEntries(
      depletionPlan.map((operation) => [String(operation.pantryItemId), {
        action: operation.action,
        remainingQuantity: operation.remainingQuantity ?? '',
      }])
    )
    setDepletionEdits(initialEdits)
    setDepletionError('')
    setCompletionOpen(true)
    if (depletionPlan.length > 0 && onProposePantry) {
      setDepletionWorking(true)
      void onProposePantry({
        recipeId: recipe?.id,
        cookSessionId: cookSessionIdRef.current,
        operations: depletionPlan,
      }).catch((error) => {
        setDepletionError(error instanceof Error ? error.message : 'Could not verify your pantry snapshot.')
      }).finally(() => setDepletionWorking(false))
    }
  }

  function updateDepletionEdit(pantryItemId, updates) {
    setDepletionEdits((current) => ({
      ...current,
      [String(pantryItemId)]: { ...current[String(pantryItemId)], ...updates },
    }))
  }

  function editedDepletionPlan() {
    return depletionPlan.flatMap((operation) => {
      const edit = depletionEdits[String(operation.pantryItemId)] || operation
      if (edit.action === 'skip') return []
      if (edit.action === 'remove') return [{ ...operation, action: 'remove', remainingQuantity: null }]

      const remaining = Number(edit.remainingQuantity)
      if (!Number.isFinite(remaining) || remaining < 0) {
        throw new Error(`Enter a valid remaining quantity for ${operation.ingredient}.`)
      }
      return [{
        ...operation,
        action: remaining > 0.0001 ? 'update' : 'remove',
        remainingQuantity: remaining > 0.0001 ? Math.round(remaining * 10000) / 10000 : null,
      }]
    })
  }

  async function finishCooking(updatePantry) {
    if (onCookFeedback) {
      void onCookFeedback({
        rating: cookRating > 0 ? cookRating : undefined,
        tags: cookTags.length > 0 ? cookTags : undefined,
      })
    }
    if (scheduleLeftover && mealPlanContext) {
      // Add to tomorrow's lunch as a simple heuristic
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const yyyy = tomorrow.getFullYear();
      const mm = String(tomorrow.getMonth() + 1).padStart(2, '0');
      const dd = String(tomorrow.getDate()).padStart(2, '0');
      const dateStr = `${yyyy}-${mm}-${dd}`;
      const leftoverRecipe = { ...recipe, id: recipe.id + '-leftover', name: recipe.name + ' (Leftovers)', isLeftover: true };
      mealPlanContext.addMeal(dateStr, 'lunch', leftoverRecipe);
    }
    if (updatePantry && depletionPlan.length > 0 && onDepletePantry) {
      let operations
      try {
        operations = editedDepletionPlan()
      } catch (error) {
        setDepletionError(error instanceof Error ? error.message : 'Enter valid pantry quantities.')
        return
      }
      setDepletionWorking(true)
      setDepletionError('')
      try {
        if (operations.length > 0) {
          if (onProposePantry) {
            await onDepletePantry(operations, {
              recipeId: recipe?.id,
              cookSessionId: cookSessionIdRef.current,
            })
          } else {
            await onDepletePantry(operations)
          }
        }
      } catch (error) {
        setDepletionError(error instanceof Error ? error.message : 'Could not update your pantry.')
        setDepletionWorking(false)
        return
      }
      setDepletionWorking(false)
    }
    safeClose()
  }

  function safeClose() {
    const now = Date.now()
    const runningTimers = Object.values(activeTimers).filter(t => {
      if (t.isDone) return false
      if (!t.isPaused && t.endsAt != null) return t.endsAt > now
      return t.remainingSeconds > 0
    })
    if (runningTimers.length > 0) {
      const confirmed = window.confirm(`You have ${runningTimers.length} active timer${runningTimers.length > 1 ? 's' : ''} running. Are you sure you want to exit cooking mode?`)
      if (!confirmed) return
    }
    abandonCookSessionRef.current = true
    try {
      clearCookSession(cookSessionStore, recipe)
    } catch {
      // A failed remove must not block closing cooking mode.
    }
    onClose()
  }
  exitCookingRef.current = safeClose

  function toggleGestureMode() {
    if (gestureModeActive) {
      stopGesture()
      setGestureModeActive(false)
    } else {
      startGesture()
      setGestureModeActive(true)
    }
  }

  const stopVisionCamera = useCallback(() => {
    if (visionStreamRef.current) {
      visionStreamRef.current.getTracks().forEach(track => track.stop())
      visionStreamRef.current = null
    }
    setVisionCameraActive(false)
  }, [])

  const startVisionCamera = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        setVisionStatus('error')
        return
      }
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      visionStreamRef.current = stream
      if (visionVideoRef.current) {
        visionVideoRef.current.srcObject = stream
      }
      setVisionCameraActive(true)
    } catch {
      setVisionStatus('error')
    }
  }, [])

  const performVisionCheck = useCallback(async (hint) => {
    if (!hint) return
    setVisionStatus('analyzing')
    if (!visionCameraActive) {
      await startVisionCamera()
    }
    // Simulate warm on-device / worker inference pass
    setTimeout(() => {
      const feedback = formatVisionFeedback({
        status: 'on_target',
        coaching: hint.promptScaffold || 'Surface browning and doneness look right on target.',
        thermometerRequired: Boolean(hint.thermometerRequired),
      })
      setVisionFeedback(feedback)
      setVisionStatus('done')
    }, 600)
  }, [visionCameraActive, startVisionCamera])

  const getOrUnlockAudioContext = useCallback(() => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      if (!AudioCtx) return null
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioCtx()
      }
      const ctx = audioCtxRef.current
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const res = ctx.resume()
        if (res && typeof res.catch === 'function') res.catch(() => {})
      }
      return ctx
    } catch {
      return null
    }
  }, [])

  function playBeep() {
    try {
      const ctx = getOrUnlockAudioContext()
      if (!ctx) return
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.frequency.value = 800
      osc.type = 'sine'
      gain.gain.setValueAtTime(0.3, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.6)
      osc.start(ctx.currentTime)
      osc.stop(ctx.currentTime + 0.6)
    } catch {}
  }

  function playBeepBack() {
    try {
      const ctx = getOrUnlockAudioContext()
      if (!ctx) return
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.type = 'sine'
      osc.frequency.setValueAtTime(600, ctx.currentTime)
      osc.frequency.exponentialRampToValueAtTime(300, ctx.currentTime + 0.4)
      gain.gain.setValueAtTime(0.3, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4)
      osc.start(ctx.currentTime)
      osc.stop(ctx.currentTime + 0.4)
    } catch {}
  }

  function startRepeatingSound(id) {
    clearInterval(soundIntervalsRef.current[id])
    clearTimeout(soundTimeoutsRef.current[id])
    playBeep()
    soundIntervalsRef.current[id] = setInterval(playBeep, 2000)
    // Auto-stop after 2 minutes
    soundTimeoutsRef.current[id] = setTimeout(() => {
      clearInterval(soundIntervalsRef.current[id])
      delete soundIntervalsRef.current[id]
      delete soundTimeoutsRef.current[id]
    }, 120000)
  }

  function stopSound(id) {
    clearInterval(soundIntervalsRef.current[id])
    delete soundIntervalsRef.current[id]
    clearTimeout(soundTimeoutsRef.current[id])
    delete soundTimeoutsRef.current[id]
  }

  const syncTimersWithClock = useCallback((targetId = null) => {
    const now = Date.now()
    setActiveTimers((prev) => {
      let changed = false
      const next = { ...prev }
      const ids = targetId ? (prev[targetId] ? [targetId] : []) : Object.keys(prev)
      for (const id of ids) {
        const timer = prev[id]
        if (!timer || timer.isPaused || timer.isDone) continue
        const endsAt = timer.endsAt != null ? timer.endsAt : now + timer.remainingSeconds * 1000
        const remaining = Math.max(0, Math.ceil((endsAt - now) / 1000))
        if (remaining <= 0) {
          clearInterval(timerIntervalsRef.current[id])
          delete timerIntervalsRef.current[id]
          next[id] = { ...timer, remainingSeconds: 0, endsAt, isDone: true, isPaused: false }
          changed = true
        } else if (remaining !== timer.remainingSeconds || timer.endsAt == null) {
          next[id] = { ...timer, remainingSeconds: remaining, endsAt }
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [])

  // Cleanup all intervals, audio, title, and streams on unmount
  useEffect(() => {
    const baseTitle = originalTitleRef.current
    return () => {
      Object.values(timerIntervalsRef.current).forEach(clearInterval)
      Object.values(soundIntervalsRef.current).forEach(clearInterval)
      Object.values(soundTimeoutsRef.current).forEach(clearTimeout)
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed' && typeof audioCtxRef.current.close === 'function') {
        try {
          const res = audioCtxRef.current.close()
          if (res && typeof res.catch === 'function') res.catch(() => {})
        } catch {}
        audioCtxRef.current = null
      }
      if (typeof document !== 'undefined') {
        document.title = baseTitle
      }
      if (visionStreamRef.current) {
        visionStreamRef.current.getTracks().forEach(track => track.stop())
      }
    }
  }, [])

  // Re-sync running timers against wall-clock time when tab/screen wakes up
  useEffect(() => {
    function handleWakeSync() {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      syncTimersWithClock()
    }
    document.addEventListener('visibilitychange', handleWakeSync)
    window.addEventListener('focus', handleWakeSync)
    return () => {
      document.removeEventListener('visibilitychange', handleWakeSync)
      window.removeEventListener('focus', handleWakeSync)
    }
  }, [syncTimersWithClock])

  // Trigger completion alarm/vibration once per done timer and mirror state to document.title
  useEffect(() => {
    const entries = Object.entries(activeTimers)
    for (const [id, timer] of entries) {
      if (timer.isDone && !alarmedTimerIdsRef.current.has(id)) {
        alarmedTimerIdsRef.current.add(id)
        startRepeatingSound(id)
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          try {
            navigator.vibrate([200, 100, 200])
          } catch {}
        }
      }
    }
    for (const id of Array.from(alarmedTimerIdsRef.current)) {
      if (!activeTimers[id]) {
        alarmedTimerIdsRef.current.delete(id)
      }
    }

    if (typeof document !== 'undefined') {
      const baseTitle = originalTitleRef.current
      if (entries.length === 0) {
        document.title = baseTitle
      } else {
        const doneEntry = entries.find(([, t]) => t.isDone)
        if (doneEntry) {
          const [, t] = doneEntry
          document.title = baseTitle ? `⏰ ${t.label} done — ${baseTitle}` : `⏰ ${t.label} done`
        } else {
          const running = entries
            .map(([, t]) => t)
            .filter((t) => !t.isPaused)
            .sort((a, b) => a.remainingSeconds - b.remainingSeconds)
          const featured = running[0] || entries[0][1]
          const prefix = `${featured.isPaused ? '⏸ ' : '⏱ '}${formatTime(featured.remainingSeconds)} ${featured.label}`
          document.title = baseTitle ? `${prefix} — ${baseTitle}` : prefix
        }
      }
    }
  }, [activeTimers])
  useEffect(() => {
    if (abandonCookSessionRef.current) return
    try {
      saveCookSession(cookSessionStore, recipe, {
        dishProgress,
        activeDishIndex,
        usedIngredients,
        timers: activeTimers,
      })
    } catch {
      // Storage full or denied: keep cooking from in-memory state.
    }
  }, [dishProgress, activeDishIndex, usedIngredients, activeTimers, recipe, cookSessionStore])

  function startInterval(id) {
    clearInterval(timerIntervalsRef.current[id])
    timerIntervalsRef.current[id] = setInterval(() => {
      syncTimersWithClock(id)
    }, 1000)
  }

  function handleTimerStart(id, label, seconds) {
    getOrUnlockAudioContext()
    const safeSeconds = Math.max(0, Number(seconds) || 0)
    const endsAt = Date.now() + safeSeconds * 1000
    const isDone = safeSeconds <= 0
    setActiveTimers((prev) => ({
      ...prev,
      [id]: { label, totalSeconds: safeSeconds, remainingSeconds: safeSeconds, endsAt, isPaused: false, isDone },
    }))
    if (!isDone) {
      startInterval(id)
    }
  }

  function handleTimerPause(id) {
    clearInterval(timerIntervalsRef.current[id])
    delete timerIntervalsRef.current[id]
    setActiveTimers((prev) => {
      const timer = prev[id]
      if (!timer || timer.isDone) return prev
      const remainingSeconds = timer.endsAt != null
        ? Math.max(0, Math.ceil((timer.endsAt - Date.now()) / 1000))
        : timer.remainingSeconds
      return { ...prev, [id]: { ...timer, remainingSeconds, endsAt: null, isPaused: true } }
    })
  }

  function handleTimerResume(id) {
    getOrUnlockAudioContext()
    setActiveTimers((prev) => {
      const timer = prev[id]
      if (!timer || timer.isDone) return prev
      const remaining = Math.max(0, timer.remainingSeconds)
      if (remaining <= 0) {
        return { ...prev, [id]: { ...timer, remainingSeconds: 0, endsAt: null, isPaused: false, isDone: true } }
      }
      return { ...prev, [id]: { ...timer, isPaused: false, endsAt: Date.now() + remaining * 1000 } }
    })
    startInterval(id)
  }

  function handleTimerStop(id) {
    clearInterval(timerIntervalsRef.current[id])
    delete timerIntervalsRef.current[id]
    stopSound(id)
    alarmedTimerIdsRef.current.delete(id)
    setActiveTimers((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  // Restart countdowns for timers that were running when the session was
  // restored or the component mounted. Deliberately not guarded by a lifetime
  // ref: under React.StrictMode the mount effects run, the cleanup below clears
  // the intervals, and the effect runs again. An early-return guard would leave
  // the second run doing nothing, freezing restored timers until a manual
  // pause/resume.
  useEffect(() => {
    Object.entries(activeTimers).forEach(([id, timer]) => {
      if (!timer.isPaused && !timer.isDone && timer.endsAt != null) {
        startInterval(id)
      }
    })
    return () => {
      Object.values(timerIntervalsRef.current).forEach(clearInterval)
      timerIntervalsRef.current = {}
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function handleVoiceResult(transcript) {
    const cmd = transcript.toLowerCase().trim()
    if (cmd.includes('next')) {
      autoMarkCurrentStepIngredients()
      setCurrentStep((s) => Math.min(s + 1, total - 1))
    } else if (cmd.includes('back') || cmd.includes('prev')) {
      setCurrentStep((s) => Math.max(s - 1, -1))
    } else if (cmd.includes('read')) {
      speakCurrentStep()
    } else if (cmd.includes('stop') || cmd.includes('close') || cmd.includes('exit') || cmd.includes('done')) {
      stopHandsFreeMode()
      safeClose()
    }
  }

  function startHandsFreeMode() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SpeechRecognition) {
      setVoiceStatus('unsupported')
      setHandsFreeModeActive(true)
      return
    }
    const recognition = new SpeechRecognition()
    recognition.continuous = true
    recognition.interimResults = false
    recognition.lang = 'en-US'
    recognition.onresult = (e) => {
      const transcript = Array.from(e.results)
        .slice(e.resultIndex)
        .map((r) => r[0].transcript)
        .join(' ')
      handleVoiceResult(transcript)
    }
    recognition.onerror = () => {
      setVoiceStatus('idle')
    }
    recognition.onend = () => {
      // Auto-restart if still active (browser stops after silence)
      if (recognitionRef.current === recognition) {
        try { recognition.start() } catch {}
      }
    }
    recognitionRef.current = recognition
    try {
      recognition.start()
      setVoiceStatus('listening')
      setHandsFreeModeActive(true)
    } catch {
      setVoiceStatus('unsupported')
      setHandsFreeModeActive(true)
    }
  }

  function stopHandsFreeMode() {
    if (recognitionRef.current) {
      recognitionRef.current.onend = null
      recognitionRef.current.stop()
      recognitionRef.current = null
    }
    setVoiceStatus('idle')
    setHandsFreeModeActive(false)
  }

  function toggleHandsFreeMode() {
    if (handsFreeModeActive) {
      stopHandsFreeMode()
    } else {
      startHandsFreeMode()
    }
  }

  // Stop voice on unmount
  useEffect(() => () => stopHandsFreeMode(), [])

  function speakCurrentStep() {
    const step = currentStepRef.current
    if (step === -1) {
      speak('Mise en place. Gather and prepare all your ingredients and equipment before you start cooking.')
      return
    }
    const stepInstructions = instructions[step] || ''
    const relevantIngredients = matchIngredientsForStep(step, stepInstructions)
      .filter((c) => c.relevant)
      .map((c) => c.text)
    const ingredientLine = relevantIngredients.length > 0
      ? ` Ingredients for this step: ${relevantIngredients.join(', ')}.`
      : ''
    speak(`Step ${step + 1} of ${total}. ${stepInstructions}.${ingredientLine}`)
  }

  // Cancel speech and clear step-specific vision feedback when navigating steps
  useEffect(() => {
    stopSpeaking()
    setVisionFeedback(null)
    setVisionStatus('idle')
  }, [currentStep, stopSpeaking])

  const stepText = instructions[currentStep] || ''
  const currentVisionHint = inferStepVisionHint(stepText)
  const timerEntries = Object.entries(activeTimers)
  const chipData = matchIngredientsForStep(currentStep, stepText)
  const relevantChips = chipData.filter((c) => c.relevant)
  const allChips = processGraphSteps.length > 0 ? relevantChips : chipData
  const equipment = extractEquipment(instructions)

  return (
    <div ref={overlayRef} className="cn-overlay" role="dialog" aria-modal="true" aria-label="Cooking navigator" tabIndex={-1}>
      <div className={`cn-card${textSize !== 'normal' ? ` cn-card--text-${textSize}` : ''}`}>

        {/* Hidden video element for gesture-mode camera capture */}
        <video ref={videoRef} className="cn-gesture-video" autoPlay playsInline muted aria-hidden="true" />
        {/* Video element for vision-assist camera check */}
        <video ref={visionVideoRef} className="cn-gesture-video" autoPlay playsInline muted aria-hidden="true" />

        {/* Assertive timer completion alert */}
        {timerEntries.some(([, t]) => t.isDone) && (
          <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
            {timerEntries
              .filter(([, t]) => t.isDone)
              .map(([, t]) => `${t.label} timer finished`)
              .join('. ')}
          </div>
        )}

        {/* Floating timer strip */}
        {timerEntries.length > 0 && (
          <div className="cn-timer-strip">
            {timerEntries.map(([id, timer]) => (
              <div
                key={id}
                className={`cn-timer-pill${timer.isPaused ? ' cn-timer-pill--paused' : ''}${timer.isDone ? ' cn-timer-pill--done' : ''}`}
              >
                <span className="cn-timer-pill-label">{timer.label}</span>
                <span className="cn-timer-pill-time">{formatTime(timer.remainingSeconds)}</span>
                {timer.isDone ? (
                  <button className="cn-timer-pill-action" onClick={() => handleTimerStop(id)} title="Dismiss" aria-label={`Dismiss ${timer.label} timer`}>✓</button>
                ) : timer.isPaused ? (
                  <button className="cn-timer-pill-action" onClick={() => handleTimerResume(id)} title="Resume" aria-label={`Resume ${timer.label} timer`}>{'▶\uFE0E'}</button>
                ) : (
                  <button className="cn-timer-pill-action" onClick={() => handleTimerPause(id)} title="Pause" aria-label={`Pause ${timer.label} timer`}>{'⏸\uFE0E'}</button>
                )}
                <button className="cn-timer-pill-stop" onClick={() => handleTimerStop(id)} title="Stop timer" aria-label={`Stop ${timer.label} timer`}>✕</button>
              </div>
            ))}
          </div>
        )}

        {/* Multi-dish tab selector */}
        {dishes.length > 1 && (
          <div className="cn-dish-tabs" role="tablist" aria-label="Dishes being cooked">
            {dishes.map((d, idx) => {
              const isActive = idx === activeDishIndex
              const prog = dishProgress[idx] ?? -1
              const dTotal = normalizeInstructions(d.instructions).length
              return (
                <button
                  key={d.id}
                  role="tab"
                  aria-selected={isActive}
                  className={`cn-dish-tab${isActive ? ' cn-dish-tab--active' : ''}`}
                  onClick={() => setActiveDishIndex(idx)}
                >
                  <span className="cn-dish-tab-name">{d.name}</span>
                  <span className="cn-dish-tab-badge">
                    {prog === -1 ? 'Mise' : `${prog + 1}/${dTotal}`}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* Multi-dish equipment conflict warning */}
        {dishes.length > 1 && (() => {
          const activeSteps = dishes.map((d, idx) => ({
            recipeName: d.name,
            stepIndex: dishProgress[idx] ?? -1,
            stepText: dishProgress[idx] >= 0 ? normalizeInstructions(d.instructions)[dishProgress[idx]] || '' : '',
          })).filter(s => s.stepText)
          const conflicts = detectEquipmentConflicts(activeSteps)
          if (conflicts.length === 0) return null
          return (
            <div className="cn-equipment-conflict-bar" role="alert">
              <strong>⚠️ Equipment Notice:</strong> {conflicts.map(c => c.message).join(' ')}
            </div>
          )
        })()}

        {/* Header */}
        <div className="cn-header">
          <span className="cn-step-counter">
            {currentStep === -1 ? <>Mise en Place <span className="cn-mise-translation">— everything in its place</span></> : `Step ${currentStep + 1} of ${total}`}
          </span>
          <div className="cn-header-actions">
            <button
              className={`cn-hands-free-btn${showRecipe ? ' cn-hands-free-btn--active' : ''}`}
              onClick={() => setShowRecipe(o => !o)}
              title={showRecipe ? 'Back to steps' : 'View full recipe'}
              aria-pressed={showRecipe}
              aria-label={showRecipe ? 'Back to cooking steps' : 'View full recipe'}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
                <line x1="16" y1="13" x2="8" y2="13"/>
                <line x1="16" y1="17" x2="8" y2="17"/>
                <polyline points="10 9 9 9 8 9"/>
              </svg>
            </button>
            <div className="action-menu" ref={cookMenuRef}>
              <button
                ref={cookMenuTriggerRef}
                className="cn-hands-free-btn"
                onClick={() => {
                  if (cookMenuOpen) closeCookMenu()
                  else setCookMenuOpen(true)
                }}
                title="Options"
                aria-label="Open options menu"
                aria-haspopup="menu"
                aria-expanded={cookMenuOpen}
                aria-controls={cookMenuOpen ? "cooking-options-menu" : undefined}
              >
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>
                </svg>
              </button>
              {cookMenuOpen && (
                <div id="cooking-options-menu" className="action-menu-dropdown" role="menu" aria-label="Cooking options">
                  <button
                    className="action-menu-item"
                    role="menuitem"
                    onClick={() => { setCookMenuOpen(false); safeClose(); }}
                    title="Exit cooking mode"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M18 6L6 18M6 6l12 12"/>
                    </svg>
                    Close
                  </button>
                  {speechSupported && (
                    <button
                      className={`action-menu-item${isSpeaking ? ' active' : ''}`}
                      role="menuitem"
                      onClick={() => { closeCookMenu(); isSpeaking ? stopSpeaking() : speakCurrentStep(); }}
                      title={isSpeaking ? 'Stop reading' : 'Read step aloud'}
                      aria-label={isSpeaking ? 'Stop reading aloud' : 'Read step aloud'}
                      aria-pressed={isSpeaking}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                        <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                        <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
                      </svg>
                      {isSpeaking ? 'Stop reading' : 'Read aloud'}
                    </button>
                  )}
                  <button
                    className={`action-menu-item${textSize !== 'normal' ? ' active' : ''}`}
                    role="menuitem"
                    onClick={() => { cycleTextSize(); closeCookMenu(); }}
                    title={`Text size: ${textSize}. Click to increase.`}
                    aria-label={`Text size ${textSize}, click to cycle`}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M4 7V4h16v3M9 20h6M12 4v16"/>
                    </svg>
                    Text size: {textSize === 'normal' ? 'A' : textSize === 'large' ? 'A+' : 'A++'}
                  </button>
                  {speechSupported && naturalVoices.length > 1 && (
                    <div className="action-menu-item cn-voice-picker" role="none">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M12 1a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
                        <path d="M19 10v1a7 7 0 0 1-14 0v-1"/>
                        <line x1="12" y1="18" x2="12" y2="22"/>
                      </svg>
                      <label className="cn-voice-picker-label" htmlFor="cn-voice-select">Voice</label>
                      <select
                        id="cn-voice-select"
                        className="cn-voice-select"
                        value={naturalVoice?.voiceURI || ''}
                        onChange={(e) => {
                          stopSpeaking()
                          selectVoice(e.target.value)
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {naturalVoices.map((v) => (
                          <option key={v.voiceURI} value={v.voiceURI}>{v.name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  {voiceControlEnabled && dictationEnabled && (
                    <button
                      className={`action-menu-item${handsFreeModeActive ? ' active' : ''}`}
                      role="menuitem"
                      onClick={() => { closeCookMenu(); toggleHandsFreeMode(); }}
                      title={handsFreeModeActive ? 'Stop hands-free mode' : 'Start hands-free voice navigation'}
                      aria-label={handsFreeModeActive ? 'Stop hands-free voice navigation' : 'Start hands-free voice navigation'}
                      aria-pressed={handsFreeModeActive}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
                        <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
                        <line x1="12" y1="19" x2="12" y2="23"/>
                        <line x1="8" y1="23" x2="16" y2="23"/>
                      </svg>
                      {handsFreeModeActive ? 'Stop hands-free' : 'Hands-free voice'}
                    </button>
                  )}
                  {gestureSupportEnabled && gestureSupported && (
                    <button
                      className={`action-menu-item${gestureModeActive ? ' active' : ''}`}
                      role="menuitem"
                      onClick={() => { closeCookMenu(); toggleGestureMode(); }}
                      title={gestureModeActive ? 'Stop gesture mode' : 'Wave to navigate steps'}
                      aria-label={gestureModeActive ? 'Stop gesture mode' : 'Start gesture navigation'}
                      aria-pressed={gestureModeActive}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M18 11V6a2 2 0 00-4 0v5"/>
                        <path d="M14 10V4a2 2 0 00-4 0v6"/>
                        <path d="M10 10.5V6a2 2 0 00-4 0v8"/>
                        <path d="M18 11a2 2 0 012 2v1a8 8 0 01-16 0v-3"/>
                      </svg>
                      {gestureModeActive ? 'Stop gestures' : 'Gesture mode'}
                    </button>
                  )}
                  {visionAssistEnabled && (
                    <button
                      className={`action-menu-item${visionAssistActive ? ' active' : ''}`}
                      role="menuitem"
                      onClick={() => {
                        closeCookMenu()
                        setVisionAssistActive(v => !v)
                      }}
                      title={visionAssistActive ? 'Disable Vision Assist' : 'Enable Visual Doneness Assist'}
                      aria-label={visionAssistActive ? 'Disable Visual Assist' : 'Enable Visual Assist'}
                      aria-pressed={visionAssistActive}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                        <circle cx="12" cy="13" r="4"/>
                      </svg>
                      {visionAssistActive ? 'Stop Visual Assist' : 'Visual Assist'}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Gesture Target Lock overlay — shown while user holds a recognised gesture */}
        {gestureSupportEnabled && gestureStatus === 'active' && gestureProgress && (
          <div className="cn-gesture-lock" aria-live="assertive" aria-atomic="true">
            <div className="cn-gesture-lock-ring-wrap">
              <svg className="cn-gesture-lock-ring" viewBox="0 0 56 56" aria-hidden="true">
                <circle cx="28" cy="28" r="24" className="cn-gesture-lock-track" />
                <circle
                  cx="28" cy="28" r="24"
                  className="cn-gesture-lock-fill"
                  style={{ strokeDashoffset: 150.8 * (1 - gestureProgress.progress) }}
                />
              </svg>
              <span className="cn-gesture-lock-icon" aria-hidden="true">
                {GESTURE_EMOJI[gestureProgress.gestureName] ?? '🖐️'}
              </span>
            </div>
            <span className="cn-gesture-lock-label">
              {gestureProgress.direction === 'next' ? 'Next Step' : 'Previous Step'}
            </span>
          </div>
        )}

        {/* Gesture mode status bar */}
        {gestureSupportEnabled && gestureModeActive && (
          <div
            className={`cn-gesture-bar${gestureStatus === 'active' ? ' cn-gesture-bar--active' : ''}`}
            role="status"
            aria-live="polite"
          >
            {gestureStatus === 'requesting' && <span>Allowing camera access…</span>}
            {gestureStatus === 'active' && (
              <>
                <span className="cn-gesture-dot" aria-hidden="true" />
                <span>Hold ✌️ or 👍 for Next · 👎 or ☝️ for Prev</span>
              </>
            )}
            {gestureStatus === 'denied' && <span>Camera access denied — use Prev / Next buttons</span>}
            {gestureStatus === 'unsupported' && <span>Gesture mode unavailable in this browser</span>}
          </div>
        )}

        {/* Hands-free status bar */}
        {voiceControlEnabled && dictationEnabled && handsFreeModeActive && (
          <div className={`cn-hands-free-bar${voiceStatus === 'listening' ? ' cn-hands-free-bar--listening' : ''}`} role="status" aria-live="polite">
            {voiceStatus === 'unsupported' ? (
              <span>Voice not supported — use Prev / Next buttons</span>
            ) : (
              <>
                <span className="cn-hands-free-dot" aria-hidden="true"/>
                <span>Listening — say &ldquo;next&rdquo;, &ldquo;back&rdquo;, &ldquo;read&rdquo;, or &ldquo;stop&rdquo;</span>
              </>
            )}
          </div>
        )}

        {/* Vision Assist Opt-In Banner */}
        {visionAssistEnabled && !visionAssistActive && !visionOptInDismissed && (
          <div className="cn-vision-optin-banner" role="region" aria-label="Visual Assist">
            <div className="cn-vision-optin-text">
              <strong>Turn on Visual Assist</strong>
              <span>Use your camera to check doneness, crust, and browning cues mid-cook.</span>
            </div>
            <div className="cn-vision-optin-actions">
              <button
                type="button"
                className="cn-vision-optin-btn"
                onClick={() => setVisionAssistActive(true)}
              >
                Enable
              </button>
              <button
                type="button"
                className="cn-vision-optin-dismiss"
                onClick={() => setVisionOptInDismissed(true)}
                aria-label="Dismiss visual assist recommendation"
              >
                ✕
              </button>
            </div>
          </div>
        )}

        <div className="cn-scroll-body">
        <AllergenSafetyNotice
          summary={recipe.allergenSummary}
          hardAllergens={hardAllergens}
          className="cn-allergen-notice"
        />
        <ProcessSafetyNotice
          summary={recipe.processSafetySummary}
          className="cn-process-notice"
        />
        {liveIngredientStateEnabled && currentTracker && (
          <IngredientStateBoard
            tracker={currentTracker}
            onPatchState={handlePatchEntityState}
            onAddEntity={handleAddStateEntity}
            warning={stepActionWarning}
            isCollapsed={isStateBoardCollapsed}
            onToggleCollapse={() => setIsStateBoardCollapsed((c) => !c)}
          />
        )}
        <UncertaintyBanner summary={recipe.uncertaintySummary} className="cn-uncertainty-notice" />
        {showRecipe ? (
          <div className="cn-recipe-panel">
            <RecipeCardDisplay recipe={recipe} />
          </div>
        ) : currentStep === -1 ? (
          <div className="cn-mise-en-place">
            <div className="cn-step-body">
              <p className="cn-step-text">
                Before you start cooking, read through the full recipe, then gather and prepare all
                ingredients and equipment below.
              </p>
            </div>
            {ingredients.length > 0 && (() => {
              const prepMins = estimatePrepMinutes(ingredients)
              const pct = Math.round((usedIngredients.size / ingredients.length) * 100)
              return (
                <div className="cn-mise-progress">
                  <div className="cn-mise-progress-label">
                    <span>Prep Time: ~{prepMins} min</span>
                    <span>{pct}% complete</span>
                  </div>
                  <div className="cn-mise-progress-track">
                    <div className="cn-mise-progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              )
            })()}
            {ingredients.length > 0 &&
              groupIngredients(ingredients).map(({ label, items }) => (
                <div key={label} className="cn-ingredients">
                  <span className="cn-ingredients-label">{label}</span>
                  <div className="cn-ingredient-chips">
                    {items.map(({ text, index }) => {
                      const isUsed = usedIngredients.has(index)
                      const className = [
                        'cn-ingredient-chip',
                        !isUsed ? 'cn-ingredient-chip--active' : '',
                        isUsed ? 'cn-ingredient-chip--used' : '',
                      ].filter(Boolean).join(' ')
                      return (
                        <button
                          key={index}
                          type="button"
                          className={className}
                          onClick={() => handleIngredientToggle(index)}
                          title={isUsed ? 'Mark as not prepared' : 'Mark as prepared'}
                          aria-pressed={isUsed}
                        >
                          {text}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))
            }
            {equipment.length > 0 && (
              <div className="cn-ingredients">
                <span className="cn-ingredients-label">Equipment needed</span>
                <ul className="cn-equipment-list">
                  {equipment.map((eq, i) => <li key={i}>{eq}</li>)}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Step text */}
            <div className="cn-step-body">
              <p className="cn-step-text">
                {renderStepWithTimers(stepText, currentStep, activeTimers, handleTimerStart)}
              </p>
            </div>

            {/* Ingredient chips */}
            {allChips.length > 0 && (
              <div className="cn-ingredients">
                <span className="cn-ingredients-label">Ingredients this step</span>
                <div className="cn-ingredient-chips">
                  {allChips.map((chip, i) => {
                    const ingredientIndex = chip.index ?? i
                    const isUsed = usedIngredients.has(ingredientIndex)
                    const className = [
                      'cn-ingredient-chip',
                      chip.relevant && !isUsed ? 'cn-ingredient-chip--active' : '',
                      isUsed ? 'cn-ingredient-chip--used' : '',
                    ].filter(Boolean).join(' ')
                    return (
                      <button
                        key={i}
                        type="button"
                        className={className}
                        onClick={() => handleIngredientToggle(ingredientIndex)}
                        title={isUsed ? 'Mark as not used' : 'Mark as used'}
                        aria-pressed={isUsed}
                      >
                        {chip.text}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
            {/* Vision Assist Check Card */}
            {visionAssistEnabled && visionAssistActive && currentVisionHint && (
              <div className="cn-vision-check-card" role="region" aria-label="Visual check">
                <div className="cn-vision-check-header">
                  <span className="cn-vision-check-badge">📷 {currentVisionHint.title}</span>
                  {visionStatus !== 'analyzing' && (
                    <button
                      type="button"
                      className="cn-vision-check-cta"
                      onClick={() => performVisionCheck(currentVisionHint)}
                      aria-label={`Check with camera for ${currentVisionHint.title}`}
                    >
                      Check with camera
                    </button>
                  )}
                </div>

                {visionStatus === 'analyzing' && (
                  <div className="cn-vision-analyzing" role="status">
                    <span className="cn-vision-spinner" aria-hidden="true" />
                    <span>Analyzing camera frame…</span>
                  </div>
                )}

                {visionFeedback && (
                  <div className="cn-vision-feedback" role="status" aria-live="polite">
                    <div className="cn-vision-feedback-status">
                      <span className={`cn-vision-pill cn-vision-pill--${visionFeedback.status}`}>
                        {visionFeedback.status === 'on_target' ? '✓ On Target' : visionFeedback.status}
                      </span>
                      <p className="cn-vision-coaching">{visionFeedback.coaching}</p>
                    </div>
                    {visionFeedback.safety && (
                      <div className="cn-vision-safety-warning" role="alert">
                        <strong>⚠️ Food Safety Reminder:</strong> {visionFeedback.safety}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
        </div>

        {completionOpen && (
          <div className="cn-completion-sheet" role="dialog" aria-modal="true" aria-labelledby="cn-completion-title">
            <h2 id="cn-completion-title">Cooking complete</h2>
            {depletionPlan.length > 0 && onDepletePantry ? (
              <>
                <p>{depletionWorking ? 'Checking your pantry snapshot…' : 'Update your pantry for the ingredients you used?'}</p>
                <ul className="cn-depletion-list">
                  {depletionPlan.map((operation) => {
                    const edit = depletionEdits[String(operation.pantryItemId)] || operation
                    return (
                      <li key={String(operation.pantryItemId)}>
                        <div className="cn-depletion-item-copy">
                          <span>{operation.ingredient}</span>
                          <small>Used {operation.amount ?? 'an unknown amount'} {operation.unit || ''}</small>
                        </div>
                        <div className="cn-depletion-item-controls">
                          <select
                            value={edit.action}
                            aria-label={`${operation.ingredient} pantry adjustment`}
                            onChange={(event) => updateDepletionEdit(operation.pantryItemId, { action: event.target.value })}
                            disabled={depletionWorking}
                          >
                            <option value="update">Keep remainder</option>
                            <option value="remove">Remove item</option>
                            <option value="skip">Skip</option>
                          </select>
                          {edit.action === 'update' && (
                            <label>
                              <span className="sr-only">Remaining {operation.ingredient}</span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                value={edit.remainingQuantity}
                                aria-label={`Remaining ${operation.ingredient}`}
                                onChange={(event) => updateDepletionEdit(operation.pantryItemId, { remainingQuantity: event.target.value })}
                                disabled={depletionWorking}
                              />
                              <span>{operation.unit || 'units'}</span>
                            </label>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
                {depletionError && <p className="cn-completion-error" role="alert">{depletionError}</p>}
                <div className="cn-completion-actions">
                  <button type="button" onClick={() => void finishCooking(true)} disabled={depletionWorking}>
                    {depletionWorking ? 'Updating pantry…' : 'Update pantry & finish'}
                  </button>
                  <button type="button" className="cn-completion-secondary" onClick={() => finishCooking(false)} disabled={depletionWorking}>
                    Finish without updating
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>Your recipe is ready. Nice work!</p>
                <div className="cn-feedback-section" aria-label="Rate this cook">
                  <span className="cn-feedback-title">How did it turn out?</span>
                  <div className="cn-star-rating">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        type="button"
                        className={`cn-star-btn ${cookRating >= star ? 'cn-star-btn--filled' : ''}`}
                        onClick={() => setCookRating(star)}
                        aria-label={`${star} star${star === 1 ? '' : 's'}`}
                      >
                        ★
                      </button>
                    ))}
                  </div>
                  <div className="cn-feedback-tags">
                    {[
                      ['loved_flavor', 'Loved flavor'],
                      ['too_spicy', 'Too spicy'],
                      ['too_bland', 'Too bland'],
                      ['quick_easy', 'Quick & easy'],
                      ['too_complex', 'Too complex'],
                    ].map(([tagKey, tagLabel]) => (
                      <button
                        key={tagKey}
                        type="button"
                        className={`cn-feedback-tag ${cookTags.includes(tagKey) ? 'cn-feedback-tag--active' : ''}`}
                        onClick={() => {
                          setCookTags((prev) =>
                            prev.includes(tagKey) ? prev.filter((t) => t !== tagKey) : [...prev, tagKey]
                          )
                        }}
                      >
                        {tagLabel}
                      </button>
                    ))}
                  </div>
                </div>
                <button type="button" className="cn-completion-primary" onClick={() => finishCooking(false)}>Finish cooking</button>
              </>
            )}
          </div>
        )}

        {/* Navigation */}
        {!showRecipe && !completionOpen && (
          <div className="cn-nav">
            <button
              className="cn-nav-btn cn-nav-btn--prev"
              type="button"
              aria-label="Go to previous cooking step"
              disabled={currentStep === -1}
              onClick={() => setCurrentStep((s) => s - 1)}
            >
              ← Prev
            </button>
            <button
              className="cn-nav-btn cn-nav-btn--next"
              type="button"
              aria-label={currentStep === -1 ? 'Start cooking' : 'Go to next cooking step'}
              disabled={currentStep === total - 1}
              onClick={() => {
                if (currentStep === -1) {
                  setUsedIngredients(new Set())
                } else {
                  autoMarkCurrentStepIngredients()
                }
                setCurrentStep((s) => s + 1)
              }}
            >
              {currentStep === -1 ? 'Start Cooking →' : 'Next →'}
            </button>
            {currentStep === total - 1 && total > 0 && (
              <button
                className="cn-nav-btn cn-nav-btn--finish"
                type="button"
                onClick={openCompletionReview}
              >
                Finish Cooking
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
