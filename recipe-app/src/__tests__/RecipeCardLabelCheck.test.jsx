import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import RecipeCard from '../RecipeCard.jsx'
import { MealPlanProvider } from '../MealPlanContext.jsx'
import { withAllergenSummary } from '../../../shared/allergen-graph.js'

jest.mock('../flaggly.js', () => ({ useFlag: () => true, flaggly: {} }))

function recipe(ingredients, hardAllergens = ['peanuts']) {
  return withAllergenSummary({
    id: 'r1', name: 'Roast', ingredients, instructions: ['Cook.'], appliedConstraints: { hardAllergens },
  }, hardAllergens)
}
const ui = (value) => <MealPlanProvider><RecipeCard recipe={value} onClose={() => {}} saveState="saved" /></MealPlanProvider>
const confirmButton = () => screen.queryByRole('button', { name: /I checked the labels/ })
function plannerItem() {
  if (!screen.queryByRole('menu')) fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
  return screen.getByRole('menuitem', { name: 'Add to Planner' })
}

test('checking the label lets a recipe with stock be planned', () => {
  render(ui(recipe(['1 cup chicken stock'])))

  fireEvent.click(plannerItem())
  expect(screen.queryByRole('dialog', { name: /Select a day/ })).not.toBeInTheDocument()
  expect(confirmButton()).toHaveFocus()

  fireEvent.click(confirmButton())
  expect(screen.getByText('You checked the labels for Peanuts.')).toBeInTheDocument()
  expect(screen.getByText('Needs verification')).toBeInTheDocument()
  fireEvent.click(plannerItem())
  expect(screen.getByRole('dialog', { name: /Select a day/ })).toBeInTheDocument()
})

test('asks again when the ingredients or saved allergens change', () => {
  const { rerender } = render(ui(recipe(['1 cup chicken stock'])))
  fireEvent.click(confirmButton())
  rerender(ui(recipe(['1 cup chicken stock', '1 tsp spice blend'])))
  expect(confirmButton()).toBeInTheDocument()

  fireEvent.click(confirmButton())
  rerender(ui(recipe(['1 cup chicken stock', '1 tsp spice blend'], ['peanuts', 'soy'])))
  expect(confirmButton()).toBeInTheDocument()
})

test.each([
  ['a detected allergen', recipe(['1 cup peanuts', '1 cup chicken stock'])],
  ['missing ingredient data', recipe([])],
  ['a custom allergen the graph cannot check', recipe(['1 cup chicken stock'], ['kiwi'])],
])('cannot confirm away %s', (_, value) => {
  render(ui(value))
  expect(confirmButton()).not.toBeInTheDocument()
  expect(plannerItem()).toBeDisabled()
})
