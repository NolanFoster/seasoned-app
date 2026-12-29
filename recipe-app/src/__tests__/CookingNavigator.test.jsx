import React from 'react'
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react'
import CookingNavigator from '../CookingNavigator'
import useGestureMode from '../useGestureMode.js'

// Cook sessions persist to localStorage keyed by recipe id; isolate each test.
beforeEach(() => {
  window.localStorage.clear()
})

jest.mock('../useGestureMode.js')

// Default flag values for all tests in this file.
// voice-control: true  — keeps existing hands-free voice tests passing.
// gesture-support: false — gesture feature is off by default; enable per-test as needed.
const flagOverrides = {
  'voice-control': true,
  'gesture-support': false,
  'dictation': true,
  'navigator-vision-assist': true,
  'multi-dish-navigator': true,
  'live-ingredient-state': false,
  'live_ingredient_state_v1': false,
}
jest.mock('../flaggly.js', () => ({
  useFlag: (key) => flagOverrides[key] ?? false,
  flaggly: {},
}))

// Default stub for useGestureMode — overridden per-test in the gesture suite.
const defaultGestureHook = {
  isSupported: false,
  status: 'idle',
  start: jest.fn(),
  stop: jest.fn(),
  gestureProgress: null,
}
useGestureMode.mockReturnValue(defaultGestureHook)

const baseRecipe = {
  name: 'Test Recipe',
  ingredients: ['200g flour', '2 eggs', '100ml milk'],
  instructions: ['Mix flour and eggs.', 'Add milk and stir.', 'Cook for 5 minutes.'],
}

function renderNavigator(overrides = {}, props = {}) {
  const recipe = { ...baseRecipe, ...overrides }
  const onClose = jest.fn()
  render(<CookingNavigator recipe={recipe} onClose={onClose} {...props} />)
  return { onClose }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function openOptionsMenu() {
  fireEvent.click(screen.getByTitle('Options'))
}

function mockSpeechRecognition() {
  const instance = {
    continuous: false,
    interimResults: false,
    lang: '',
    onresult: null,
    onerror: null,
    onend: null,
    start: jest.fn(),
    stop: jest.fn(),
  }
  const Constructor = jest.fn(() => instance)
  window.SpeechRecognition = Constructor
  return { Constructor, instance }
}

function fireSpeechResult(instance, transcript) {
  act(() => {
    instance.onresult({
      resultIndex: 0,
      results: [
        [{ transcript }],
      ],
    })
  })
}

// ── Rendering ─────────────────────────────────────────────────────────────────

describe('CookingNavigator — rendering', () => {
  test('shows Mise en Place on initial render', () => {
    renderNavigator()
    expect(screen.getByText('Mise en Place')).toBeInTheDocument()
  })

  test('shows mise en place intro text initially', () => {
    renderNavigator()
    expect(screen.getByText(/gather and prepare all/i)).toBeInTheDocument()
  })

  test('keeps the allergen warning visible at cooking entry', () => {
    renderNavigator({
      appliedConstraints: { hardAllergens: ['peanuts'] },
      allergenSummary: { checked: true, safe: true, blocked: [] },
    })
    expect(screen.getByText(/AI can miss allergens and cross-contact/i)).toBeInTheDocument()
  })

  test('keeps the food-process warning visible at cooking entry', () => {
    renderNavigator({
      processSafetySummary: {
        checked: true,
        safe: true,
        status: 'needs_review',
        tags: ['fermentation_anaerobic'],
        blocked: [],
        requires_template: [],
        warnings: [{
          tag: 'fermentation_anaerobic',
          label: 'Anaerobic fermentation',
          reason: 'Salt and temperature ranges decide whether a ferment is safe.',
          guidance: 'Verify against a tested fermentation guide.',
        }],
        sources: [],
        cook_gate: 'confirm',
        disclaimer: 'Seasoned does not certify home preservation.',
      },
    })
    expect(screen.getByText(/Check this technique/i)).toBeInTheDocument()
    expect(screen.getByText(/Verify against a tested fermentation guide/i)).toBeInTheDocument()
  })

  test('renders Prev and Start Cooking navigation buttons', () => {
    renderNavigator()
    expect(screen.getByText('← Prev')).toBeInTheDocument()
    expect(screen.getByText('Start Cooking →')).toBeInTheDocument()
  })

  test('Prev button is disabled on mise en place', () => {
    renderNavigator()
    expect(screen.getByText('← Prev')).toBeDisabled()
  })

  test('Next button is disabled on last step', () => {
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('Next →'))
    fireEvent.click(screen.getByText('Next →'))
    expect(screen.getByText('Next →')).toBeDisabled()
  })

  test('calls onClose when close button is clicked', () => {
    const { onClose } = renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Exit cooking mode'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('verifies the pantry proposal before showing the confirmation controls', async () => {
    const onProposePantry = jest.fn(() => Promise.resolve({ items: [] }))
    const onDepletePantry = jest.fn(() => Promise.resolve())
    renderNavigator({}, {
      pantryPlannerEnabled: true,
      pantryItems: [{ id: 7, name: 'milk', quantity: 1, unit: 'l' }],
      onProposePantry,
      onDepletePantry,
    })
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('Next →'))
    fireEvent.click(screen.getByText('Next →'))
    fireEvent.click(screen.getByRole('button', { name: 'Finish Cooking' }))

    await waitFor(() => expect(onProposePantry).toHaveBeenCalledWith(expect.objectContaining({
      recipeId: undefined,
      operations: expect.arrayContaining([expect.objectContaining({ pantryItemId: 7 })]),
    })))
    await waitFor(() => expect(screen.getByText(/Update your pantry for the ingredients/i)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /Update pantry & finish/i }))
    await waitFor(() => expect(onDepletePantry).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ pantryItemId: 7 })]),
      expect.objectContaining({ cookSessionId: expect.any(String) }),
    ))
  })

  test('offers an opt-in pantry depletion review after the last step', async () => {
    const onDepletePantry = jest.fn(() => Promise.resolve())
    const { onClose } = renderNavigator({}, {
      pantryPlannerEnabled: true,
      pantryItems: [{ id: 7, name: 'milk', quantity: 1, unit: 'l' }],
      onDepletePantry,
    })
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('Next →'))
    fireEvent.click(screen.getByText('Next →'))
    fireEvent.click(screen.getByRole('button', { name: 'Finish Cooking' }))
    expect(screen.getByRole('heading', { name: 'Cooking complete' })).toBeInTheDocument()
    expect(onDepletePantry).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Update pantry & finish/i }))
    await waitFor(() => expect(onDepletePantry).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ pantryItemId: 7, action: 'update' }),
    ])))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

// ── Navigation ────────────────────────────────────────────────────────────────

describe('CookingNavigator — step navigation', () => {
  test('advances to next step on Next click', () => {
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('Next →'))
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument()
    expect(screen.getByText('Add milk and stir.')).toBeInTheDocument()
  })

  test('goes back to previous step on Prev click', () => {
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('Next →'))
    fireEvent.click(screen.getByText('← Prev'))
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
  })
})

// ── Hands-free mode — button ──────────────────────────────────────────────────

describe('CookingNavigator — hands-free button', () => {
  test('renders hands-free mic button', () => {
    renderNavigator()
    openOptionsMenu()
    expect(screen.getByTitle('Start hands-free voice navigation')).toBeInTheDocument()
  })

  test('mic button has aria-pressed=false initially', () => {
    renderNavigator()
    openOptionsMenu()
    expect(screen.getByTitle('Start hands-free voice navigation')).toHaveAttribute('aria-pressed', 'false')
  })

  test('mic button toggles aria-pressed when clicked (unsupported env)', () => {
    delete window.SpeechRecognition
    delete window.webkitSpeechRecognition
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    openOptionsMenu()
    expect(screen.getByTitle('Stop hands-free mode')).toHaveAttribute('aria-pressed', 'true')
  })

  test('shows unsupported message when Speech API unavailable', () => {
    delete window.SpeechRecognition
    delete window.webkitSpeechRecognition
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    expect(screen.getByText(/Voice not supported/i)).toBeInTheDocument()
  })

  test('clicking mic button again deactivates hands-free mode', () => {
    delete window.SpeechRecognition
    delete window.webkitSpeechRecognition
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Stop hands-free mode'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

// ── Hands-free mode — with SpeechRecognition ─────────────────────────────────

describe('CookingNavigator — voice commands', () => {
  afterEach(() => {
    delete window.SpeechRecognition
    delete window.webkitSpeechRecognition
  })

  test('starts recognition when hands-free mode activated', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    expect(instance.start).toHaveBeenCalledTimes(1)
  })

  test('shows listening status bar when voice is active', () => {
    mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    expect(screen.getByRole('status')).toBeInTheDocument()
    expect(screen.getByText(/Listening/i)).toBeInTheDocument()
  })

  test('"next" voice command advances to next step', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'next') // mise en place → step 1
    fireSpeechResult(instance, 'next') // step 1 → step 2
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument()
  })

  test('"back" voice command goes to previous step', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'next') // mise en place → step 1
    fireSpeechResult(instance, 'next') // step 1 → step 2
    fireSpeechResult(instance, 'back') // step 2 → step 1
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
  })

  test('"previous" voice command goes to previous step', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'next') // mise en place → step 1
    fireSpeechResult(instance, 'next') // step 1 → step 2
    fireSpeechResult(instance, 'previous') // step 2 → step 1
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
  })

  test('"next" does not advance past last step', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'next') // mise en place → step 1
    fireSpeechResult(instance, 'next') // step 1 → step 2
    fireSpeechResult(instance, 'next') // step 2 → step 3
    fireSpeechResult(instance, 'next') // already on last step
    expect(screen.getByText('Step 3 of 3')).toBeInTheDocument()
  })

  test('"back" does not go before mise en place', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'back') // already on mise en place
    expect(screen.getByText('Mise en Place')).toBeInTheDocument()
  })

  test('"stop" voice command calls onClose', () => {
    const { instance } = mockSpeechRecognition()
    const { onClose } = renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'stop')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('"close" voice command calls onClose', () => {
    const { instance } = mockSpeechRecognition()
    const { onClose } = renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    fireSpeechResult(instance, 'close')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  test('stops recognition when hands-free mode deactivated', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Stop hands-free mode'))
    expect(instance.stop).toHaveBeenCalledTimes(1)
  })

  test('sets recognition to continuous mode', () => {
    const { instance } = mockSpeechRecognition()
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Start hands-free voice navigation'))
    expect(instance.continuous).toBe(true)
  })
})

// ── Gesture mode ──────────────────────────────────────────────────────────────

describe('CookingNavigator — gesture mode', () => {
  beforeEach(() => {
    flagOverrides['gesture-support'] = true
    useGestureMode.mockReturnValue({
      isSupported: true,
      status: 'idle',
      start: jest.fn(),
      stop: jest.fn(),
      gestureProgress: null,
    })
  })

  afterEach(() => {
    flagOverrides['gesture-support'] = false
  })

  test('renders gesture toggle button when flag and support are enabled', () => {
    renderNavigator()
    openOptionsMenu()
    expect(screen.getByTitle('Wave to navigate steps')).toBeInTheDocument()
  })

  test('gesture button shows aria-pressed=false initially', () => {
    renderNavigator()
    openOptionsMenu()
    expect(screen.getByTitle('Wave to navigate steps')).toHaveAttribute('aria-pressed', 'false')
  })

  test('clicking gesture button calls start() and shows status bar', () => {
    const start = jest.fn()
    useGestureMode.mockReturnValue({
      isSupported: true, status: 'idle', start, stop: jest.fn(), gestureProgress: null,
    })
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Wave to navigate steps'))
    expect(start).toHaveBeenCalledTimes(1)
  })

  test('status bar shows updated instruction text when gesture mode is active', () => {
    useGestureMode.mockReturnValue({
      isSupported: true, status: 'active', start: jest.fn(), stop: jest.fn(), gestureProgress: null,
    })
    renderNavigator()
    openOptionsMenu()
    fireEvent.click(screen.getByTitle('Wave to navigate steps'))
    expect(screen.getByText(/Hold.*for Next/i)).toBeInTheDocument()
    expect(screen.getByText(/for Prev/i)).toBeInTheDocument()
  })

  test('Target Lock overlay is not shown when gestureProgress is null', () => {
    useGestureMode.mockReturnValue({
      isSupported: true, status: 'active', start: jest.fn(), stop: jest.fn(), gestureProgress: null,
    })
    renderNavigator()
    expect(screen.queryByText('Next Step')).not.toBeInTheDocument()
    expect(screen.queryByText('Previous Step')).not.toBeInTheDocument()
  })

  test('Target Lock overlay appears with correct label for next direction', () => {
    useGestureMode.mockReturnValue({
      isSupported: true,
      status: 'active',
      start: jest.fn(),
      stop: jest.fn(),
      gestureProgress: { gestureName: 'Victory', direction: 'next', progress: 0.5 },
    })
    renderNavigator()
    expect(screen.getByText('Next Step')).toBeInTheDocument()
  })

  test('Target Lock overlay appears with correct label for prev direction', () => {
    useGestureMode.mockReturnValue({
      isSupported: true,
      status: 'active',
      start: jest.fn(),
      stop: jest.fn(),
      gestureProgress: { gestureName: 'Thumb_Down', direction: 'prev', progress: 0.4 },
    })
    renderNavigator()
    expect(screen.getByText('Previous Step')).toBeInTheDocument()
  })
})

// ── Dictation feature flag ────────────────────────────────────────────────────

describe('CookingNavigator — dictation feature flag', () => {
  afterEach(() => {
    flagOverrides['dictation'] = true
  })

  test('hides mic button when dictation flag is disabled', () => {
    flagOverrides['dictation'] = false
    renderNavigator()
    openOptionsMenu()
    expect(screen.queryByTitle('Start hands-free voice navigation')).not.toBeInTheDocument()
  })

  test('shows mic button when dictation flag is enabled', () => {
    flagOverrides['dictation'] = true
    renderNavigator()
    openOptionsMenu()
    expect(screen.getByTitle('Start hands-free voice navigation')).toBeInTheDocument()
  })
})

// ── Ingredient matching (word-boundary fix) ───────────────────────────────────

describe('CookingNavigator — ingredient matching', () => {
  test('does not highlight "cheddar cheese" when step only mentions cheesecloth', () => {
    const recipe = {
      name: 'Strain Recipe',
      ingredients: ['1 cup cheddar cheese'],
      instructions: ['Strain the mixture through cheesecloth.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    const chip = screen.getByRole('button', { name: /cheddar cheese/i })
    expect(chip).not.toHaveClass('cn-ingredient-chip--active')
  })

  test('highlights "cheddar cheese" when step mentions cheese directly', () => {
    const recipe = {
      name: 'Cheese Recipe',
      ingredients: ['1 cup cheddar cheese'],
      instructions: ['Add the cheddar cheese and stir.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    const chip = screen.getByRole('button', { name: /cheddar cheese/i })
    expect(chip).toHaveClass('cn-ingredient-chip--active')
  })

  test('does not highlight "peas" when step only mentions "peanut butter"', () => {
    const recipe = {
      name: 'Peanut Recipe',
      ingredients: ['1 cup peas'],
      instructions: ['Spread peanut butter on toast.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    const chip = screen.getByRole('button', { name: /peas/i })
    expect(chip).not.toHaveClass('cn-ingredient-chip--active')
  })
})

// ── Ingredient quantity disambiguation ────────────────────────────────────────

describe('CookingNavigator — ingredient quantity disambiguation', () => {
  test('highlights only .5 cup sugar when step mentions .5', () => {
    const recipe = {
      name: 'Sugar Test',
      ingredients: ['.5 cup of sugar', '.25 cup sugar'],
      instructions: ['Add .5 cup sugar to bowl.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByRole('button', { name: /\.5 cup of sugar/i })).toHaveClass('cn-ingredient-chip--active')
    expect(screen.getByRole('button', { name: /\.25 cup sugar/i })).not.toHaveClass('cn-ingredient-chip--active')
  })

  test('highlights only .25 cup sugar when step mentions .25', () => {
    const recipe = {
      name: 'Sugar Test',
      ingredients: ['.5 cup of sugar', '.25 cup sugar'],
      instructions: ['Add .25 cup sugar to bowl.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByRole('button', { name: /\.5 cup of sugar/i })).not.toHaveClass('cn-ingredient-chip--active')
    expect(screen.getByRole('button', { name: /\.25 cup sugar/i })).toHaveClass('cn-ingredient-chip--active')
  })

  test('highlights both sugar ingredients when step specifies no quantity', () => {
    const recipe = {
      name: 'Sugar Test',
      ingredients: ['.5 cup of sugar', '.25 cup sugar'],
      instructions: ['Add the sugar to the bowl.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByRole('button', { name: /\.5 cup of sugar/i })).toHaveClass('cn-ingredient-chip--active')
    expect(screen.getByRole('button', { name: /\.25 cup sugar/i })).toHaveClass('cn-ingredient-chip--active')
  })

  test('handles fraction notation: 1/2 cup matches .5 cup ingredient', () => {
    const recipe = {
      name: 'Fraction Test',
      ingredients: ['1/2 cup butter', '1/4 cup butter'],
      instructions: ['Melt 1/2 cup butter in a pan.', 'Done.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByRole('button', { name: /1\/2 cup butter/i })).toHaveClass('cn-ingredient-chip--active')
    expect(screen.getByRole('button', { name: /1\/4 cup butter/i })).not.toHaveClass('cn-ingredient-chip--active')
  })
})

// ── Ingredient usage tracking ─────────────────────────────────────────────────

describe('CookingNavigator — ingredient usage tracking', () => {
  const trackingRecipe = {
    name: 'Tracking Recipe',
    ingredients: ['200g flour', '2 eggs'],
    instructions: ['Mix flour and eggs.', 'Add more flour and knead.'],
  }

  test('ingredient chips render as buttons', () => {
    render(<CookingNavigator recipe={trackingRecipe} onClose={jest.fn()} />)
    const chips = screen.getAllByRole('button', { name: /flour|eggs/i })
    expect(chips.length).toBeGreaterThan(0)
  })

  test('chips start with aria-pressed=false', () => {
    render(<CookingNavigator recipe={trackingRecipe} onClose={jest.fn()} />)
    const flourChip = screen.getAllByRole('button', { name: /flour/i })[0]
    expect(flourChip).toHaveAttribute('aria-pressed', 'false')
  })

  test('clicking a chip marks it as used (aria-pressed=true and --used class)', () => {
    render(<CookingNavigator recipe={trackingRecipe} onClose={jest.fn()} />)
    const flourChip = screen.getAllByRole('button', { name: /flour/i })[0]
    fireEvent.click(flourChip)
    expect(flourChip).toHaveAttribute('aria-pressed', 'true')
    expect(flourChip).toHaveClass('cn-ingredient-chip--used')
  })

  test('clicking a used chip toggles it back to unused', () => {
    render(<CookingNavigator recipe={trackingRecipe} onClose={jest.fn()} />)
    const flourChip = screen.getAllByRole('button', { name: /flour/i })[0]
    fireEvent.click(flourChip)
    fireEvent.click(flourChip)
    expect(flourChip).toHaveAttribute('aria-pressed', 'false')
    expect(flourChip).not.toHaveClass('cn-ingredient-chip--used')
  })

  test('used ingredient chip is not highlighted even when relevant to current step', () => {
    render(<CookingNavigator recipe={trackingRecipe} onClose={jest.fn()} />)
    // Navigate to step 1: "Mix flour and eggs." — flour is relevant
    fireEvent.click(screen.getByText('Start Cooking →'))
    const flourChip = screen.getAllByRole('button', { name: /flour/i })[0]
    // Mark flour as used manually on step 1
    fireEvent.click(flourChip)
    // Advance to step 2: "Add more flour and knead." — flour is still relevant but already used
    fireEvent.click(screen.getByText('Next →'))
    const flourChipStep2 = screen.getAllByRole('button', { name: /flour/i })[0]
    expect(flourChipStep2).toHaveClass('cn-ingredient-chip--used')
    expect(flourChipStep2).not.toHaveClass('cn-ingredient-chip--active')
  })

  test('auto-marks relevant ingredients as used when advancing to next step', () => {
    // Step 1: "Mix flour and eggs." — both are relevant
    render(<CookingNavigator recipe={trackingRecipe} onClose={jest.fn()} />)
    // Advance from mise en place to step 1, then from step 1 to step 2 (triggering auto-mark of step 1)
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('Next →'))
    // Both should now be marked as used (auto-crossed from step 1)
    const flourChip = screen.getAllByRole('button', { name: /flour/i })[0]
    expect(flourChip).toHaveClass('cn-ingredient-chip--used')
    expect(flourChip).not.toHaveClass('cn-ingredient-chip--active')
  })
})

// ── Mise en Place ─────────────────────────────────────────────────────────────

describe('CookingNavigator — mise en place', () => {
  test('shows "Mise en Place" header on initial render', () => {
    renderNavigator()
    expect(screen.getByText('Mise en Place')).toBeInTheDocument()
    expect(screen.queryByText('Step 1 of 3')).not.toBeInTheDocument()
  })

  test('shows intro text on mise en place screen', () => {
    renderNavigator()
    expect(screen.getByText(/gather and prepare all/i)).toBeInTheDocument()
  })

  test('shows all recipe ingredients as buttons on mise en place screen', () => {
    renderNavigator()
    expect(screen.getByRole('button', { name: /200g flour/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /2 eggs/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /100ml milk/i })).toBeInTheDocument()
  })

  test('shows equipment extracted from instructions', () => {
    renderNavigator({
      instructions: ['Preheat the oven to 180°C.', 'Mix in a bowl.', 'Bake until done.'],
    })
    expect(screen.getByText('oven')).toBeInTheDocument()
    expect(screen.getByText('bowl')).toBeInTheDocument()
  })

  test('does not show equipment section when instructions have no equipment keywords', () => {
    renderNavigator({
      instructions: ['Combine ingredients.', 'Serve immediately.'],
    })
    expect(screen.queryByText('Equipment needed')).not.toBeInTheDocument()
  })

  test('"Start Cooking →" button appears on mise en place and advances to Step 1', () => {
    renderNavigator()
    expect(screen.getByText('Start Cooking →')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
    expect(screen.getByText('Mix flour and eggs.')).toBeInTheDocument()
  })

  test('Prev button is disabled on mise en place screen', () => {
    renderNavigator()
    expect(screen.getByText('← Prev')).toBeDisabled()
  })

  test('navigating Prev from step 1 returns to mise en place', () => {
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByText('← Prev'))
    expect(screen.getByText('Mise en Place')).toBeInTheDocument()
  })

  test('ingredients checked during mise en place are reset when cooking starts', () => {
    renderNavigator()
    const flourChip = screen.getByRole('button', { name: /200g flour/i })
    fireEvent.click(flourChip) // mark as prepared
    expect(flourChip).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByText('Start Cooking →'))
    const flourChipStep1 = screen.getByRole('button', { name: /200g flour/i })
    expect(flourChipStep1).not.toHaveClass('cn-ingredient-chip--used')
  })

  test('groups ingredients by action type showing multiple group labels', () => {
    const recipe = {
      name: 'Group Test',
      ingredients: ['2 cloves garlic', '1 cup flour', '1 lb chicken breast'],
      instructions: ['Cook.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    expect(screen.getByText('Chop / dice / mince')).toBeInTheDocument()
    expect(screen.getByText('Measure')).toBeInTheDocument()
    expect(screen.getByText('Marinate / temper')).toBeInTheDocument()
  })

  test('places garlic under Chop / dice / mince', () => {
    const recipe = {
      name: 'Garlic Test',
      ingredients: ['3 cloves garlic'],
      instructions: ['Cook.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    expect(screen.getByText('Chop / dice / mince')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /3 cloves garlic/i })).toBeInTheDocument()
  })

  test('places flour under Measure', () => {
    const recipe = {
      name: 'Flour Test',
      ingredients: ['2 cups flour'],
      instructions: ['Cook.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    expect(screen.getByText('Measure')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /2 cups flour/i })).toBeInTheDocument()
  })

  test('places salmon under Marinate / temper', () => {
    const recipe = {
      name: 'Salmon Test',
      ingredients: ['1 lb salmon fillet'],
      instructions: ['Cook.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    expect(screen.getByText('Marinate / temper')).toBeInTheDocument()
  })

  test('places potatoes under Peel', () => {
    const recipe = {
      name: 'Potato Test',
      ingredients: ['3 large potatoes'],
      instructions: ['Cook.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    expect(screen.getByText('Peel')).toBeInTheDocument()
  })

  test('places unknown ingredient without unit under Other', () => {
    const recipe = {
      name: 'Other Test',
      ingredients: ['lemon zest'],
      instructions: ['Cook.'],
    }
    render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
    expect(screen.getByText('Other')).toBeInTheDocument()
  })
})

describe('CookingNavigator — accessibility baseline', () => {
  test('marks the cooking overlay as a modal dialog', () => {
    renderNavigator()
    expect(screen.getByRole('dialog', { name: 'Cooking navigator' })).toHaveAttribute('aria-modal', 'true')
  })

  test('Escape closes the cooking modal and timer controls have accessible names', () => {
    const { onClose } = renderNavigator()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Cooking navigator' }), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    cleanup()

    renderNavigator({ instructions: ['Cook for 5 minutes.'] })
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByRole('button', { name: 'Start 5 minutes timer' })).toBeInTheDocument()
  })
})

// ── Read aloud — natural voice ────────────────────────────────────────────────

function mockSpeechSynthesis(voiceNames = ['Zarvox', 'Samantha', 'Ava (Natural)']) {
  const spoken = []
  const voices = voiceNames.map((name) => ({
    name, voiceURI: name, lang: 'en-US', localService: true, default: false,
  }))
  const synth = {
    speaking: false,
    getVoices: () => voices,
    speak: jest.fn((u) => { spoken.push(u); synth.speaking = true; u.onstart?.() }),
    cancel: jest.fn(() => { synth.speaking = false }),
    resume: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }
  window.speechSynthesis = synth
  window.SpeechSynthesisUtterance = function (text) {
    this.text = text
    this.onstart = null
    this.onend = null
    this.onerror = null
  }
  return { synth, spoken, voices }
}

describe('CookingNavigator — read aloud', () => {
  afterEach(() => {
    delete window.speechSynthesis
    delete window.SpeechSynthesisUtterance
    localStorage.removeItem('cn-voice-uri')
  })

  test('reads the step with the most natural voice available', () => {
    const { spoken } = mockSpeechSynthesis()
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))

    openOptionsMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Read step aloud' }))

    expect(spoken).toHaveLength(1)
    expect(spoken[0].voice.name).toBe('Ava (Natural)')
  })

  test('speaks measurements the way a cook says them', () => {
    const { spoken } = mockSpeechSynthesis()
    renderNavigator({ instructions: ['Add 2 tbsp oil and bake at 350°F.'] })
    fireEvent.click(screen.getByText('Start Cooking →'))

    openOptionsMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Read step aloud' }))

    expect(spoken[0].text).toContain('2 tablespoons oil')
    expect(spoken[0].text).toContain('350 degrees Fahrenheit')
  })

  test('lets the user pick a voice and remembers the choice', () => {
    const { spoken } = mockSpeechSynthesis()
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))

    openOptionsMenu()
    const select = screen.getByLabelText('Voice')
    expect(select.value).toBe('Ava (Natural)')
    // Novelty voices are never offered.
    expect(screen.queryByRole('option', { name: 'Zarvox' })).not.toBeInTheDocument()

    fireEvent.change(select, { target: { value: 'Samantha' } })
    expect(localStorage.getItem('cn-voice-uri')).toBe('Samantha')

    fireEvent.click(screen.getByRole('menuitem', { name: 'Read step aloud' }))
    expect(spoken[spoken.length - 1].voice.name).toBe('Samantha')
  })

  test('stops speaking when the step changes', () => {
    const { synth } = mockSpeechSynthesis()
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))

    openOptionsMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Read step aloud' }))
    synth.cancel.mockClear()

    fireEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(synth.cancel).toHaveBeenCalled()
  })

  test('hides read-aloud controls when speech synthesis is unavailable', () => {
    delete window.speechSynthesis
    delete window.SpeechSynthesisUtterance
    renderNavigator()
    fireEvent.click(screen.getByText('Start Cooking →'))

    openOptionsMenu()
    expect(screen.queryByRole('menuitem', { name: 'Read step aloud' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Voice')).not.toBeInTheDocument()
  })
})

describe('CookingNavigator — post-cook feedback & preference learning', () => {
  test('allows rating and selecting feedback tags upon finishing cooking', () => {
    const onCookFeedback = jest.fn()
    renderNavigator({}, { onCookFeedback })

    // Step through to finish
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: /next/i }))
    fireEvent.click(screen.getByRole('button', { name: /next/i }))

    // Click Finish Cooking to open completion modal sheet
    fireEvent.click(screen.getByRole('button', { name: 'Finish Cooking' }))

    expect(screen.getByText('Cooking complete')).toBeInTheDocument()
    expect(screen.getByText('How did it turn out?')).toBeInTheDocument()

    // Rate 5 stars
    fireEvent.click(screen.getByLabelText('5 stars'))
    // Select a tag
    fireEvent.click(screen.getByText('Loved flavor'))

    fireEvent.click(screen.getByRole('button', { name: 'Finish cooking' }))
    expect(onCookFeedback).toHaveBeenCalledWith({
      rating: 5,
      tags: ['loved_flavor'],
    })
  })
})

describe('CookingNavigator — vision-assisted cooking navigator', () => {
  test('displays opt-in banner when visual assist flag is enabled and can be toggled', async () => {
    renderNavigator({
      instructions: ['Sear the chicken breasts in skillet until golden brown.', 'Serve warm.'],
    })

    expect(screen.getByText('Turn on Visual Assist')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    expect(screen.queryByText('Turn on Visual Assist')).not.toBeInTheDocument()

    // Advance to Step 1 (sear step)
    fireEvent.click(screen.getByText('Start Cooking →'))

    expect(screen.getByText(/Check Meat Browning & Crust/i)).toBeInTheDocument()
    const checkBtn = screen.getByRole('button', { name: /Check with camera for/i })
    expect(checkBtn).toBeInTheDocument()

    // Mock getUserMedia
    navigator.mediaDevices = {
      getUserMedia: jest.fn().mockResolvedValue({
        getTracks: () => [{ stop: jest.fn() }],
      }),
    }

    fireEvent.click(checkBtn)
    expect(screen.getByText(/Analyzing camera frame/i)).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText(/On Target/i)).toBeInTheDocument()
      expect(screen.getByText(/Food Safety Reminder:/i)).toBeInTheDocument()
    })
  })

  test('dismisses visual assist recommendation banner when closed', () => {
    renderNavigator()
    const dismissBtn = screen.getByRole('button', { name: 'Dismiss visual assist recommendation' })
    fireEvent.click(dismissBtn)
    expect(screen.queryByText('Turn on Visual Assist')).not.toBeInTheDocument()
  })
})

describe('CookingNavigator — concurrent multi-dish orchestration', () => {
  const dish1 = {
    id: 'dish-1',
    name: 'Roasted Chicken',
    ingredients: ['1 whole chicken', 'olive oil'],
    instructions: ['Prep chicken with oil.', 'Bake in oven at 400F for 45 minutes.'],
  }
  const dish2 = {
    id: 'dish-2',
    name: 'Baked Potatoes',
    ingredients: ['4 russet potatoes'],
    instructions: ['Wash and poke potatoes.', 'Bake in oven at 400F for 50 minutes.'],
  }

  test('renders tabs for multiple recipes and switches active dish progress', () => {
    render(<CookingNavigator recipe={dish1} recipes={[dish1, dish2]} onClose={jest.fn()} />)

    expect(screen.getByRole('tab', { name: /Roasted Chicken/i })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Baked Potatoes/i })).toBeInTheDocument()

    // Dish 1 starts at Mise en Place
    expect(screen.getByText('Mise en Place')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByText(/Prep chicken with oil/i)).toBeInTheDocument()

    // Switch tab to Dish 2
    fireEvent.click(screen.getByRole('tab', { name: /Baked Potatoes/i }))
    expect(screen.getByText('Mise en Place')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByText(/Wash and poke potatoes/i)).toBeInTheDocument()
  })

  test('flags equipment conflict warning when multiple dishes require same oven concurrently', () => {
    render(<CookingNavigator recipe={dish1} recipes={[dish1, dish2]} onClose={jest.fn()} />)

    // Advance Dish 1 to Step 2 (oven step)
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: /next/i }))

    // Switch to Dish 2 and advance to Step 2 (oven step)
    fireEvent.click(screen.getByRole('tab', { name: /Baked Potatoes/i }))
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: /next/i }))

    expect(screen.getByRole('alert')).toHaveTextContent(/Equipment Notice/i)
    expect(screen.getByRole('alert')).toHaveTextContent(/Both "Roasted Chicken" and "Baked Potatoes" need the oven/i)
  })
})

describe('CookingNavigator — Live Ingredient State Tracking', () => {
  beforeEach(() => {
    flagOverrides['live-ingredient-state'] = true
  })

  afterEach(() => {
    flagOverrides['live-ingredient-state'] = false
  })

  test('renders live ingredient state board and updates entity states across step advances', () => {
    const recipe = {
      name: 'Caramelized Onion Dip',
      ingredients: ['2 large yellow onions', '100g sour cream'],
      instructions: [
        'Dice the onions on a cutting board.',
        'Sauté the onions in a skillet until caramelized.',
        'Mix with sour cream and serve.',
      ],
    }

    renderNavigator(recipe)

    // State board is visible
    expect(screen.getByText('Live Ingredient State')).toBeInTheDocument()
    expect(screen.getByText('yellow onions')).toBeInTheDocument()

    // Start cooking (Step 1: Dice onions)
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.getByText('diced')).toBeInTheDocument()

    // Next step (Step 2: Sauté onions until caramelized)
    fireEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(screen.getByText('caramelized')).toBeInTheDocument()
  })

  test('displays food safety alert when attempting to sear frozen ingredient', () => {
    const frozenRecipe = {
      name: 'Pan-seared Chicken',
      ingredients: ['500g frozen chicken breast'],
      instructions: ['Sear the frozen chicken in a hot skillet for 5 minutes.'],
    }

    renderNavigator(frozenRecipe)
    fireEvent.click(screen.getByText('Start Cooking →'))

    expect(screen.getByText(/Food Safety Warning/i)).toBeInTheDocument()
    expect(screen.getByText(/marked as frozen/i)).toBeInTheDocument()
  })

  test('patches an entity state from the state board', () => {
    const recipe = {
      name: 'Onion Soup',
      ingredients: ['2 yellow onions', '100ml stock'],
      instructions: ['Dice the onions.', 'Simmer the onions in stock.'],
    }

    renderNavigator(recipe)

    fireEvent.click(screen.getByText('yellow onions'))
    fireEvent.click(screen.getByText('Apply Update'))

    // patchEntityState runs through handlePatchEntityState and marks the
    // entity as user-edited.
    expect(screen.getByTitle('Manually edited')).toBeInTheDocument()
  })

  test('adds an entity from the state board', () => {
    const recipe = {
      name: 'Onion Soup',
      ingredients: ['2 yellow onions'],
      instructions: ['Dice the onions.'],
    }

    renderNavigator(recipe)

    fireEvent.click(screen.getByTitle('Add intermediate or tool'))
    fireEvent.change(screen.getByPlaceholderText(/e.g. pan sauce/i), { target: { value: 'pan sauce' } })
    fireEvent.click(screen.getByText('Add Entity'))

    expect(screen.getByText('pan sauce')).toBeInTheDocument()
  })

  test('collapses and expands the state board', () => {
    const recipe = {
      name: 'Onion Soup',
      ingredients: ['2 yellow onions'],
      instructions: ['Dice the onions.'],
    }

    renderNavigator(recipe)

    expect(screen.getByText('Hide ▲')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Hide ▲'))
    expect(screen.getByText('Show ▼')).toBeInTheDocument()
  })
})

// ── Timers, AudioContext, and Multimodal Notifications (#728) ────────────────

describe('CookingNavigator — wall-clock timers, shared AudioContext & notifications', () => {
  let originalAudioContext
  let originalVibrate
  let originalTitle
  let mockAudioCtx
  let MockAudioContext

  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    originalTitle = document.title
    document.title = 'Seasoned'

    originalAudioContext = window.AudioContext
    mockAudioCtx = {
      state: 'suspended',
      currentTime: 0,
      destination: {},
      resume: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      createOscillator: jest.fn(() => ({
        type: 'sine',
        frequency: { value: 0, setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
        connect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
      })),
      createGain: jest.fn(() => ({
        gain: { setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
        connect: jest.fn(),
      })),
    }
    MockAudioContext = jest.fn(() => mockAudioCtx)
    window.AudioContext = MockAudioContext

    originalVibrate = navigator.vibrate
    navigator.vibrate = jest.fn()
  })

  afterEach(() => {
    jest.useRealTimers()
    window.AudioContext = originalAudioContext
    navigator.vibrate = originalVibrate
    document.title = originalTitle
  })

  test('unlocks a single shared AudioContext on Start timer, reuses it across beeps, and closes on unmount', () => {
    const { unmount } = (() => {
      const recipe = {
        name: 'Quick Boil',
        ingredients: ['water'],
        instructions: ['Boil for 5 seconds.'],
      }
      const utils = render(<CookingNavigator recipe={recipe} onClose={jest.fn()} />)
      return utils
    })()

    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: 'Start 5 seconds timer' }))

    // Created and resumed synchronously inside user click gesture
    expect(MockAudioContext).toHaveBeenCalledTimes(1)
    expect(mockAudioCtx.resume).toHaveBeenCalledTimes(1)
    expect(document.title).toContain('00:05 5 seconds')

    // Advance 5s so timer finishes and starts repeating alarm
    act(() => {
      jest.advanceTimersByTime(5000)
    })

    // Advance 6s more (3 additional alarm intervals at 2000ms each)
    act(() => {
      jest.advanceTimersByTime(6000)
    })

    // Never creates additional AudioContexts
    expect(MockAudioContext).toHaveBeenCalledTimes(1)
    expect(mockAudioCtx.createOscillator).toHaveBeenCalledTimes(4)

    // Unmount closes the shared context and restores document.title
    unmount()
    expect(mockAudioCtx.close).toHaveBeenCalledTimes(1)
    expect(document.title).toBe('Seasoned')
  })

  test('syncs countdown immediately from wall-clock endsAt when tab wakes via visibilitychange or focus', () => {
    renderNavigator({ instructions: ['Simmer for 5 minutes.'] })
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: 'Start 5 minutes timer' }))

    expect(screen.getByText('05:00')).toBeInTheDocument()

    // Simulate mobile screen lock / backgrounded tab where setInterval did not fire:
    // jump wall-clock forward by 2 minutes (120s) without advancing interval ticks.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    jest.setSystemTime(new Date('2026-12-13T12:02:00Z'))

    // User unlocks phone / returns to tab
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByText('03:00')).toBeInTheDocument()
    expect(document.title).toContain('03:00 5 minutes')

    // Jump past the remaining 3 minutes and fire window focus
    jest.setSystemTime(new Date('2026-12-13T12:05:10Z'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })

    expect(screen.getByText('00:00')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('5 minutes timer finished')
    expect(navigator.vibrate).toHaveBeenCalledWith([200, 100, 200])
    expect(document.title).toContain('5 minutes done')
  })

  test('pauses accurately against wall-clock, ignores locked-screen drift while paused, and resumes', () => {
    renderNavigator({ instructions: ['Bake for 2 minutes.'] })
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: 'Start 2 minutes timer' }))

    // Advance 30s -> 01:30 remaining
    jest.setSystemTime(new Date('2026-12-13T12:00:30Z'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByText('01:30')).toBeInTheDocument()

    // Pause timer
    fireEvent.click(screen.getByRole('button', { name: 'Pause 2 minutes timer' }))
    expect(document.title).toContain('⏸ 01:30 2 minutes')

    // Time passes while paused — timer must stay at 01:30
    jest.setSystemTime(new Date('2026-12-13T12:03:00Z'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByText('01:30')).toBeInTheDocument()

    // Resume timer — still needs 90s from now
    fireEvent.click(screen.getByRole('button', { name: 'Resume 2 minutes timer' }))
    expect(screen.getByText('01:30')).toBeInTheDocument()

    jest.setSystemTime(new Date('2026-12-13T12:04:30Z'))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByText('00:00')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('2 minutes timer finished')

    // Stopping the finished timer restores document.title
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss 2 minutes timer' }))
    expect(document.title).toBe('Seasoned')
  })

  test('auto-stops repeating alarm after 2 minutes and safeClose checks real-time endsAt', () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false)
    const { onClose } = renderNavigator({ instructions: ['Toast for 5 seconds.'] })
    fireEvent.click(screen.getByText('Start Cooking →'))
    fireEvent.click(screen.getByRole('button', { name: 'Start 5 seconds timer' }))

    // Attempting to close while timer is still running prompts confirmation
    openOptionsMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close' }))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    confirmSpy.mockRestore()

    // Advance 5s to complete, then 120s so the 2-minute auto-stop clears the alarm interval
    act(() => {
      jest.advanceTimersByTime(5000)
    })
    const callsAtDone = mockAudioCtx.createOscillator.mock.calls.length
    act(() => {
      jest.advanceTimersByTime(125000)
    })
    const callsAfterAutoStop = mockAudioCtx.createOscillator.mock.calls.length
    expect(callsAfterAutoStop).toBeGreaterThan(callsAtDone)

    // Further time advancement produces no more beeps
    act(() => {
      jest.advanceTimersByTime(10000)
    })
    expect(mockAudioCtx.createOscillator.mock.calls.length).toBe(callsAfterAutoStop)
  })

  test('filters sub-section headers and formats structured ingredient objects in Mise en Place and step trays', () => {
    renderNavigator({
      ingredients: [
        'For the sauce:',
        { isHeader: true, label: 'For the marinade' },
        { quantity: 2, unit: 'tbsp', name: 'soy sauce' },
        { amount: 1, unit: 'cup', ingredient: 'chicken broth' },
        { quantity: 1, unit: 'cup', name: '2% milk' },
        '### Garnish',
        '2 scallions',
      ],
      instructions: ['Whisk soy sauce and chicken broth, then top with scallions.'],
    })

    // Mise en Place excludes headers and raw JSON header objects
    expect(screen.queryByRole('button', { name: /For the sauce/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /For the marinade/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Garnish/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/isHeader/)).not.toBeInTheDocument()

    expect(screen.getByRole('button', { name: '2 tbsp soy sauce' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '1 cup chicken broth' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '1 cup 2% milk' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '2 scallions' })).toBeInTheDocument()

    // Step 1 tray also excludes headers and highlights structured ingredients
    fireEvent.click(screen.getByText('Start Cooking →'))
    expect(screen.queryByRole('button', { name: /For the sauce/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /For the marinade/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '2 tbsp soy sauce' })).toHaveClass('cn-ingredient-chip--active')
  })
})

describe('cook session persistence', () => {
  const turkey = {
    id: 'turkey-persist',
    name: 'Roast turkey',
    ingredients: ['1 turkey'],
    instructions: ['Roast for 10 minutes.'],
  }

  test('restores the current step and a running timer after remount', () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-11-26T16:00:00Z'))
    const first = render(<CookingNavigator recipe={turkey} onClose={jest.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start cooking' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start 10 minutes timer' }))
    expect(screen.getByText('10:00')).toBeInTheDocument()
    first.unmount()

    jest.advanceTimersByTime(2000)
    render(<CookingNavigator recipe={turkey} onClose={jest.fn()} />)
    expect(screen.getByText('Step 1 of 1')).toBeInTheDocument()
    expect(screen.getByText('09:58')).toBeInTheDocument()
    jest.useRealTimers()
  })

  test('clears the saved session when the cook exits', () => {
    const view = render(<CookingNavigator recipe={turkey} onClose={jest.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start cooking' }))
    expect(screen.getByText('Step 1 of 1')).toBeInTheDocument()
    view.unmount()

    render(<CookingNavigator recipe={turkey} onClose={jest.fn()} />)
    expect(screen.getByText('Step 1 of 1')).toBeInTheDocument()
    cleanup()

    const again = render(<CookingNavigator recipe={turkey} onClose={jest.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open options menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close' }))
    again.unmount()

    render(<CookingNavigator recipe={turkey} onClose={jest.fn()} />)
    expect(screen.getByText(/Mise en Place/)).toBeInTheDocument()
    expect(screen.queryByText('Step 1 of 1')).not.toBeInTheDocument()
  })
})

describe('cook session persistence — resilience', () => {
  const roast = {
    id: 'roast-resilience',
    name: 'Roast chicken',
    ingredients: ['1 chicken'],
    instructions: ['Roast for 10 minutes.'],
  }

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
    window.localStorage.clear()
  })

  test('restored timers keep counting under React.StrictMode', () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-11-26T16:00:00Z'))
    const first = render(<CookingNavigator recipe={roast} onClose={jest.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start cooking' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start 10 minutes timer' }))
    first.unmount()

    jest.advanceTimersByTime(2000)
    render(
      <React.StrictMode>
        <CookingNavigator recipe={roast} onClose={jest.fn()} />
      </React.StrictMode>,
    )
    expect(screen.getByText('09:58')).toBeInTheDocument()

    act(() => { jest.advanceTimersByTime(1000) })
    expect(screen.getByText('09:57')).toBeInTheDocument()
  })

  test('a failing localStorage write does not crash cooking mode', () => {
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    render(<CookingNavigator recipe={roast} onClose={jest.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start cooking' }))
    expect(screen.getByText('Step 1 of 1')).toBeInTheDocument()
  })

  test('closing still calls onClose when the saved session cannot be removed', () => {
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    const onClose = jest.fn()
    render(<CookingNavigator recipe={roast} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start cooking' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open options menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })
})
