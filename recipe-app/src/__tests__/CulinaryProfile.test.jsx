import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import CulinaryProfile from '../CulinaryProfile.jsx'
import CulinaryProfileSummary from '../CulinaryProfileSummary.jsx'
import { DIET_TAGS, EQUIPMENT } from '../../../shared/culinary-profile.js'

jest.mock('../flaggly.js', () => ({ useFlag: () => true }))

const baseProps = {
  open: true,
  profile: { diet_tags: ['keto'], equipment: ['microwave'], spice_level: 4, cuisine_dislikes: ['Italian'], exclude_ingredients: ['olives'] },
  onSave: jest.fn().mockResolvedValue({}),
  onClose: jest.fn(),
}

beforeEach(() => jest.clearAllMocks())

test('exposes every canonical diet and equipment and saves the missing profile preferences', async () => {
  render(<CulinaryProfile {...baseProps} />)
  const diet = within(screen.getByRole('group', { name: 'Diet' })).getAllByRole('checkbox')
  const equipment = within(screen.getByRole('group', { name: 'Equipment' })).getAllByRole('checkbox')
  expect(diet).toHaveLength(DIET_TAGS.length)
  expect(equipment).toHaveLength(EQUIPMENT.length)
  for (const label of ['Vegetarian', 'Vegan', 'Pescatarian', 'Flexitarian', 'Halal', 'Kosher', 'Keto', 'Paleo', 'Mediterranean', 'Low carb', 'Gluten-free', 'Dairy-free']) expect(screen.getByLabelText(label)).toBeInTheDocument()
  for (const label of ['Oven', 'Stovetop', 'Air fryer', 'Instant Pot', 'Slow cooker', 'Grill', 'Blender', 'Food processor', 'Microwave', 'Cast iron', 'Dutch oven', 'Sous vide', 'Thermometer']) expect(screen.getByLabelText(label)).toBeInTheDocument()
  expect(screen.getByLabelText('Keto')).toBeChecked()
  expect(screen.getByLabelText('Microwave')).toBeChecked()
  fireEvent.click(screen.getByLabelText('Food processor'))
  fireEvent.click(screen.getByLabelText('Mediterranean'))
  fireEvent.change(screen.getByLabelText('Spice level'), { target: { value: '0' } })
  fireEvent.change(screen.getByLabelText('Disliked cuisines'), { target: { value: 'Italian, French ' } })
  fireEvent.change(screen.getByLabelText('Excluded ingredients'), { target: { value: 'olives, mushrooms' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
  await waitFor(() => expect(baseProps.onSave).toHaveBeenCalledWith(expect.objectContaining({
    diet_tags: ['keto', 'mediterranean'], equipment: ['microwave', 'food_processor'],
    spice_level: 0, cuisine_dislikes: ['Italian', 'French'], exclude_ingredients: ['olives', 'mushrooms'],
  })))
  expect(baseProps.onClose).toHaveBeenCalled()
})

test('shows learned highlights and confirms a successful reset without submitting the form', async () => {
  const clear = jest.fn().mockResolvedValue(undefined)
  render(<CulinaryProfile {...baseProps} inferredPreferences={{ total_events: 2, top_cuisines: [{ name: 'Thai' }], top_ingredients: [{ name: 'tofu' }] }} onClearLearnedActivity={clear} />)
  expect(screen.getByText('Based on 2 recorded activities.')).toBeInTheDocument()
  expect(screen.getByText('Top cuisines: Thai')).toBeInTheDocument()
  expect(screen.getByText('Top ingredients: tofu')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Clear learned taste history' }))
  expect(clear).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear history' }))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Learned taste history cleared.'))
  expect(clear).toHaveBeenCalledTimes(1)
  expect(baseProps.onSave).not.toHaveBeenCalled()
})

test('allows cancelling a reset and reports a failed reset', async () => {
  const clear = jest.fn().mockRejectedValue(new Error('offline'))
  render(<CulinaryProfile {...baseProps} onClearLearnedActivity={clear} />)
  fireEvent.click(screen.getByRole('button', { name: 'Clear learned taste history' }))
  fireEvent.click(within(screen.getByRole('group', { name: /Preference learning/ })).getByRole('button', { name: 'Cancel' }))
  expect(clear).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Clear learned taste history' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear history' }))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not clear history'))
})

test('summarizes preferences alongside safety chips and shows a stable loading entry', () => {
  const onOpen = jest.fn()
  const { rerender } = render(<CulinaryProfileSummary loading onOpen={onOpen} />)
  expect(screen.getByRole('button')).toBeDisabled()
  expect(screen.getByText('Loading…')).toBeInTheDocument()
  rerender(<CulinaryProfileSummary onOpen={onOpen} profile={{ diet_tags: ['vegan'], hard_allergens: ['milk'], nutrition_goals: { focus: 'high_protein' }, max_cook_time_min: 30, budget_band: 'low', units_pref: 'metric' }} />)
  for (const label of ['vegan', '1 allergen saved', 'high protein', '30 min', '$ budget', 'Metric']) expect(screen.getByText(label)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button'))
  expect(onOpen).toHaveBeenCalled()
  rerender(<CulinaryProfileSummary profile={{ hard_allergens: ['milk', 'soy'], budget_band: 'medium', max_cook_time_min: 60 }} onOpen={onOpen} />)
  expect(screen.getByText('2 allergens saved')).toBeInTheDocument()
  expect(screen.getByText('$$ budget')).toBeInTheDocument()
  expect(screen.queryByText('60 min')).not.toBeInTheDocument()
})
