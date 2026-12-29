import { afterEach, describe, expect, it, vi } from 'vitest';
import { pantryNamesMatch } from '../src/text';
import { callTool, connect, fakeService, makeEnv } from './helpers';

/**
 * Real-world misses from day-to-day use: "Duke's Mayonnaise" did not flag the stocked
 * "mayonnaise", and "Dry sherry or dry white wine" stayed `buy` with "White wine" in the fridge.
 */
const mayo = { id: 20, name: 'Mayonnaise', quantity: 1, unit: 'jar', location: 'pantry', expires_on: null, tags: [] };
const whiteWine = { id: 21, name: 'White wine', quantity: 1, unit: 'bottle', location: 'fridge', expires_on: '2026-04-01', tags: [] };
const rice = { id: 22, name: 'Rice', quantity: 2, unit: 'kg', location: 'pantry', expires_on: null, tags: [] };
const expiredWine = { id: 23, name: 'White wine', quantity: 1, unit: 'bottle', location: 'fridge', expires_on: '2026-02-01', tags: [] };

afterEach(() => vi.useRealTimers());

function frozenNow() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
}

describe('pantryNamesMatch', () => {
  it.each([
    ["Duke's Mayonnaise", 'mayonnaise'],
    ['mayonnaise', "Hellmann\u2019s Real Mayonnaise"],
    ["Duke's Mayonnaise", "Hellmann's Mayonnaise"],
    ['Kraft Mayo', 'mayonnaise'],
    ['Dry sherry or dry white wine', 'White wine'],
    ['1/2 cup dry sherry or dry white wine', 'White wine'],
    ['dry sherry, or dry white wine', 'dry sherry'],
    ['Cooking sherry', 'dry sherry'],
    ['organic fresh basil, chopped', 'basil'],
    ['Trader Joe\u2019s Organic Extra Virgin Olive Oil', 'olive oil'],
    ['butter or margarine', 'Margarine'],
    ['2 large eggs', 'eggs'],
  ])('matches %s with %s', (grocery, pantry) => {
    expect(pantryNamesMatch(grocery, pantry)).toBe(true);
    expect(pantryNamesMatch(pantry, grocery)).toBe(true);
  });

  it.each([
    ['red wine', 'white wine'],
    ['Dry sherry or dry white wine', 'red wine'],
    ['olive oil', 'coconut oil'],
    ["Duke's Mayonnaise", 'mustard'],
    ['salted butter or margarine', 'cheddar'],
    ['unsalted butter', 'salted butter'],
  ])('does not match %s with %s', (grocery, pantry) => {
    expect(pantryNamesMatch(grocery, pantry)).toBe(false);
  });
});

describe('pantry tools: duplicate warnings and search', () => {
  function pantryService(pantry: unknown[]) {
    return fakeService({
      'GET /me/pantry-items': () => ({ success: true, data: pantry }),
      'PATCH /me/pantry-items/22': ({ body }) => ({ success: true, data: { ...rice, ...body } }),
      'POST /me/pantry-items': ({ body }) => ({
        success: true,
        data: { id: 99, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body },
      }),
    });
  }

  it("flags Duke's Mayonnaise as a possible duplicate of stocked mayonnaise, but still adds it", async () => {
    frozenNow();
    const user = pantryService([mayo, rice]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', { items: [{ name: "Duke's Mayonnaise", quantity: 1, unit: 'jar' }] });

    expect(result.isError).toBe(false);
    expect(result.data.results).toHaveLength(1);
    expect(result.data.results[0]).toMatchObject({
      action: 'created',
      item: { name: "Duke's Mayonnaise" },
      possible_duplicates: [{ id: 20, name: 'Mayonnaise', quantity: 1, unit: 'jar', location: 'pantry', match: 'same' }],
    });
    expect(result.summary).toContain("Possible duplicates: Duke's Mayonnaise (already have Mayonnaise)");
    expect(user.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('ignores unrelated stock and does not flag exact merges', async () => {
    frozenNow();
    const user = pantryService([mayo, rice]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', {
      items: [{ name: 'Hellmann\u2019s Real Mayonnaise' }, { name: 'Dijon mustard' }, { name: 'Rice', quantity: 1, unit: 'kg' }],
    });
    expect(result.data.results[0].possible_duplicates).toMatchObject([{ id: 20, match: 'same' }]);
    expect(result.data.results[1].possible_duplicates).toBeUndefined();
    expect(result.data.results[2].action).toBe('merged');
    expect(result.data.results[2].possible_duplicates).toBeUndefined();
  });

  it('flags a duplicate added earlier in the same call', async () => {
    frozenNow();
    const user = pantryService([]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', { items: [{ name: 'Mayonnaise' }, { name: "Duke's Mayonnaise" }] });
    expect(result.data.results[0].possible_duplicates).toBeUndefined();
    expect(result.data.results[1].possible_duplicates).toMatchObject([{ id: 99, match: 'same' }]);
  });

  it('does not read the pantry or warn when merge is off (separate rows were asked for)', async () => {
    frozenNow();
    const user = pantryService([mayo]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', { items: [{ name: "Duke's Mayonnaise" }], merge: false });
    expect(result.data.results[0].action).toBe('created');
    expect(result.data.results[0].possible_duplicates).toBeUndefined();
    expect(user.calls.map((call) => call.method)).toEqual(['POST']);
  });

  it('finds branded and alternative-named items from a plain pantry_list query', async () => {
    frozenNow();
    const user = pantryService([{ ...mayo, id: 30, name: "Duke's Mayonnaise" }, whiteWine, rice]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const byName = await callTool(client, 'pantry_list', { query: 'mayonnaise' });
    expect(byName.data.items.map((item: any) => item.id)).toEqual([30]);
    const byAlternatives = await callTool(client, 'pantry_list', { query: 'dry sherry or dry white wine' });
    expect(byAlternatives.data.items.map((item: any) => item.id)).toEqual([21]);
  });
});

describe('grocery tools: pantry_status coverage', () => {
  const list = (items: unknown[]) => ({ revision: 3, lastGeneratedAt: null, updatedAt: null, items });
  const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id, name, quantity: '1', unit: '', category: 'Pantry Staples', completed: false, ...extra,
  });

  function groceryService(items: unknown[], pantry: unknown[]) {
    return fakeService({
      'GET /me/grocery-list': () => ({ success: true, data: list(items) }),
      'GET /me/pantry-items': () => ({ success: true, data: pantry }),
    });
  }

  it("marks 'Dry sherry or dry white wine' owned when White wine is stocked, and Duke's Mayonnaise when mayonnaise is", async () => {
    frozenNow();
    const user = groceryService([
      row('g1', 'Dry sherry or dry white wine', { quantity: '1/2', unit: 'cup' }),
      row('g2', "Duke's Mayonnaise"),
      row('g3', 'Truffle oil'),
    ], [mayo, whiteWine, rice]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_list_get');
    expect(result.data.items[0]).toMatchObject({ id: 'g1', pantry_status: 'owned', pantry_item_ids: [21] });
    expect(result.data.items[1]).toMatchObject({ id: 'g2', pantry_status: 'owned', pantry_item_ids: [20] });
    expect(result.data.items[2]).toMatchObject({ id: 'g3', pantry_status: 'buy' });
  });

  it('refreshes a stale stored buy once the pantry covers it, but trusts a quantity-based buy', async () => {
    frozenNow();
    const user = groceryService([
      // Generated before the wine was stocked: it never matched anything.
      row('g1', 'Dry sherry or dry white wine', { quantity: '1/2', unit: 'cup', inventoryStatus: 'buy', pantryItemIds: [] }),
      row('g2', "Duke's Mayonnaise", { inventoryStatus: 'buy', pantryItemIds: [] }),
      // Matched but short on quantity when generated: stays buy.
      row('g3', 'Dry white wine', { inventoryStatus: 'buy', pantryItemIds: [21], missingQuantity: '1 cup' }),
      // Explicit non-buy statuses are never overridden.
      row('g4', 'Rice', { inventoryStatus: 'optional_staple' }),
      // No match metadata at all (legacy item): the stored verdict is kept.
      row('g5', 'White wine', { inventoryStatus: 'buy' }),
    ], [mayo, whiteWine, rice]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_list_get');
    expect(result.data.items.map((item: any) => [item.id, item.pantry_status])).toEqual([
      ['g1', 'owned'], ['g2', 'owned'], ['g3', 'buy'], ['g4', 'optional_staple'], ['g5', 'buy'],
    ]);
    expect(result.data.items[0].pantry_item_ids).toEqual([21]);
  });

  it('only refreshes a stale stored buy to owned when the stock covers the requested quantity and unit', async () => {
    frozenNow();
    const user = groceryService([
      // 5 kg requested, 0.1 kg on hand: still short, so it stays buy.
      row('g1', 'Rice', { quantity: '5', unit: 'kg', inventoryStatus: 'buy', pantryItemIds: [] }),
      // Quantity written inline in the quantity field.
      row('g2', 'Rice', { quantity: '5 kg', unit: '', inventoryStatus: 'buy', pantryItemIds: [] }),
      // 2 lb requested against 2 kg stocked (converted): covered when the stock is large enough.
      row('g3', 'Rice', { quantity: '2', unit: 'lb', inventoryStatus: 'buy', pantryItemIds: [] }),
    ], [{ ...rice, quantity: 0.1 }]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const short = await callTool(client, 'grocery_list_get');
    expect(short.data.items.map((item: any) => [item.id, item.pantry_status])).toEqual([
      ['g1', 'buy'], ['g2', 'buy'], ['g3', 'buy'],
    ]);
    expect(short.data.items[0].pantry_item_ids).toBeUndefined();

    const stocked = groceryService([
      row('g1', 'Rice', { quantity: '5', unit: 'kg', inventoryStatus: 'buy', pantryItemIds: [] }),
      row('g3', 'Rice', { quantity: '2', unit: 'lb', inventoryStatus: 'buy', pantryItemIds: [] }),
      // Incompatible unit (cups of a mass-stocked item) cannot be verified: stays buy.
      row('g4', 'Rice', { quantity: '2', unit: 'cups', inventoryStatus: 'buy', pantryItemIds: [] }),
    ], [rice]);
    const client2 = await connect(makeEnv({ USER_MGMT: stocked.binding }));
    const covered = await callTool(client2, 'grocery_list_get');
    expect(covered.data.items.map((item: any) => [item.id, item.pantry_status])).toEqual([
      ['g1', 'buy'], ['g3', 'owned'], ['g4', 'buy'],
    ]);
    expect(covered.data.items[1].pantry_item_ids).toEqual([22]);
  });

  it('does not let a fractional leftover container cover a stored buy, but a whole one does', async () => {
    frozenNow();
    const items = [row('g1', 'Dry white wine', { quantity: '1', unit: 'cup', inventoryStatus: 'buy', pantryItemIds: [] })];
    const nearlyEmpty = groceryService(items, [{ ...whiteWine, quantity: 0.01 }]);
    const emptyClient = await connect(makeEnv({ USER_MGMT: nearlyEmpty.binding }));
    expect((await callTool(emptyClient, 'grocery_list_get')).data.items[0].pantry_status).toBe('buy');

    const whole = groceryService(items, [whiteWine]);
    const wholeClient = await connect(makeEnv({ USER_MGMT: whole.binding }));
    expect((await callTool(wholeClient, 'grocery_list_get')).data.items[0]).toMatchObject({ pantry_status: 'owned', pantry_item_ids: [21] });
  });

  it('never counts expired stock as coverage', async () => {
    frozenNow();
    const user = groceryService([row('g1', 'Dry sherry or dry white wine', { inventoryStatus: 'buy', pantryItemIds: [] })], [expiredWine]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_list_get');
    expect(result.data.items[0].pantry_status).toBe('buy');
  });

  it('builds from the meal plan with alternatives and brands covered by the pantry', async () => {
    frozenNow();
    const user = fakeService({
      'GET /me/grocery-list': () => ({ success: true, data: list([]) }),
      'GET /me/pantry-items': () => ({ success: true, data: [mayo, whiteWine] }),
      'GET /me/meal-plan': () => ({
        success: true,
        data: {
          revision: 1,
          upNext: [],
          mealPlan: {
            '2026-03-02': {
              dinner: [{
                id: 'e1',
                name: 'Pan Sauce Chicken',
                ingredients: ['1/2 cup dry sherry or dry white wine', "2 tbsp Duke's Mayonnaise", '1 lb chicken thighs'],
              }],
            },
          },
        },
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const preview = await callTool(client, 'grocery_build_from_plan', { from: '2026-03-01', to: '2026-03-07', skip_owned: true });
    expect(preview.isError).toBe(false);
    expect(preview.data.items.map((item: any) => [item.name, item.pantry_status])).toEqual([['chicken thighs', 'buy']]);

    const full = await callTool(client, 'grocery_build_from_plan', { from: '2026-03-01', to: '2026-03-07' });
    expect(full.data.items.map((item: any) => [item.name, item.pantry_status])).toEqual([
      ['dry sherry or dry white wine', 'owned'], ["Duke's Mayonnaise", 'owned'], ['chicken thighs', 'buy'],
    ]);
  });
});

describe('recipe tools: pantry coverage', () => {
  it('counts alternative and branded ingredients as owned in recipes_cookable', async () => {
    frozenNow();
    const user = fakeService({ 'GET /me/pantry-items': () => ({ success: true, data: [mayo, whiteWine, rice] }) });
    const search = fakeService({
      'GET /api/nodes': () => ({
        nodes: [{
          id: 'r-sauce',
          properties: {
            title: 'Pan Sauce',
            ingredients: ['1/2 cup dry sherry or dry white wine', "2 tbsp Duke's Mayonnaise", '1 cup rice', '1 sprig truffle'],
          },
        }],
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, SEARCH_DB: search.binding }));
    const cookable = await callTool(client, 'recipes_cookable', { max_missing: 1 });
    expect(cookable.data.recipes[0]).toMatchObject({ id: 'r-sauce', owned_count: 3, missing_count: 1, missing_ingredients: ['truffle'] });
  });

  it('plans pantry usage against the stocked alternative', async () => {
    frozenNow();
    const user = fakeService({ 'GET /me/pantry-items': () => ({ success: true, data: [mayo, whiteWine] }) });
    const recipes = fakeService({
      'GET /api/recipes/r-sauce': () => ({
        data: { title: 'Pan Sauce', servings: '2 servings', ingredients: ['1 bottle dry sherry or dry white wine', "1 jar Duke's Mayonnaise", '1 truffle'] },
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_SAVE: recipes.binding }));
    const plan = await callTool(client, 'pantry_plan_for_recipe', { recipe_id: 'r-sauce' });
    expect(plan.isError).toBe(false);
    expect(plan.data.unmatched_ingredients).toEqual(['1 truffle']);
    expect(plan.data.ready_for_pantry_record_usage.lines.map((line: any) => line.pantry_item_id).sort()).toEqual([20, 21]);
  });
});
