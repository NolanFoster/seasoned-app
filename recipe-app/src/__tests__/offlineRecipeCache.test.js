import {
  cacheRecipe,
  cacheRecipes,
  collectPlannedRecipes,
  getCachedRecipes,
  offlineRecipeCacheKey,
  searchCachedRecipes,
} from '../utils/offlineRecipeCache.js';

describe('offlineRecipeCache', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('computes guest and per-user cache keys', () => {
    expect(offlineRecipeCacheKey()).toBe('seasoned_cached_recipes');
    expect(offlineRecipeCacheKey('')).toBe('seasoned_cached_recipes');
    expect(offlineRecipeCacheKey('user-a')).toBe('seasoned_cached_recipes::user-a');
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

  test('isolates cached recipes and offline search results per userId', () => {
    cacheRecipe({ id: 'a1', name: 'User A Peanut Pad Thai', ingredients: ['peanuts'] }, 'user-a');
    cacheRecipes([{ id: 'b1', name: 'User B Berry Oats', ingredients: ['oats'] }], 'user-b');

    expect(getCachedRecipes('user-a').map((r) => r.id)).toEqual(['a1']);
    expect(getCachedRecipes('user-b').map((r) => r.id)).toEqual(['b1']);
    expect(getCachedRecipes()).toEqual([]);

    expect(searchCachedRecipes('peanut', [], 'user-b')).toEqual([]);
    expect(searchCachedRecipes('peanut', [], 'user-a').map((r) => r.id)).toEqual(['a1']);
    expect(searchCachedRecipes('berry', [], 'user-b').map((r) => r.id)).toEqual(['b1']);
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
