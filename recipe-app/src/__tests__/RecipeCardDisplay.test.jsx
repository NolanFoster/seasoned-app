import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import RecipeCardDisplay, { allergenNoticeSeverity, parseDuration, RecipeImage } from '../RecipeCardDisplay'

describe('parseDuration', () => {
  test('returns null for empty/falsy values', () => {
    expect(parseDuration(null)).toBeNull()
    expect(parseDuration(undefined)).toBeNull()
    expect(parseDuration('')).toBeNull()
  })

  test('formats number as minutes', () => {
    expect(parseDuration(30)).toBe('30 min')
  })

  test('parses ISO 8601 PT format - minutes only', () => {
    expect(parseDuration('PT30M')).toBe('30 min')
    expect(parseDuration('pt15m')).toBe('15 min')
  })

  test('parses ISO 8601 PT format - hours only', () => {
    expect(parseDuration('PT1H')).toBe('1 hr')
    expect(parseDuration('PT2H')).toBe('2 hr')
  })

  test('parses ISO 8601 PT format - hours and minutes', () => {
    expect(parseDuration('PT1H30M')).toBe('1 hr 30 min')
    expect(parseDuration('PT2H15M')).toBe('2 hr 15 min')
  })

  test('returns value as-is for non-ISO strings', () => {
    expect(parseDuration('20 minutes')).toBe('20 minutes')
    expect(parseDuration('about 1 hour')).toBe('about 1 hour')
  })
})

describe('RecipeCardDisplay', () => {
  const baseRecipe = {
    name: 'Test Recipe',
    description: 'A test',
    image: 'https://example.com/img.jpg',
    prep_time: 'PT15M',
    cook_time: 'PT1H30M',
    recipe_yield: '4',
    ingredients: ['2 eggs', '1 cup flour'],
    instructions: ['Mix ingredients.', 'Bake.'],
    source_url: 'https://example.com/recipe',
    source: 'clipped',
  }

  test('renders recipe with ISO duration formatting', () => {
    render(<RecipeCardDisplay recipe={baseRecipe} />)
    expect(screen.getByText(/15 min/)).toBeInTheDocument()
    expect(screen.getByText(/1 hr 30 min/)).toBeInTheDocument()
  })

  test('calls onCookClick when Cook button is clicked', () => {
    const onCookClick = jest.fn()
    render(<RecipeCardDisplay recipe={baseRecipe} onCookClick={onCookClick} />)
    fireEvent.click(screen.getByTitle('Step-by-step cooking mode'))
    expect(onCookClick).toHaveBeenCalledTimes(1)
  })

  test('applies cookBtnId to Cook button', () => {
    render(<RecipeCardDisplay recipe={baseRecipe} onCookClick={jest.fn()} cookBtnId="cook-btn" />)
    expect(screen.getByTitle('Step-by-step cooking mode')).toHaveAttribute('id', 'cook-btn')
  })

  test('shows the allergen safety notice when a recipe has a hard-allergen check', () => {
    render(<RecipeCardDisplay recipe={{
      ...baseRecipe,
      appliedConstraints: { hardAllergens: ['peanuts'] },
      allergenSummary: { checked: true, blocked: [] },
    }} />)

    expect(screen.getByText(/AI can miss allergens and cross-contact/i)).toBeInTheDocument()
  })

  test('explains blocked allergens and uncertain ingredients', () => {
    render(<RecipeCardDisplay recipe={{
      ...baseRecipe,
      appliedConstraints: { hardAllergens: ['peanuts'] },
      allergenSummary: {
        checked: true,
        safe: false,
        blocked: ['peanuts'],
        contains: ['peanuts'],
        needs_review: true,
        may_contain_uncertain: ['1 cup seasoning blend'],
      },
    }} />)

    expect(screen.getByRole('alert')).toHaveTextContent('Allergen conflict detected')
    expect(screen.getByRole('alert')).toHaveTextContent('Peanuts')
    expect(screen.getByRole('alert')).toHaveTextContent('Review these ingredients')
    expect(screen.getByRole('alert')).toHaveTextContent('AI can miss allergens and cross-contact')
  })

  test('does not pin a "Needs verification" card for opaque terms when no hard allergens are saved', () => {
    const allergenSummary = {
      checked: true,
      safe: true,
      blocked: [],
      contains: [],
      needs_review: true,
      may_contain_uncertain: ['8 cups low-sodium chicken stock'],
    }
    expect(allergenNoticeSeverity(allergenSummary, [])).toBe('info')
    expect(allergenNoticeSeverity(allergenSummary, ['milk'])).toBe('review')

    render(<RecipeCardDisplay recipe={{ ...baseRecipe, source: 'elevated', allergenSummary }} />)
    expect(screen.queryByText('Needs verification')).not.toBeInTheDocument()
  })

  test('does not render an allergen notice without a check or saved allergens', () => {
    render(<RecipeCardDisplay recipe={baseRecipe} />)
    expect(screen.queryByText(/AI can miss allergens and cross-contact/i)).not.toBeInTheDocument()
  })

  test('handles object ingredients', () => {
    render(<RecipeCardDisplay recipe={{ ...baseRecipe, ingredients: [{ name: '2 eggs' }] }} />)
    expect(screen.getByText('2 eggs')).toBeInTheDocument()
  })


  test('discloses derived styles, requested mismatches, and sourced context as text', () => {
    render(<RecipeCardDisplay recipe={{
      ...baseRecipe,
      ingredients: ['1 cup rice', '1 tbsp fish sauce'],
      ingredientEntities: [
        { index: 0, attributes: { name: 'rice', quantity: 1, unit: 'cup' }, parseStatus: 'parsed' },
        { index: 1, attributes: { name: 'fish sauce', quantity: 1, unit: 'tbsp' }, parseStatus: 'parsed' },
      ],
      derivedDietaryStyles: ['pescatarian'],
      dietaryComparison: {
        requestedDietary: ['vegan'],
        status: 'not_verified',
        blockingLines: [{ index: 1, name: 'fish sauce', reason: 'diet_block:vegan' }],
      },
      geoCultural: { region: 'South Asia', country: 'India', source: 'request_brief' },
    }} />)

    expect(screen.getByText('Requested vegan · not verified')).toBeInTheDocument()
    expect(screen.getByText('Context: South Asia · India · from your request')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Requested vegan · not verified'))
    expect(screen.getByText(/Needs review: fish sauce/)).toBeInTheDocument()
    fireEvent.click(screen.getAllByText('Ingredient details')[0])
    expect(screen.getAllByText('Quantity')[0]).toBeInTheDocument()
    expect(screen.queryByText('Temperature')).not.toBeInTheDocument()
  })

  test('shows the most specific passing style and its other supported styles', () => {
    render(<RecipeCardDisplay recipe={{
      ...baseRecipe,
      derivedDietaryStyles: ['vegan', 'vegetarian', 'pescatarian'],
    }} />)

    expect(screen.getByText('Vegan · derived from ingredients')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Vegan · derived from ingredients'))
    expect(screen.getByText(/Also: Vegetarian, Pescatarian/)).toBeInTheDocument()
  })

  test('does not display ingredient evidence for legacy recipes without entity fields', () => {
    render(<RecipeCardDisplay recipe={baseRecipe} />)
    expect(screen.queryByLabelText('Ingredient evidence')).not.toBeInTheDocument()
  })
})

describe('Recipe provenance and quality bar', () => {
  test('shows transparent provenance for generated recipes', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'AI rice bowl',
      source: 'ai_generated',
      generationMethod: 'llama-ai',
      ingredients: ['1 cup rice'],
      instructions: ['Cook the rice.'],
      qualityBar: { status: 'passed', score: 96, allergenCheck: 'passed' },
      provenance: {
        source: 'ai_generated',
        generationMethod: 'llama-ai',
        model: '@cf/meta/llama-4-scout-17b-16e-instruct',
        similarRecipeIds: ['recipe-1'],
        nutritionCoverage: 80,
        appliedConstraints: { dietary: ['vegetarian'] },
      },
    }} />)

    const provenance = screen.getByRole('region', { name: 'How this was made' })
    expect(provenance).toHaveTextContent('LLaMA generation')
    expect(provenance).toHaveTextContent('96/100')
    expect(provenance).toHaveTextContent('Checks passed')
    expect(provenance).toHaveTextContent('@cf/meta/llama-4-scout-17b-16e-instruct')
    expect(provenance).toHaveTextContent('1 similar recipe')
    expect(provenance).toHaveTextContent('80% ingredient coverage')
    expect(provenance).toHaveTextContent('Ratio check')
    expect(provenance).toHaveTextContent('Physics')
  })

  test('does not add AI provenance chrome to a plain clipped recipe', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Clipped recipe',
      source: 'clipped',
      ingredients: ['1 cup rice'],
      instructions: ['Cook the rice.'],
    }} />)
    expect(screen.queryByRole('region', { name: 'How this was made' })).not.toBeInTheDocument()
  })
})

describe('Process safety notice', () => {
  const blockedSummary = {
    checked: true,
    safe: false,
    status: 'blocked',
    tags: ['home_canning_low_acid'],
    blocked: ['home_canning_low_acid'],
    requires_template: [],
    warnings: [],
    policyActions: [{ tag: 'home_canning_low_acid', label: 'Home canning of low-acid food', policy: 'block' }],
    sources: [{ id: 'nchfp', label: 'USDA National Center for Home Food Preservation', url: 'https://nchfp.uga.edu/' }],
    cook_gate: 'block',
    disclaimer: 'Seasoned does not certify home preservation.',
  }

  test('announces a blocked technique with its authoritative sources', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Canned Green Beans',
      ingredients: ['green beans'],
      instructions: ['Follow a tested guide.'],
      processSafetySummary: blockedSummary,
    }} />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Unsafe technique blocked')
    expect(alert).toHaveTextContent('Home canning of low-acid food')
    expect(alert).toHaveTextContent('Seasoned does not certify home preservation.')
    expect(screen.getByRole('link', { name: /National Center for Home Food Preservation/i }))
      .toHaveAttribute('href', 'https://nchfp.uga.edu/')
  })

  test('explains a template redirect for a preserving recipe', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Strawberry Jam',
      ingredients: ['strawberries'],
      instructions: ['Follow a tested guide.'],
      processSafetySummary: {
        ...blockedSummary,
        status: 'template_required',
        tags: ['water_bath_preserve'],
        blocked: [],
        requires_template: ['water_bath_preserve'],
        policyActions: [{ tag: 'water_bath_preserve', label: 'Water-bath preserving', policy: 'force_template' }],
      },
    }} />)

    expect(screen.getByRole('alert')).toHaveTextContent('Use a tested process')
    expect(screen.getByRole('alert')).toHaveTextContent('Water-bath preserving')
  })

  test('shows a warning without an alert for a review-only hazard', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Kimchi',
      ingredients: ['cabbage'],
      instructions: ['Ferment for 5 days.'],
      processSafetySummary: {
        ...blockedSummary,
        safe: true,
        status: 'needs_review',
        tags: ['fermentation_anaerobic'],
        blocked: [],
        cook_gate: 'confirm',
        warnings: [{
          tag: 'fermentation_anaerobic',
          label: 'Anaerobic fermentation',
          reason: 'Salt and temperature ranges decide whether a ferment is safe.',
          guidance: 'Verify against a tested fermentation guide.',
        }],
      },
    }} />)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText(/Check this technique/i)).toBeInTheDocument()
    expect(screen.getByText(/Verify against a tested fermentation guide/i)).toBeInTheDocument()
  })

  test('renders nothing when the check found no hazard', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Roast Chicken',
      ingredients: ['1 chicken'],
      instructions: ['Roast until done.'],
      processSafetySummary: {
        checked: true, safe: true, status: 'passed', tags: [], blocked: [],
        requires_template: [], warnings: [], sources: [], cook_gate: 'allow',
      },
    }} />)

    expect(screen.queryByText(/technique/i)).not.toBeInTheDocument()
  })
})

describe('Uncertainty and abstention banner', () => {
  const summary = {
    checked: true,
    level: 'abstain',
    confidence: 0,
    abstained: true,
    dimensions: {
      nutrition: { level: 'abstain', reasons: ['nutrition_not_calculated'] },
      allergen_coverage: { level: 'abstain', reasons: ['opaque_or_precautionary_ingredient_terms'] },
      process_safety: { level: 'high', reasons: [] },
      authenticity: { level: 'medium', reasons: ['generated_content_not_independently_verified'] },
    },
  }

  test('explains knowledge gaps and separates abstention from a hard block', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'AI blend bowl',
      source: 'ai_generated',
      generationMethod: 'llama-ai',
      ingredients: ['1 cup seasoning blend'],
      instructions: ['Stir in the seasoning blend.'],
      qualityBar: { status: 'passed', score: 96, allergenCheck: 'passed' },
      provenance: { source: 'ai_generated', generationMethod: 'llama-ai' },
      uncertaintySummary: summary,
    }} />)

    const banner = screen.getByRole('alert', { name: 'Recipe uncertainty' })
    expect(banner).toHaveTextContent('Safety information needs review')
    expect(banner).toHaveTextContent('Macros were not calculated')
    expect(banner).toHaveTextContent('Some ingredient terms are ambiguous')
    expect(screen.getByRole('region', { name: 'How this was made' }))
      .toHaveTextContent('Review required')
    expect(screen.getByText('Safety').closest('span')).toHaveClass('recipe-provenance-item--abstain')
  })

  test('renders a review note for non-safety uncertainty', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Estimated bowl',
      source: 'ai_generated',
      ingredients: ['1 cup rice'],
      instructions: ['Cook the rice.'],
      uncertaintySummary: {
        checked: true,
        level: 'medium',
        dimensions: {
          nutrition: { level: 'medium', reasons: ['nutrition_is_estimated'] },
          allergen_coverage: { level: 'high', reasons: [] },
          process_safety: { level: 'high', reasons: [] },
        },
      },
    }} />)

    expect(screen.getByRole('note', { name: 'Recipe uncertainty' })).toHaveTextContent('Macros are estimates')
  })
})
describe('NutritionPanel in RecipeCardDisplay', () => {
  test('renders per-serving macros, coverage, and disclaimer', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'High-Protein Bowl',
      ingredients: ['1 cup quinoa', '1 chicken breast'],
      instructions: ['Cook and assemble.'],
      nutrition: {
        calories: '450',
        proteinContent: '38g',
        carbohydrateContent: '42g',
        fatContent: '12g',
        fiberContent: '6g',
        sodiumContent: '320mg',
      },
      nutritionProvenance: {
        coverage_pct: 100,
        estimated: false,
        uncertain_ingredients: [],
      }
    }} />)

    expect(screen.getByText(/Estimated nutrition \(per serving\)/i)).toBeInTheDocument()
    expect(screen.getByText(/Estimated from USDA FoodData Central matches/i)).toBeInTheDocument()
    expect(screen.getByText('100% matched')).toBeInTheDocument()
    expect(screen.getByText('450')).toBeInTheDocument()
    expect(screen.getByText('38g')).toBeInTheDocument()
    expect(screen.getByText(/Fiber:/i)).toBeInTheDocument()
    expect(screen.getByText(/Sodium:/i)).toBeInTheDocument()
  })

  test('labels model-filled ingredients separately from USDA matches and reports official coverage', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Berbere Lentils',
      ingredients: ['1 cup lentils', '1 tsp berbere', 'water to taste'],
      instructions: ['Simmer.'],
      nutrition: {
        calories: '320',
        proteinContent: '18g',
        carbohydrateContent: '40g',
        fatContent: '8g',
        sodiumContent: '820mg',
      },
      nutritionProvenance: {
        coverage_pct: 33.3,
        display_coverage_pct: 66.7,
        estimated: true,
        grounded_ingredients: [{ index: 0, name: 'lentils', foodCode: '123' }],
        filled_ingredients: [{ index: 1, name: 'berbere', source: 'llm_estimate', dispersion: { sampleCount: 5 } }],
        uncertain_ingredients: [{ index: 2, name: 'water to taste', reason: 'ambiguous_quantity' }],
        filled_count: 1,
      }
    }} />)

    expect(screen.getByText('33% matched')).toBeInTheDocument()
    expect(screen.getByText(/1 of 3 ingredients from a food database\. 1 estimated\. 1 omitted\./i)).toBeInTheDocument()
    expect(screen.getByText('USDA FoodData Central')).toBeInTheDocument()
    expect(screen.getByText('Model estimate · not a lab value')).toBeInTheDocument()
    expect(screen.getByText(/USDA FoodData Central matches \+ model estimates/i)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(/One or more nutrients exceed daily guideline benchmarks/i)
    expect(screen.getByText('Traffic Lights (FSA · estimated inputs):')).toBeInTheDocument()
    expect(screen.getByText(/Confidence:/i)).toHaveTextContent('LOW')
    const panelCopy = screen.getByRole('region', { name: 'Nutritional facts per serving' }).textContent
    expect(panelCopy).not.toMatch(/certified|lab-accurate|clinically|pathogen|safe for diabetics|guaranteed/i)
  })

  test('displays estimated warning and uncertain ingredients when coverage is partial', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Mystery Stew',
      ingredients: ['mystery broth', 'potatoes'],
      instructions: ['Simmer.'],
      nutrition: {
        calories: '200',
        proteinContent: '5g',
      },
      nutritionProvenance: {
        coverage_pct: 50,
        estimated: true,
        uncertain_ingredients: [{ name: 'mystery broth', reason: 'ambiguous_quantity' }],
      }
    }} />)

    expect(screen.getByText('50% matched')).toBeInTheDocument()
    expect(screen.getByText(/Unmatched ingredients: mystery broth/i)).toBeInTheDocument()
  })
})

describe('Complete the Meal Composer in RecipeCardDisplay', () => {
  test('renders pairing suggestions, view pairing recipe buttons, and cook entire meal action', () => {
    const onSelectSide = jest.fn()
    const onCookTogether = jest.fn()
    render(<RecipeCardDisplay
      recipe={{
        name: 'Chicken Parmesan',
        ingredients: ['Chicken cutlets', 'Marinara sauce', 'Parmesan'],
        instructions: ['Bake chicken.'],
      }}
      onSelectSide={onSelectSide}
      onCookTogether={onCookTogether}
    />)

    expect(screen.getByText('🍽️ Complete the Meal')).toBeInTheDocument()
    expect(screen.getByText(/Pairings & sides tailored to this dish/i)).toBeInTheDocument()
    expect(screen.getByText('Garlic Butter Green Beans')).toBeInTheDocument()
    expect(screen.getByText('Herb Roasted Baby Potatoes')).toBeInTheDocument()

    // Test Cook Entire Meal Together
    const cookAllBtn = screen.getByRole('button', { name: /Cook Entire Meal Together/i })
    expect(cookAllBtn).toBeInTheDocument()
    fireEvent.click(cookAllBtn)
    expect(onCookTogether).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Chicken Parmesan' }),
        expect.objectContaining({ name: 'Garlic Butter Green Beans' }),
      ])
    )

    // Test View Pairing Recipe
    const viewButtons = screen.getAllByRole('button', { name: /View Pairing Recipe/i })
    expect(viewButtons.length).toBeGreaterThanOrEqual(1)
    fireEvent.click(viewButtons[0])
    expect(onSelectSide).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Garlic Butter Green Beans',
        instructions: expect.any(Array),
      })
    )
  })
})

describe('Complete the Meal on a pairing recipe', () => {
  test('does not suggest sides for a side that was itself a pairing', () => {
    render(<RecipeCardDisplay
      recipe={{
        name: 'Garlic Butter Green Beans',
        generationMethod: 'complete-meal-composer',
        ingredients: ['1 lb green beans, trimmed', '2 tbsp unsalted butter'],
        instructions: ['Blanch the beans.', 'Toss in butter.'],
      }}
      onSelectSide={jest.fn()}
    />)

    expect(screen.queryByText('🍽️ Complete the Meal')).not.toBeInTheDocument()
  })
})

describe('Nutrition Overtrust Friction in RecipeCardDisplay', () => {
  test('renders traffic lights and attention warning for high sodium/sat-fat recipes', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Creamy Alfredo Pasta',
      ingredients: ['Pasta', 'Heavy cream', 'Butter', 'Parmesan', 'Salt'],
      instructions: ['Boil pasta and stir into cream sauce.'],
      nutrition: {
        calories: '850',
        fatContent: '45g',
        saturatedFatContent: '25g',
        sodiumContent: '1200mg',
        sugarContent: '3g',
      },
      nutritionProvenance: {
        coverage_pct: 95,
        estimated: false,
      }
    }} />)

    expect(screen.getByText('Traffic Lights (FSA):')).toBeInTheDocument()
    expect(screen.getByText(/Sat Fat: 25g/i)).toBeInTheDocument()
    expect(screen.getByText(/Salt: 1200mg sodium/i)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(/One or more nutrients exceed daily guideline benchmarks/i)
    expect(screen.getByText(/Confidence:/i)).toBeInTheDocument()
  })
})

describe('Transformative Leftover Remix Cascades in RecipeCardDisplay', () => {
  test('renders intentional next-day remix dishes for roast chicken', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Sunday Roast Chicken',
      ingredients: ['1 whole chicken', 'rosemary', 'garlic'],
      instructions: ['Roast in oven at 400F.'],
    }} />)

    expect(screen.getByText('🔄 Transform Tomorrow')).toBeInTheDocument()
    expect(screen.getByText('Chicken Tinga Tacos')).toBeInTheDocument()
    expect(screen.getAllByText(/Fresh finishers needed:/i).length).toBeGreaterThanOrEqual(1)
  })

  test('renders turkey remixes instead of a frittata for a roast turkey', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Herb Roast Turkey',
      ingredients: ['1 whole turkey', 'sage'],
      instructions: ['Roast until the thigh is done.'],
    }} />)

    expect(screen.getByText('Thanksgiving Turkey Stock')).toBeInTheDocument()
    expect(screen.getByText('Cranberry Turkey Sandwich')).toBeInTheDocument()
    expect(screen.queryByText(/Frittata/i)).not.toBeInTheDocument()
  })
})


describe('Recipe-first layout & collapsible checks', () => {
  test('renders ingredients and instructions before the collapsible checks', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'AI rice bowl',
      source: 'ai_generated',
      generationMethod: 'llama-ai',
      ingredients: ['1 cup rice'],
      instructions: ['Cook the rice.'],
      qualityBar: { status: 'passed', score: 96, allergenCheck: 'passed' },
      provenance: { source: 'ai_generated', generationMethod: 'llama-ai', nutritionCoverage: 80 },
    }} />)

    const ingredients = screen.getByText('Ingredients')
    const detailsSummary = screen.getByText('Details & checks')
    expect(ingredients.compareDocumentPosition(detailsSummary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  test('keeps the checks collapsed by default', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'AI rice bowl',
      source: 'ai_generated',
      generationMethod: 'llama-ai',
      ingredients: ['1 cup rice'],
      instructions: ['Cook the rice.'],
      qualityBar: { status: 'passed', score: 96, allergenCheck: 'passed' },
      provenance: { source: 'ai_generated', generationMethod: 'llama-ai', nutritionCoverage: 80 },
    }} />)

    const details = screen.getByText('Details & checks').closest('details')
    expect(details).not.toHaveAttribute('open')
  })

  test('pins a blocked allergen notice outside the collapsible checks', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Peanut stir-fry',
      ingredients: ['1 cup rice'],
      instructions: ['Cook.'],
      appliedConstraints: { hardAllergens: ['peanuts'] },
      allergenSummary: { checked: true, safe: false, blocked: ['peanuts'], contains: ['peanuts'] },
    }} />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Allergen conflict detected')
    expect(alert.closest('details')).toBeNull()
  })
})

describe('RecipeImage', () => {
  let warnSpy
  beforeEach(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => warnSpy.mockRestore())

  test('renders the image when there is one', () => {
    render(<RecipeImage recipe={{ name: 'Soup', image: 'https://example.com/soup.png' }} />)
    expect(screen.getByRole('img', { name: 'Soup' })).toHaveAttribute('src', 'https://example.com/soup.png')
  })

  test('renders nothing when there is no image and no error', () => {
    const { container } = render(<RecipeImage recipe={{ name: 'Soup', image: '' }} />)
    expect(container).toBeEmptyDOMElement()
  })

  test('says so when image generation failed', () => {
    render(<RecipeImage recipe={{ name: 'Soup', image: '', imageGenerationError: 'Image generation failed' }} />)
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Image could not be generated')
  })

  test('drops an image that fails to load instead of showing it broken', () => {
    render(<RecipeImage recipe={{ name: 'Soup', image: 'https://example.com/missing.png' }} />)
    fireEvent.error(screen.getByRole('img', { name: 'Soup' }))
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Image unavailable')
    expect(warnSpy).toHaveBeenCalledWith('Recipe image failed to load:', 'https://example.com/missing.png')
  })

  test('tries again when the recipe gets a new image', () => {
    const { rerender } = render(<RecipeImage recipe={{ name: 'Soup', image: 'https://example.com/a.png' }} />)
    fireEvent.error(screen.getByRole('img'))
    rerender(<RecipeImage recipe={{ name: 'Soup', image: 'https://example.com/b.png' }} />)
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://example.com/b.png')
  })
})

describe('Ingredient sub-sections and grouping (#642)', () => {
  const baseRecipe = {
    name: 'Layered Cake',
    instructions: ['Bake cake.', 'Frost cake.'],
  }

  test('renders colon-terminated sub-headers as h4 headings with semantic ul lists', () => {
    const { container } = render(
      <RecipeCardDisplay
        recipe={{
          ...baseRecipe,
          ingredients: [
            'For the cake:',
            '2 cups flour',
            '1 cup sugar',
            'For the frosting:',
            '1 cup butter',
            '2 cups powdered sugar',
          ],
        }}
      />
    )

    const headings = Array.from(container.querySelectorAll('.recipe-ingredient-subheading'))
    expect(headings.map((h) => h.tagName)).toEqual(['H4', 'H4'])
    expect(headings.map((h) => h.textContent)).toEqual(['For the cake', 'For the frosting'])

    const groups = container.querySelectorAll('.recipe-ingredient-group')
    expect(groups).toHaveLength(2)
    expect(groups[0].querySelectorAll('ul > li')).toHaveLength(2)
    expect(groups[1].querySelectorAll('ul > li')).toHaveLength(2)
    // Ensure headings are never placed directly inside <ul>
    expect(container.querySelectorAll('ul h4')).toHaveLength(0)
  })

  test('renders ungrouped leading ingredients before named sub-sections', () => {
    const { container } = render(
      <RecipeCardDisplay
        recipe={{
          ...baseRecipe,
          ingredients: [
            'Cooking spray',
            'For the filling:',
            '3 apples',
            '1 tsp cinnamon',
          ],
        }}
      />
    )

    const ingredientsSection = container.querySelector('.recipe-section')
    const lists = ingredientsSection.querySelectorAll('ul')
    expect(lists).toHaveLength(2)
    expect(lists[0].textContent).toContain('Cooking spray')
    expect(screen.getByRole('heading', { level: 4, name: 'For the filling' })).toBeInTheDocument()
    expect(lists[1].textContent).toContain('3 apples')
  })

  test('supports explicit header objects and preserves entity index mapping', () => {
    render(
      <RecipeCardDisplay
        recipe={{
          ...baseRecipe,
          ingredients: [
            { type: 'header', name: 'For the glaze' },
            '1 cup powdered sugar',
          ],
          ingredientEntities: [
            { index: 0, isHeader: true, parseStatus: 'header', attributes: null },
            { index: 1, attributes: { name: 'powdered sugar', quantity: 1, unit: 'cup' }, parseStatus: 'parsed' },
          ],
        }}
      />
    )

    expect(screen.getByRole('heading', { level: 4, name: 'For the glaze' })).toBeInTheDocument()
    expect(screen.getByText('1 cup powdered sugar')).toBeInTheDocument()
    expect(screen.getAllByText('Ingredient details')).toHaveLength(1)
  })

  test('renders flat recipes with a single list and no subheadings', () => {
    const { container } = render(
      <RecipeCardDisplay
        recipe={{
          ...baseRecipe,
          ingredients: ['2 eggs', '1 cup milk'],
        }}
      />
    )

    expect(container.querySelectorAll('.recipe-ingredient-group')).toHaveLength(0)
    expect(container.querySelectorAll('.recipe-ingredient-subheading')).toHaveLength(0)
    expect(container.querySelector('.recipe-section').querySelectorAll('ul')).toHaveLength(1)
  })
})

describe('Hook-order stability across recipe transitions (#692)', () => {
  test('rerenders in place from a clipped recipe with allergenSummary to an AI-generated recipe without hook-order errors', () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const clippedRecipe = {
        name: 'Clipped Pasta',
        source: 'clipped',
        ingredients: ['8 oz pasta', '2 tbsp olive oil'],
        instructions: ['Boil pasta.', 'Toss with oil.'],
        appliedConstraints: { hardAllergens: ['peanuts'] },
        allergenSummary: { checked: true, blocked: [] },
      }
      const aiRecipe = {
        name: 'AI Herb Pasta',
        source: 'ai_generated',
        generationMethod: 'llama-ai',
        ingredients: ['8 oz pasta', '1 tbsp butter'],
        instructions: ['Boil pasta.', 'Finish with butter.'],
        qualityBar: { status: 'passed', score: 94, allergenCheck: 'passed' },
        provenance: {
          source: 'ai_generated',
          generationMethod: 'llama-ai',
          nutritionCoverage: 100,
        },
        nutrition: {
          calories: '420',
          proteinContent: '14g',
          carbohydrateContent: '58g',
          fatContent: '14g',
        },
        nutritionProvenance: {
          coverage_pct: 100,
          estimated: false,
          uncertain_ingredients: [],
        },
      }

      const { rerender } = render(<RecipeCardDisplay recipe={clippedRecipe} />)
      expect(screen.queryByRole('region', { name: 'How this was made' })).not.toBeInTheDocument()

      rerender(<RecipeCardDisplay recipe={aiRecipe} />)
      expect(screen.getByRole('region', { name: 'How this was made' })).toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'Nutritional facts per serving' })).toBeInTheDocument()

      rerender(<RecipeCardDisplay recipe={clippedRecipe} />)
      expect(screen.queryByRole('region', { name: 'How this was made' })).not.toBeInTheDocument()
      expect(consoleErrorSpy).not.toHaveBeenCalled()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })
})


describe('Issue #704 UI fixes in RecipeCardDisplay', () => {
  test('renders Est. Cost disclaimer inside an accessible disclosure instead of hover-only title', () => {
    render(<RecipeCardDisplay recipe={{
      name: 'Simple Rice Bowl',
      ingredients: ['1 cup rice', '1 tbsp olive oil'],
      instructions: ['Cook rice.'],
    }} />)

    const summary = screen.getByText(/Est\. Cost/i).closest('summary')
    expect(summary).toBeInTheDocument()
    expect(summary).not.toHaveAttribute('title')
    const details = summary.closest('details')
    expect(details).not.toHaveAttribute('open')
    fireEvent.click(summary)
    expect(details).toHaveAttribute('open')
    expect(screen.getByText(/Estimated cost based on regional pantry staples/i)).toBeVisible()
  })

  test('renders all Transform Tomorrow steps, filters by allergens/diet, and wires View/Plan CTAs', () => {
    const onSelectTransform = jest.fn()
    const onPlanTransform = jest.fn()

    const { rerender } = render(<RecipeCardDisplay
      recipe={{
        name: 'Sunday Roast Chicken',
        ingredients: ['1 whole chicken', 'rosemary'],
        instructions: ['Roast chicken.'],
      }}
      onSelectTransform={onSelectTransform}
      onPlanTransform={onPlanTransform}
      plannedTransformIds={['chicken_tinga_tacos']}
    />)

    // Full steps rendered (not truncated after instructions[0])
    expect(screen.getByText('Shred cooked chicken.')).toBeInTheDocument()
    expect(screen.getByText(/Simmer with blended chipotle tomato sauce/i)).toBeInTheDocument()
    expect(screen.getByText(/Serve in warm tortillas/i)).toBeInTheDocument()

    // View Remix Recipe & Plan for Tomorrow buttons wired
    const viewButtons = screen.getAllByRole('button', { name: /View Remix Recipe/i })
    fireEvent.click(viewButtons[0])
    expect(onSelectTransform).toHaveBeenCalledWith(expect.objectContaining({
      id: 'remix-chicken_tinga_tacos',
      name: 'Chicken Tinga Tacos',
      generationMethod: 'leftover-transform',
    }))

    expect(screen.getByRole('button', { name: /Planned for Tomorrow ✓/i })).toBeInTheDocument()
    const planButtons = screen.getAllByRole('button', { name: 'Plan for Tomorrow' })
    fireEvent.click(planButtons[0])
    expect(onPlanTransform).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'remix-chicken_fried_rice' }),
      'chicken_fried_rice',
    )

    // Desserts no longer show a spurious frittata fallback
    rerender(<RecipeCardDisplay recipe={{
      name: 'Vegan Chocolate Mousse',
      ingredients: ['dark chocolate', 'coconut cream'],
      instructions: ['Whip and chill.'],
    }} />)
    expect(screen.queryByText('🔄 Transform Tomorrow')).not.toBeInTheDocument()

    // Allergen & dietary filtering suppresses unsafe remixes
    rerender(<RecipeCardDisplay
      recipe={{
        name: 'Herb Roast Turkey',
        ingredients: ['1 whole turkey'],
        instructions: ['Roast turkey.'],
        appliedConstraints: { hardAllergens: ['milk', 'eggs'] },
      }}
    />)
    expect(screen.getByText('Thanksgiving Turkey Stock')).toBeInTheDocument()
    expect(screen.queryByText('Turkey Pot Pie')).not.toBeInTheDocument()
    expect(screen.queryByText('Turkey Hash with Eggs')).not.toBeInTheDocument()
  })

  test('forwards onGoalAdaptClick into NutritionPanel', () => {
    const onGoalAdaptClick = jest.fn()
    render(<RecipeCardDisplay
      recipe={{
        name: 'Pasta',
        ingredients: ['pasta'],
        instructions: ['Boil.'],
        nutrition: { calories: '400', proteinContent: '12g' },
      }}
      onGoalAdaptClick={onGoalAdaptClick}
    />)

    const adaptBtn = screen.getByRole('button', { name: /Align closer to nutrition goals/i })
    fireEvent.click(adaptBtn)
    expect(onGoalAdaptClick).toHaveBeenCalledTimes(1)
  })
})
