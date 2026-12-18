import { beforeEach, describe, expect, test, vi } from 'vitest';
import { RecipeSaver } from '../src/index.js';

describe('recipe-save nutrition grounding rollout', () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        foods: [{
          fdcId: 123,
          description: 'Apple, raw',
          foodNutrients: [
            { nutrientId: 1008, value: 52 },
            { nutrientId: 1003, value: 0.26 }
          ]
        }]
      })
    });
  });

  test('uses FoodData Central grounding only when the rollout flag is enabled', async () => {
    const env = {
      FDC_API_KEY: 'test-key',
      FDC_DB_VERSION: 'FDC-test',
      NUTRITION_DB_GROUNDING_V1: 'true'
    };
    const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
    const recipe = {
      id: 'recipe-1',
      servings: '2 servings',
      ingredients: ['100 g apple', 'pepper to taste']
    };

    const result = await saver.calculateAndAddNutrition(recipe);

    expect(result.nutrition.calories).toBe('26');
    expect(result.nutritionProvenance).toMatchObject({
      source: 'USDA FoodData Central',
      db_version: 'FDC-test',
      coverage_pct: 50,
      estimated: true
    });
    expect(result.nutritionProvenance.uncertain_ingredients).toEqual([
      { index: 1, name: 'pepper to taste', reason: 'ambiguous_quantity' }
    ]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('replaces model-only nutrition with authoritative grounding when the flag is enabled', async () => {
    const env = {
      FDC_API_KEY: 'test-key',
      NUTRITION_DB_GROUNDING_V1: 'true'
    };
    const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
    const recipe = {
      id: 'recipe-model-nutrition',
      nutrition: { calories: '999' },
      ingredients: ['100 g apple']
    };

    const result = await saver.calculateAndAddNutrition(recipe);

    expect(result.nutrition.calories).toBe('52');
    expect(result.nutritionProvenance).toMatchObject({
      schemaVersion: 'NutritionGroundingV1',
      coverage_pct: 100,
      estimated: false
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('persists measure abstention and removes stale nutrition when measure mode is on', async () => {
    const env = {
      FDC_API_KEY: 'test-key',
      NUTRITION_DB_GROUNDING_V1: 'true',
      HOUSEHOLD_MEASURE_GRAMS_V1: 'on'
    };
    const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
    const recipe = {
      id: 'recipe-unlocked-measure',
      nutrition: { calories: '999' },
      ingredients: ['1 cup unknown herb']
    };

    const result = await saver.calculateAndAddNutrition(recipe);

    expect(result).not.toHaveProperty('nutrition');
    expect(result.nutritionProvenance).toMatchObject({
      coverage_pct: 0,
      uncertain_ingredients: [
        { index: 0, name: 'unknown herb', reason: 'measure_unlocked' }
      ]
    });
  });

  test('logs household measure shadow decisions without changing grounded nutrition', async () => {
    const env = {
      FDC_API_KEY: 'test-key',
      NUTRITION_DB_GROUNDING_V1: 'true',
      HOUSEHOLD_MEASURE_GRAMS_V1: 'shadow'
    };
    const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
    const recipe = {
      id: 'recipe-measure-shadow',
      ingredients: ['100 g apple']
    };

    const result = await saver.calculateAndAddNutrition(recipe, 'req-measure-shadow');

    expect(result.nutrition.calories).toBe('52');
    const shadowLog = console.log.mock.calls
      .map(([entry]) => JSON.parse(entry))
      .find((entry) => entry.message === 'Household measure shadow decision');
    expect(shadowLog).toMatchObject({
      requestId: 'req-measure-shadow',
      recipeId: 'recipe-measure-shadow',
      worker: 'recipe-save-worker',
      rawName: '100 g apple',
      canonicalId: '123',
      legacyGrams: 100,
      decision: 'mass'
    });
  });

  test('persists entities and links a grounding hit without a second lookup', async () => {
    const env = {
      FDC_API_KEY: 'test-key',
      FDC_DB_VERSION: 'FDC-test',
      NUTRITION_DB_GROUNDING_V1: 'true',
      INGREDIENT_ENTITY_V1: 'on'
    };
    const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
    const recipe = {
      id: 'recipe-entity-grounding',
      servings: '2 servings',
      ingredients: [{ name: 'Roma tomatoes', quantity: 2, unit: 'cups', form: 'fresh diced' }]
    };

    const result = await saver.calculateAndAddNutrition(recipe);

    expect(result.ingredientEntities).toHaveLength(1);
    expect(result.ingredientEntities[0]).toMatchObject({
      index: 0,
      attributes: { name: 'roma tomatoes', quantity: 2, unit: 'cups' },
      category: { id: 'vegetable', reviewed: true },
      parseStatus: 'parsed',
      groundingIndex: 0
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(new URL(global.fetch.mock.calls[0][0]).searchParams.get('query')).toBe('roma tomatoes');
  });

  test('keeps the legacy path as the default', async () => {
    const env = {
      FDC_API_KEY: 'test-key'
    };
    const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
    const recipe = {
      id: 'recipe-2',
      nutrition: { calories: 99 },
      ingredients: ['100 g apple']
    };

    const result = await saver.calculateAndAddNutrition(recipe);

    expect(result).toBe(recipe);
    expect(result.nutrition).toEqual({ calories: 99 });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

test('uses the opt-in injected AI sampler and namespaced KV cache for eligible misses', async () => {
  const sampleByField = {
    calories: 210,
    proteinContent: 10,
    carbohydrateContent: 20,
    fatContent: 10,
    saturatedFatContent: 2,
    sugarContent: 5,
    sodiumContent: 100,
    fiberContent: 3
  };
  const kv = {
    get: vi.fn(async () => null),
    put: vi.fn(async () => undefined)
  };
  const env = {
    FDC_API_KEY: 'test-key',
    NUTRITION_DB_GROUNDING_V1: 'true',
    COMPOSITION_GAP_FILL_V1: 'on',
    RECIPE_STORAGE: kv,
    AI: {
      run: vi.fn(async (_model, options) => {
        const { field } = JSON.parse(options.messages[1].content);
        return { response: JSON.stringify({ value: sampleByField[field] }) };
      })
    }
  };
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ foods: [] })
  });
  const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
  const recipe = {
    id: 'recipe-with-gap',
    servings: '1 serving',
    ingredients: [{ name: 'berbere', quantity: 100, unit: 'g', form: 'ground spice blend' }]
  };

  const result = await saver.calculateAndAddNutrition(recipe);

  expect(result.nutrition.calories).toBe('210');
  expect(result.nutritionProvenance).toMatchObject({
    coverage_pct: 0,
    display_coverage_pct: 100,
    estimated: true,
    filled_count: 1
  });
  expect(result.nutritionProvenance.grounded_ingredients).toEqual([]);
  expect(result.nutritionProvenance.filled_ingredients[0]).toMatchObject({
    name: 'berbere',
    source: 'llm_estimate',
    dispersion: { sampleCount: 5 }
  });
  expect(env.AI.run).toHaveBeenCalledTimes(40);
  expect(kv.put).toHaveBeenCalledWith(
    expect.stringMatching(/^composition-gap-fill:v1:/),
    expect.any(String),
    { expirationTtl: 90 * 24 * 60 * 60 }
  );
});

test('queues a composition gap fill abstention for human review', async () => {
  const sampleByField = {
    calories: 350,
    proteinContent: 40,
    carbohydrateContent: 40,
    fatContent: 30,
    saturatedFatContent: 10,
    sugarContent: 10,
    sodiumContent: 100,
    fiberContent: 5
  };
  const kv = {
    get: vi.fn(async () => null),
    put: vi.fn(async () => undefined)
  };
  const env = {
    FDC_API_KEY: 'test-key',
    NUTRITION_DB_GROUNDING_V1: 'true',
    COMPOSITION_GAP_FILL_V1: 'on',
    RECIPE_STORAGE: kv,
    AI: {
      run: vi.fn(async (_model, options) => {
        const { field } = JSON.parse(options.messages[1].content);
        return { response: JSON.stringify({ value: sampleByField[field] }) };
      })
    }
  };
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ foods: [] })
  });
  const saver = new RecipeSaver({ id: { toString: () => 'test-state' } }, env);
  const recipe = {
    id: 'recipe-review-queue',
    ingredients: [{ name: 'mystery blend', quantity: 100, unit: 'g' }]
  };

  const result = await saver.calculateAndAddNutrition(recipe);

  expect(result).not.toHaveProperty('nutrition');
  expect(env.AI.run).toHaveBeenCalledTimes(40);
  const reviewWrite = kv.put.mock.calls.find(([key]) =>
    key.startsWith('composition-gap-fill-review:v1:')
  );
  expect(reviewWrite).toBeDefined();
  expect(JSON.parse(reviewWrite[1])).toMatchObject({
    input: {
      name: 'mystery blend',
      form: 'as listed',
      missReason: 'unmatched'
    },
    reason: 'atwater_bounds',
    record: {
      candidateNutrientsPer100g: sampleByField
    }
  });
  expect(reviewWrite[2]).toEqual({ expirationTtl: 30 * 24 * 60 * 60 });
});
