import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import MealPlannerDrawer from '../MealPlannerDrawer.jsx'

const mockClearMealPlan = jest.fn()
const mockRestoreMealPlan = jest.fn()

jest.mock('../useDragContext.js', () => ({
  useDragContext: () => ({ isDragging: false }),
}))

jest.mock('../MealPlanContext.jsx', () => ({
  useMealPlan: () => ({
    mealPlan: { '2026-12-28': { dinner: [{ id: 'r1', name: 'Soup' }] } },
    upNext: [],
    addUpNext: jest.fn(),
    groceryList: [],
    isGeneratingList: false,
    listGenerationError: null,
    generateGroceryListStart: jest.fn(),
    generateGroceryListError: jest.fn(),
    setGroceryList: jest.fn(),
    clearGroceryList: jest.fn(),
    clearMealPlan: mockClearMealPlan,
    restoreMealPlan: mockRestoreMealPlan,
  }),
}))

function renderDrawer() {
  return render(
    <MealPlannerDrawer isOpen onClose={() => {}}>
      <div>week grid</div>
    </MealPlannerDrawer>
  )
}

describe('MealPlannerDrawer — clear plan with undo', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    mockClearMealPlan.mockReset().mockReturnValue({ snapshot: true })
    mockRestoreMealPlan.mockReset()
    jest.spyOn(window, 'confirm')
  })

  afterEach(() => {
    window.confirm.mockRestore()
    jest.useRealTimers()
  })

  test('does nothing when the user cancels the confirmation', () => {
    window.confirm.mockReturnValue(false)
    renderDrawer()

    fireEvent.click(screen.getByRole('button', { name: 'Clear meal plan' }))

    expect(mockClearMealPlan).not.toHaveBeenCalled()
    expect(screen.queryByText('Meal plan cleared.')).toBeNull()
  })

  test('clears the plan, shows the undo banner, and restores the snapshot', () => {
    window.confirm.mockReturnValue(true)
    renderDrawer()

    fireEvent.click(screen.getByRole('button', { name: 'Clear meal plan' }))
    expect(mockClearMealPlan).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Meal plan cleared.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(mockRestoreMealPlan).toHaveBeenCalledWith({ snapshot: true })
    expect(screen.queryByText('Meal plan cleared.')).toBeNull()
  })

  test('hides the undo banner after 8 seconds', () => {
    window.confirm.mockReturnValue(true)
    renderDrawer()

    fireEvent.click(screen.getByRole('button', { name: 'Clear meal plan' }))
    expect(screen.getByText('Meal plan cleared.')).toBeInTheDocument()

    act(() => {
      jest.advanceTimersByTime(8000)
    })
    expect(screen.queryByText('Meal plan cleared.')).toBeNull()
  })
})
