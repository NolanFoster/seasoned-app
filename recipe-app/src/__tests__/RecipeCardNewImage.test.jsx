import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import RecipeCard from '../RecipeCard'
import { storedIdFor, storedIdForArchive } from '../App'

jest.mock('../flaggly.js', () => ({
  useFlag: () => true,
  flaggly: {},
}))

const recipe = {
  id: 'r1',
  source: 'clipped',
  name: 'Spaghetti Carbonara',
  ingredients: ['200g spaghetti'],
  instructions: ['Boil pasta.'],
}

function renderCard(onRegenerateImage) {
  render(
    <RecipeCard
      recipe={recipe}
      onClose={jest.fn()}
      onElevate={jest.fn()}
      isElevating={false}
      onSave={jest.fn()}
      onRegenerateImage={onRegenerateImage}
    />,
  )
}

function openOptionsMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
}

describe('RecipeCard — archive eligibility', () => {
  function renderArchiveCard(recipeOverrides = {}, props = {}) {
    render(
      <RecipeCard
        recipe={{ ...recipe, ...recipeOverrides }}
        onClose={jest.fn()}
        onElevate={jest.fn()}
        isElevating={false}
        onSave={jest.fn()}
        onArchive={jest.fn()}
        saveState="saved"
        {...props}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
  }

  test('enables Archive for a saved recipe that still shows a temporary id', () => {
    renderArchiveCard({ id: 'ai-123' }, { archiveRecipeId: 'stored-1' })
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeEnabled()
  })

  test('keeps Archive disabled when the host has no stored id yet', () => {
    renderArchiveCard({ id: 'clip-9' }, { archiveRecipeId: null, saveState: 'idle' })
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeDisabled()
  })
})

describe('RecipeCard — New image action', () => {
  test('asks for a new image from the options menu', async () => {
    const onRegenerateImage = jest.fn().mockResolvedValue(undefined)
    renderCard(onRegenerateImage)
    openOptionsMenu()
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'New image' }))
    })
    expect(onRegenerateImage).toHaveBeenCalledTimes(1)
  })

  test('shows progress while the image is being made', async () => {
    let finish
    const onRegenerateImage = jest.fn(() => new Promise((resolve) => { finish = resolve }))
    renderCard(onRegenerateImage)
    openOptionsMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'New image' }))
    openOptionsMenu()
    expect(screen.getByRole('menuitem', { name: /Making image/ })).toBeDisabled()
    await act(async () => { finish() })
    expect(screen.getByRole('menuitem', { name: 'New image' })).not.toBeDisabled()
  })

  test('tells the person when a new image could not be made', async () => {
    const onRegenerateImage = jest.fn().mockRejectedValue(new Error('nope'))
    renderCard(onRegenerateImage)
    openOptionsMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'New image' }))
    await waitFor(() => expect(screen.getByText('Could not make a new image. Try again.')).toBeInTheDocument())
  })

  test('hides the action when no handler is given', () => {
    renderCard(undefined)
    openOptionsMenu()
    expect(screen.queryByRole('menuitem', { name: 'New image' })).not.toBeInTheDocument()
  })
})

describe('storedIdFor', () => {
  test('writes back to the saved recipe', () => {
    expect(storedIdFor({ id: 'abc' }, 'saved', 'abc')).toBe('abc')
  })

  test('maps a just-saved generated recipe to its stored id', () => {
    expect(storedIdFor({ id: 'ai-123' }, 'saved', 'stored-1', 'ai-123')).toBe('stored-1')
    expect(storedIdFor({ id: 'clip-9' }, 'saved', 'stored-2', 'clip-9')).toBe('stored-2')
  })

  test('does not write back a different temporary recipe', () => {
    // A generated recipe staged in the plan before another recipe was saved.
    expect(storedIdFor({ id: 'ai-other' }, 'saved', 'stored-1', 'ai-123')).toBeNull()
    expect(storedIdFor({ id: 'ai-other' }, 'saved', 'stored-1')).toBeNull()
  })

  test('does not write back for an unrelated recipe such as a planner entry', () => {
    expect(storedIdFor({ id: '7c9e6679-7425-40de-944b-e07fc1f90ae7' }, 'saved', 'other')).toBeNull()
  })

  test('does not write back an unsaved recipe', () => {
    expect(storedIdFor({ id: 'ai-1' }, 'idle', null)).toBeNull()
    expect(storedIdFor({ id: 'abc' }, 'saving', 'abc')).toBeNull()
  })
})

describe('storedIdForArchive', () => {
  test('uses the persistent id after a clipped or generated recipe is saved', () => {
    expect(storedIdForArchive({ id: 'ai-123' }, 'saved', 'stored-1', 'ai-123')).toBe('stored-1')
    expect(storedIdForArchive({ id: 'clip-9' }, 'saved', 'stored-2', 'clip-9')).toBe('stored-2')
  })

  test('keeps archive disabled for a temporary id that has not been saved', () => {
    expect(storedIdForArchive({ id: 'ai-123' }, 'idle', null)).toBeNull()
    expect(storedIdForArchive({ id: 'clip-9' }, 'idle', null)).toBeNull()
  })

  test('still archives a catalog recipe opened from the meal plan', () => {
    expect(storedIdForArchive({ id: 'plan-recipe-001' }, 'idle', null)).toBe('plan-recipe-001')
  })
})
