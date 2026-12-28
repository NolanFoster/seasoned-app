/**
 * Integration test for the recipe card's "New image" action:
 *   options menu → POST /image on the generation worker → the open card,
 *   the planner entry and (for a saved recipe) the stored record update.
 */
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import App from '../App'
import { MealPlanProvider } from '../MealPlanContext.jsx'
import { toLocalDateString } from '../utils/localDate.js'

jest.mock('../flaggly.js', () => ({
  useFlag: (key) => ['meal-planner'].includes(key),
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

const NEW_IMAGE = 'https://img.test/fresh.png'
const PERMANENT_IMAGE = 'https://images.test/recipes/abc123/fresh.png'
const RECENTS_KEY = 'seasoned_recent_recipes::test-user'

const PLAN_RECIPE = {
  id: 'plan-recipe-001',
  name: 'Spaghetti Carbonara',
  description: 'A classic Italian pasta dish.',
  image: 'https://example.test/old.jpg',
  ingredients: ['400g spaghetti', '3 eggs'],
  instructions: ['Boil pasta.', 'Mix with eggs.'],
}

const SAVED_RECIPE = {
  id: 'abc123',
  name: 'Chocolate Cake',
  description: 'A rich cake.',
  image: 'https://example.test/cake-old.jpg',
  ingredients: ['flour', 'cocoa'],
  instructions: ['Bake.'],
  source_url: '',
}

function jsonResponse(body, ok = true, status = 200) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) })
}

function mockBackend({ image = () => jsonResponse({ success: true, imageUrl: NEW_IMAGE }), update } = {}) {
  global.fetch.mockImplementation((url, options = {}) => {
    const path = String(url)
    if (options.method === 'POST' && path.endsWith('/image')) return image()
    if (options.method === 'PUT' && path.endsWith('/recipe/update')) {
      return update ? update() : jsonResponse({ success: true, recipe: { imageUrl: PERMANENT_IMAGE } })
    }
    return jsonResponse({ success: true, data: [] })
  })
}

function callsTo(suffix, method) {
  return global.fetch.mock.calls.filter(([url, options]) => options?.method === method && String(url).endsWith(suffix))
}

async function askForNewImage() {
  fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'New image' }))
  })
}

function openFromPlanner() {
  const today = toLocalDateString(new Date())
  localStorage.setItem('seasoned_meal_plan', JSON.stringify({ [today]: [PLAN_RECIPE] }))
  render(<MealPlanProvider><App /></MealPlanProvider>)
  fireEvent.click(screen.getByRole('button', { name: /open meal planner/i }))
  fireEvent.click(screen.getByRole('button', { name: /View Spaghetti Carbonara/i }))
}

async function openSavedFromRecents() {
  localStorage.setItem(RECENTS_KEY, JSON.stringify([SAVED_RECIPE]))
  render(<MealPlanProvider><App /></MealPlanProvider>)
  fireEvent.focus(screen.getByRole('combobox'))
  await waitFor(() => screen.getByText('Chocolate Cake'))
  fireEvent.click(screen.getByText('Chocolate Cake'))
}

describe('New image flow', () => {
  afterEach(() => localStorage.clear())

  test('a recipe opened from the planner gets a new picture on the card and in the plan', async () => {
    mockBackend()
    openFromPlanner()
    await askForNewImage()

    await waitFor(() => expect(screen.getByRole('img', { name: 'Spaghetti Carbonara' })).toHaveAttribute('src', NEW_IMAGE))

    const [[, options]] = callsTo('/image', 'POST')
    expect(JSON.parse(options.body)).toEqual({
      recipe: {
        name: 'Spaghetti Carbonara',
        description: 'A classic Italian pasta dish.',
        ingredients: ['400g spaghetti', '3 eggs'],
      },
    })
    // A planner entry is not a stored recipe, so nothing is written back.
    expect(callsTo('/recipe/update', 'PUT')).toHaveLength(0)

    // The planner entry shows the new picture too.
    fireEvent.click(screen.getByRole('button', { name: /open meal planner/i }))
    const thumb = document.querySelector('.meal-item img.meal-item-thumb')
    expect(thumb).toHaveAttribute('src', NEW_IMAGE)
  })

  test('a saved recipe stores the new picture and shows the permanent copy', async () => {
    mockBackend()
    await openSavedFromRecents()
    await askForNewImage()

    await waitFor(() => expect(screen.getByRole('img', { name: 'Chocolate Cake' })).toHaveAttribute('src', PERMANENT_IMAGE))

    const [[, options]] = callsTo('/recipe/update', 'PUT')
    expect(options.headers).toMatchObject({ Authorization: 'Bearer token-a' })
    expect(JSON.parse(options.body)).toEqual({ recipeId: 'abc123', updates: { imageUrl: NEW_IMAGE } })

    const recents = JSON.parse(localStorage.getItem(RECENTS_KEY))
    expect(recents[0]).toMatchObject({ id: 'abc123', image: PERMANENT_IMAGE })
  })

  test('still shows the new picture when storing it fails', async () => {
    mockBackend({ update: () => Promise.reject(new Error('offline')) })
    await openSavedFromRecents()
    await askForNewImage()

    await waitFor(() => expect(screen.getByRole('img', { name: 'Chocolate Cake' })).toHaveAttribute('src', NEW_IMAGE))
  })

  test('keeps the old picture and says so when no new image could be made', async () => {
    mockBackend({ image: () => jsonResponse({ success: false, error: 'busy' }, false, 502) })
    openFromPlanner()
    await askForNewImage()

    expect(await screen.findByText('Could not make a new image. Try again.')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Spaghetti Carbonara' })).toHaveAttribute('src', PLAN_RECIPE.image)
  })
})
