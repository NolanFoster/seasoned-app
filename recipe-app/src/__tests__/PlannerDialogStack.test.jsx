import React, { useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import MealPlanner from '../MealPlanner.jsx'
import AutoFillMealPlan from '../AutoFillMealPlan.jsx'
import BulkScheduleMeals from '../BulkScheduleMeals.jsx'
import { toLocalDateString } from '../utils/localDate.js'

jest.mock('@hello-pangea/dnd', () => ({
  DragDropContext: ({ children }) => children,
  Droppable: ({ children }) => children({ innerRef: () => {}, droppableProps: {}, placeholder: null }, { isDraggingOver: false }),
  Draggable: ({ children }) => children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: {} }, { isDragging: false }),
}))
jest.mock('../DragPortal.jsx', () => ({ children }) => children)
jest.mock('../UpNextCard.jsx', () => () => null)
jest.mock('../flaggly.js', () => ({ useFlag: () => false }))

const mockPlan = {
  [toLocalDateString(new Date())]: {
    breakfast: [], lunch: [], dinner: [{ id: 'meal', name: 'Soup', ingredients: ['beans'] }], snack: [],
  },
}
const mockContext = {
  mealPlan: mockPlan,
  upNext: [{ id: 'staged', name: 'Staged' }],
  groceryList: [{ id: 'grocery', name: 'Beans', category: 'Pantry', completed: false }],
  isGeneratingList: false,
  setActiveRecipe: jest.fn(), moveMeal: jest.fn(), removeMeal: jest.fn(),
  addMeal: jest.fn(), removeUpNext: jest.fn(), addUpNext: jest.fn(),
  toggleItemCompletion: jest.fn(), deleteItem: jest.fn(), addCustomItem: jest.fn(),
}
jest.mock('../MealPlanContext.jsx', () => ({ useMealPlan: () => mockContext }))

function Harness() {
  const [isOpen, setIsOpen] = useState(false)
  const [autofillOpen, setAutofillOpen] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  return (
    <>
      <MealPlanner
        isOpen={isOpen}
        onToggle={() => setIsOpen((v) => !v)}
        onClose={() => setIsOpen(false)}
        autofillEnabled
        onOpenAutofill={() => setAutofillOpen(true)}
        bulkScheduleEnabled
        onOpenBulkSchedule={() => setBulkOpen(true)}
        stackedModalOpen={autofillOpen || bulkOpen}
        planMigrationEnabled
      />
      <AutoFillMealPlan open={autofillOpen} onClose={() => setAutofillOpen(false)} />
      <BulkScheduleMeals open={bulkOpen} onClose={() => setBulkOpen(false)} />
    </>
  )
}

function openPlanner() {
  render(<Harness />)
  const toggle = screen.getByRole('button', { name: 'Open meal planner' })
  toggle.focus()
  fireEvent.click(toggle)
  expect(screen.getByRole('dialog', { name: 'Meal Planner' })).toBeInTheDocument()
  return toggle
}

function expectTrap(dialog, first, last) {
  last.focus()
  fireEvent.keyDown(last, { key: 'Tab' })
  expect(first).toHaveFocus()
  fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
  expect(last).toHaveFocus()
  // If focus was moved outside programmatically, Tab returns it to the modal.
}

test('grocery list owns Tab and Escape, returns to View List, and preserves the drawer opener', () => {
  const toggle = openPlanner()
  const viewList = screen.getByRole('button', { name: 'View generated grocery list' })
  viewList.focus()
  fireEvent.click(viewList)
  const grocery = screen.getByRole('dialog', { name: 'Grocery List' })
  const buttons = [...grocery.querySelectorAll('button:not([disabled]), input:not([disabled])')]
  expectTrap(grocery, buttons[0], buttons[buttons.length - 1])
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Grocery List' })).toBeNull()
  expect(screen.getByRole('dialog', { name: 'Meal Planner' })).toBeInTheDocument()
  expect(viewList).toHaveFocus()
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Meal Planner' })).toBeNull()
  expect(toggle).toHaveFocus()
})

test.each([
  ['Auto-fill my week', 'Auto-fill your week', 'Close auto-fill'],
  ['Schedule all staged recipes', 'Schedule your staged recipes', 'Close bulk scheduling'],
])('%s takes focus and closes on Escape without closing the planner', (triggerName, dialogName, closeName) => {
  openPlanner()
  const trigger = screen.getByRole('button', { name: triggerName })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog', { name: dialogName })
  const first = within(dialog).getByRole('button', { name: closeName })
  const last = [...dialog.querySelectorAll('button:not([disabled]), input:not([disabled])')].pop()
  expect(first).toHaveFocus()
  expectTrap(dialog, first, last)
  // Focus escaped by script still returns to the modal on Tab.
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'Tab' })
  expect(first).toHaveFocus()
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: dialogName })).toBeNull()
  expect(screen.getByRole('dialog', { name: 'Meal Planner' })).toBeInTheDocument()
  expect(trigger).toHaveFocus()
})

test('move dialog handles its own two Escape steps and returns focus to Move', () => {
  openPlanner()
  const trigger = screen.getByRole('button', { name: 'Move Soup' })
  trigger.focus()
  fireEvent.click(trigger)
  let dialog = screen.getByRole('dialog', { name: 'Move to…' })
  const close = within(dialog).getByRole('button', { name: 'Cancel' })
  const choices = within(dialog).getAllByRole('button', { name: /Move to / })
  expect(choices[0]).toHaveFocus()
  expectTrap(dialog, close, choices[choices.length - 1])
  fireEvent.click(choices[0])
  dialog = screen.getByRole('dialog', { name: /Today,/ })
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(screen.getByRole('dialog', { name: 'Move to…' })).toBeInTheDocument()
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Move to…' })).toBeNull()
  expect(screen.getByRole('dialog', { name: 'Meal Planner' })).toBeInTheDocument()
  expect(trigger).toHaveFocus()
})

test('Move week closes without taking down the planner or losing its trigger', () => {
  openPlanner()
  const trigger = screen.getByRole('button', { name: 'Import or export meal week' })
  trigger.focus()
  fireEvent.click(trigger)
  expect(screen.getByRole('dialog', { name: 'Move a week' })).toBeInTheDocument()
  fireEvent.keyDown(document.activeElement, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Move a week' })).toBeNull()
  expect(screen.getByRole('dialog', { name: 'Meal Planner' })).toBeInTheDocument()
  expect(trigger).toHaveFocus()
})

test('rerendering the drawer does not reset grocery focus or its opener', () => {
  const { rerender } = render(<Harness />)
  fireEvent.click(screen.getByRole('button', { name: 'Open meal planner' }))
  const trigger = screen.getByRole('button', { name: 'View generated grocery list' })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog', { name: 'Grocery List' })
  const input = within(dialog).getByRole('textbox')
  input.focus()
  rerender(<Harness />)
  expect(input).toHaveFocus()
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(trigger).toHaveFocus()
})
