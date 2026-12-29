import { SignJWT } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { applyGroceryOps, applyMealPlanOps, parseGroceryOps, parseMealPlanOps } from '../../src/services/document-ops';
import { MealPlanService } from '../../src/services/meal-plan';
import { SqliteD1 } from '../helpers/sqlite-d1';

const SECRET = 'test-secret-that-is-long-enough-for-hs256';
let counter = 0;
const ctx = () => ({ now: 1_700_000_000_000, newId: () => `id-${++counter}`, source: 'agent' as const });

beforeEach(() => {
  counter = 0;
  let uuid = 0;
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => `uuid-${++uuid}` as `${string}-${string}-${string}-${string}-${string}`);
});

describe('grocery ops', () => {
  it('validates every op and reports each error with its index', () => {
    expect(parseGroceryOps([]).errors).toEqual(['ops must be a non-empty array']);
    const { errors } = parseGroceryOps([
      { op: 'add', item: { name: '   ' } },
      { op: 'update', id: 'a', fields: {} },
      { op: 'set_completed', ids: ['a'] },
      { op: 'explode' },
    ]);
    expect(errors).toEqual([
      'ops[0].item name must be a string of at most 200 characters and not empty',
      'ops[1].fields provide at least one field',
      'ops[2].completed must be a boolean',
      'ops[3].op must be one of add, update, set_completed, remove, remove_completed',
    ]);
  });

  it('adds items in the same shape as the app form and merges duplicates', () => {
    const { ops } = parseGroceryOps([
      { op: 'add', item: { name: 'Eggs', quantity: 6 } },
      { op: 'add', item: { name: '  eggs ', quantity: '6' } },
      { op: 'add', item: { name: 'Flour', quantity: '2 cups' } },
      { op: 'add', item: { name: 'flour', quantity: '1 cup' } },
      { op: 'add', item: { name: 'Flour', quantity: '1 cup' }, mergeDuplicates: false },
    ]);
    const { items, results } = applyGroceryOps([], ops!, ctx());
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      id: 'id-1', name: 'Eggs', quantity: '12', unit: '', category: 'Other', completed: false,
      notes: '', createdAt: 1_700_000_000_000, isCustom: true, source: 'agent',
    });
    expect(items[1].quantity).toBe('2 cups + 1 cup');
    expect(results.map((r) => r.merged)).toEqual([false, true, false, true, false]);
  });

  it('does not merge into an item already checked off', () => {
    const { ops } = parseGroceryOps([{ op: 'add', item: { name: 'Milk' } }]);
    const { items } = applyGroceryOps([{ id: 'm', name: 'Milk', completed: true }], ops!, ctx());
    expect(items).toHaveLength(2);
  });

  it('keeps fields it does not own and reports unknown ids instead of failing', () => {
    const existing = [
      { id: 'a', name: 'Rice', completed: false, inventoryStatus: 'buy', pantryItemIds: [3] },
      { id: 'b', name: 'Salt', completed: true },
    ];
    const { ops } = parseGroceryOps([
      { op: 'update', id: 'a', fields: { quantity: '2 lb' } },
      { op: 'set_completed', ids: ['a', 'zzz'], completed: true },
      { op: 'remove', ids: ['b', 'gone'] },
    ]);
    const { items, results } = applyGroceryOps(existing, ops!, ctx());
    expect(items).toEqual([{ id: 'a', name: 'Rice', completed: true, inventoryStatus: 'buy', pantryItemIds: [3], quantity: '2 lb' }]);
    expect(results[1].notFound).toEqual(['zzz']);
    expect(results[2]).toMatchObject({ removed: 1, notFound: ['gone'] });
  });
});

describe('meal plan ops', () => {
  const recipe = { id: 'r1', name: 'Dal', ingredients: ['1 cup lentils'] };

  it('validates dates, meal types and recipes', () => {
    const { errors } = parseMealPlanOps([
      { op: 'add', date: '2026-02-30', mealType: 'dinner', recipe },
      { op: 'add', date: '2026-02-03', mealType: 'brunch', recipe },
      { op: 'add', date: '2026-02-03', mealType: 'dinner', recipe: { id: 'r1' } },
      { op: 'add', date: '2026-02-03', mealType: 'dinner', recipe: { ...recipe, ingredients: [1] } },
    ]);
    expect(errors).toHaveLength(4);
  });

  it('adds, moves and removes entries while keeping the link to the recipe', () => {
    const add = applyMealPlanOps({}, parseMealPlanOps([{ op: 'add', date: '2026-02-03', mealType: 'dinner', recipe }]).ops!, ctx());
    expect(add.mealPlan['2026-02-03']).toEqual({
      breakfast: [], lunch: [], snack: [],
      dinner: [{ ...recipe, id: 'id-1', recipeId: 'r1', addedBy: 'agent', addedAt: 1_700_000_000_000 }],
    });

    const moved = applyMealPlanOps(add.mealPlan, parseMealPlanOps([
      { op: 'move', entryId: 'id-1', toDate: '2026-02-04', toMealType: 'lunch' },
    ]).ops!, ctx());
    expect(moved.mealPlan['2026-02-03'].dinner).toEqual([]);
    expect(moved.mealPlan['2026-02-04'].lunch).toHaveLength(1);

    const removed = applyMealPlanOps(moved.mealPlan, parseMealPlanOps([{ op: 'remove', entryIds: ['id-1', 'nope'] }]).ops!, ctx());
    expect(removed.mealPlan['2026-02-04'].lunch).toEqual([]);
    expect(removed.results[0]).toMatchObject({ removed: 1, notFound: ['nope'] });
  });

  it('does not mutate the document it was given', () => {
    const plan = { '2026-02-03': { breakfast: [], lunch: [], dinner: [{ id: 'e1', name: 'x' }], snack: [] } };
    applyMealPlanOps(plan, parseMealPlanOps([{ op: 'remove', entryIds: ['e1'] }]).ops!, ctx());
    expect(plan['2026-02-03'].dinner).toHaveLength(1);
  });
});

describe('MealPlanService patches on SQLite', () => {
  const addEggs = parseGroceryOps([{ op: 'add', item: { name: 'Eggs' } }]).ops!;

  it('creates the document on first patch and increments the revision each write', async () => {
    const service = new MealPlanService(new SqliteD1() as never);
    const first = await service.patchGroceryList('user-a', addEggs, { expectedRevision: null, source: 'agent' });
    expect(first.status).toBe('ok');
    if (first.status === 'ok') expect(first.document.revision).toBe(1);

    const saved = await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: Date.now() + 10_000 });
    expect('revision' in saved && saved.revision).toBe(2);
  });

  it('re-applies a patch that loses a race instead of overwriting the winner', async () => {
    const db = new SqliteD1();
    const service = new MealPlanService(db as never);
    await service.saveGroceryList('user-a', { items: [{ id: 'a', name: 'Milk' }], clientUpdatedAt: 1000 });
    // Another writer adds an item between this patch's read and its write.
    db.beforeStatement(/WHERE grocery_lists\.revision = \?/, (raw) => {
      raw.prepare(`UPDATE grocery_lists SET items = '[{"id":"a","name":"Milk"},{"id":"b","name":"Bread"}]', revision = revision + 1`).run();
    });

    const outcome = await service.patchGroceryList('user-a', addEggs, { expectedRevision: null, source: 'agent' });
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok') {
      expect(outcome.document.items.map((item) => (item as { name: string }).name)).toEqual(['Milk', 'Bread', 'Eggs']);
      expect(outcome.document.revision).toBe(3);
    }
  });

  it('with expectedRevision, reports a moved document as stale instead of re-applying', async () => {
    const db = new SqliteD1();
    const service = new MealPlanService(db as never);
    await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: 1000 });
    const stale = await service.patchGroceryList('user-a', addEggs, { expectedRevision: 0, source: 'agent' });
    expect(stale.status).toBe('stale');
    expect(db.rows('SELECT items FROM grocery_lists')[0].items).toBe('[]');
  });

  it('stamps patches newer than the stored clock so the app adopts them', async () => {
    const service = new MealPlanService(new SqliteD1() as never);
    const far = Date.now() + 3_600_000;
    await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: far });
    const outcome = await service.patchGroceryList('user-a', addEggs, { expectedRevision: null, source: 'agent' });
    if (outcome.status !== 'ok') throw new Error(outcome.status);
    expect(outcome.document.clientUpdatedAt).toBe(far + 1);
  });

  it('rejects a whole-document save whose expectedRevision is out of date', async () => {
    const service = new MealPlanService(new SqliteD1() as never);
    await service.saveMealPlan('user-a', { mealPlan: {}, clientUpdatedAt: 1000 });
    const result = await service.saveMealPlan('user-a', { mealPlan: {}, clientUpdatedAt: 2000, expectedRevision: 0 });
    expect('stale' in result && result.stale).toBe(true);
  });
});

async function call(path: string, method: string, body: unknown, db = new SqliteD1()) {
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject('user-a')
    .setIssuer('auth-worker.nolanfoster.workers.dev').setAudience('seasoned-app').setIssuedAt().setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));
  const response = await app.fetch(new Request(`https://example.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
  const raw = await response.json();
  return { status: response.status, body: (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, any> };
}

describe('PATCH routes', () => {
  it('patches the grocery list and returns per-op results', async () => {
    const db = new SqliteD1();
    const { status, body } = await call('/me/grocery-list', 'PATCH', { ops: [{ op: 'add', item: { name: 'Eggs', quantity: '12' } }], source: 'agent' }, db);
    expect(status).toBe(200);
    expect(body.data.revision).toBe(1);
    expect(body.data.items[0]).toMatchObject({ name: 'Eggs', source: 'agent', isCustom: true });
    expect(body.results[0]).toMatchObject({ op: 'add', merged: false });

    const read = await call('/me/grocery-list', 'GET', undefined, db);
    expect(read.body.data.revision).toBe(1);
  });

  it('patches the meal plan', async () => {
    const { status, body } = await call('/me/meal-plan', 'PATCH', {
      ops: [{ op: 'add', date: '2026-03-02', mealType: 'dinner', recipe: { id: 'r1', name: 'Dal', ingredients: ['lentils'] } }],
    });
    expect(status).toBe(200);
    expect(body.data.mealPlan['2026-03-02'].dinner[0]).toMatchObject({ recipeId: 'r1', addedBy: 'user-added' });
  });

  it('answers a bad patch with 400 and a stale expectedRevision with 409', async () => {
    const db = new SqliteD1();
    expect((await call('/me/grocery-list', 'PATCH', { ops: [{ op: 'nope' }] }, db)).status).toBe(400);
    expect((await call('/me/grocery-list', 'PATCH', { ops: [{ op: 'remove_completed' }], source: 'robot' }, db)).status).toBe(400);
    await call('/me/grocery-list', 'PATCH', { ops: [{ op: 'add', item: { name: 'Eggs' } }] }, db);
    const stale = await call('/me/grocery-list', 'PATCH', { ops: [{ op: 'remove_completed' }], expectedRevision: 0 }, db);
    expect(stale.status).toBe(409);
    expect(stale.body.stale).toBe(true);
    expect(stale.body.data.revision).toBe(1);
  });
});
