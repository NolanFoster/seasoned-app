import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../App'
import { MealPlanProvider } from '../MealPlanContext.jsx'
import { getCachedRecipes } from '../utils/offlineRecipeCache.js'
import { readSyncQueue } from '../utils/offlineSyncQueue.js'

let mockAuthState = {
  user: { id: 'user-a', email: 'alice@example.com' },
  token: 'token-a',
  loading: false,
  isAuthenticated: true,
  requestOTP: jest.fn(),
  verifyOTP: jest.fn(),
  signInWithPasskey: jest.fn(),
  registerPasskey: jest.fn(),
  signOut: jest.fn(),
}

jest.mock('../useAuth', () => ({
  useAuth: () => mockAuthState,
  canUsePasskeys: () => false,
}))

jest.mock('../flaggly.js', () => ({
  useFlag: () => true,
  flaggly: {},
  syncFlagglyUser: jest.fn(),
}))

jest.mock('@hello-pangea/dnd', () => ({
  DragDropContext: ({ children }) => <>{children}</>,
  Droppable: ({ children }) => children({ innerRef: () => {}, droppableProps: {}, placeholder: null }, { isDraggingOver: false }),
  Draggable: ({ children }) => children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: {} }, { isDragging: false }),
}))

function makeClipResponse(name, ingredients = ['peanuts', 'noodles']) {
  return {
    recipe: {
      name,
      description: `${name} description`,
      image: '',
      prepTime: 'PT10M',
      cookTime: 'PT15M',
      servings: '2',
      ingredients,
      instructions: ['Cook and serve.'],
    },
  }
}

describe('cross-account UI and localStorage isolation', () => {
  const originalOnline = window.navigator.onLine

  beforeEach(() => {
    localStorage.clear()
    global.fetch.mockReset()
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })

    mockAuthState = {
      user: { id: 'user-a', email: 'alice@example.com' },
      token: 'token-a',
      loading: false,
      isAuthenticated: true,
      requestOTP: jest.fn(),
      verifyOTP: jest.fn(),
      signInWithPasskey: jest.fn(),
      registerPasskey: jest.fn(),
      signOut: jest.fn(() => {
        mockAuthState = {
          ...mockAuthState,
          user: null,
          token: null,
          isAuthenticated: false,
        }
      }),
    }

    global.fetch.mockImplementation((url) => {
      if (String(url).endsWith('/clip')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(makeClipResponse('Alice Peanut Pad Thai')),
        })
      }
      if (String(url).includes('/recipe/save')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ success: true, id: 'saved-alice-1' }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data: [] }),
      })
    })
  })

  afterEach(() => {
    Object.defineProperty(window.navigator, 'onLine', { value: originalOnline, configurable: true })
  })

  test('clears activeRecipe, omnibox state, open modals, recents, and offline cache across sign-out and User B sign-in', async () => {
    const view = render(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )

    // User A clips a recipe, saves it, opens Meal Planner drawer, and leaves omnibox text
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'https://example.com/alice-pad-thai' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(screen.getByRole('heading', { name: /Alice Peanut Pad Thai/i })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: /saved/i })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /open meal planner/i }))
    expect(screen.getByTestId('meal-planner-drawer')).toHaveClass('is-open')

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'alice query' } })
    expect(screen.getByRole('combobox')).toHaveValue('alice query')

    // User A signs out via UserMenu
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    expect(mockAuthState.signOut).toHaveBeenCalledTimes(1)

    view.rerender(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )
    expect(screen.getByRole('heading', { name: 'Welcome' })).toBeInTheDocument()

    // User B signs in
    mockAuthState = {
      ...mockAuthState,
      user: { id: 'user-b', email: 'bob@example.com' },
      token: 'token-b',
      isAuthenticated: true,
    }
    view.rerender(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )

    // Clean home state: no activeRecipe, empty omnibox, drawer closed, no leaked recents
    expect(screen.queryByRole('heading', { name: /Alice Peanut Pad Thai/i })).not.toBeInTheDocument()
    const bobInput = screen.getByRole('combobox')
    expect(bobInput).toHaveValue('')
    expect(screen.getByTestId('meal-planner-drawer')).not.toHaveClass('is-open')

    fireEvent.focus(bobInput)
    expect(screen.queryByText('Recently Viewed')).not.toBeInTheDocument()
    expect(screen.queryByText('Alice Peanut Pad Thai')).not.toBeInTheDocument()

    // PlannerSuggestions inside drawer must not show User A's recipes
    fireEvent.click(screen.getByTestId('open-meal-planner-btn'))
    expect(screen.queryByText('Alice Peanut Pad Thai')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /close meal planner/i }))

    // Offline search as User B must not surface User A's cached recipes
    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true })
    fireEvent.change(bobInput, { target: { value: 'pad thai' } })
    fireEvent.keyDown(bobInput, { key: 'Enter' })

    await waitFor(() => expect(screen.getByText(/No recipes found for "pad thai"/i)).toBeInTheDocument())
    expect(screen.queryByText('Alice Peanut Pad Thai')).not.toBeInTheDocument()

    // Storage scopes remain isolated
    expect(getCachedRecipes('user-a').map((r) => r.name)).toContain('Alice Peanut Pad Thai')
    expect(getCachedRecipes('user-b')).toEqual([])
    expect(readSyncQueue()).toEqual([])
  })

  test('direct account switch without intermediate sign-out resets UI and does not cache User A activeRecipe under User B', async () => {
    const view = render(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )

    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'https://example.com/alice-pad-thai' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('heading', { name: /Alice Peanut Pad Thai/i })).toBeInTheDocument())

    // Open MCP Setup modal before direct switch
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connect AI agent (MCP)' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Direct switch to User B
    mockAuthState = {
      ...mockAuthState,
      user: { id: 'user-b', email: 'bob@example.com' },
      token: 'token-b',
      isAuthenticated: true,
    }
    view.rerender(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )

    await waitFor(() => expect(screen.queryByRole('heading', { name: /Alice Peanut Pad Thai/i })).not.toBeInTheDocument())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox')).toHaveValue('')
    expect(getCachedRecipes('user-b')).toEqual([])
  })

  test('discards in-flight clip response when user signs out before fetch resolves', async () => {
    let resolveClip
    global.fetch.mockImplementation((url) => {
      if (String(url).endsWith('/clip')) {
        return new Promise((resolve) => {
          resolveClip = resolve
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data: [] }),
      })
    })

    const view = render(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )

    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'https://example.com/slow-recipe' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // User A signs out while clip is still in flight
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))

    // User B signs in before User A's clip resolves
    mockAuthState = {
      ...mockAuthState,
      user: { id: 'user-b', email: 'bob@example.com' },
      token: 'token-b',
      isAuthenticated: true,
    }
    view.rerender(
      <MealPlanProvider>
        <App />
      </MealPlanProvider>
    )

    await act(async () => {
      resolveClip({
        ok: true,
        status: 200,
        json: () => Promise.resolve(makeClipResponse('Late Alice Recipe')),
      })
      await Promise.resolve()
    })

    expect(screen.queryByRole('heading', { name: /Late Alice Recipe/i })).not.toBeInTheDocument()
    expect(getCachedRecipes('user-b')).toEqual([])
  })
})
