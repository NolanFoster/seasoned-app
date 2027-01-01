import { describe, expect, it, vi } from 'vitest'
import {
  classifyServingScaleRole,
  getServingScaleRolesMode,
  scaleRecipeToServings,
  summarizeServingScaleRoles,
} from '../serving-scale-roles-v1.js'
import { estimateRecipeCost } from '../ingredient-cost-heuristics.js'
import { buildPantryDepletionPlan } from '../pantry-planning.js'

const stew = {
  name: 'Beef stew',
  servings: 4,
  recipe_yield: '4 servings',
  ingredients: ['1 lb beef', '2 cups stock', '1 tbsp salt', '1 bay leaf'],
}

describe('serving-scale-roles-v1', () => {
  it('keeps the rollout off by default and accepts only explicit flag values', () => {
    expect(getServingScaleRolesMode()).toBe('off')
    expect(getServingScaleRolesMode({})).toBe('off')
    expect(getServingScaleRolesMode({ serving_scale_roles_v1: 'shadow' })).toBe('shadow')
    expect(getServingScaleRolesMode({ SERVING_SCALE_ROLES_V1: 'enabled' })).toBe('on')
    expect(getServingScaleRolesMode('true')).toBe('on')
    expect(getServingScaleRolesMode('unexpected')).toBe('off')
  })

  it('scales structural stew lines while keeping salt and bay leaf unchanged with explicit bases', () => {
    const result = scaleRecipeToServings({ recipe: stew, targetServings: 12 })

    expect(result.recipe.ingredients).toEqual([
      '3 lb beef',
      '6 cups stock',
      '1 tbsp salt',
      '1 bay leaf',
    ])
    expect(result.lineResults.map(({ scale_basis }) => scale_basis)).toEqual([
      'linear_structural',
      'linear_structural',
      'not_scaled_potent',
      'fixed',
    ])
    expect(result.lineResults[0]).toMatchObject({ role: 'structural', scale_factor: 3, scaled: true })
    expect(result.lineResults[2]).toMatchObject({ role: 'potent', scale_factor: null, scaled: false })
    expect(result.lineResults[3]).toMatchObject({ role: 'fixed', scaled: false })
    expect(result.servingScale.status).toBe('structural_scaled_potent_not_scaled')
    expect(result.recipe.recipe_yield).toBe('4 servings')
    expect(result.recipe.servings).toBe(4)
    expect(result.servingScale.yield_stamped).toBe(false)
    expect(result.applied).toBe(false)
    expect(stew.ingredients[0]).toBe('1 lb beef')
  })

  it('does not claim a 12-serving finished cake when leavening stays fixed', () => {
    const result = scaleRecipeToServings({
      recipe: {
        servings: 4,
        recipe_yield: 'Makes 4',
        ingredients: ['2 cups flour', '1 cup sugar', '1 tsp baking powder'],
      },
      targetServings: 12,
    })

    expect(result.recipe.ingredients).toEqual(['6 cups flour', '3 cups sugar', '1 tsp baking powder'])
    expect(result.lineResults[2]).toMatchObject({ role: 'potent', scale_basis: 'not_scaled_potent' })
    expect(result.servingScale.status).toBe('structural_scaled_potent_not_scaled')
    expect(result.recipe.recipe_yield).toBe('Makes 4')
    expect(result.servingScale.yield_stamped).toBe(false)
  })

  it('leaves to-taste and unknown lines byte-identical and prevents a yield stamp', () => {
    const recipe = {
      recipe_yield: '4 servings',
      ingredients: ['1 cup flour', 'Salt to taste', 'a splash of mystery ingredient'],
    }
    const result = scaleRecipeToServings({ recipe, targetServings: 8 })

    expect(result.recipe.ingredients[0]).toBe('2 cups flour')
    expect(result.recipe.ingredients[1]).toBe('Salt to taste')
    expect(result.recipe.ingredients[2]).toBe('a splash of mystery ingredient')
    expect(result.lineResults[1]).toMatchObject({ role: 'fixed', scale_basis: 'fixed' })
    expect(result.lineResults[2]).toMatchObject({ role: 'unlocked', scale_basis: 'unlocked' })
    expect(result.servingScale.status).toBe('unlocked_lines')
    expect(result.recipe.recipe_yield).toBe('4 servings')
    expect(result.applied).toBe(false)
  })

  it('does not classify salted butter as potent salt or trust a caller-provided role', () => {
    expect(classifyServingScaleRole('1 tbsp salted butter').role).not.toBe('potent')
    expect(classifyServingScaleRole({ name: 'mystery dust', quantity: 1, unit: 'tsp', role: 'structural' }))
      .toMatchObject({ role: 'unlocked', scale_basis: 'unlocked' })
    expect(classifyServingScaleRole('1/8 tsp cayenne')).toMatchObject({
      role: 'potent',
      scale_basis: 'not_scaled_potent',
    })
    expect(classifyServingScaleRole('2 tomatoes')).toMatchObject({ role: 'structural' })
    expect(classifyServingScaleRole('3 bay leaves')).toMatchObject({ role: 'fixed', scale_basis: 'fixed' })
    const halvedCayenne = scaleRecipeToServings({
      recipe: { recipe_yield: 4, ingredients: ['1/8 tsp cayenne'] },
      targetServings: 2,
    })
    expect(halvedCayenne.recipe.ingredients[0]).toBe('1/8 tsp cayenne')
    expect(halvedCayenne.lineResults[0].scale_basis).toBe('not_scaled_potent')
  })

  it('scales object quantities without mutating input objects', () => {
    const line = { name: 'flour', quantity: 1, unit: 'cup', note: 'sifted' }
    const result = scaleRecipeToServings({
      recipe: { recipe_yield: 4, ingredients: [line] },
      targetServings: 8,
    })

    expect(result.recipe.ingredients[0]).toEqual({ ...line, quantity: 2 })
    expect(line.quantity).toBe(1)
    expect(result.recipe.recipe_yield).toBe('8')
    expect(result.servingScale.yield_stamped).toBe(true)
  })

  it('returns the original recipe when either serving count is invalid', () => {
    const badYield = { recipe_yield: 'a crowd', ingredients: ['1 cup flour'] }
    const invalid = scaleRecipeToServings({ recipe: badYield, targetServings: 8 })
    const outOfRange = scaleRecipeToServings({ recipe: stew, targetServings: 60 })

    expect(invalid).toMatchObject({ ok: false, applied: false, reason: 'invalid_servings' })
    expect(invalid.recipe).toBe(badYield)
    expect(outOfRange.recipe).toBe(stew)
    expect(outOfRange.servingScale.lines).toEqual([])
  })

  it('emits only privacy-safe shadow counters', () => {
    const telemetry = summarizeServingScaleRoles(scaleRecipeToServings({ recipe: stew, targetServings: 12 }))
    expect(telemetry).toMatchObject({
      model_id: 'serving-scale-roles-v1',
      status: 'structural_scaled_potent_not_scaled',
      counts: { structural: 2, structural_scaled: 2, potent: 1, fixed: 1, unlocked: 0 },
    })
    expect(JSON.stringify(telemetry)).not.toContain('beef')
    expect(JSON.stringify(telemetry)).not.toContain('salt')
  })
})

describe('serving roles integration', () => {
  const pantry = [
    { id: 1, name: 'beef', quantity: '10 lb' },
    { id: 2, name: 'stock', quantity: '20 cups' },
    { id: 3, name: 'salt', quantity: '10 tbsp' },
    { id: 4, name: 'bay leaf', quantity: '4 piece' },
  ]

  it('uses role-scaled lines for pantry depletion only when on', () => {
    const enabled = buildPantryDepletionPlan(stew, pantry, {
      servingsCooked: 12,
      trackedStaples: ['salt'],
      servingScaleRolesFlag: 'on',
    })
    const shadowEvents = []
    const shadow = buildPantryDepletionPlan(stew, pantry, {
      servingsCooked: 12,
      trackedStaples: ['salt'],
      servingScaleRolesFlag: 'shadow',
      onServingScaleAudit: (event) => shadowEvents.push(event),
    })
    const off = buildPantryDepletionPlan(stew, pantry, {
      servingsCooked: 12,
      trackedStaples: ['salt'],
    })

    expect(enabled.find((operation) => operation.pantryItemId === 1)).toMatchObject({ amount: 3, unit: 'lb' })
    expect(enabled.find((operation) => operation.pantryItemId === 2)).toMatchObject({ amount: 6, unit: 'cup' })
    expect(enabled.find((operation) => operation.pantryItemId === 3)).toMatchObject({ amount: 1, unit: 'tbsp' })
    expect(shadow.find((operation) => operation.pantryItemId === 3)).toMatchObject({ amount: 3, unit: 'tbsp' })
    expect(shadow).toEqual(off)
    expect(shadowEvents).toHaveLength(1)
    expect(shadowEvents[0].counts).toMatchObject({ structural_scaled: 2, potent: 1, fixed: 1 })
    expect(JSON.stringify(shadowEvents[0])).not.toContain('beef')
  })

  it('preserves legacy cost results when off or shadowing, and scales only structural cost when on', () => {
    const recipe = {
      servings: 4,
      recipe_yield: '4 servings',
      ingredients: ['1 lb ground beef', '1 tbsp salt', '1 tsp baking powder'],
    }
    const legacy = estimateRecipeCost(recipe)
    const explicitOff = estimateRecipeCost(recipe, { servingScaleRolesFlag: 'off', targetServings: 12 })
    const shadowEvents = []
    const shadow = estimateRecipeCost(recipe, {
      servingScaleRolesFlag: 'shadow',
      targetServings: 12,
      onServingScaleAudit: (event) => shadowEvents.push(event),
    })
    const enabled = estimateRecipeCost(recipe, { servingScaleRolesFlag: 'on', targetServings: 12 })

    expect(explicitOff).toEqual(legacy)
    expect(shadow).toEqual(legacy)
    expect(shadowEvents).toHaveLength(1)
    expect(shadowEvents[0].counts).toMatchObject({ structural_scaled: 1, potent: 2 })
    expect(enabled.estimatedTotalUsd).toBe(7.5)
    expect(enabled.estimatedCostPerServingUsd).toBe(0.63)
  })

  it('does not let shadow audit failures affect planner or cost results', () => {
    const failAudit = vi.fn(() => { throw new Error('audit unavailable') })
    expect(() => buildPantryDepletionPlan(stew, pantry, {
      servingsCooked: 12,
      servingScaleRolesFlag: 'shadow',
      onServingScaleAudit: failAudit,
    })).not.toThrow()
    expect(() => estimateRecipeCost(stew, {
      servingScaleRolesFlag: 'shadow',
      targetServings: 12,
      onServingScaleAudit: failAudit,
    })).not.toThrow()
    expect(failAudit).toHaveBeenCalledTimes(2)
  })
})
