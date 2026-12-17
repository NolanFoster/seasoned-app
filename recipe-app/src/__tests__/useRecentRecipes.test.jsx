import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { recentRecipesStorageKey, useRecentRecipes } from '../useRecentRecipes'

function TestHarness({ userId = null }) {
  const [recents, add, clear] = useRecentRecipes(userId)
  return (
    <div>
      <span data-testid="count">{recents.length}</span>
      <span data-testid="names">{recents.map((r) => r.name).join(',')}</span>
      <button data-testid="add" onClick={() => add({ id: 'r1', name: 'Recipe 1' })}>Add</button>
      <button data-testid="add-b" onClick={() => add({ id: 'r2', name: 'Recipe 2' })}>Add B</button>
      <button data-testid="add-invalid" onClick={() => add(null)}>Add Invalid</button>
      <button data-testid="clear" onClick={clear}>Clear</button>
    </div>
  )
}

describe('useRecentRecipes', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  test('computes guest and per-user storage keys', () => {
    expect(recentRecipesStorageKey()).toBe('seasoned_recent_recipes')
    expect(recentRecipesStorageKey('')).toBe('seasoned_recent_recipes')
    expect(recentRecipesStorageKey('user-a')).toBe('seasoned_recent_recipes::user-a')
  })

  test('starts with empty recents', () => {
    render(<TestHarness />)
    expect(screen.getByTestId('count')).toHaveTextContent('0')
  })

  test('add adds recipe to recents and ignores invalid input', () => {
    render(<TestHarness />)
    fireEvent.click(screen.getByTestId('add-invalid'))
    expect(screen.getByTestId('count')).toHaveTextContent('0')
    fireEvent.click(screen.getByTestId('add'))
    expect(screen.getByTestId('count')).toHaveTextContent('1')
  })

  test('clear removes all recents', () => {
    render(<TestHarness />)
    fireEvent.click(screen.getByTestId('add'))
    fireEvent.click(screen.getByTestId('clear'))
    expect(screen.getByTestId('count')).toHaveTextContent('0')
  })

  test('handles corrupted localStorage gracefully', () => {
    localStorage.setItem('seasoned_recent_recipes', 'invalid json {{{')
    render(<TestHarness />)
    expect(screen.getByTestId('count')).toHaveTextContent('0')
  })

  test('isolates recent recipes across user accounts and sign-out', () => {
    const { rerender } = render(<TestHarness userId="user-a" />)
    fireEvent.click(screen.getByTestId('add'))
    expect(screen.getByTestId('names')).toHaveTextContent('Recipe 1')
    expect(JSON.parse(localStorage.getItem('seasoned_recent_recipes::user-a'))).toHaveLength(1)

    // Sign out -> guest key is clean
    rerender(<TestHarness userId={null} />)
    expect(screen.getByTestId('count')).toHaveTextContent('0')
    expect(screen.getByTestId('names')).toHaveTextContent('')

    // Sign in as User B -> does not see User A's recents
    rerender(<TestHarness userId="user-b" />)
    expect(screen.getByTestId('count')).toHaveTextContent('0')
    fireEvent.click(screen.getByTestId('add-b'))
    expect(screen.getByTestId('names')).toHaveTextContent('Recipe 2')

    // Clearing User B leaves User A intact
    fireEvent.click(screen.getByTestId('clear'))
    expect(screen.getByTestId('count')).toHaveTextContent('0')

    rerender(<TestHarness userId="user-a" />)
    expect(screen.getByTestId('names')).toHaveTextContent('Recipe 1')
  })
})
