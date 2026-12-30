import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../App.jsx'
import { MealPlanProvider } from '../MealPlanContext.jsx'

const mockUseProfile = jest.fn()
const mockUseEvents = jest.fn()
let mockPreferenceLearning = true
jest.mock('../flaggly.js', () => ({ useFlag: (name) => name === 'preference-learning' ? mockPreferenceLearning : true, flaggly: {}, syncFlagglyUser: jest.fn() }))
jest.mock('../useAuth', () => ({ useAuth: () => ({ user: { id: 'a' }, token: 'token', loading: false, isAuthenticated: true, signOut: jest.fn() }) }))
jest.mock('../useCulinaryProfile.js', () => ({ useCulinaryProfile: (...args) => mockUseProfile(...args), EMPTY_CULINARY_PROFILE: jest.requireActual('../useCulinaryProfile.js').EMPTY_CULINARY_PROFILE }))
jest.mock('../useCulinaryEvents.js', () => ({ useCulinaryEvents: (...args) => mockUseEvents(...args) }))

beforeEach(() => {
  mockPreferenceLearning = true
  mockUseProfile.mockReset()
  mockUseEvents.mockReset().mockReturnValue({ inferredPreferences: { total_events: 0 }, recordEvent: jest.fn(), clearEvents: jest.fn().mockResolvedValue(), available: true })
})

test('App requires explicitly loaded consent and connects the summary and reset control', async () => {
  mockUseProfile.mockReturnValue({ profile: null, loading: true, available: true })
  const { rerender } = render(<MealPlanProvider><App /></MealPlanProvider>)
  expect(mockUseEvents).toHaveBeenLastCalledWith('token', true, false, undefined, 'a')
  expect(screen.getByRole('button', { name: /Kitchen profile Loading/ })).toBeDisabled()

  const profile = { diet_tags: [], hard_allergens: [], consent_flags: { learn_from_activity: true }, nutrition_goals: { focus: 'high_protein' }, max_cook_time_min: 30 }
  mockUseProfile.mockReturnValue({ profile, loading: false, available: true, saveProfile: jest.fn() })
  rerender(<MealPlanProvider><App /></MealPlanProvider>)
  expect(mockUseEvents).toHaveBeenLastCalledWith('token', true, true, undefined, 'a')
  fireEvent.click(screen.getByRole('button', { name: /Kitchen profile.*high protein.*30 min/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Clear learned taste history' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear history' }))
  await waitFor(() => expect(mockUseEvents.mock.results.at(-1).value.clearEvents).toHaveBeenCalledTimes(1))
})


test('history can still be cleared when the learning feature is disabled', () => {
  mockPreferenceLearning = false
  mockUseProfile.mockReturnValue({ profile: { diet_tags: [], hard_allergens: [], consent_flags: { learn_from_activity: true } }, loading: false, available: true, saveProfile: jest.fn() })
  render(<MealPlanProvider><App /></MealPlanProvider>)
  expect(mockUseEvents).toHaveBeenLastCalledWith('token', false, true, undefined, 'a')
  fireEvent.click(screen.getByRole('button', { name: /Kitchen profile/ }))
  expect(screen.getByRole('button', { name: 'Clear learned taste history' })).toBeInTheDocument()
})
