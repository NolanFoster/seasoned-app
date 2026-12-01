import {
  cacheRecipe,
  cacheRecipes,
  collectPlannedRecipes,
  getCachedRecipes,
  searchCachedRecipes,
} from '../utils/offlineRecipeCache.js';

describe('offlineRecipeCache', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('caches and deduplicates recipes by id while keeping most recent first', () => {
    cacheRecipe({ id: 'r1', name: 'Miso Soup', ingredients: ['miso paste', 'tofu'] });
    cacheRecipes([
      { id: 'r2', name: 'Garlic Pasta', ingredients: ['spaghetti', 'garlic'] },
      { id: 'r1', name: 'Miso Soup Updated', ingredients: ['miso paste', 'tofu', 'scallion'] },
    ]);

    const cached = getCachedRecipes();
    expect(cached).toHaveLength(2);
    expect(cached[0].id).toBe('r2');
    expect(cached[1].name).toBe('Miso Soup Updated');
  });

  test('ignores invalid recipes and handles corrupt localStorage gracefully', () => {
    localStorage.setItem('seasoned_cached_recipes', '{bad-json');
    expect(getCachedRecipes()).toEqual([]);

    cacheRecipe(null);
    cacheRecipe({ id: 'no-name' });
    cacheRecipes([]);
    expect(getCachedRecipes()).toEqual([]);
  });

  test('searches cached and extra recipes across name, description, and ingredients', () => {
    cacheRecipe({
      id: 'r1',
      name: 'Weeknight Tacos',
      description: 'Crispy corn tortillas',
      ingredients: ['black beans', 'cilantro'],
    });
    const extra = [
      { id: 'r1', name: 'Weeknight Tacos', ingredients: ['black beans'] },
      { id: 'r2', name: 'Lemon Chicken', description: 'Bright skillet dinner', ingredients: [{ name: 'thyme' }] },
    ];

    expect(searchCachedRecipes('a', extra)).toEqual([]);
    expect(searchCachedRecipes('tacos', extra).map((r) => r.id)).toEqual(['r1']);
    expect(searchCachedRecipes('skillet', extra).map((r) => r.id)).toEqual(['r2']);
    expect(searchCachedRecipes('thyme', extra).map((r) => r.id)).toEqual(['r2']);
    expect(searchCachedRecipes('cilantro', extra).map((r) => r.id)).toEqual(['r1']);
  });

  test('collects scheduled and staged recipes from mealPlan and upNext', () => {
    const mealPlan = {
      '2026-04-01': {
        breakfast: [{ id: 'b1', name: 'Oats' }],
        dinner: [{ id: 'd1', name: 'Chili' }],
      },
    };
    const upNext = [{ id: 'u1', name: 'Soup' }];

    expect(collectPlannedRecipes(mealPlan, upNext).map((r) => r.id)).toEqual(['b1', 'd1', 'u1']);
  });
});
