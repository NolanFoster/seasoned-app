import { describe, expect, it } from 'vitest'
import {
  analyzeRecipeAllergens,
  buildAllergenGraph,
  describeHardAllergensForPrompt,
  detectAllergens,
  enforceAllergenSafety,
  isRecipeSafe,
  normalizeAllergenList,
} from '../allergen-graph.js'

describe('allergen graph', () => {
  it('normalizes canonical ids and common profile aliases', () => {
    expect(normalizeAllergenList(['dairy', 'tree nuts', 'peanut', 'gluten', 'sesame']))
      .toEqual(['milk', 'tree_nuts', 'peanuts', 'wheat', 'sesame'])
  })

  it('detects Big 9 allergens from ingredient phrases', () => {
    const matches = detectAllergens([
      '1 cup almond milk',
      '2 tablespoons tahini',
      '1 tablespoon soy sauce',
      '1 cup wheat flour',
      '1 egg',
    ])

    expect(matches.map((match) => match.allergen)).toEqual(expect.arrayContaining([
      'tree_nuts',
      'sesame',
      'soy',
      'wheat',
      'eggs',
    ]))
    expect(matches.find((match) => match.allergen === 'sesame')).toMatchObject({
      matchedTerm: 'tahini',
      confidence: 'high',
    })
  })

  it('does not classify plant milk as dairy milk', () => {
    const matches = detectAllergens(['2 cups coconut milk', '1 cup oat milk'])
    expect(matches.map((match) => match.allergen)).not.toContain('milk')
  })

  it('builds explainable nodes and ingredient edges', () => {
    const graph = buildAllergenGraph({ ingredients: ['1 tablespoon peanut butter'] })
    expect(graph.nodes).toEqual([{ id: 'peanuts', label: 'Peanuts' }])
    expect(graph.edges[0]).toMatchObject({
      from: '1 tablespoon peanut butter',
      to: 'peanuts',
      matchedTerm: 'peanut butter',
    })
  })

  it('reports blocked and uncertain ingredients for hard-allergen profiles', () => {
    const summary = analyzeRecipeAllergens({
      ingredients: ['1 cup vegetable broth', '2 cups rice'],
    }, ['peanuts'])

    expect(summary.checked).toBe(true)
    expect(summary.safe).toBe(false)
    expect(summary.blocked).toEqual([])
    expect(summary.may_contain_uncertain).toEqual(['1 cup vegetable broth'])
  })

  it('surfaces needs_review for opaque terms and missing ingredient data', () => {
    const uncertain = analyzeRecipeAllergens({
      ingredients: ['1 cup seasoning blend'],
    }, ['peanuts'])
    const incomplete = analyzeRecipeAllergens({ name: 'Unverified recipe' }, ['peanuts'])

    expect(uncertain).toMatchObject({
      safe: false,
      needs_review: true,
      review_reasons: ['opaque_or_precautionary_ingredient_terms'],
    })
    expect(incomplete).toMatchObject({
      safe: false,
      needs_review: true,
      review_reasons: ['ingredient_data_unavailable'],
    })
  })

  it('checks structured ingredients and hidden instruction additives', () => {
    const summary = analyzeRecipeAllergens({
      ingredients: [{ name: '2 cups rice' }],
      instructions: [{ text: 'Grease the pan with butter before adding the rice.' }],
    }, ['milk'])

    expect(summary.safe).toBe(false)
    expect(summary.blocked).toEqual(['milk'])
    expect(summary.matches).toEqual(expect.arrayContaining([
      expect.objectContaining({ ingredient: 'Grease the pan with butter before adding the rice.' }),
    ]))
  })

  it('fails closed when hard-allergen checks have no ingredient data', () => {
    const summary = analyzeRecipeAllergens({ name: 'Incomplete recipe' }, ['peanuts'])
    expect(summary.ingredient_data_available).toBe(false)
    expect(summary.safe).toBe(false)
    expect(() => enforceAllergenSafety({ name: 'Incomplete recipe' }, ['peanuts']))
      .toThrow(/allergen safety validation/)
  })

  it('fails closed for a matched hard allergen and passes safe recipes', () => {
    expect(isRecipeSafe({ ingredients: ['2 cups rice', '1 cup carrots'] }, ['peanuts'])).toBe(true)
    expect(isRecipeSafe({ ingredients: ['2 tablespoons peanut butter'] }, ['peanuts'])).toBe(false)

    expect(() => enforceAllergenSafety({ ingredients: ['peanuts'] }, ['peanuts']))
      .toThrow(/allergen safety validation/)

    const safeRecipe = enforceAllergenSafety({ ingredients: ['rice'] }, ['peanuts'])
    expect(safeRecipe).toMatchObject({ allergenValidation: 'PASSED' })
    expect(safeRecipe.allergenSummary).toMatchObject({ checked: true, blocked: [] })
  })

  it('supports nested KV recipe data', () => {
    expect(isRecipeSafe({ data: { ingredients: ['1 cup milk'] } }, ['milk'])).toBe(false)
  })
})

describe('allergen graph: "free" wording and hidden sources', () => {
  const blockedFor = (lines, hard) => analyzeRecipeAllergens({ ingredients: lines }, hard).blocked

  it.each([
    // Lines production refused on 2026-12-14 although the recipes avoided the allergen.
    [['1/2 cup (120ml) non-dairy milk (e.g., soy milk, almond-free milk alternative)'], ['dairy', 'tree_nuts']],
    [['1/4 cup (60g) nutritional yeast (dairy-free alternative)'], ['dairy']],
    [['Whisk together the water and non-dairy milk.'], ['dairy']],
    [['1/2 cup (120ml) dairy-free cream (such as soy or coconut cream)'], ['dairy']],
    [['Garnish with scallions and sesame-free garnish.'], ['sesame']],
    [['Pad Thai (Peanut‑Free, Shellfish‑Free)'], ['peanuts', 'shellfish']],
    [['1 cup egg-free mayonnaise'], ['eggs']],
    [['2 tbsp gluten-free soy sauce'], ['gluten']],
    [['1 cup coconut yogurt', '2 tbsp oat cream', '1 can butter beans'], ['dairy']],
    [['Serve free of nuts.'], ['tree_nuts', 'peanuts']],
  ])('passes %j when avoiding %j', (lines, hard) => {
    expect(blockedFor(lines, hard)).toEqual([])
  })

  it.each([
    // Real allergens must still be blocked.
    [['2 tablespoons soy-free stir-fry sauce (or make your own using hoisin sauce, rice vinegar, and honey)'], ['soy'], 'soy'],
    [['1 tbsp hoisin sauce'], ['sesame'], 'sesame'],
    [['2 tbsp teriyaki sauce'], ['soy'], 'soy'],
    [['1 tbsp ponzu'], ['soy'], 'soy'],
    [['2 tbsp soy sauce'], ['gluten'], 'wheat'],
    [['1 cup raw cashews, soaked'], ['tree_nuts'], 'tree_nuts'],
    [['1/4 cup basil pesto'], ['tree_nuts'], 'tree_nuts'],
    [['1 cup lactose-free milk'], ['dairy'], 'milk'],
    [['1 cup dairy-free cheese and parmesan'], ['dairy'], 'milk'],
    [['1 cup vegan mozzarella'], ['dairy'], 'milk'],
    [['sugar-free peanut butter'], ['peanuts'], 'peanuts'],
    [['1 cup almond milk'], ['tree_nuts'], 'tree_nuts'],
    [['2 tbsp butter'], ['dairy'], 'milk'],
    // The old line-level plant-milk exception let this whole line through.
    [['1 cup whole milk and 1 cup almond milk'], ['dairy'], 'milk'],
    [['2 cups dashi'], ['fish'], 'fish'],
    [['1 tbsp aioli'], ['eggs'], 'eggs'],
  ])('blocks %j when avoiding %j', (lines, hard, expected) => {
    expect(blockedFor(lines, hard)).toContain(expected)
  })

  it('reports the original line, not the cleaned text', () => {
    const [match] = detectAllergens(['2 tbsp soy-free sauce made with hoisin'])
      .filter((item) => item.allergen === 'soy')
    expect(match).toMatchObject({ ingredient: '2 tbsp soy-free sauce made with hoisin', matchedTerm: 'hoisin' })
  })
})

describe('describeHardAllergensForPrompt', () => {
  it('names hidden sources and the ingredients the gate rejects', () => {
    const text = describeHardAllergensForPrompt(['dairy', 'tree_nuts'])
    expect(text).toContain('cashews')
    expect(text).toContain('milk/dairy')
    expect(text).not.toContain('tree_nuts')
    expect(text).toMatch(/broth/)
  })

  it('passes custom allergens through and returns nothing for an empty list', () => {
    expect(describeHardAllergensForPrompt(['celery'])).toContain('celery')
    expect(describeHardAllergensForPrompt([])).toBe('')
  })
})

describe('allergen graph: chili oil and dumpling wrappers', () => {
  // Production's Scout recipe for "dumplings, no sesame or soy" on 2026-12-14
  // used both, and the check passed it.
  const dumplings = {
    ingredients: [
      '1 package round wonton wrappers (about 20-24 wrappers)',
      '1/2 pound ground pork',
      '1 tablespoon chili oil (or substitute with olive oil and 1/4 teaspoon red pepper flakes)',
    ],
  }

  it('needs a label check for chili oil and store-bought wrappers', () => {
    const summary = analyzeRecipeAllergens(dumplings, ['sesame', 'soy'])
    expect(summary.safe).toBe(false)
    expect(summary.blocked).toEqual([])
    expect(summary.review_reasons).toContain('opaque_or_precautionary_ingredient_terms')
    expect(summary.may_contain_uncertain).toEqual([
      '1 package round wonton wrappers (about 20-24 wrappers)',
      '1 tablespoon chili oil (or substitute with olive oil and 1/4 teaspoon red pepper flakes)',
    ])
  })

  it.each([
    ['1 tbsp chili crisp'],
    ['2 tsp chilli oil'],
    ['24 gyoza skins'],
    ['12 egg roll wrappers'],
  ])('flags %s for a label check', (line) => {
    expect(analyzeRecipeAllergens({ ingredients: [line] }, ['peanuts']).may_contain_uncertain).toEqual([line])
  })

  it('treats wheat-dough wrappers as wheat', () => {
    expect(analyzeRecipeAllergens(dumplings, ['gluten']).blocked).toContain('wheat')
    expect(analyzeRecipeAllergens({ ingredients: ['20 gyoza wrappers'] }, ['wheat']).blocked).toContain('wheat')
  })

  it('leaves rice-paper wrappers and plain chilies alone', () => {
    const summary = analyzeRecipeAllergens({
      ingredients: ['8 rice paper wrappers', '1 red chili, sliced', '1 tbsp olive oil'],
    }, ['gluten', 'soy'])
    expect(summary.blocked).toEqual([])
    expect(summary.may_contain_uncertain).toEqual([])
  })

  it('no longer passes the production dumpling recipe for users with allergens', () => {
    expect(isRecipeSafe(dumplings, ['sesame', 'soy'])).toBe(false)
    expect(isRecipeSafe(dumplings, [])).toBe(true)
  })

  it('asks the model to avoid them', () => {
    const text = describeHardAllergensForPrompt(['soy'])
    expect(text).toContain('chili oil')
    expect(text).toContain('wonton')
  })
})
