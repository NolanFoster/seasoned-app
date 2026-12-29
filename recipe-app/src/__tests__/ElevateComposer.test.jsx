import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import ElevateComposer from '../ElevateComposer.jsx'
import { ElevationHighlights } from '../RecipeCardDisplay.jsx'
import { buildElevateRequest } from '../App.jsx'

describe('ElevateComposer', () => {
  const recipe = {
    name: 'Simple Chicken Broth',
    ingredients: ['3 lbs chicken bones', '1 onion'],
    instructions: ['Simmer for 4 hours'],
  }

  test('defaults to Chef Polish and profile equipment, then submits customized elevation options', () => {
    const onElevate = jest.fn()
    const onClose = jest.fn()

    render(
      <ElevateComposer
        open
        recipe={recipe}
        profile={{
          equipment: ['stovetop', 'instant_pot'],
          hard_allergens: ['peanuts'],
        }}
        pantryCount={4}
        onClose={onClose}
        onElevate={onElevate}
      />
    )

    expect(screen.getByText('Elevate Simple Chicken Broth')).toBeInTheDocument()
    expect(screen.getByText(/Pantry-aware.*4 items/)).toBeInTheDocument()
    expect(screen.getByText(/Hard allergens protected: peanuts/)).toBeInTheDocument()
    expect(screen.getByLabelText('Instant Pot')).toBeChecked()
    expect(screen.getByLabelText('Cast iron')).not.toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: /Faster & Smarter/i }))
    fireEvent.click(screen.getByLabelText('Cast iron'))
    fireEvent.change(screen.getByLabelText('Optional focus'), {
      target: { value: '60-min Instant Pot broth' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Elevate recipe' }))

    expect(onElevate).toHaveBeenCalledWith({
      elevationStyle: 'faster_smarter',
      equipment: ['stovetop', 'instant_pot', 'cast_iron'],
      elevationFocus: '60-min Instant Pot broth',
    })
  })

  test('defaults to stovetop and oven when profile has no equipment and closes on Escape', () => {
    const onClose = jest.fn()

    render(
      <ElevateComposer
        open
        recipe={recipe}
        profile={{ equipment: [] }}
        onClose={onClose}
        onElevate={jest.fn()}
      />
    )

    expect(screen.getByLabelText('Stovetop')).toBeChecked()
    expect(screen.getByLabelText('Oven')).toBeChecked()
    expect(screen.getByLabelText('Instant Pot')).not.toBeChecked()

    // Unchecking an already-selected equipment option removes it
    fireEvent.click(screen.getByLabelText('Oven'))
    expect(screen.getByLabelText('Oven')).not.toBeChecked()

    // Clicking backdrop closes composer
    fireEvent.mouseDown(screen.getByRole('presentation'))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  test('renders singular pantry label, busy state, and handles closed state', () => {
    const { rerender, container } = render(
      <ElevateComposer
        open={false}
        recipe={recipe}
        profile={{}}
        onClose={jest.fn()}
        onElevate={jest.fn()}
      />
    )
    expect(container).toBeEmptyDOMElement()

    rerender(
      <ElevateComposer
        open
        recipe={recipe}
        profile={{}}
        pantryCount={1}
        busy
        onClose={jest.fn()}
        onElevate={jest.fn()}
      />
    )
    expect(screen.getByText(/1 item\)/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Elevating…' })).toBeDisabled()
  })
})

describe('buildElevateRequest', () => {
  test('uses defaults cleanly when optional profile, equipment, focus, and pantry are omitted', () => {
    expect(buildElevateRequest({
      baseRecipe: { name: 'Plain Oats' },
    })).toEqual({
      baseRecipe: { name: 'Plain Oats' },
      elevationStyle: 'chef_polish',
    })
  })

  test('packages baseRecipe, style, equipment, focus, and non-expired pantry items', () => {
    const body = buildElevateRequest({
      baseRecipe: { name: 'Chicken Broth', ingredients: ['chicken bones'] },
      elevationStyle: 'modern_fast',
      elevationFocus: '  Instant Pot clear broth ',
      profile: { equipment: ['instant_pot'], hard_allergens: ['peanuts'] },
      equipment: ['stovetop', 'instant_pot'],
      pantryItems: [
        { name: 'apple cider vinegar', quantity: 1, unit: 'bottle', expiresOn: '2099-01-01' },
        { name: 'expired milk', quantity: 1, unit: 'cup', expiresOn: '2000-01-01' },
      ],
    })

    expect(body).toEqual({
      baseRecipe: { name: 'Chicken Broth', ingredients: ['chicken bones'] },
      elevationStyle: 'modern_fast',
      elevationFocus: 'Instant Pot clear broth',
      culinaryProfile: { equipment: ['instant_pot'], hard_allergens: ['peanuts'] },
      equipment: ['stovetop', 'instant_pot'],
      pantryIngredients: [{ name: 'apple cider vinegar', quantity: 1, unit: 'bottle' }],
    })
  })
})

describe('ElevationHighlights', () => {
  test('renders style, structured upgrade cards, pantry badge, and revert action', () => {
    const onRevert = jest.fn()

    render(
      <ElevationHighlights
        recipe={{
          elevationStyle: 'modern_fast',
          elevationSummary: 'Converted to a clear 60-min Instant Pot broth with kombu and cider vinegar.',
          elevationChanges: [
            {
              category: 'modern_equipment',
              title: '60-Minute Instant Pot Clear Broth',
              whatChanged: '55 min high pressure + 25 min natural release.',
              whyItWorks: 'Pressurized extraction preserves clarity and builds silky gelatin.',
              techniqueId: 'ip_clear_broth',
            },
            {
              category: 'flavor_pairing',
              title: 'Apple Cider Vinegar Finish',
              whatChanged: 'Stirred 1 tsp apple cider vinegar off-heat.',
              whyItWorks: 'Brightens savory depth without overpowering the broth.',
              pantryMatch: true,
            },
          ],
        }}
        onRevertElevation={onRevert}
      />
    )

    expect(screen.getByText('What was elevated')).toBeInTheDocument()
    expect(screen.getByText('Faster & Smarter')).toBeInTheDocument()
    expect(screen.getByText('2 upgrades')).toBeInTheDocument()
    expect(screen.getByText('Modern Gear')).toBeInTheDocument()
    expect(screen.getByText('Flavor Pairing')).toBeInTheDocument()
    expect(screen.getByText('In your pantry')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Restore original recipe' }))
    expect(onRevert).toHaveBeenCalledTimes(1)
  })

  test('renders singular upgrade label and graceful fallback badges', () => {
    render(
      <ElevationHighlights
        recipe={{
          elevationStyle: 'custom_mode',
          elevationChanges: [
            {
              category: 'unknown_cat',
              title: 'Quick Acid Finish',
              whatChanged: 'Added lemon zest off-heat.',
            },
          ],
        }}
      />
    )

    expect(screen.getByText('Elevated')).toBeInTheDocument()
    expect(screen.getByText('1 upgrade')).toBeInTheDocument()
    expect(screen.getByText('Technique')).toBeInTheDocument()
  })

  test('renders nothing when a recipe has no elevation summary or changes', () => {
    const { container } = render(<ElevationHighlights recipe={{ name: 'Plain Pasta' }} />)
    expect(container).toBeEmptyDOMElement()
  })
})
