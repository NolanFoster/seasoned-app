/**
 * Contract test: drives the MCP tools against the real user-management-worker
 * app, backed by its real migrations on SQLite (sql.js). The unit tests use
 * fake backends and prove the tools send what we *think* the backend wants;
 * this proves the backend accepts it.
 *
 * Needs user-management-worker's dependencies installed (`npm ci` there).
 * Run with `npm run test:contract`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import userManagement from '../../user-management-worker/src/index';
import { SqliteD1 } from '../../user-management-worker/tests/helpers/sqlite-d1';
import { JWT_AUDIENCE, JWT_ISSUER } from '../src/auth';
import { callTool, connect, makeEnv, SECRET, tokenFor } from '../tests/helpers';

function backend() {
  const db = new SqliteD1();
  const env = { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db };
  const binding = { fetch: (request: Request) => userManagement.fetch(request, env as never) } as unknown as Fetcher;
  return { db, env: makeEnv({ USER_MGMT: binding }) };
}

afterEach(() => vi.useRealTimers());

describe('MCP tools against the real user-management-worker', () => {
  it('stocks the pantry, records a cook once, and keeps users apart', async () => {
    const { env } = backend();
    const client = await connect(env);

    const added = await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'Rice', quantity: 2, unit: 'kg' },
        { name: 'Whole milk', quantity: 1, unit: 'l', location: 'fridge', expires_on: '2026-03-05' },
        { name: 'Salt' },
      ],
    });
    expect(added.isError).toBe(false);
    const merged = await callTool(client, 'pantry_add_items', { items: [{ name: 'rice', quantity: 1, unit: 'kilograms' }] });
    expect(merged.data.results[0]).toMatchObject({ action: 'merged', item: { quantity: 3 } });

    const pantry = (await callTool(client, 'pantry_list')).data.items;
    const id = (name: string) => pantry.find((item: any) => item.name === name).id;
    const lines = [{ pantry_item_id: id('Rice'), used_quantity: 0.5 }, { pantry_item_id: id('Salt'), remove: true }];

    const preview = await callTool(client, 'pantry_record_usage', { kind: 'cooked', recipe_id: 'r1', lines });
    expect(preview.isError).toBe(false);
    const confirm = { kind: 'cooked', recipe_id: 'r1', lines, confirm: true, proposal_id: preview.data.proposal_id };
    const applied = await callTool(client, 'pantry_record_usage', confirm);
    expect(applied).toMatchObject({ isError: false, data: { already_applied: false } });

    // The response was "lost" and the agent retries: nothing is applied twice.
    const retried = await callTool(client, 'pantry_record_usage', confirm);
    expect(retried).toMatchObject({ isError: false, data: { already_applied: true } });

    const after = (await callTool(client, 'pantry_list')).data.items;
    expect(after.map((item: any) => [item.name, item.quantity])).toEqual(
      expect.arrayContaining([['Rice', 2.5], ['Whole milk', 1]]),
    );
    expect(after.some((item: any) => item.name === 'Salt')).toBe(false);
    expect((await callTool(client, 'pantry_history')).data.events).toHaveLength(1);

    // Cooking the same thing again is a second event, not a retry.
    const again = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines: [{ pantry_item_id: id('Rice'), used_quantity: 0.5 }] });
    await callTool(client, 'pantry_record_usage', {
      kind: 'cooked', lines: [{ pantry_item_id: id('Rice'), used_quantity: 0.5 }], confirm: true, proposal_id: again.data.proposal_id,
    });
    expect((await callTool(client, 'pantry_list', { query: 'rice' })).data.items[0].quantity).toBe(2);

    const other = await connect(env, await tokenFor('user-b'));
    expect((await callTool(other, 'pantry_list')).data.items).toEqual([]);
  });

  it('stores the same normalized names, units and locations the app UI would get', async () => {
    const { env } = backend();
    const client = await connect(env);

    const added = await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'Snoqualmie Vanilla Ice Cream', quantity: 1, unit: 'Box' },
        { name: 'Pedialyte Advanced', quantity: 2, unit: 'Bottles' },
        { name: 'EL PATO SCE CHILI', quantity: 3, unit: 'Cans' },
        { name: 'ORG BBY SPNCH 5OZ' },
        { name: 'Vanilla ice cream', location: 'fridge' },
      ],
    });
    expect(added.isError).toBe(false);
    const stored = (await callTool(client, 'pantry_list')).data.items.map((item: any) => [item.name, item.quantity, item.unit, item.location]);
    expect(stored).toEqual(expect.arrayContaining([
      ['Snoqualmie Vanilla Ice Cream', 1, 'box', 'freezer'],
      ['Pedialyte Advanced', 2, 'bottle', 'pantry'],
      ['El Pato Sauce Chili', 3, 'can', 'pantry'],
      ['Organic Baby Spinach', 5, 'oz', 'fridge'],
      // An explicit location is the caller's call.
      ['Vanilla ice cream', null, null, 'fridge'],
    ]));

    // A second receipt spelling merges rather than duplicating.
    const again = await callTool(client, 'pantry_add_items', { items: [{ name: 'El Pato SCE Chili', quantity: 1, unit: 'can' }] });
    expect(again.data.results[0]).toMatchObject({ action: 'merged', item: { name: 'El Pato Sauce Chili', quantity: 4 } });

    // Corrections go through the same normalizer, without moving the item.
    const id = (name: string) => stored.length && (added.data.results as any[]).find((r) => r.item.name === name).item.id;
    const fixed = await callTool(client, 'pantry_update_item', { id: id('Pedialyte Advanced'), unit: 'Cans' });
    expect(fixed.data.item).toMatchObject({ unit: 'can', location: 'pantry' });
  });

  it('batch-corrects pantry items end to end, reporting per-item failures and keeping users apart', async () => {
    const { env } = backend();
    const client = await connect(env);
    const added = await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'Pedialyte Advanced', quantity: 2, unit: 'Bottles' },
        { name: 'Black beans', quantity: 3, unit: 'Cans', expires_on: '2026-06-01' },
        { name: 'Whole milk', quantity: 1, unit: 'l', location: 'fridge' },
      ],
    });
    const ids = (added.data.results as any[]).map((r) => r.item.id);

    const other = await connect(env, await tokenFor('user-b'));
    const theirs = await callTool(other, 'pantry_add_items', { items: [{ name: 'Their rice', quantity: 1, unit: 'kg' }] });
    const theirId = theirs.data.results[0].item.id;

    const result = await callTool(client, 'pantry_batch_update_items', {
      updates: [
        { id: ids[0], unit: 'Cans', location: 'other' },
        { id: ids[1], clear_fields: ['expires_on'], quantity: 4 },
        { id: ids[2], expires_on: '2026-03-10' },
        { id: theirId, quantity: 99 },
        { id: ids[2], quantity: 5 },
        { id: ids[0] },
      ],
    });
    expect(result.isError).toBe(false);
    expect(result.data.summary).toEqual({ requested: 6, updated: 3, failed: 3 });
    expect(result.data.results.map((r: any) => [r.index, r.status, r.code])).toEqual([
      [0, 'updated', undefined], [1, 'updated', undefined], [2, 'updated', undefined],
      [3, 'failed', 'not_found'], [4, 'failed', 'duplicate_id'], [5, 'failed', 'invalid'],
    ]);

    const pantry = (await callTool(client, 'pantry_list')).data.items;
    const byId = (id: number) => pantry.find((item: any) => item.id === id);
    // Normalized like pantry_update_item: spelling cleaned, explicit location kept, null clears the date.
    expect(byId(ids[0])).toMatchObject({ name: 'Pedialyte Advanced', unit: 'can', location: 'other' });
    expect(byId(ids[1])).toMatchObject({ quantity: 4, expires_on: null });
    expect(byId(ids[2])).toMatchObject({ quantity: 1, expires_on: '2026-03-10' });
    // The other user's row is untouched.
    expect((await callTool(other, 'pantry_list')).data.items[0]).toMatchObject({ id: theirId, quantity: 1 });
  });

  it('restocks bought groceries with the normalized receipt-style values', async () => {
    const { env } = backend();
    const client = await connect(env);
    await callTool(client, 'grocery_add_items', { items: [{ name: 'FROZEN PEAS', quantity: '2', unit: 'Bags' }] });
    const list = await callTool(client, 'grocery_list_get');
    const bought = await callTool(client, 'grocery_mark_purchased', { items: [{ id: list.data.items[0].id }] });
    expect(bought.isError).toBe(false);
    expect((await callTool(client, 'pantry_list')).data.items[0]).toMatchObject({ name: 'Frozen Peas', quantity: 2, unit: 'bag', location: 'freezer' });
  });

  it('stores default expiry dates for perishables and keeps explicit ones, whichever path added the item', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const { env } = backend();
    const client = await connect(env);

    // pantry_add_items: estimate from category + location; explicit date and shelf-stable food are respected.
    await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'Whole milk', quantity: 1, unit: 'l' },
        { name: 'Ground beef', quantity: 1, unit: 'lb', location: 'freezer' },
        { name: 'Greek yogurt', expires_on: '2026-06-30' },
        { name: 'Basmati rice', quantity: 1, unit: 'kg' },
      ],
    });
    // grocery_mark_purchased -> pantry: same defaults on the restock path.
    await callTool(client, 'grocery_add_items', { items: [{ name: 'Sourdough bread', quantity: '1', unit: 'loaf' }, { name: 'Cheddar cheese', quantity: '1', unit: 'lb' }] });
    const list = (await callTool(client, 'grocery_list_get')).data.items;
    const bought = await callTool(client, 'grocery_mark_purchased', {
      items: [{ id: list.find((i: any) => i.name === 'Sourdough bread').id }, { id: list.find((i: any) => i.name === 'Cheddar cheese').id, expires_on: '2026-04-01' }],
    });
    expect(bought.isError).toBe(false);

    const expiry = Object.fromEntries((await callTool(client, 'pantry_list')).data.items.map((item: any) => [item.name, [item.location, item.expires_on]]));
    expect(expiry).toMatchObject({
      'Whole milk': ['fridge', '2026-03-08'],
      'Ground beef': ['freezer', '2026-06-29'],
      'Greek yogurt': ['fridge', '2026-06-30'],
      'Basmati rice': ['pantry', null],
      'Sourdough bread': ['pantry', '2026-03-06'],
      'Cheddar cheese': ['fridge', '2026-04-01'],
    });

    // The app UI posts straight to the backend (no MCP): same defaults, same overrides.
    const post = async (body: unknown) => (await env.USER_MGMT.fetch(new Request('https://user-management/me/pantry-items', {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor('user-a')}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))).json() as Promise<any>;
    expect((await post({ name: 'Eggs', expiresOn: null })).data.expires_on).toBe('2026-03-29');
    expect((await post({ name: 'Eggs', expiresOn: '2026-03-10' })).data.expires_on).toBe('2026-03-10');

    // Editing never re-applies a default: clearing a date leaves it cleared.
    const milk = (await callTool(client, 'pantry_list', { query: 'milk' })).data.items[0];
    const cleared = await callTool(client, 'pantry_update_item', { id: milk.id, clear_fields: ['expires_on'] });
    expect(cleared.data.item.expires_on).toBeNull();
  });

  it('refuses a confirm after someone else changed the pantry', async () => {
    const { env } = backend();
    const client = await connect(env);
    await callTool(client, 'pantry_add_items', { items: [{ name: 'Eggs', quantity: 6 }] });
    const eggs = (await callTool(client, 'pantry_list')).data.items[0];
    const lines = [{ pantry_item_id: eggs.id, used_quantity: 2 }];
    const preview = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines });

    await callTool(client, 'pantry_update_item', { id: eggs.id, quantity: 12 }); // the app restocked meanwhile
    const stale = await callTool(client, 'pantry_record_usage', { kind: 'cooked', lines, confirm: true, proposal_id: preview.data.proposal_id });
    expect(stale.isError).toBe(true);
    expect(stale.data.changes[0]).toMatchObject({ before: 12, after: 10 });
    expect((await callTool(client, 'pantry_list')).data.items[0].quantity).toBe(12);
  });

  it('edits the grocery list through PATCH ops and detects stale revisions', async () => {
    const { env } = backend();
    const client = await connect(env);

    const added = await callTool(client, 'grocery_add_items', { items: [{ name: 'Lemons', quantity: '3' }, { name: 'Basil' }] });
    expect(added.isError).toBe(false);
    const merged = await callTool(client, 'grocery_add_items', { items: [{ name: 'lemons', quantity: '2' }] });
    expect(merged.summary).toContain('merged 1');

    const list = await callTool(client, 'grocery_list_get');
    expect(list.data.items.map((item: any) => [item.name, item.quantity, item.source])).toEqual([
      ['Lemons', '5', 'agent'],
      ['Basil', '', 'agent'],
    ]);
    const revision = list.data.revision;

    const lemons = list.data.items[0].id;
    await callTool(client, 'grocery_set_checked', { ids: [lemons], checked: true });
    const stale = await callTool(client, 'grocery_add_items', { items: [{ name: 'Mint' }], expected_revision: revision });
    expect(stale.isError).toBe(true);
    expect(stale.data.current.revision).toBe(revision + 1);

    const bought = await callTool(client, 'grocery_mark_purchased', { items: [{ id: list.data.items[1].id }] });
    expect(bought.isError).toBe(false);
    expect((await callTool(client, 'pantry_list')).data.items.map((item: any) => item.name)).toEqual(['Basil']);

    await callTool(client, 'grocery_remove_items', { checked_only: true });
    expect((await callTool(client, 'grocery_list_get')).data.items).toEqual([]);
  });

  it('plans meals with recipe snapshots and moves and removes them', async () => {
    const { env: base } = backend();
    const recipes = {
      fetch: async () => new Response(JSON.stringify({ id: 'r1', name: 'Dal', ingredients: ['1 cup lentils'], instructions: ['Simmer.'] }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    } as unknown as Fetcher;
    const client = await connect({ ...base, RECIPE_SAVE: recipes });

    const added = await callTool(client, 'meal_plan_add', { entries: [{ date: '2026-03-03', meal_type: 'dinner', recipe_id: 'r1' }] });
    expect(added.isError).toBe(false);
    const entry = added.data.added[0].entry_id;

    const moved = await callTool(client, 'meal_plan_move', { entry_id: entry, to_date: '2026-03-04', to_meal_type: 'lunch' });
    expect(moved.isError).toBe(false);
    const plan = await callTool(client, 'meal_plan_get', { from: '2026-03-03', to: '2026-03-04' });
    expect(plan.data.days[0].dinner).toEqual([]);
    expect(plan.data.days[1].lunch).toEqual([{ entry_id: entry, recipe_id: 'r1', name: 'Dal', added_by: 'agent' }]);

    expect((await callTool(client, 'meal_plan_move', { entry_id: 'nope', to_date: '2026-03-04', to_meal_type: 'lunch' })).isError).toBe(true);
    expect((await callTool(client, 'meal_plan_remove', { entry_ids: [entry] })).summary).toBe('Removed 1 meal(s).');
  });

  it('keeps private recipe notes (add with title, update, delete)', async () => {
    const { env } = backend();
    const client = await connect(env);
    const added = await callTool(client, 'recipe_note_add', { recipe_id: 'r1', title: 'Red Lentil Dal', body: 'Half the chilli' });
    expect(added.isError).toBe(false);
    expect(added.data.note.recipe_title).toBe('Red Lentil Dal');
    const noteId = added.data.note.id;

    const updated = await callTool(client, 'recipe_note_update', { id: noteId, body: 'Quarter the chilli' });
    expect(updated.isError).toBe(false);
    expect(updated.data.note.body).toBe('Quarter the chilli');
    expect((await callTool(client, 'recipe_notes_list', { recipe_id: 'r1' })).data.notes).toHaveLength(1);

    const deleted = await callTool(client, 'recipe_note_delete', { id: noteId });
    expect(deleted.isError).toBe(false);
    expect((await callTool(client, 'recipe_notes_list', { recipe_id: 'r1' })).data.notes).toHaveLength(0);
  });

  it('records pantry waste, deletes mistake items without ledger history, and builds groceries from the plan', async () => {
    const { env: base } = backend();
    const recipes = {
      fetch: async () => new Response(JSON.stringify({
        id: 'r-chicken',
        name: 'Marry Me Chicken',
        ingredients: ['2 tbsp olive oil', '1 lb chicken breasts', '1 rack pork ribs'],
        instructions: ['Sear and simmer.'],
      }), { headers: { 'Content-Type': 'application/json' } }),
    } as unknown as Fetcher;
    const client = await connect({ ...base, RECIPE_SAVE: recipes });

    // Stock pantry with Pork Ribs + a typo item + milk to waste
    await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'Pork Ribs', quantity: 1, unit: 'rack' },
        { name: 'Typo Item', quantity: 1 },
        { name: 'Sour Milk', quantity: 2, unit: 'cup' },
      ],
    });
    const pantry = (await callTool(client, 'pantry_list')).data.items;
    const typoId = pantry.find((item: any) => item.name === 'Typo Item').id;
    const milkId = pantry.find((item: any) => item.name === 'Sour Milk').id;

    // Delete mistake without writing a ledger event
    const del = await callTool(client, 'pantry_delete_item', { id: typoId });
    expect(del.isError).toBe(false);
    expect((await callTool(client, 'pantry_history')).data.events).toHaveLength(0);

    // Waste flow (propose + waste) must succeed end-to-end
    const wasteLines = [{ pantry_item_id: milkId, used_quantity: 1 }];
    const wastePreview = await callTool(client, 'pantry_record_usage', { kind: 'wasted', lines: wasteLines });
    expect(wastePreview.isError).toBe(false);
    const wasteConfirm = await callTool(client, 'pantry_record_usage', {
      kind: 'wasted', lines: wasteLines, confirm: true, proposal_id: wastePreview.data.proposal_id,
    });
    expect(wasteConfirm.isError).toBe(false);
    const history = (await callTool(client, 'pantry_history')).data.events;
    expect(history).toHaveLength(1);
    expect(history[0].type).toBe('debit_waste');
    expect(history[0].lines[0]).toMatchObject({ pantry_item_id: milkId, remaining_quantity: 1 });

    // Plan meal -> build grocery list -> verify live pantry_status and "1 dozen" purchase parsing
    await callTool(client, 'meal_plan_add', { entries: [{ date: '2026-03-03', meal_type: 'dinner', recipe_id: 'r-chicken' }] });
    const built = await callTool(client, 'grocery_build_from_plan', { from: '2026-03-01', to: '2026-03-07', confirm: true });
    expect(built.isError).toBe(false);

    await callTool(client, 'grocery_add_items', { items: [{ name: 'Eggs', quantity: '1 dozen' }] });
    const grocery = (await callTool(client, 'grocery_list_get')).data.items;
    const ribsLine = grocery.find((item: any) => item.name.toLowerCase().includes('pork ribs'));
    expect(ribsLine.pantry_status).toBe('owned');

    const eggsLine = grocery.find((item: any) => item.name === 'Eggs');
    const purchased = await callTool(client, 'grocery_mark_purchased', { items: [{ id: eggsLine.id }] });
    expect(purchased.isError).toBe(false);
    const pantryEggs = (await callTool(client, 'pantry_list', { query: 'eggs' })).data.items[0];
    expect(pantryEggs).toMatchObject({ name: 'Eggs', quantity: 1, unit: 'dozen' });
  });

  it('enforces OAuth agent scopes end-to-end in user-management-worker', async () => {
    const { env } = backend();
    const scopedToken = await new SignJWT({
      email: 'chef@example.com',
      scope: 'pantry:read',
      act: { sub: 'mcp:test-client' },
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('scoped-user')
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(SECRET));

    // Read pantry succeeds
    const readRes = await env.USER_MGMT.fetch(new Request('https://user-mgmt.internal/me/pantry-items', {
      headers: { Authorization: `Bearer ${scopedToken}` },
    }));
    expect(readRes.status).toBe(200);

    // Write pantry is rejected with 403 forbidden_scope
    const writeRes = await env.USER_MGMT.fetch(new Request('https://user-mgmt.internal/me/pantry-items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${scopedToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Salt' }),
    }));
    expect(writeRes.status).toBe(403);
    expect(await writeRes.json()).toMatchObject({ code: 'forbidden_scope', requiredScope: 'pantry:write' });

    // Unrelated grocery read is also rejected
    const groceryRes = await env.USER_MGMT.fetch(new Request('https://user-mgmt.internal/me/grocery-list', {
      headers: { Authorization: `Bearer ${scopedToken}` },
    }));
    expect(groceryRes.status).toBe(403);
    expect(await groceryRes.json()).toMatchObject({ code: 'forbidden_scope', requiredScope: 'grocery:read' });
  });
});
