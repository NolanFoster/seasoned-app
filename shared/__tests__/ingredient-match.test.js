import { describe, it, expect } from 'vitest'
import {
  canonicalIngredientAlternatives,
  canonicalIngredientKey,
  findPossibleDuplicates,
  ingredientMatchKind,
  ingredientNamesMatch,
  splitIngredientAlternatives,
} from '../ingredient-match.js'
import { classifyGroceryItems, findPantryMatch, pantryNamesMatch } from '../pantry-planning.js'

describe('splitIngredientAlternatives', () => {
  it('splits "or" alternatives, slashes and and/or, and leaves plain names whole', () => {
    expect(splitIngredientAlternatives('Dry sherry or dry white wine')).toEqual(['dry sherry', 'dry white wine'])
    expect(splitIngredientAlternatives('butter, or margarine')).toEqual(['butter', 'margarine'])
    expect(splitIngredientAlternatives('olive oil / vegetable oil')).toEqual(['olive oil', 'vegetable oil'])
    expect(splitIngredientAlternatives('milk and/or cream')).toEqual(['milk', 'cream'])
    expect(splitIngredientAlternatives('Duke\u2019s Mayonnaise')).toEqual(["duke's mayonnaise"])
    expect(splitIngredientAlternatives('')).toEqual([])
  })

  it('does not split inside a word or on a fraction', () => {
    expect(splitIngredientAlternatives('oregano')).toEqual(['oregano'])
    expect(splitIngredientAlternatives('1/2 cup flour')).toEqual(['1/2 cup flour'])
  })
})

describe('canonicalIngredientAlternatives', () => {
  it('drops brand prefixes, possessive brands, qualifiers, amounts and prep notes', () => {
    expect(canonicalIngredientKey("Duke's Mayonnaise")).toBe('mayonnaise')
    expect(canonicalIngredientKey('Hellmann\u2019s Real Mayonnaise')).toBe('mayonnaise')
    expect(canonicalIngredientKey('Kraft Mayo')).toBe('mayonnaise')
    expect(canonicalIngredientKey("Trader Joe's Organic Extra Virgin Olive Oil")).toBe('olive oil')
    expect(canonicalIngredientKey("Bob's Red Mill Whole Wheat Flour")).toBe('whole wheat flour')
    expect(canonicalIngredientKey('2 large eggs')).toBe('egg')
    expect(canonicalIngredientKey('1 (14 oz) can diced tomatoes')).toBe('tomato')
    expect(canonicalIngredientKey('organic fresh basil, finely chopped')).toBe('basil')
    expect(canonicalIngredientKey('garlic, minced')).toBe('garlic')
    expect(canonicalIngredientKey("Land O'Lakes Butter")).toBe('butter')
    expect(canonicalIngredientKey('Land O\u2019Lakes Unsalted Butter')).toBe('unsalted butter')
  })

  it('keeps possessives that are part of the ingredient and never empties a name', () => {
    expect(canonicalIngredientKey("baker's chocolate")).toBe('baker chocolate')
    expect(canonicalIngredientKey("confectioners' sugar")).toBe('confectioner sugar')
    expect(canonicalIngredientKey("Duke's")).toBe('duke')
    expect(canonicalIngredientKey('organic')).toBe('organic')
  })

  it('treats dry / cooking as a style only for wine-like products', () => {
    expect(canonicalIngredientAlternatives('Dry sherry or dry white wine')).toEqual([['sherry'], ['white', 'wine']])
    expect(canonicalIngredientKey('dry mustard')).toBe('dry mustard')
    expect(canonicalIngredientKey('dry yeast')).toBe('dry yeast')
  })
})

describe('ingredientMatchKind / pantryNamesMatch', () => {
  it("matches Duke's Mayonnaise with stocked mayonnaise in both directions", () => {
    expect(ingredientMatchKind("Duke's Mayonnaise", 'mayonnaise')).toBe('same')
    expect(ingredientMatchKind('mayonnaise', "Duke's Mayonnaise")).toBe('same')
    expect(pantryNamesMatch("Duke's Mayonnaise", "Hellmann's Mayonnaise")).toBe(true)
  })

  it('treats "A or B" as covered when any alternative is on hand', () => {
    expect(pantryNamesMatch('Dry sherry or dry white wine', 'White wine')).toBe(true)
    expect(pantryNamesMatch('Dry sherry or dry white wine', 'Sherry')).toBe(true)
    expect(pantryNamesMatch('1/2 cup dry sherry or dry white wine', 'dry white wine')).toBe(true)
    expect(pantryNamesMatch('White wine', 'dry sherry or dry white wine')).toBe(true)
    expect(ingredientMatchKind('Dry sherry or dry white wine', 'White wine')).toBe('same')
  })

  it('reports a more specific form as close, and unrelated names as no match', () => {
    expect(ingredientMatchKind('extra virgin olive oil', 'olive oil')).toBe('same')
    expect(ingredientMatchKind('unsalted butter', 'butter')).toBe('close')
    expect(ingredientMatchKind('Dry sherry or dry white wine', 'red wine')).toBeNull()
    expect(ingredientNamesMatch('olive oil', 'coconut oil')).toBe(false)
    expect(ingredientNamesMatch("Duke's Mayonnaise", 'mustard')).toBe(false)
    expect(ingredientNamesMatch('', 'mayonnaise')).toBe(false)
    expect(ingredientNamesMatch(null, undefined)).toBe(false)
  })

  it('keeps the existing aliases and subset behavior', () => {
    expect(pantryNamesMatch('scallions', 'green onion')).toBe(true)
    expect(pantryNamesMatch('coconut milk', 'milk')).toBe(true)
    expect(pantryNamesMatch('coconut milk', 'coconut oil')).toBe(false)
    expect(pantryNamesMatch('1 cup all-purpose flour', 'flour')).toBe(true)
    expect(pantryNamesMatch('chicken breast', '1 lb chicken breast, diced')).toBe(true)
  })
})

describe('findPossibleDuplicates', () => {
  const pantry = [
    { id: 1, name: 'Mayonnaise' },
    { id: 2, name: 'Rice' },
    { id: 3, name: 'White wine' },
    { id: 4, name: 'Light mayonnaise' },
  ]

  it('finds same-ingredient rows first, then close ones', () => {
    const found = findPossibleDuplicates("Duke's Mayonnaise", pantry)
    expect(found.map(({ item, match }) => [item.id, match])).toEqual([[1, 'same'], [4, 'close']])
  })

  it('finds a wine row from an "or" name, can exclude a row, and tolerates bad input', () => {
    expect(findPossibleDuplicates('Dry sherry or dry white wine', pantry).map(({ item }) => item.id)).toEqual([3])
    expect(findPossibleDuplicates('Mayonnaise', pantry, { excludeId: 1 }).map(({ item }) => item.id)).toEqual([4])
    expect(findPossibleDuplicates('Mayonnaise', null)).toEqual([])
    expect(findPossibleDuplicates('Mayonnaise', [null, undefined, { id: 9 }])).toEqual([])
  })
})

describe('pantry coverage for grocery lines', () => {
  const whiteWine = { id: 21, name: 'White wine', quantity: null, unit: null, location: 'fridge' }
  const mayo = { id: 20, name: 'mayonnaise', quantity: 1, unit: 'jar', location: 'pantry' }

  it('marks "Dry sherry or dry white wine" owned when White wine is stocked', () => {
    const [item] = classifyGroceryItems([{ name: 'Dry sherry or dry white wine', quantity: '1/2', unit: 'cup' }], [whiteWine])
    expect(item).toMatchObject({ inventoryStatus: 'owned', pantryItemIds: [21] })
  })

  it("marks Duke's Mayonnaise owned from stocked mayonnaise", () => {
    const [item] = classifyGroceryItems([{ name: "Duke's Mayonnaise", quantity: '2', unit: 'tbsp' }], [mayo])
    expect(item).toMatchObject({ inventoryStatus: 'owned', pantryItemIds: [20] })
  })

  it('matches against an "or" line given as a raw recipe string', () => {
    expect(findPantryMatch('1/2 cup dry sherry or dry white wine', [mayo, whiteWine])).toBe(whiteWine)
  })

  it('lets a stocked bottle or jar cover a small measured amount, but not a large or unclear one', () => {
    const bottle = { id: 30, name: 'White wine', quantity: 1, unit: 'bottle' }
    const status = (name, quantity, unit, stock = [bottle]) => classifyGroceryItems([{ name, quantity, unit }], stock)[0].inventoryStatus
    expect(status('Dry sherry or dry white wine', '1/2', 'cup')).toBe('owned')
    expect(status('white wine', '2', 'tbsp')).toBe('owned')
    // Over a cup is more than a stocked container is known to hold.
    expect(status('white wine', '3', 'cups')).toBe('buy')
    expect(status('white wine', '2', 'bottles')).toBe('buy')
    // Unit-less or count stock (eggs) says nothing about a mass request: one egg is not 100 g of egg.
    expect(status('chicken', '1', 'lb', [{ id: 31, name: 'chicken', quantity: 1, unit: null }])).toBe('buy')
    expect(status('egg', '100', 'g', [{ id: 32, name: 'egg', quantity: 1, unit: 'piece' }])).toBe('buy')
    expect(status('white wine', '1', 'tbsp', [{ id: 33, name: 'white wine', quantity: 1, unit: 'carton' }])).toBe('owned')
    // Zero stock never covers.
    expect(status('white wine', '1', 'tbsp', [{ ...bottle, quantity: 0 }])).toBe('buy')
  })

  it('does not let a partly used container stand in for a whole one', () => {
    const status = (quantity, unit = 'bottle') => classifyGroceryItems(
      [{ name: 'white wine', quantity: '1', unit: 'cup' }],
      [{ id: 34, name: 'White wine', quantity, unit }],
    )[0].inventoryStatus
    // 0.01 bottle left may hold next to nothing, so a cup is still to buy (the pre-fallback behaviour).
    expect(status(0.01)).toBe('buy')
    expect(status(0.5)).toBe('buy')
    expect(status(0.99)).toBe('buy')
    expect(status('1/2', 'jar')).toBe('buy')
    // One whole container (or more) still covers a small measure.
    expect(status(1)).toBe('owned')
    expect(status(1.5)).toBe('owned')
  })

  it('still reports buy when only expired stock matches, or nothing matches', () => {
    const expired = { ...whiteWine, expiresOn: '2020-01-01' }
    const [stale, other] = classifyGroceryItems([
      { name: 'Dry sherry or dry white wine', quantity: '1', unit: 'cup' },
      { name: 'Truffle oil', quantity: '1', unit: 'tbsp' },
    ], [expired, mayo])
    expect(stale.inventoryStatus).toBe('buy')
    expect(other.inventoryStatus).toBe('buy')
  })
})
