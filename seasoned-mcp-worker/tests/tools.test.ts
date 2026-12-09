import { afterEach, describe, expect, it, vi } from 'vitest';
import { callTool, connect, fakeService, jsonResponse, makeEnv } from './helpers';

const milk = { id: 7, name: 'Whole Milk', quantity: 1, unit: 'l', location: 'fridge', expires_on: '2026-03-05', tags: [] };
const eggs = { id: 8, name: 'Eggs', quantity: 6, unit: null, location: 'fridge', expires_on: null, tags: [] };
const rice = { id: 9, name: 'Rice', quantity: 2, unit: 'kg', location: 'pantry', expires_on: '2027-01-01', tags: [] };
const salt = { id: 10, name: 'Salt', quantity: null, unit: null, location: 'pantry', expires_on: null, tags: [] };

afterEach(() => vi.useRealTimers());

function userService(routes: Parameters<typeof fakeService>[0] = {}, pantry = [milk, eggs, rice, salt]) {
  return fakeService({
    'GET /me/pantry-items': () => ({ success: true, data: pantry }),
    ...routes,
  });
}

describe('pantry tools', () => {
  it('lists with filters and forwards the caller\'s token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const user = userService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));

    const fridge = await callTool(client, 'pantry_list', { location: 'fridge' });
    expect(fridge.data.items.map((item: any) => item.id)).toEqual([7, 8]);
    expect(user.calls[0].authorization).toMatch(/^Bearer ey/);

    const expiring = await callTool(client, 'pantry_list', { expiring_within_days: 7 });
    expect(expiring.data).toMatchObject({ today: '2026-03-01', items: [{ id: 7 }] });

    const query = await callTool(client, 'pantry_list', { query: 'MILK' });
    expect(query.data.items).toHaveLength(1);
  });

  it('merges additions into matching rows and creates the rest', async () => {
    const user = userService({
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 99, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body } }),
      'PATCH /me/pantry-items/7': ({ body }) => ({ success: true, data: { ...milk, ...body } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'whole milk', quantity: 2, unit: 'liters', expires_on: '2026-03-03' },
        { name: 'Flour', quantity: 1, unit: 'kg' },
        { name: 'Eggs' },
      ],
    });
    expect(result.data.results.map((r: any) => r.action)).toEqual(['merged', 'created', 'unchanged']);
    const patch = user.calls.find((call) => call.method === 'PATCH');
    // Quantities add, and the sooner expiry wins.
    expect(patch?.body).toEqual({ quantity: 3, expires_on: '2026-03-03' });
    expect(user.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('creates duplicates only when asked to', async () => {
    const user = userService({ 'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 100, ...body } }) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    await callTool(client, 'pantry_add_items', { items: [{ name: 'Whole Milk', quantity: 1, unit: 'l' }], merge: false });
    expect(user.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['POST /me/pantry-items']);
  });

  it('updates an item and refuses an empty update', async () => {
    const user = userService({ 'PATCH /me/pantry-items/9': ({ body }) => ({ success: true, data: { ...rice, ...body } }) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    expect((await callTool(client, 'pantry_update_item', { id: 9 })).isError).toBe(true);
    const updated = await callTool(client, 'pantry_update_item', { id: 9, quantity: 1.5, expires_on: null });
    expect(updated.data.item.quantity).toBe(1.5);
    expect(user.calls.at(-1)?.body).toEqual({ quantity: 1.5, expires_on: null });
  });

  describe('pantry_record_usage', () => {
    function ledgerService(pantry = [milk, eggs, rice, salt], history: unknown[] = []) {
      return userService({
        'GET /me/pantry-ledger': () => ({ success: true, data: history }),
        'POST /me/pantry-ledger/propose': () => ({ success: true, data: { proposal: {}, items: pantry } }),
        'POST /me/pantry-ledger/confirm': () => jsonResponse({ success: true, data: { event: { id: 1 }, items: pantry } }, 201),
        'POST /me/pantry-ledger/waste': () => jsonResponse({ success: true, data: { event: { id: 2 }, items: pantry } }, 201),
      }, pantry);
    }

    it('previews, then applies exactly what was previewed', async () => {
      const user = ledgerService();
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const lines = [
        { pantry_item_id: 9, used_quantity: 0.5 },
        { pantry_item_id: 8, used_quantity: 6 },
        { pantry_item_id: 10, remove: true },
      ];
      const preview = await callTool(client, 'pantry_record_usage', { kind: 'cooked', recipe_id: 'r1', lines });
      expect(preview.isError).toBe(false);
      expect(preview.data.changes).toEqual([
        { pantry_item_id: 9, name: 'Rice', unit: 'kg', before: 2, after: 1.5 },
        { pantry_item_id: 8, name: 'Eggs', unit: null, before: 6, after: 'removed' },
        { pantry_item_id: 10, name: 'Salt', unit: null, before: null, after: 'removed' },
      ]);
      const proposed = user.calls.find((call) => call.path === '/me/pantry-ledger/propose')!.body;
      expect(proposed).toMatchObject({ type: 'debit_cook', source: 'workflow', recipeId: 'r1' });
      expect(proposed.lines[0]).toEqual({ pantryItemId: 9, nameNorm: 'rice', unit: 'kg', expectedQuantity: 2, qty: 0.5, action: 'update', remainingQuantity: 1.5 });
      expect(user.calls.some((call) => call.path === '/me/pantry-ledger/confirm')).toBe(false);

      const missingId = await callTool(client, 'pantry_record_usage', { kind: 'cooked', recipe_id: 'r1', lines, confirm: true });
      expect(missingId.isError).toBe(true);

      const applied = await callTool(client, 'pantry_record_usage', {
        kind: 'cooked', recipe_id: 'r1', lines, confirm: true, proposal_id: preview.data.proposal_id,
      });
      expect(applied.isError).toBe(false);
      const confirmed = user.calls.find((call) => call.path === '/me/pantry-ledger/confirm')!.body;
      // A retried confirm reuses the same session id, so the backend applies it once.
      expect(confirmed.cookSessionId).toBe(`mcp-${preview.data.proposal_id}`);
      expect(confirmed.lines).toEqual(proposed.lines);
    });

    it('refuses a confirm when the pantry moved since the preview, and offers a fresh preview', async () => {
      const before = ledgerService();
      const previewClient = await connect(makeEnv({ USER_MGMT: before.binding }));
      const lines = [{ pantry_item_id: 9, used_quantity: 0.5 }];
      const preview = await callTool(previewClient, 'pantry_record_usage', { kind: 'cooked', lines });

      const after = ledgerService([milk, eggs, { ...rice, quantity: 1 }, salt]);
      const client = await connect(makeEnv({ USER_MGMT: after.binding }));
      const stale = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines, confirm: true, proposal_id: preview.data.proposal_id });
      expect(stale.isError).toBe(true);
      expect(stale.summary).toContain('pantry changed');
      expect(stale.data.changes[0]).toMatchObject({ before: 1, after: 0.5 });
      expect(after.calls.some((call) => call.path === '/me/pantry-ledger/confirm')).toBe(false);
    });

    it('answers a retried confirm from the ledger instead of offering the change again', async () => {
      const lines = [{ pantry_item_id: 9, used_quantity: 0.5 }];
      const first = ledgerService();
      const preview = await callTool(await connect(makeEnv({ USER_MGMT: first.binding })), 'pantry_record_usage', { kind: 'cooked', lines });

      // The first confirm went through (rice is now 1.5) but its response was lost.
      const recorded = { id: 3, cook_session_id: `mcp-${preview.data.proposal_id}` };
      const after = ledgerService([milk, eggs, { ...rice, quantity: 1.5 }, salt], [{ id: 4, cook_session_id: 'other' }, recorded]);
      const client = await connect(makeEnv({ USER_MGMT: after.binding }));
      const retry = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines, confirm: true, proposal_id: preview.data.proposal_id });
      expect(retry.isError).toBe(false);
      expect(retry.data).toEqual({ already_applied: true, event: recorded });
      expect(after.calls.map((call) => call.path)).toEqual(['/me/pantry-ledger?limit=200']);
    });

    it('gives each preview its own id, so cooking the same dish again is not mistaken for a retry', async () => {
      const client = await connect(makeEnv({ USER_MGMT: ledgerService().binding }));
      const lines = [{ pantry_item_id: 9, used_quantity: 0.5 }];
      const a = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines });
      const b = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines });
      expect(a.data.proposal_id).toMatch(/^[0-9a-f]{40}$/);
      expect(b.data.proposal_id).not.toBe(a.data.proposal_id);
      expect(a.data.changes).toEqual(b.data.changes);
    });

    it('rejects a proposal_id whose hash does not match the lines', async () => {
      const client = await connect(makeEnv({ USER_MGMT: ledgerService().binding }));
      const preview = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines: [{ pantry_item_id: 9, used_quantity: 0.5 }] });
      const swapped = await callTool(client, 'pantry_record_usage', {
        kind: 'cooked', lines: [{ pantry_item_id: 9, used_quantity: 2 }], confirm: true, proposal_id: preview.data.proposal_id,
      });
      expect(swapped.isError).toBe(true);
      expect(swapped.data.proposal_id).not.toBe(preview.data.proposal_id);
    });

    it('records waste on the waste route', async () => {
      const user = ledgerService();
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const lines = [{ pantry_item_id: 7, remaining_quantity: 0.25 }];
      const preview = await callTool(client, 'pantry_record_usage', { kind: 'wasted', lines });
      await callTool(client, 'pantry_record_usage', { kind: 'wasted', lines, confirm: true, proposal_id: preview.data.proposal_id });
      const waste = user.calls.find((call) => call.path === '/me/pantry-ledger/waste')!.body;
      expect(waste).toMatchObject({ type: 'debit_waste', source: 'pantry' });
      expect(waste.lines[0]).toMatchObject({ action: 'update', remainingQuantity: 0.25, expectedQuantity: 1 });
    });

    it.each([
      [[{ pantry_item_id: 9, used_quantity: 1, remove: true }], 'exactly one'],
      [[{ pantry_item_id: 9 }], 'exactly one'],
      [[{ pantry_item_id: 9, used_quantity: 1 }, { pantry_item_id: 9, remove: true }], 'appears twice'],
      [[{ pantry_item_id: 404, remove: true }], 'does not exist'],
      [[{ pantry_item_id: 10, used_quantity: 1 }], 'no recorded quantity'],
      [[{ pantry_item_id: 9, remaining_quantity: 5 }], 'more than'],
    ])('explains invalid lines %#', async (lines, message) => {
      const client = await connect(makeEnv({ USER_MGMT: ledgerService().binding }));
      const result = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(message);
    });
  });

  it('reads pantry history with a bounded limit', async () => {
    const user = userService({ 'GET /me/pantry-ledger': () => ({ success: true, data: [{ id: 1 }] }) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const history = await callTool(client, 'pantry_history', { limit: 5 });
    expect(history.data.events).toHaveLength(1);
    expect(user.calls[0].path).toBe('/me/pantry-ledger?limit=5');
  });
});

describe('backend failures become actionable tool errors', () => {
  it.each([
    [401, 'sign in again'],
    [404, 'Not found'],
    [400, 'Fix the input'],
    [500, 'retrying once is reasonable'],
  ])('status %i', async (status, message) => {
    const user = fakeService({ 'GET /me/pantry-items': () => jsonResponse({ success: false, message: 'nope' }, status) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_list');
    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
  });

  it('a stale write returns the current document so the agent can retry from it', async () => {
    const user = fakeService({
      'PATCH /me/grocery-list': () => jsonResponse({ success: false, stale: true, message: 'The grocery list changed', data: { revision: 9, items: [] } }, 409),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_add_items', { items: [{ name: 'Eggs' }], expected_revision: 3 });
    expect(result.isError).toBe(true);
    expect(result.summary).toContain('read it again');
    expect(result.data.current.revision).toBe(9);
    expect(user.calls[0].body.expectedRevision).toBe(3);
  });
});

const groceryList = {
  revision: 4,
  lastGeneratedAt: null,
  updatedAt: null,
  items: [
    { id: 'g1', name: 'Whole milk', quantity: '2', unit: 'l', category: 'Dairy', completed: false, inventoryStatus: 'buy', source: 'ai-generated' },
    { id: 'g2', name: 'Basil', quantity: '1 bunch', unit: '', category: 'Produce', completed: true },
    { id: 'g3', name: 'Flour', quantity: '', unit: '', category: 'Pantry Staples', completed: false },
  ],
};

function groceryService(extra: Parameters<typeof fakeService>[0] = {}) {
  return userService({
    'GET /me/grocery-list': () => ({ success: true, data: groceryList }),
    'PATCH /me/grocery-list': ({ body }) => ({
      success: true,
      data: { ...groceryList, revision: 5 },
      results: body.ops.map((op: any, index: number) => ({
        op: op.op,
        index,
        ids: op.ids ?? (op.id ? [op.id] : [`new-${index}`]),
        merged: op.item?.name === 'Whole milk',
        notFound: (op.ids ?? (op.id ? [op.id] : [])).filter((id: string) => !id.startsWith('g')),
        removed: op.op.startsWith('remove') ? 1 : undefined,
      })),
    }),
    ...extra,
  });
}

describe('grocery tools', () => {
  it('reads the list in agent terms', async () => {
    const client = await connect(makeEnv({ USER_MGMT: groceryService().binding }));
    const all = await callTool(client, 'grocery_list_get');
    expect(all.summary).toBe('3 item(s) on the list, 2 still to buy.');
    expect(all.data.items[0]).toEqual({
      id: 'g1', name: 'Whole milk', quantity: '2', unit: 'l', category: 'Dairy', checked: false, notes: '', pantry_status: 'buy', source: 'ai-generated',
    });
    const open = await callTool(client, 'grocery_list_get', { include_checked: false });
    expect(open.data.items.map((item: any) => item.id)).toEqual(['g1', 'g3']);
  });

  it('adds through PATCH ops marked as agent edits', async () => {
    const user = groceryService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_add_items', { items: [{ name: 'Whole milk', quantity: '1' }, { name: 'Lemons' }], merge_duplicates: true });
    expect(result.summary).toBe('Added 1 item(s); merged 1 into items already on the list.');
    expect(user.calls[0].body).toEqual({
      source: 'agent',
      ops: [
        { op: 'add', item: { name: 'Whole milk', quantity: '1' }, mergeDuplicates: true },
        { op: 'add', item: { name: 'Lemons' }, mergeDuplicates: true },
      ],
    });
  });

  it('edits, checks off and removes, reporting ids it could not find', async () => {
    const user = groceryService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));

    expect((await callTool(client, 'grocery_update_item', { id: 'g3' })).isError).toBe(true);
    const updated = await callTool(client, 'grocery_update_item', { id: 'g3', quantity: '1 kg' });
    expect(updated.data.item.id).toBe('g3');
    expect((await callTool(client, 'grocery_update_item', { id: 'zz', quantity: '1' })).text).toContain('No grocery item has id zz');

    const checked = await callTool(client, 'grocery_set_checked', { ids: ['g1', 'zz'], checked: true });
    expect(checked.data.not_found).toEqual(['zz']);

    expect((await callTool(client, 'grocery_remove_items', {})).isError).toBe(true);
    expect((await callTool(client, 'grocery_remove_items', { ids: ['g1'], checked_only: true })).isError).toBe(true);
    await callTool(client, 'grocery_remove_items', { checked_only: true });
    expect(user.calls.at(-1)?.body.ops).toEqual([{ op: 'remove_completed' }]);
    await callTool(client, 'grocery_remove_items', { ids: ['g2'] });
    expect(user.calls.at(-1)?.body.ops).toEqual([{ op: 'remove', ids: ['g2'] }]);
  });

  it('marks items purchased and restocks the pantry, merging into what is there', async () => {
    const user = groceryService({
      'PATCH /me/pantry-items/7': ({ body }) => ({ success: true, data: { ...milk, ...body } }),
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 50, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_mark_purchased', {
      items: [{ id: 'g1', expires_on: '2026-03-10' }, { id: 'g3', quantity: 1, unit: 'kg' }],
    });
    expect(result.isError).toBe(false);
    expect(user.calls.find((call) => call.method === 'PATCH' && call.path === '/me/grocery-list')?.body.ops)
      .toEqual([{ op: 'set_completed', ids: ['g1', 'g3'], completed: true }]);
    // "2" l of milk merges into the 1 l already in the fridge.
    expect(user.calls.find((call) => call.path === '/me/pantry-items/7')?.body).toEqual({ quantity: 3 });
    expect(user.calls.find((call) => call.method === 'POST')?.body).toEqual({ name: 'Flour', quantity: 1, unit: 'kg' });
    expect(result.data.pantry.map((entry: any) => entry.action)).toEqual(['merged', 'created']);
  });

  it('says exactly what is left when the restock fails partway, so the agent does not repeat it', async () => {
    const user = groceryService({
      'PATCH /me/pantry-items/7': () => jsonResponse({ success: false, message: 'boom' }, 500),
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 51, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_mark_purchased', { items: [{ id: 'g1' }, { id: 'g3' }] });
    expect(result.isError).toBe(true);
    expect(result.summary).toContain('Checked off 2 item(s), but 1 could not be added to the pantry: Whole milk');
    expect(result.summary).toContain('Do not call grocery_mark_purchased again');
    expect(result.data.pantry.map((entry: any) => entry.action)).toEqual(['failed', 'created']);
  });

  it('reports every item as not restocked when the pantry cannot be read', async () => {
    const user = groceryService({ 'GET /me/pantry-items': () => jsonResponse({ success: false }, 503) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_mark_purchased', { items: [{ id: 'g1' }, { id: 'g3' }] });
    expect(result.isError).toBe(true);
    expect(result.data.pantry.map((entry: any) => [entry.action, entry.name])).toEqual([['failed', 'Whole milk'], ['failed', 'Flour']]);
  });

  it('refuses to mark items that are not on the list, and can skip the restock', async () => {
    const user = groceryService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    expect((await callTool(client, 'grocery_mark_purchased', { items: [{ id: 'nope' }] })).text).toContain('Not on the grocery list');
    const skip = await callTool(client, 'grocery_mark_purchased', { items: [{ id: 'g2' }], restock_pantry: false });
    expect(skip.summary).toBe('Checked off 1 item(s).');
    expect(user.calls.some((call) => call.path.startsWith('/me/pantry-items'))).toBe(false);
  });
});

describe('meal plan tools', () => {
  const plan = {
    revision: 2,
    updatedAt: null,
    upNext: [{ id: 'r9', name: 'Ramen' }],
    mealPlan: {
      '2026-03-02': { breakfast: [], lunch: [], dinner: [{ id: 'e1', recipeId: 'r1', name: 'Dal', addedBy: 'agent' }], snack: [] },
      '2026-03-20': { breakfast: [{ id: 'e2', name: 'Oats' }], lunch: [], dinner: [], snack: [] },
    },
  };

  function planService() {
    return fakeService({
      'GET /me/meal-plan': () => ({ success: true, data: plan }),
      'PATCH /me/meal-plan': ({ body }) => ({
        success: true,
        data: { ...plan, revision: 3 },
        results: body.ops.map((op: any, index: number) => ({
          op: op.op, index, ids: [`entry-${index}`], removed: op.op === 'remove' ? op.entryIds.length : undefined,
          notFound: op.entryId === 'missing' ? ['missing'] : [],
        })),
      }),
    });
  }

  it('reads a date range, defaulting to the coming week', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T08:00:00Z'));
    const client = await connect(makeEnv({ USER_MGMT: planService().binding }));
    const week = await callTool(client, 'meal_plan_get');
    expect(week.summary).toBe('1 meal(s) planned from 2026-03-01 to 2026-03-07.');
    expect(week.data.days).toHaveLength(7);
    expect(week.data.days[1].dinner).toEqual([{ entry_id: 'e1', recipe_id: 'r1', name: 'Dal', added_by: 'agent' }]);
    expect(week.data.up_next).toEqual([{ recipe_id: 'r9', name: 'Ramen' }]);

    const later = await callTool(client, 'meal_plan_get', { from: '2026-03-20', to: '2026-03-20' });
    expect(later.data.days[0].breakfast[0]).toMatchObject({ entry_id: 'e2', recipe_id: null });

    expect((await callTool(client, 'meal_plan_get', { from: '2026-03-01', to: '2026-05-01' })).isError).toBe(true);
    expect((await callTool(client, 'meal_plan_get', { from: '2026-03-05', to: '2026-03-01' })).isError).toBe(true);
  });

  it('adds meals with a full recipe snapshot so grocery lists include them', async () => {
    const user = planService();
    const recipes = fakeService({
      'GET /api/recipes/r1': () => ({
        id: 'r1', title: 'Dal', imageUrl: 'https://img/dal.jpg', prepTime: 'PT10M', servings: 4,
        ingredients: ['1 cup lentils', { text: '1 onion' }, ''], instructions: [{ text: 'Simmer.' }], url: 'https://example.com/dal',
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_SAVE: recipes.binding }));
    const result = await callTool(client, 'meal_plan_add', {
      entries: [{ date: '2026-03-03', meal_type: 'dinner', recipe_id: 'r1' }, { date: '2026-03-04', meal_type: 'lunch', recipe_id: 'r1' }],
      expected_revision: 2,
    });
    expect(result.data.added).toEqual([
      { entry_id: 'entry-0', date: '2026-03-03', meal_type: 'dinner', name: 'Dal' },
      { entry_id: 'entry-1', date: '2026-03-04', meal_type: 'lunch', name: 'Dal' },
    ]);
    expect(recipes.calls).toHaveLength(1); // one fetch per distinct recipe
    const body = user.calls[0].body;
    expect(body.expectedRevision).toBe(2);
    expect(body.ops[0]).toEqual({
      op: 'add', date: '2026-03-03', mealType: 'dinner',
      recipe: {
        id: 'r1', name: 'Dal', description: '', image: 'https://img/dal.jpg', prep_time: 'PT10M', cook_time: null, recipe_yield: 4,
        ingredients: ['1 cup lentils', '1 onion'], instructions: ['Simmer.'], source_url: 'https://example.com/dal',
      },
    });
  });

  it('moves and removes entries, explaining unknown ids', async () => {
    const user = planService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    expect((await callTool(client, 'meal_plan_move', { entry_id: 'e1', to_date: '2026-03-05', to_meal_type: 'lunch' })).isError).toBe(false);
    expect(user.calls[0].body.ops).toEqual([{ op: 'move', entryId: 'e1', toDate: '2026-03-05', toMealType: 'lunch' }]);
    expect((await callTool(client, 'meal_plan_move', { entry_id: 'missing', to_date: '2026-03-05', to_meal_type: 'lunch' })).text)
      .toContain('No planned meal');
    const removed = await callTool(client, 'meal_plan_remove', { entry_ids: ['e1', 'e2'] });
    expect(removed.summary).toBe('Removed 2 meal(s).');
  });
});

describe('recipe tools', () => {
  it('searches the catalog and reads a recipe', async () => {
    const search = fakeService({
      'GET /api/search': () => ({ results: [{ id: 'r1', properties: { title: 'Red lentil dal', description: 'x'.repeat(500) } }, { id: 'r2', properties: {} }] }),
    });
    const recipes = fakeService({ 'GET /api/recipes/r1': () => ({ data: { name: 'Red lentil dal', ingredients: ['lentils'], instructions: [] } }) });
    const client = await connect(makeEnv({ SEARCH_DB: search.binding, RECIPE_SAVE: recipes.binding }));

    const found = await callTool(client, 'recipes_search', { query: 'dal', limit: 5 });
    expect(found.data.recipes[0]).toMatchObject({ id: 'r1', name: 'Red lentil dal' });
    expect(found.data.recipes[0].description).toHaveLength(300);
    expect(found.data.recipes[1].name).toBe('Untitled');
    expect(search.calls[0].path).toBe('/api/search?q=dal&type=recipe&limit=5');
    expect(search.calls[0].authorization).toBeNull(); // the user's token never goes to public services

    const recipe = await callTool(client, 'recipe_get', { id: 'r1' });
    expect(recipe.summary).toBe('Red lentil dal: 1 ingredient(s), 0 step(s).');
  });

  it('lists and adds private notes', async () => {
    const user = fakeService({
      'GET /me/recipe-notes': () => ({ success: true, data: [{ id: 1, body: 'less salt' }] }),
      'POST /me/recipe-notes': ({ body }) => jsonResponse({ success: true, data: { id: 2, ...body } }, 201),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    expect((await callTool(client, 'recipe_notes_list', { recipe_id: 'r 1' })).data.notes).toHaveLength(1);
    expect(user.calls[0].path).toBe('/me/recipe-notes?recipeId=r%201');
    const added = await callTool(client, 'recipe_note_add', { recipe_id: 'r1', body: 'Use coconut milk' });
    expect(added.data.note).toMatchObject({ id: 2, recipe_id: 'r1', body: 'Use coconut milk' });
  });
});
