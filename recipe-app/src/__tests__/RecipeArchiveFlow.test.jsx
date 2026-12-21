/**
 * Archiving a recipe end to end:
 *   options menu → confirmation → POST /recipe/archive → card closes → Undo.
 *
 * Archive hides a saved recipe from search and lists without deleting it, so the
 * confirmation says so, the request carries the signed-in user's token, a
 * failure keeps the card open with the reason, and Undo restores it.
 */
import React from 'react'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from '../App'
import { MealPlanProvider } from '../MealPlanContext.jsx'
import { toLocalDateString } from '../utils/localDate.js'
import { recentRecipesStorageKey } from '../useRecentRecipes.js'

let mockFlags = ['meal-planner', 'recipe-editing', 'recipe-notes']
jest.mock('../flaggly.js', () => ({
  useFlag: (key) => mockFlags.includes(key),
  flaggly: {},
  syncFlagglyUser: jest.fn(),
}))

jest.mock('../useAuth', () => ({
  useAuth: () => ({
    user: { id: 'test-user', email: 'test@example.com' },
    token: 'token-a',
    loading: false,
    isAuthenticated: true,
    requestOTP: jest.fn(),
    verifyOTP: jest.fn(),
    signOut: jest.fn(),
  }),
}))

jest.mock('@hello-pangea/dnd', () => ({
  DragDropContext: ({ children }) => <>{children}</>,
  Droppable: ({ children }) => children({ innerRef: () => {}, droppableProps: {}, placeholder: null }, { isDraggingOver: false }),
  Draggable: ({ children }) => children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: {} }, { isDragging: false }),
}))

const PLAN_RECIPE = {
  id: 'plan-recipe-001',
  name: 'Spaghetti Carbonara',
  description: 'A classic Italian pasta dish.',
  image: '',
  prep_time: 'PT10M',
  cook_time: 'PT20M',
  recipe_yield: '4',
  ingredients: ['400g spaghetti', '3 eggs'],
  instructions: ['Boil pasta.', 'Mix with eggs.'],
  source_url: '',
}

function openRecipe() {
  render(<MealPlanProvider><App /></MealPlanProvider>)
  fireEvent.click(screen.getByRole('button', { name: /open meal planner/i }))
  fireEvent.click(screen.getByRole('button', { name: /View Spaghetti Carbonara/i }))
}

function openArchiveDialog() {
  fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
  return screen.getByRole('alertdialog', { name: 'Archive this recipe?' })
}

const archiveCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/recipe/archive'))
const restoreCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/recipe/restore'))

function respondWith(handlers = {}) {
  global.fetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${String(url).replace(/^https?:\/\/[^/]+/, '')}`
    const handler = Object.entries(handlers).find(([route]) => key.endsWith(route))
    if (handler) return Promise.resolve(handler[1])
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }) })
  })
}

describe('recipe archive flow', () => {
  beforeEach(() => {
    mockFlags = ['meal-planner', 'recipe-editing', 'recipe-notes']
    const today = toLocalDateString(new Date())
    localStorage.setItem('seasoned_meal_plan', JSON.stringify({ [today]: [PLAN_RECIPE] }))
    respondWith()
  })
  afterEach(() => localStorage.clear())

  test('confirms first, says nothing is deleted, and sends nothing until confirmed', async () => {
    openRecipe()
    const dialog = openArchiveDialog()

    expect(dialog).toHaveTextContent('Spaghetti Carbonara')
    expect(dialog).toHaveTextContent(/nothing is deleted/i)
    expect(dialog).toHaveTextContent(/undo/i)
    expect(archiveCalls()).toHaveLength(0)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(archiveCalls()).toHaveLength(0)
    expect(screen.getByRole('heading', { name: 'Spaghetti Carbonara' })).toBeInTheDocument()
  })

  test('Escape also cancels', () => {
    openRecipe()
    const dialog = openArchiveDialog()

    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(archiveCalls()).toHaveLength(0)
  })

  test('archives with the signed-in token, closes the card and offers Undo', async () => {
    const user = userEvent.setup()
    openRecipe()
    const dialog = openArchiveDialog()

    await user.click(within(dialog).getByRole('button', { name: 'Archive recipe' }))

    await waitFor(() => expect(archiveCalls()).toHaveLength(1))
    const [url, options] = archiveCalls()[0]
    expect(options.method).toBe('POST')
    expect(options.headers).toMatchObject({ Authorization: 'Bearer token-a', 'Content-Type': 'application/json' })
    expect(JSON.parse(options.body)).toEqual({ recipeId: 'plan-recipe-001' })
    expect(String(url)).toMatch(/\/recipe\/archive$/)

    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Spaghetti Carbonara' })).not.toBeInTheDocument())
    expect(await screen.findByRole('status')).toHaveTextContent('Archived “Spaghetti Carbonara”')
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  test('Undo restores the recipe and says so', async () => {
    const user = userEvent.setup()
    openRecipe()
    await user.click(within(openArchiveDialog()).getByRole('button', { name: 'Archive recipe' }))
    await user.click(await screen.findByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(restoreCalls()).toHaveLength(1))
    expect(JSON.parse(restoreCalls()[0][1].body)).toEqual({ recipeId: 'plan-recipe-001' })
    expect(restoreCalls()[0][1].headers).toMatchObject({ Authorization: 'Bearer token-a' })
    expect(await screen.findByRole('status')).toHaveTextContent('Restored “Spaghetti Carbonara”')
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  test('offers a retry when the restore fails', async () => {
    const user = userEvent.setup()
    respondWith({ 'POST /recipe/restore': { ok: false, status: 500, json: () => Promise.resolve({}) } })
    openRecipe()
    await user.click(within(openArchiveDialog()).getByRole('button', { name: 'Archive recipe' }))
    await user.click(await screen.findByRole('button', { name: 'Undo' }))

    expect(await screen.findByText('Could not restore the recipe. Try again.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  test('keeps the card open and explains when someone else saved the recipe', async () => {
    const user = userEvent.setup()
    respondWith({
      'POST /recipe/archive': { ok: false, status: 403, json: () => Promise.resolve({ code: 'not_owner', error: 'Only the person who saved this recipe can change it' }) },
    })
    openRecipe()
    const dialog = openArchiveDialog()

    await user.click(within(dialog).getByRole('button', { name: 'Archive recipe' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Only the person who saved this recipe can archive it.')
    expect(screen.getByRole('heading', { name: 'Spaghetti Carbonara' })).toBeInTheDocument()
    // The dialog is usable again, so the user can cancel or retry.
    expect(within(dialog).getByRole('button', { name: 'Archive recipe' })).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  test('surfaces the server\'s reason for other failures', async () => {
    const user = userEvent.setup()
    respondWith({ 'POST /recipe/archive': { ok: false, status: 404, json: () => Promise.resolve({ error: 'Recipe not found' }) } })
    openRecipe()
    const dialog = openArchiveDialog()

    await user.click(within(dialog).getByRole('button', { name: 'Archive recipe' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Recipe not found')
  })

  test('removes the archived recipe from Recently Viewed', async () => {
    const user = userEvent.setup()
    localStorage.setItem(recentRecipesStorageKey('test-user'), JSON.stringify([
      PLAN_RECIPE,
      { ...PLAN_RECIPE, id: 'other-recipe', name: 'Miso Soup' },
    ]))
    openRecipe()
    await user.click(within(openArchiveDialog()).getByRole('button', { name: 'Archive recipe' }))

    await waitFor(() => {
      const recents = JSON.parse(localStorage.getItem(recentRecipesStorageKey('test-user')) || '[]')
      expect(recents.map((r) => r.id)).toEqual(['other-recipe'])
    })
  })

  test('is not offered when recipe editing is turned off', () => {
    mockFlags = ['meal-planner']
    openRecipe()
    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))

    expect(screen.queryByRole('menuitem', { name: 'Archive' })).not.toBeInTheDocument()
  })

  test('is disabled for a recipe that is not in the catalog yet', () => {
    const today = toLocalDateString(new Date())
    localStorage.setItem('seasoned_meal_plan', JSON.stringify({ [today]: [{ ...PLAN_RECIPE, id: 'ai-temp-123' }] }))
    openRecipe()
    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))

    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeDisabled()
  })

  test('lets a just-saved generated recipe be archived by its stored id', async () => {
    const user = userEvent.setup()
    respondWith({
      'POST /generate': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          success: true,
          recipe: {
            name: 'AI Omelette',
            description: 'An AI-crafted omelette.',
            ingredients: ['2 eggs'],
            instructions: ['Cook.'],
          },
        }),
      },
      'POST /recipe/save': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'saved-ai-1' }),
      },
    })
    render(<MealPlanProvider><App /></MealPlanProvider>)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'omelette' } })
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'AI Omelette' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('menu', { name: 'Recipe actions' }), { key: 'Escape' })

    fireEvent.click(screen.getByTitle('Save recipe'))
    await waitFor(() => expect(screen.getByTitle('Recipe saved')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeEnabled()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
    await user.click(within(screen.getByRole('alertdialog', { name: 'Archive this recipe?' })).getByRole('button', { name: 'Archive recipe' }))

    await waitFor(() => expect(archiveCalls()).toHaveLength(1))
    expect(JSON.parse(archiveCalls()[0][1].body)).toEqual({ recipeId: 'saved-ai-1' })
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'AI Omelette' })).not.toBeInTheDocument())
  })

  test('lets a just-saved clipped recipe be archived by its stored id', async () => {
    const user = userEvent.setup()
    respondWith({
      'POST /clip': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          recipe: {
            name: 'Clipped Soup',
            description: 'A clipped soup recipe.',
            ingredients: ['water'],
            instructions: ['Boil.'],
          },
        }),
      },
      'POST /recipe/save': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'saved-clip-1' }),
      },
    })
    render(<MealPlanProvider><App /></MealPlanProvider>)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'https://example.com/soup' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Clipped Soup' })).toBeInTheDocument())

    fireEvent.click(screen.getByTitle('Save recipe'))
    await waitFor(() => expect(screen.getByTitle('Recipe saved')).toBeInTheDocument())

    await user.click(within(openArchiveDialog()).getByRole('button', { name: 'Archive recipe' }))

    await waitFor(() => expect(archiveCalls()).toHaveLength(1))
    expect(JSON.parse(archiveCalls()[0][1].body)).toEqual({ recipeId: 'saved-clip-1' })
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Clipped Soup' })).not.toBeInTheDocument())
  })

  test('removes an archived recipe from cached Last Search results', async () => {
    const user = userEvent.setup()
    const cake = { ...PLAN_RECIPE, id: 'abc123', name: 'Chocolate Cake' }
    const soup = { ...PLAN_RECIPE, id: 'soup456', name: 'Tomato Soup' }
    respondWith({
      'GET /api/search?q=cake&type=recipe&limit=10': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ results: [{ id: 'abc123' }, { id: 'soup456' }] }),
      },
      'GET /api/recipes/abc123': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: cake }),
      },
      'GET /api/recipes/soup456': {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: soup }),
      },
    })
    render(<MealPlanProvider><App /></MealPlanProvider>)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'cake' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    await waitFor(() => expect(screen.getByText('Chocolate Cake')).toBeInTheDocument())
    fireEvent.click(screen.getByText('Chocolate Cake'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Chocolate Cake' })).toBeInTheDocument())

    await user.click(within(openArchiveDialog()).getByRole('button', { name: 'Archive recipe' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Chocolate Cake' })).not.toBeInTheDocument())

    fireEvent.focus(screen.getByRole('combobox'))
    expect(screen.getByRole('group', { name: /Last search: cake/i })).toBeInTheDocument()
    expect(screen.queryByText('Chocolate Cake')).not.toBeInTheDocument()
    expect(screen.getByText('Tomato Soup')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Tomato Soup'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Tomato Soup' })).toBeInTheDocument())
    const recents = JSON.parse(localStorage.getItem(recentRecipesStorageKey('test-user')) || '[]')
    expect(recents.map((recipe) => recipe.id)).not.toContain('abc123')
  })
})
