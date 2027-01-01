import { describe, it, expect } from 'vitest'
import {
  suggestLeftoverTransforms,
  transformToRecipeObject,
  TRANSFORMATION_TEMPLATES,
} from '../leftover-transforms.js'

describe('leftover-transforms helpers', () => {
  it('suggests distinct transformed dish identities for a roast chicken producer meal', () => {
    const producer = {
      name: 'Sunday Herb Roast Chicken',
      ingredients: ['1 whole chicken', 'rosemary', 'garlic', 'butter'],
    }

    const transforms = suggestLeftoverTransforms(producer)
    expect(transforms).toHaveLength(3)
    expect(transforms[0].title).toBe('Chicken Tinga Tacos')
    expect(transforms[0].requiresFresh).toContain('Tortillas')
    expect(transforms[0].lineageBadge).toContain('Sunday Herb Roast Chicken')

    expect(transforms[1].title).toBe('Quick Chicken Fried Rice')
  })

  it('suggests pork transforms for pork-based dishes', () => {
    const producer = {
      name: 'Slow Cooker Carnitas Pork',
      ingredients: ['Pork shoulder', 'Cumin', 'Orange'],
    }

    const transforms = suggestLeftoverTransforms(producer)
    expect(transforms[0].title).toBe('Pork Enchiladas Verde')
  })

  it('suggests turkey remixes instead of a vegetable frittata', () => {
    const producer = {
      name: 'Herb Roast Turkey',
      ingredients: ['1 whole turkey', 'butter', 'sage'],
    }

    const transforms = suggestLeftoverTransforms(producer)
    expect(transforms.map(t => t.title)).toEqual([
      'Thanksgiving Turkey Stock',
      'Cranberry Turkey Sandwich',
      'Turkey Pot Pie',
      'Turkey Hash with Eggs',
    ])
    expect(transforms[0].lineageBadge).toContain('Herb Roast Turkey')
    expect(transforms[0].requiresFresh).toContain('Onion')
    expect(transforms.every(t => !/frittata/i.test(t.title))).toBe(true)
  })

  it('matches turkey from the ingredient list when the title does not say turkey', () => {
    const transforms = suggestLeftoverTransforms({
      name: 'Thursday roast',
      ingredients: ['turkey breast', 'salt'],
    })
    expect(transforms[0].id).toBe('turkey_stock')
  })

  it('does not treat a chicken roast as turkey', () => {
    const transforms = suggestLeftoverTransforms({
      name: 'Roast chicken',
      ingredients: ['whole chicken'],
    })
    expect(transforms[0].title).toBe('Chicken Tinga Tacos')
  })

  it('returns empty array for desserts, smoothies, and non-matching dishes instead of frittata', () => {
    expect(suggestLeftoverTransforms({
      name: 'Vegan Chocolate Mousse',
      ingredients: ['dark chocolate', 'coconut cream', 'maple syrup'],
      instructions: ['Whip and chill.'],
    })).toEqual([])

    expect(suggestLeftoverTransforms({
      name: 'Miso Glazed Salmon',
      ingredients: ['salmon fillets', 'white miso', 'mirin'],
      instructions: ['Broil for 8 minutes.'],
    })).toEqual([])

    expect(suggestLeftoverTransforms({
      name: 'Roasted Carrot Cake',
      ingredients: ['carrots', 'flour', 'sugar', 'cream cheese'],
      instructions: ['Roast carrots, fold into batter, and bake.'],
    })).toEqual([])

    expect(suggestLeftoverTransforms(null)).toEqual([])
  })

  it('suggests roasted veggie frittata only for roasted root/vegetable dishes', () => {
    const transforms = suggestLeftoverTransforms({
      name: 'Herb Roasted Root Vegetables',
      ingredients: ['carrots', 'parsnips', 'olive oil'],
      instructions: ['Roast at 425F until tender.'],
    })
    expect(transforms).toHaveLength(1)
    expect(transforms[0].id).toBe('roasted_veg_frittata')
  })

  it('filters out remixes conflicting with hard allergens (milk, eggs, wheat, soy, custom)', () => {
    const turkey = {
      name: 'Herb Roast Turkey',
      ingredients: ['1 whole turkey', 'rosemary'],
      appliedConstraints: { hardAllergens: ['eggs', 'milk'] },
    }
    const safeTurkey = suggestLeftoverTransforms(turkey)
    expect(safeTurkey.map((t) => t.id)).toEqual(['turkey_stock'])

    const vegEggFree = suggestLeftoverTransforms({
      name: 'Roasted Carrots & Beets',
      ingredients: ['carrots', 'beets', 'olive oil'],
      appliedConstraints: { hardAllergens: ['eggs'] },
    })
    expect(vegEggFree).toEqual([])

    const vegDairyFree = suggestLeftoverTransforms({
      name: 'Roasted Carrots & Beets',
      ingredients: ['carrots', 'beets', 'olive oil'],
    }, { hardAllergens: ['dairy'] })
    expect(vegDairyFree).toEqual([])

    const porkWheatFree = suggestLeftoverTransforms({
      name: 'Pulled Pork',
      ingredients: ['pork shoulder'],
    }, { hardAllergens: ['wheat'] })
    expect(porkWheatFree.map((t) => t.id)).toEqual(['pork_carnitas_enchiladas'])

    const porkDairyFree = suggestLeftoverTransforms({
      name: 'Pulled Pork',
      ingredients: ['pork shoulder'],
    }, { hardAllergens: ['milk'] })
    expect(porkDairyFree).toEqual([])

    const chickenNoMustard = suggestLeftoverTransforms({
      name: 'Roast Chicken',
      ingredients: ['whole chicken'],
    }, { hardAllergens: ['mustard'] })
    expect(chickenNoMustard.some((t) => t.id === 'tarragon_chicken_salad')).toBe(false)
    expect(chickenNoMustard.some((t) => t.id === 'turkey_sandwich')).toBe(false)
  })

  it('filters out remixes conflicting with dietary constraints (vegan, vegetarian, dairy_free, gluten_free)', () => {
    const roastedVeg = {
      name: 'Sheet-Pan Roasted Veggies',
      ingredients: ['carrots', 'potatoes', 'olive oil'],
    }
    expect(suggestLeftoverTransforms(roastedVeg, { dietary: ['vegan'] })).toEqual([])
    expect(suggestLeftoverTransforms(roastedVeg, { dietary: ['dairy_free'] })).toEqual([])
    expect(suggestLeftoverTransforms(roastedVeg, { dietary: ['egg_free'] })).toEqual([])
    expect(suggestLeftoverTransforms(roastedVeg, { dietary: ['vegetarian'] })).toHaveLength(1)

    const pork = {
      name: 'Pulled Pork',
      ingredients: ['pork shoulder'],
    }
    expect(suggestLeftoverTransforms(pork, { dietary: ['vegetarian'] })).toEqual([])
    expect(suggestLeftoverTransforms(pork, { dietary: ['gluten_free'] }).map((t) => t.id))
      .toEqual(['pork_carnitas_enchiladas'])
  })

  it('skips recursive leftover suggestions for a remix recipe itself', () => {
    const remix = transformToRecipeObject(TRANSFORMATION_TEMPLATES.roast_chicken[0], {
      id: 'chicken-1',
      name: 'Sunday Roast Chicken',
      appliedConstraints: { hardAllergens: ['peanuts'] },
    })
    expect(remix).toMatchObject({
      id: 'remix-chicken_tinga_tacos',
      name: 'Chicken Tinga Tacos',
      generationMethod: 'leftover-transform',
      prep_time: 'PT15M',
      recipe_yield: '4 servings',
      appliedConstraints: { hardAllergens: ['peanuts'] },
    })
    expect(remix.ingredients[0]).toBe('Leftover Sunday Roast Chicken')
    expect(suggestLeftoverTransforms(remix)).toEqual([])
    expect(transformToRecipeObject(null)).toBeNull()
  })
})
