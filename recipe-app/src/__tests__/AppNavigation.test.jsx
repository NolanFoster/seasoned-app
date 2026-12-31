/** Back, refresh, saved recipes on the home screen, and recovering from generation. */
import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../App'
import { MealPlanProvider } from '../MealPlanContext.jsx'
import { buildHash, parseRoute } from '../useAppRoute.js'

jest.unmock('../useMyRecipes.js')
jest.mock('../flaggly.js', () => ({ useFlag: () => true, flaggly: {}, syncFlagglyUser: jest.fn() }))

jest.mock('../usePantry.js', () => ({
  ...jest.requireActual('../usePantry.js'),
  usePantry: () => ({ items: [], loading: false, syncError: '', available: true, ledgerAvailable: false }),
}))

const mockAuth = {
  user: { id: 'u1', email: 'a@example.com' }, token: 't1', loading: false, isAuthenticated: true, signOut: jest.fn(),
}
jest.mock('../useAuth', () => ({ useAuth: () => mockAuth }))

const SOUP = { id: 'soup', title: 'Miso Soup', ingredients: ['1 tbsp miso'], instructions: ['Simmer the soup.'], servings: '2' }
const RECENT = { id: 'ai-1', name: 'Lemon Rice', ingredients: ['1 cup rice'], instructions: ['Boil the rice.'] }
const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) })

let routes
const mount = () => render(<MealPlanProvider><App /></MealPlanProvider>)
const card = (name) => screen.findByRole('heading', { name, level: 2 })
const type = (value) => fireEvent.change(screen.getByRole('combobox'), { target: { value } })
async function browser(direction) {
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }))
    window.history[direction]()
    await popped
  })
}

beforeEach(() => {
  localStorage.clear()
  jest.spyOn(console, 'error').mockImplementation(() => {})
  routes = { '/api/my-recipes': () => reply({ success: true, recipes: [SOUP], nextOffset: null }) }
  global.fetch.mockImplementation((url, options) => {
    const match = Object.keys(routes).find((path) => String(url).includes(path))
    return match ? routes[match](url, options) : reply({})
  })
})
afterEach(() => {
  console.error.mockRestore()
  global.fetch.mockImplementation(() => reply({}))
})

describe('route parsing', () => {
  test.each(['', '#/planner', '#/recipes', '#/recipe/a%2Fb', '#/recipe/x/cook'])('round-trips %p', (hash) => {
    expect(buildHash(parseRoute(hash))).toBe(hash)
  })
  test.each(['#nonsense', '#/recipe/', '#/recipe/%E0%A4%A'])('treats %p as home', (hash) => {
    expect(parseRoute(hash)).toEqual({ view: 'home' })
  })
})

describe('Back, forward and refresh', () => {
  test('Back closes a recipe and Forward reopens it', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Miso Soup/ }))
    await card('Miso Soup')
    expect(window.location.hash).toBe('#/recipe/soup')

    await browser('back')
    expect(window.location.hash).toBe('')
    expect(screen.queryByTitle('Close')).not.toBeInTheDocument()

    await browser('forward')
    expect(await screen.findByTitle('Close')).toBeInTheDocument()
  })

  test('Back leaves cooking mode for the recipe', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Miso Soup/ }))
    fireEvent.click(await screen.findByRole('button', { name: /step-by-step cooking/ }))
    await waitFor(() => expect(window.location.hash).toBe('#/recipe/soup/cook'))
    await browser('back')
    expect(screen.queryByRole('button', { name: 'Start cooking' })).not.toBeInTheDocument()
    expect(screen.getByTitle('Close')).toBeInTheDocument()
  })

  test('closing a recipe goes back rather than adding another entry', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Miso Soup/ }))
    await card('Miso Soup')
    const entries = window.history.length
    fireEvent.click(screen.getByTitle('Close'))
    await waitFor(() => expect(window.location.hash).toBe(''))
    expect(window.history.length).toBe(entries)
  })

  test('focus returning to the search box behind a recipe does not cover home on close', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Miso Soup/ }))
    await card('Miso Soup')
    fireEvent.focus(screen.getByRole('combobox'))
    fireEvent.click(screen.getByTitle('Close'))
    expect(screen.queryByText('Recently Viewed')).not.toBeInTheDocument()
  })

  test('refresh restores an unsaved recipe from this browser', async () => {
    localStorage.setItem('seasoned_recent_recipes::u1', JSON.stringify([RECENT]))
    window.history.replaceState(null, '', '/#/recipe/ai-1')
    mount()
    await card('Lemon Rice')
    expect(screen.getByRole('button', { name: 'Save recipe' })).toBeEnabled()
  })

  test('opens a stored recipe this browser has never seen', async () => {
    routes['/api/recipes/far'] = () => reply({ ...SOUP, id: 'far', title: 'Far Away Stew' })
    window.history.replaceState(null, '', '/#/recipe/far')
    mount()
    await card('Far Away Stew')
    expect(window.location.hash).toBe('#/recipe/far')
  })

  test('explains a recipe that cannot be opened and returns home', async () => {
    routes['/api/recipes/nope'] = () => reply({}, 404)
    window.history.replaceState(null, '', '/#/recipe/nope')
    mount()
    expect(await screen.findByRole('alert')).toHaveTextContent('couldn’t open that recipe')
    await waitFor(() => expect(window.location.hash).toBe(''))
  })

  test('a cooking URL cannot open a technique the safety check blocks', async () => {
    routes['/api/recipes/can'] = () => reply({
      id: 'can', title: 'Canned Beans', ingredients: ['3 lbs green beans'], instructions: ['Pressure can the jars for the pantry.'],
    })
    window.history.replaceState(null, '', '/#/recipe/can/cook')
    mount()
    await card('Canned Beans')
    expect(screen.queryByRole('button', { name: 'Start cooking' })).not.toBeInTheDocument()
  })

  test('the planner has a URL and hides the pantry button that covered it', async () => {
    window.history.replaceState(null, '', '/#/planner')
    mount()
    await waitFor(() => expect(screen.getByTestId('meal-planner-drawer')).toHaveClass('is-open'))
    expect(screen.getByTestId('home-pantry-entry')).not.toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close meal planner' }))
    expect(window.location.hash).toBe('')
  })
})

describe('My recipes', () => {
  test('loads the next page without repeats', async () => {
    const page = (from, count) => Array.from({ length: count }, (_, i) => ({ ...SOUP, id: `r${from + i}`, title: `Recipe ${from + i}` }))
    routes['/api/my-recipes'] = (url) => (String(url).includes('offset=0')
      ? reply({ recipes: page(0, 7), nextOffset: 7 })
      : reply({ recipes: page(6, 2), nextOffset: null }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'See all' }))
    expect(window.location.hash).toBe('#/recipes')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('button', { name: /Recipe 7/ })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Recipe \d/ })).toHaveLength(8)
  })

  test('sends the token, and shows a retry when loading fails', async () => {
    routes['/api/my-recipes'] = () => reply({ error: 'boom' }, 500)
    mount()
    expect(await screen.findByText(/couldn’t load your recipes/)).toBeInTheDocument()
    expect(global.fetch.mock.calls.find(([url]) => url.includes('my-recipes'))[1].headers.Authorization).toBe('Bearer t1')
    routes['/api/my-recipes'] = () => reply({ recipes: [SOUP], nextOffset: null })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: /Miso Soup/ })).toBeInTheDocument()
  })

  test('stays out of the way until the worker has the endpoint', async () => {
    routes['/api/my-recipes'] = () => reply({}, 404)
    mount()
    await screen.findByRole('heading', { name: 'Start with a recipe idea' })
    expect(screen.queryByRole('heading', { name: 'My recipes' })).not.toBeInTheDocument()
  })
})

describe('search and generate', () => {
  test('offers to generate a dish that search did not find', async () => {
    routes['/api/search'] = () => reply({ results: [] })
    routes['/generate'] = () => reply({ success: true, recipe: { name: 'Beef Wellington', ingredients: ['beef'], instructions: ['Roast.'] } })
    mount()
    type('beef wellington')
    fireEvent.click(await screen.findByRole('button', { name: 'Generate “beef wellington”' }))
    await card('Beef Wellington')
  })

  test('keeps what was typed when generation fails', async () => {
    routes['/generate'] = () => reply({}, 500)
    mount()
    type('mushroom risotto, no wine')
    fireEvent.click(screen.getByTitle('Generate AI recipe'))
    expect(await screen.findByRole('alert')).toHaveTextContent('couldn’t create that recipe')
    expect(screen.getByRole('combobox')).toHaveValue('mushroom risotto, no wine')
  })

  test('explains an allergen block', async () => {
    routes['/generate'] = () => reply({ code: 'ALLERGEN_SAFETY_BLOCK' }, 422)
    mount()
    type('pad thai')
    fireEvent.click(screen.getByTitle('Generate AI recipe'))
    expect(await screen.findByRole('alert')).toHaveTextContent('fits your saved allergens')
  })

  test('Cancel aborts, restores the text, and ignores a late answer', async () => {
    let finish
    let signal
    routes['/generate'] = (_, options) => {
      signal = options.signal
      return new Promise((resolve) => { finish = resolve })
    }
    mount()
    type('slow stew')
    fireEvent.click(screen.getByTitle('Generate AI recipe'))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(signal.aborted).toBe(true)
    expect(screen.getByRole('combobox')).toHaveValue('slow stew')
    await act(async () => { finish(await reply({ success: true, recipe: { name: 'Late Stew' } })) })
    expect(screen.queryByRole('heading', { name: 'Late Stew' })).not.toBeInTheDocument()
  })

  test('cancelling Elevate keeps the recipe open and saved', async () => {
    routes['/elevate'] = () => new Promise(() => {})
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /Miso Soup/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'More recipe options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elevate' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Elevate/ })).getByRole('button', { name: /Elevate recipe/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await card('Miso Soup')
    expect(screen.getByRole('button', { name: 'Recipe saved' })).toBeInTheDocument()
  })
})
