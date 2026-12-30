import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server';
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
    // Summary text should not duplicate the JSON payload stored in structuredContent.
    expect(fridge.text).toBe('2 pantry item(s).');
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

  it('sends normalized names, units and quantities, and leaves an omitted location for the backend to infer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const user = userService({
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 99, tags: [], expires_on: null, quantity: null, unit: null, location: 'pantry', ...body } }),
    }, []);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', {
      items: [
        { name: 'ORG BBY SPNCH 5OZ' },
        { name: 'Snoqualmie Vanilla Ice Cream', unit: 'Box' },
        { name: 'Pedialyte Advanced', quantity: 2, unit: 'Bottles', location: 'other' },
      ],
    });
    expect(result.isError).toBe(false);
    expect(user.calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([
      // Perishables without a date get an estimate (spinach: 5 days in the fridge, ice cream: 90 days in the freezer).
      { name: 'Organic Baby Spinach', quantity: 5, unit: 'oz', expires_on: '2026-03-06' },
      { name: 'Snoqualmie Vanilla Ice Cream', unit: 'box', expires_on: '2026-05-30' },
      // A location the agent chose is passed through untouched; shelf-stable food gets no date.
      { name: 'Pedialyte Advanced', quantity: 2, unit: 'bottle', location: 'other' },
    ]);
  });

  describe('default expiry dates', () => {
    const createdService = (pantry: unknown[] = []) => userService({
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 99, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body } }),
      'PATCH /me/pantry-items/7': ({ body }) => ({ success: true, data: { ...milk, ...body } }),
    }, pantry as never);
    const posted = (user: ReturnType<typeof createdService>) => user.calls.filter((call) => call.method === 'POST').map((call) => call.body);

    it('fills in an estimate for new perishables from category and location, and says it did', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
      const user = createdService();
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_add_items', {
        items: [
          { name: 'Chicken breast', location: 'fridge' },
          { name: 'Chicken breast', location: 'freezer' },
          { name: 'Bananas', location: 'pantry' },
          { name: 'Basmati rice', quantity: 1, unit: 'kg' },
        ],
        merge: false,
      });
      expect(posted(user).map((body: any) => [body.name, body.location, body.expires_on])).toEqual([
        ['Chicken breast', 'fridge', '2026-03-03'],
        ['Chicken breast', 'freezer', '2026-08-28'],
        ['Bananas', 'pantry', '2026-03-06'],
        ['Basmati rice', undefined, undefined],
      ]);
      expect(result.data.results.map((r: any) => [r.expiry, r.item.expires_on])).toEqual([
        ['estimated', '2026-03-03'], ['estimated', '2026-08-28'], ['estimated', '2026-03-06'], [undefined, null],
      ]);
    });

    it('keeps an explicit expires_on exactly as given', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
      const user = createdService();
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_add_items', {
        items: [{ name: 'Whole milk', location: 'fridge', expires_on: '2026-04-20' }, { name: 'Eggs', expires_on: '2026-03-02' }],
        merge: false,
      });
      expect(posted(user).map((body: any) => body.expires_on)).toEqual(['2026-04-20', '2026-03-02']);
      expect(result.data.results.every((r: any) => r.expiry === undefined)).toBe(true);
    });

    it('counts days from the user\'s local date, not UTC', async () => {
      // 8pm on Mar 1 in Los Angeles is already Mar 2 in UTC.
      const user = createdService();
      const server = createServer(makeEnv({ USER_MGMT: user.binding }), 'downstream-token', () => new Date('2026-03-02T04:00:00Z'), null, 'user-a', 'America/Los_Angeles');
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'tz-test', version: '1.0.0' });
      await client.connect(clientTransport);
      await callTool(client, 'pantry_add_items', { items: [{ name: 'Whole milk', location: 'fridge' }], merge: false });
      expect(posted(user)[0].expires_on).toBe('2026-03-08');
    });

    it('never invents or changes a date when merging into stock that is already there', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
      const undated = { id: 7, name: 'Whole Milk', quantity: 1, unit: 'l', location: 'fridge', expires_on: null, tags: [] };
      const user = createdService([undated]);
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_add_items', { items: [{ name: 'whole milk', quantity: 1, unit: 'l' }] });
      expect(result.data.results[0]).toMatchObject({ action: 'merged' });
      expect(result.data.results[0].expiry).toBeUndefined();
      expect(user.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ quantity: 2 });
    });
  });

  it('merges receipt spellings into the stored row instead of creating a near-duplicate', async () => {
    const sauce = { id: 21, name: 'El Pato Sauce Chili', quantity: 1, unit: 'can', location: 'pantry', expires_on: null, tags: [] };
    const user = userService({
      'PATCH /me/pantry-items/21': ({ body }) => ({ success: true, data: { ...sauce, ...body } }),
    }, [sauce]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', { items: [{ name: 'EL PATO SCE CHILI', quantity: 2, unit: 'Cans' }] });
    expect(result.data.results[0]).toMatchObject({ action: 'merged', item: { id: 21, quantity: 3 } });
    expect(user.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('matches stored rows saved before normalization existed', async () => {
    const legacy = { id: 22, name: 'ORG BBY SPNCH', quantity: 1, unit: 'Bags', location: 'fridge', expires_on: null, tags: [] };
    const user = userService({ 'PATCH /me/pantry-items/22': ({ body }) => ({ success: true, data: { ...legacy, ...body } }) }, [legacy]);
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'pantry_add_items', { items: [{ name: 'Organic baby spinach', quantity: 1, unit: 'bag' }] });
    expect(result.data.results[0]).toMatchObject({ action: 'merged', item: { id: 22, quantity: 2 } });
  });

  it('creates duplicates only when asked to', async () => {
    const user = userService({ 'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 100, ...body } }) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    await callTool(client, 'pantry_add_items', { items: [{ name: 'Whole Milk', quantity: 1, unit: 'l' }], merge: false });
    expect(user.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['POST /me/pantry-items']);
  });

  it('updates an item, clears nullable fields, and refuses an empty update', async () => {
    const user = userService({ 'PATCH /me/pantry-items/9': ({ body }) => ({ success: true, data: { ...rice, ...body } }) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    expect((await callTool(client, 'pantry_update_item', { id: 9 })).isError).toBe(true);
    const updated = await callTool(client, 'pantry_update_item', { id: 9, quantity: 1.5, unit: '', clear_fields: ['expires_on'] });
    expect(updated.data.item.quantity).toBe(1.5);
    expect(user.calls.at(-1)?.body).toEqual({ quantity: 1.5, unit: null, expires_on: null });
  });

  describe('pantry_batch_update_items', () => {
    const okItem = (base: any, body: any) => ({ ...base, ...body });

    it('sends every update in one request and returns each item with its result', async () => {
      const user = userService({
        'PATCH /me/pantry-items': ({ body }) => ({
          success: true,
          data: {
            summary: { requested: body.updates.length, updated: body.updates.length, failed: 0 },
            results: body.updates.map((update: any, index: number) => ({
              index, id: update.id, status: 'updated', item: okItem(update.id === 7 ? milk : rice, update),
            })),
          },
        }),
      });
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_batch_update_items', {
        updates: [
          { id: 7, quantity: 2, unit: 'Liters' },
          { id: 9, unit: '', clear_fields: ['expires_on'] },
        ],
      });
      expect(result.isError).toBe(false);
      expect(result.summary).toBe('Updated 2 of 2 pantry item(s).');
      // One backend call, with the same patch shape pantry_update_item sends per item.
      const writes = user.calls.filter((call) => call.method === 'PATCH');
      expect(writes).toHaveLength(1);
      expect(writes[0].path).toBe('/me/pantry-items');
      expect(writes[0].body).toEqual({ updates: [{ id: 7, quantity: 2, unit: 'Liters' }, { id: 9, unit: null, expires_on: null }] });
      expect(writes[0].authorization).toMatch(/^Bearer ey/);
      expect(result.data.summary).toEqual({ requested: 2, updated: 2, failed: 0 });
      expect(result.data.results[0]).toMatchObject({ index: 0, id: 7, status: 'updated', item: { id: 7, name: 'Whole Milk', quantity: 2 } });
      expect(result.data.results[1]).toMatchObject({ index: 1, id: 9, status: 'updated', item: { id: 9, unit: null, expires_on: null } });
      // The agent-facing item view, not the backend row.
      expect(Object.keys(result.data.results[0].item).sort()).toEqual(['expires_on', 'id', 'location', 'name', 'quantity', 'tags', 'unit']);
    });

    it('reports partial failures per item, including updates that ask for nothing, at the caller\'s positions', async () => {
      const user = userService({
        'PATCH /me/pantry-items': ({ body }) => {
          // Only the two real updates reach the backend: ids 7 and 404 (index 0 and 1 there).
          expect(body.updates.map((update: any) => update.id)).toEqual([7, 404]);
          return {
            success: true,
            data: {
              summary: { requested: 2, updated: 1, failed: 1 },
              results: [
                { index: 0, id: 7, status: 'updated', item: { ...milk, quantity: 4 } },
                { index: 1, id: 404, status: 'failed', code: 'not_found', errors: ['Pantry item 404 not found'] },
              ],
            },
          };
        },
      });
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_batch_update_items', {
        updates: [{ id: 8 }, { id: 7, quantity: 4 }, { id: 404, quantity: 1 }],
      });
      // A partial failure is a normal answer, not a tool error: the agent reads the per-item results.
      expect(result.isError).toBe(false);
      expect(result.data.summary).toEqual({ requested: 3, updated: 1, failed: 2 });
      expect(result.data.results.map((r: any) => [r.index, r.id, r.status, r.code])).toEqual([
        [0, 8, 'failed', 'invalid'],
        [1, 7, 'updated', undefined],
        [2, 404, 'failed', 'not_found'],
      ]);
      expect(result.data.results[0].errors).toEqual(['Give at least one field to change or clear.']);
      expect(result.summary).toBe(
        'Updated 1 of 3 pantry item(s); 2 failed. #1 (id 8): Give at least one field to change or clear. | #3 (id 404): Pantry item 404 not found',
      );
    });

    it('keeps caller positions when empty updates sit between real ones', async () => {
      const user = userService({
        'PATCH /me/pantry-items': ({ body }) => ({
          success: true,
          data: {
            summary: { requested: body.updates.length, updated: body.updates.length, failed: 0 },
            results: body.updates.map((update: any, index: number) => ({ index, id: update.id, status: 'updated', item: { ...rice, id: update.id, ...update } })),
          },
        }),
      });
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_batch_update_items', {
        updates: [{ id: 7, quantity: 1 }, { id: 8 }, { id: 9, quantity: 2 }, { id: 10, clear_fields: [] }, { id: 11, quantity: 3 }],
      });
      expect(user.calls.find((call) => call.method === 'PATCH')?.body.updates.map((u: any) => u.id)).toEqual([7, 9, 11]);
      expect(result.data.results.map((r: any) => [r.index, r.id, r.status])).toEqual([
        [0, 7, 'updated'], [1, 8, 'failed'], [2, 9, 'updated'], [3, 10, 'failed'], [4, 11, 'updated'],
      ]);
      expect(result.data.summary).toEqual({ requested: 5, updated: 3, failed: 2 });
    });

    it('does not call the backend when every update is empty', async () => {
      const user = userService();
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_batch_update_items', { updates: [{ id: 7 }, { id: 8, clear_fields: [] }] });
      expect(result.isError).toBe(false);
      expect(result.data.summary).toEqual({ requested: 2, updated: 0, failed: 2 });
      expect(user.calls).toHaveLength(0);
    });

    it('relays backend validation failures verbatim (invalid values, duplicate ids)', async () => {
      const user = userService({
        'PATCH /me/pantry-items': () => ({
          success: true,
          data: {
            summary: { requested: 2, updated: 0, failed: 2 },
            results: [
              { index: 0, id: 7, status: 'failed', code: 'invalid', errors: ['location must be one of fridge, freezer, pantry, other'] },
              { index: 1, id: 7, status: 'failed', code: 'duplicate_id', errors: ['Pantry item 7 appears more than once in this batch; combine the changes into one update'] },
            ],
          },
        }),
      });
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_batch_update_items', { updates: [{ id: 7, quantity: 1 }, { id: 7, quantity: 2 }] });
      expect(result.isError).toBe(false);
      expect(result.data.results.map((r: any) => r.code)).toEqual(['invalid', 'duplicate_id']);
      expect(result.data.summary.failed).toBe(2);
    });

    it('rejects a malformed call without reaching the backend', async () => {
      const user = userService();
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      for (const updates of [[], [{ id: 0, quantity: 1 }], [{ id: 7, expires_on: 'tomorrow' }], [{ id: 7, location: 'garage' }],
        Array.from({ length: 51 }, (_, i) => ({ id: i + 1, quantity: 1 }))]) {
        expect((await callTool(client, 'pantry_batch_update_items', { updates })).isError).toBe(true);
      }
      expect(user.calls).toHaveLength(0);
    });

    it('turns a backend rejection of the whole request into a tool error', async () => {
      const user = userService({
        'PATCH /me/pantry-items': () => jsonResponse({ success: false, message: 'Invalid pantry batch update', errors: ['updates must contain at most 50 items'] }, 400),
      });
      const client = await connect(makeEnv({ USER_MGMT: user.binding }));
      const result = await callTool(client, 'pantry_batch_update_items', { updates: [{ id: 7, quantity: 1 }] });
      expect(result.isError).toBe(true);
      expect(result.data.error.code).toBe('rejected');
      expect(result.text).toContain('updates must contain at most 50 items');
    });
  });

  it('deletes a pantry item without writing a ledger event', async () => {
    const user = userService({ 'DELETE /me/pantry-items/9': () => ({ success: true, affectedRows: 1 }) });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const deleted = await callTool(client, 'pantry_delete_item', { id: 9 });
    expect(deleted.isError).toBe(false);
    expect(deleted.data).toEqual({ deleted_id: 9 });
    expect(user.calls[0]).toMatchObject({ method: 'DELETE', path: '/me/pantry-items/9' });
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

  it('reads pantry history with a bounded limit and normalized snake_case lines', async () => {
    const user = userService({
      'GET /me/pantry-ledger': () => ({
        success: true,
        data: [{
          id: 1,
          type: 'debit_cook',
          lines: [{ pantryItemId: 9, nameNorm: 'rice', qty: 0.5, unit: 'kg', action: 'update', remainingQuantity: 1.5, expectedQuantity: 2, confidence: 1 }],
        }],
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const history = await callTool(client, 'pantry_history', { limit: 5 });
    expect(history.data.events).toHaveLength(1);
    expect(history.data.events[0].lines[0]).toEqual({
      pantry_item_id: 9, name_norm: 'rice', qty: 0.5, unit: 'kg', action: 'update', remaining_quantity: 1.5, expected_quantity: 2, confidence: 1,
    });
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

  it('a stale write returns a normalized snake_case current document without duplicating the prompt', async () => {
    const user = fakeService({
      'PATCH /me/grocery-list': () => jsonResponse({
        success: false,
        stale: true,
        message: 'The grocery list changed; re-read it and retry',
        data: { revision: 9, lastGeneratedAt: 123, items: [{ id: 'g1', name: 'Eggs', completed: true }] },
      }, 409),
      'PATCH /me/meal-plan': () => jsonResponse({
        success: false,
        stale: true,
        message: 'The meal plan changed',
        data: { revision: 5, mealPlan: { '2026-03-02': { dinner: [{ id: 'e1', recipeId: 'r1', name: 'Dal' }] } }, upNext: [{ id: 'r2', name: 'Pho' }] },
      }, 409),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_add_items', { items: [{ name: 'Eggs' }], expected_revision: 3 });
    expect(result.isError).toBe(true);
    expect(result.summary).toBe('Conflict: The grocery list changed; re-read it and retry.');
    // Error/conflict responses include compact JSON in content[0].text so clients that ignore structuredContent on errors still get error.code and current.
    expect(result.text).toContain('"code":"conflict"');
    expect(result.text).toContain('"revision":9');
    expect(result.data.error.code).toBe('conflict');
    expect(result.data.current).toEqual({
      revision: 9,
      items: [{ id: 'g1', name: 'Eggs', quantity: '', unit: '', category: 'Other', checked: true, notes: '' }],
    });
    expect(user.calls[0].body.expectedRevision).toBe(3);

    const planConflict = await callTool(client, 'meal_plan_remove', { entry_ids: ['e1'], expected_revision: 1 });
    expect(planConflict.isError).toBe(true);
    expect(planConflict.summary).toContain('Read it again');
    expect(planConflict.data.current).toMatchObject({
      revision: 5,
      up_next: [{ recipe_id: 'r2', name: 'Pho' }],
      days: [expect.objectContaining({ date: '2026-03-02' })],
    });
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
  it('reads the list in agent terms and classifies live pantry coverage', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const listWithPantryMatch = {
      ...groceryList,
      items: [
        ...groceryList.items,
        { id: 'g4', name: 'Rice', quantity: '1', unit: 'kg', category: 'Pantry Staples', completed: false },
        { id: 'g5', name: 'Kosher Salt', quantity: '', unit: '', category: 'Pantry Staples', completed: false },
      ],
    };
    const client = await connect(makeEnv({
      USER_MGMT: groceryService({ 'GET /me/grocery-list': () => ({ success: true, data: listWithPantryMatch }) }).binding,
    }));
    const all = await callTool(client, 'grocery_list_get');
    expect(all.summary).toBe('5 item(s) on the list, 4 still to buy.');
    expect(all.data.items[0]).toEqual({
      id: 'g1', name: 'Whole milk', quantity: '2', unit: 'l', category: 'Dairy', checked: false, notes: '', pantry_status: 'buy', source: 'ai-generated',
    });
    expect(all.data.items[2].pantry_status).toBe('buy');
    expect(all.data.items[3]).toMatchObject({ id: 'g4', pantry_status: 'owned', pantry_item_ids: [9] });
    expect(all.data.items[4]).toMatchObject({ id: 'g5', pantry_status: 'owned', pantry_item_ids: [10] });
    const open = await callTool(client, 'grocery_list_get', { include_checked: false });
    expect(open.data.items.map((item: any) => item.id)).toEqual(['g1', 'g3', 'g4', 'g5']);
  });

  it('builds grocery items from the meal plan with preview, pantry skipping, and confirm', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const user = groceryService({
      'GET /me/meal-plan': () => ({
        success: true,
        data: {
          revision: 2,
          upNext: [],
          mealPlan: {
            '2026-03-02': {
              dinner: [{
                id: 'e1',
                name: 'Garlic Chicken',
                ingredients: ['2 tbsp olive oil', '1 cup rice', '1 tbsp olive oil', 'Salt'],
              }],
            },
          },
        },
      }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const preview = await callTool(client, 'grocery_build_from_plan', { from: '2026-03-01', to: '2026-03-07' });
    expect(preview.isError).toBe(false);
    expect(preview.summary).toContain('Preview: 3 ingredient(s)');
    // Olive oil combined 2 + 1 = 3 tbsp; rice detected as owned.
    expect(preview.data.items[0]).toMatchObject({ name: 'olive oil', quantity: '3', unit: 'tbsp', pantry_status: 'buy' });
    expect(preview.data.items[1]).toMatchObject({ name: 'rice', pantry_status: 'owned' });

    const confirmed = await callTool(client, 'grocery_build_from_plan', {
      from: '2026-03-01', to: '2026-03-07', skip_owned: true, confirm: true, expected_revision: 4,
    });
    expect(confirmed.isError).toBe(false);
    const patch = user.calls.find((call) => call.method === 'PATCH' && call.path === '/me/grocery-list')!;
    expect(patch.body.expectedRevision).toBe(4);
    expect(patch.body.ops).toHaveLength(1);
    expect(patch.body.ops[0].item).toMatchObject({ name: 'olive oil', quantity: '3', unit: 'tbsp' });

    const empty = await callTool(client, 'grocery_build_from_plan', { from: '2026-03-10', to: '2026-03-12' });
    expect(empty.data.items).toEqual([]);
    expect((await callTool(client, 'grocery_build_from_plan', { from: '2026-03-01', to: '2026-05-01' })).isError).toBe(true);
  });

  it('adds through PATCH ops marked as agent edits', async () => {
    const user = groceryService();
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_add_items', {
      items: [{ name: 'Whole milk', quantity: '1', category: 'Dairy' }, { name: 'Lemons' }],
      merge_duplicates: true,
    });
    expect(result.summary).toBe('Added 1 item(s); merged 1 into items already on the list.');
    expect(user.calls[0].body).toEqual({
      source: 'agent',
      ops: [
        { op: 'add', item: { name: 'Whole milk', quantity: '1', category: 'Dairy' }, mergeDuplicates: true },
        { op: 'add', item: { name: 'Lemons' }, mergeDuplicates: true },
      ],
    });

    // Reject non-canonical aisle categories at schema validation time.
    const badCategory = await callTool(client, 'grocery_add_items', { items: [{ name: 'Flour', category: 'Baking' }] });
    expect(badCategory.isError).toBe(true);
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

  it('restocks new perishables with an estimated expiry unless the caller gave one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const list = {
      ...groceryList,
      items: [
        { id: 'g20', name: 'Ground beef', quantity: '1', unit: 'lb', category: 'Meat & Seafood', completed: false },
        { id: 'g21', name: 'Chicken thighs', quantity: '2', unit: 'lb', category: 'Meat & Seafood', completed: false },
        { id: 'g22', name: 'Spaghetti', quantity: '1', unit: 'box', category: 'Pantry Staples', completed: false },
        { id: 'g23', name: 'Frozen peas', quantity: '1', unit: 'bag', category: 'Frozen', completed: false },
      ],
    };
    const user = groceryService({
      'GET /me/grocery-list': () => ({ success: true, data: list }),
      'GET /me/pantry-items': () => ({ success: true, data: [] }),
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 70, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_mark_purchased', {
      items: [
        { id: 'g20' },
        // The caller's own date and location win over the category estimate.
        { id: 'g21', location: 'freezer', expires_on: '2026-09-01' },
        { id: 'g22' },
        { id: 'g23', location: 'freezer' },
      ],
    });
    expect(result.isError).toBe(false);
    const posts = user.calls.filter((call) => call.method === 'POST' && call.path === '/me/pantry-items').map((call) => call.body);
    expect(posts.map((body: any) => [body.name, body.expires_on])).toEqual([
      ['Ground beef', '2026-03-03'],
      ['Chicken thighs', '2026-09-01'],
      ['Spaghetti', undefined],
      ['Frozen peas', '2026-08-28'],
    ]);
    expect(result.data.pantry.map((entry: any) => entry.expiry)).toEqual(['estimated', undefined, undefined, 'estimated']);
  });

  it('does not touch the expiry of pantry stock a purchase merges into', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const user = groceryService({
      'PATCH /me/pantry-items/7': ({ body }) => ({ success: true, data: { ...milk, ...body } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    await callTool(client, 'grocery_mark_purchased', { items: [{ id: 'g1' }] });
    // Existing milk keeps its 2026-03-05 date; the new carton neither shortens nor replaces it.
    expect(user.calls.find((call) => call.path === '/me/pantry-items/7')?.body).toEqual({ quantity: 3 });
  });

  it('parses "<number> <unit>" quantities and warns when a grocery quantity cannot be parsed', async () => {
    const listWithTextQty = {
      ...groceryList,
      items: [
        { id: 'g10', name: 'Pasture Eggs', quantity: '1 dozen', unit: '', category: 'Dairy', completed: false },
        { id: 'g11', name: 'Fresh Herbs', quantity: 'a handful', unit: '', category: 'Produce', completed: false },
      ],
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));
    const user = groceryService({
      'GET /me/grocery-list': () => ({ success: true, data: listWithTextQty }),
      'POST /me/pantry-items': ({ body }) => ({ success: true, data: { id: 60, tags: [], location: 'pantry', expires_on: null, quantity: null, unit: null, ...body } }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    const result = await callTool(client, 'grocery_mark_purchased', { items: [{ id: 'g10' }, { id: 'g11' }] });
    expect(result.isError).toBe(false);
    const posts = user.calls.filter((call) => call.method === 'POST' && call.path === '/me/pantry-items');
    expect(posts[0].body).toEqual({ name: 'Pasture Eggs', quantity: 1, unit: 'dozen', expires_on: '2026-03-29' });
    expect(posts[1].body).toEqual({ name: 'Fresh Herbs', expires_on: '2026-03-03' });
    expect(result.data.warnings).toHaveLength(1);
    expect(result.data.warnings[0]).toContain('a handful');
    expect(result.summary).toContain('1 quantity warning');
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

    const compact = await callTool(client, 'meal_plan_get', { from: '2026-03-01', to: '2026-03-07', include_empty_days: false });
    expect(compact.data.days).toHaveLength(1);
    expect(compact.data.days[0].date).toBe('2026-03-02');

    const badRange = await callTool(client, 'meal_plan_get', { from: '2026-03-01', to: '2026-05-01' });
    expect(badRange.isError).toBe(true);
    expect(badRange.data.error.code).toBe('invalid_input');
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

  it('can also add ingredients directly to the grocery list when add_to_grocery_list is true', async () => {
    const user = fakeService({
      'PATCH /me/meal-plan': ({ body }) => ({
        success: true,
        data: { ...plan, revision: 3 },
        results: body.ops.map((op: any, index: number) => ({ op: op.op, index, ids: [`entry-${index}`] })),
      }),
      'PATCH /me/grocery-list': ({ body }) => ({
        success: true,
        data: { revision: 8, items: [] },
        results: body.ops.map((op: any, index: number) => ({ op: op.op, index, ids: [`g-${index}`], merged: false })),
      }),
    });
    const recipes = fakeService({
      'GET /api/recipes/r1': () => ({ id: 'r1', name: 'Dal', ingredients: ['1 cup lentils', '1 onion'], instructions: [] }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_SAVE: recipes.binding }));
    const res = await callTool(client, 'meal_plan_add', {
      entries: [{ date: '2026-03-03', meal_type: 'dinner', recipe_id: 'r1' }],
      add_to_grocery_list: true,
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ revision: 3, grocery_revision: 8, grocery_items_added: 2, grocery_items_merged: 0 });
    expect(user.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['PATCH /me/meal-plan', 'PATCH /me/grocery-list']);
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
  it('searches or browses the catalog, truncates on word boundaries, and reads a recipe', async () => {
    const search = fakeService({
      'GET /api/search': () => ({
        results: [
          { id: 'r1', properties: { title: 'Shakshuka (Easy &amp; Traditional)', description: `It&#x27;s good and you&#39;re ready ${'word '.repeat(70)}end` } },
          { id: 'r2', properties: {} },
        ],
      }),
      'GET /api/nodes': () => ({ nodes: [{ id: 'r3', properties: { name: 'Browse Soup', description: 'Short.' } }] }),
    });
    const recipes = fakeService({ 'GET /api/recipes/r1': () => ({ data: { name: 'Red &amp; Gold Dal', ingredients: ['1 cup lentils'], instructions: [] } }) });
    const client = await connect(makeEnv({ SEARCH_DB: search.binding, RECIPE_SAVE: recipes.binding }));

    const found = await callTool(client, 'recipes_search', { query: 'dal', limit: 5 });
    expect(found.data.recipes[0]).toMatchObject({ id: 'r1', name: 'Shakshuka (Easy & Traditional)' });
    expect(found.data.recipes[0].description).toContain("It's good and you're ready");
    expect(found.data.recipes[0].description.length).toBeLessThanOrEqual(300);
    expect(found.data.recipes[0].description.endsWith('word…')).toBe(true);
    expect(found.data.recipes[1].name).toBe('Untitled');
    expect(search.calls[0].path).toBe('/api/search?q=dal&type=recipe&limit=5');
    expect(search.calls[0].authorization).toBeNull(); // the user's token never goes to public services

    const browsed = await callTool(client, 'recipes_search', { query: '   ', limit: 50, offset: 6 });
    expect(browsed.data.recipes).toEqual([{ id: 'r3', name: 'Browse Soup', description: 'Short.' }]);
    expect(search.calls[1].path).toBe('/api/nodes?type=recipe&limit=50&offset=6');

    const recipe = await callTool(client, 'recipe_get', { id: 'r1' });
    expect(recipe.summary).toBe('Red & Gold Dal: 1 ingredient(s), 0 step(s).');

    const missing = await callTool(client, 'recipe_get', { id: 'missing-id' });
    expect(missing.isError).toBe(true);
    expect(missing.data.error.code).toBe('not_found');
  });

  it('lists, adds (with title), updates, and deletes private notes', async () => {
    const user = fakeService({
      'GET /me/recipe-notes': () => ({ success: true, data: [{ id: 1, body: 'less salt' }] }),
      'POST /me/recipe-notes': ({ body }) => jsonResponse({ success: true, data: { id: 2, ...body } }, 201),
      'PATCH /me/recipe-notes/2': ({ body }) => ({ success: true, data: { id: 2, recipe_id: 'r1', ...body } }),
      'DELETE /me/recipe-notes/2': () => ({ success: true, affectedRows: 1 }),
    });
    const client = await connect(makeEnv({ USER_MGMT: user.binding }));
    expect((await callTool(client, 'recipe_notes_list', { recipe_id: 'r 1' })).data.notes).toHaveLength(1);
    expect(user.calls[0].path).toBe('/me/recipe-notes?recipeId=r%201');

    const added = await callTool(client, 'recipe_note_add', { recipe_id: 'r1', body: 'Use coconut milk', title: 'Red Lentil Dal' });
    expect(added.data.note).toMatchObject({ id: 2, recipe_id: 'r1', recipe_title: 'Red Lentil Dal', body: 'Use coconut milk' });

    expect((await callTool(client, 'recipe_note_update', { id: 2 })).isError).toBe(true);
    const updated = await callTool(client, 'recipe_note_update', { id: 2, body: 'Use full-fat coconut milk', recipe_title: 'Dal' });
    expect(updated.isError).toBe(false);
    expect(updated.data.note).toMatchObject({ id: 2, body: 'Use full-fat coconut milk', recipe_title: 'Dal' });

    const deleted = await callTool(client, 'recipe_note_delete', { id: 2 });
    expect(deleted.isError).toBe(false);
    expect(deleted.data).toEqual({ deleted_id: 2 });
  });

  it('plans pantry depletion for a recipe with unit conversion, scaling, and fallback removal', async () => {
    const user = fakeService({
      'GET /me/pantry-items': () => ({
        success: true,
        data: [
          { id: 1, name: 'All-Purpose Flour', quantity: 1, unit: 'kg', location: 'pantry', expires_on: '2099-06-01', tags: [] },
          { id: 2, name: 'Whole Milk', quantity: 2, unit: 'cup', location: 'fridge', expires_on: '2099-03-04', tags: [] },
          { id: 3, name: 'Fresh Spinach', quantity: null, unit: null, location: 'fridge', expires_on: '2099-03-03', tags: [] },
          { id: 4, name: 'Old Cream', quantity: 1, unit: 'cup', location: 'fridge', expires_on: '2020-02-01', tags: [] },
        ],
      }),
    });
    const recipes = fakeService({
      'GET /api/recipes/r-crepe': () => ({
        data: {
          title: 'Savory Crepes',
          servings: '4 servings',
          ingredients: [
            '250 g all-purpose flour',
            '1 cup whole milk',
            '1 handful fresh spinach',
            '1 tsp salt',
            '2 tbsp olive oil',
          ],
          instructions: ['Whisk and cook.'],
        },
      }),
    });

    const client = await connect(makeEnv({ USER_MGMT: user.binding, RECIPE_SAVE: recipes.binding }));
    // Cook 8 servings -> 2x scale (500 g flour from 1 kg -> 0.5 kg remaining; 2 cup milk from 2 cup -> remove)
    const plan = await callTool(client, 'pantry_plan_for_recipe', { recipe_id: 'r-crepe', servings: 8 });
    expect(plan.isError).toBe(false);
    expect(plan.data.scale).toBe(2);
    expect(plan.data.unmatched_ingredients).toEqual(['2 tbsp olive oil']);
    expect(plan.data.ready_for_pantry_record_usage).toEqual({
      kind: 'cooked',
      recipe_id: 'r-crepe',
      lines: [
        { pantry_item_id: 1, remaining_quantity: 0.5 },
        { pantry_item_id: 2, remove: true },
        { pantry_item_id: 3, remove: true },
      ],
    });
  });

  it('finds cookable recipes ranked by expiring pantry items and fewest missing ingredients', async () => {
    const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const later = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const user = fakeService({
      'GET /me/pantry-items': () => ({
        success: true,
        data: [
          { id: 1, name: 'Spinach', quantity: 1, unit: 'bag', location: 'fridge', expires_on: soon, tags: [] },
          { id: 2, name: 'Eggs', quantity: 6, unit: 'piece', location: 'fridge', expires_on: later, tags: [] },
          { id: 3, name: 'Rice', quantity: 2, unit: 'kg', location: 'pantry', expires_on: null, tags: [] },
        ],
      }),
    });
    const search = fakeService({
      'GET /api/nodes': () => ({
        nodes: [
          { id: 'r-egg-rice', properties: { title: 'Egg Fried Rice', ingredients: ['2 eggs', '1 cup rice', '1 tsp salt'] } },
          { id: 'r-omelette', properties: { title: 'Spinach Omelette', description: 'Quick', ingredients: ['3 eggs', '1 cup spinach', '1 tbsp butter'] } },
          { id: 'r-feast', properties: { title: 'Huge Feast', ingredients: ['1 duck', '1 truffle', '1 saffron', '1 foie gras', '1 wine'] } },
          { id: 'r-empty', properties: { title: 'No Ingredients' } },
        ],
      }),
      'GET /api/search': () => ({
        results: [
          { id: 'r-omelette', properties: { title: 'Spinach Omelette', ingredients: ['3 eggs', '1 cup spinach', '1 tbsp butter'] } },
        ],
      }),
    });

    const client = await connect(makeEnv({ USER_MGMT: user.binding, SEARCH_DB: search.binding }));
    // With prefer_expiring: true (default), Spinach Omelette ranks first despite 1 missing ingredient
    const cookable = await callTool(client, 'recipes_cookable', { max_missing: 2 });
    expect(cookable.isError).toBe(false);
    expect(cookable.data.recipes.map((r: any) => r.id)).toEqual(['r-omelette', 'r-egg-rice']);
    expect(cookable.data.recipes[0]).toMatchObject({
      missing_count: 1,
      missing_ingredients: ['butter'],
      expiring_used: ['Spinach'],
    });
    expect(cookable.data.expiring_pantry_items).toEqual([{ id: 1, name: 'Spinach', expires_on: soon }]);

    // With prefer_expiring: false, 0-missing Egg Fried Rice ranks first
    const byMissing = await callTool(client, 'recipes_cookable', { prefer_expiring: false, max_missing: 2 });
    expect(byMissing.data.recipes.map((r: any) => r.id)).toEqual(['r-egg-rice', 'r-omelette']);

    // With query -> hits /api/search
    const filtered = await callTool(client, 'recipes_cookable', { query: 'omelette' });
    expect(filtered.data.recipes).toHaveLength(1);
    expect(search.calls[2].path).toBe('/api/search?q=omelette&type=recipe&limit=30');
  });

  it('saves new recipes idempotently with overwrite:false and Authorization header', async () => {
    let calls = 0;
    const recipeSave = fakeService({
      'POST /recipe/save': ({ body }) => {
        calls += 1;
        if (calls === 2) return jsonResponse({ error: 'Already exists', id: 'saved-id-1' }, 409);
        return jsonResponse({ success: true, id: 'saved-id-1', data: { id: 'saved-id-1', ...body.recipe } }, 200);
      },
    });
    const gen = fakeService({
      'POST /feedback': () => ({ success: true, recorded: true }),
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: recipeSave.binding, RECIPE_GEN: gen.binding }));
    const args = {
      name: 'Weeknight Miso Udon',
      ingredients: ['2 packs udon', '2 tbsp white miso'],
      instructions: ['Boil udon.', 'Stir in miso broth.'],
      recipe_yield: 2,
      tags: ['quick', 'japanese'],
      generation_trace_id: 'trace-mcp-123',
    };

    const first = await callTool(client, 'recipe_save', args);
    expect(first.isError).toBe(false);
    expect(first.data).toMatchObject({
      recipe_id: 'saved-id-1',
      already_saved: false,
      name: 'Weeknight Miso Udon',
      feedback_recorded: true,
      share_url: 'https://recipe.example.test/recipe/saved-id-1',
    });
    expect(first.data.url).toMatch(/^https:\/\/seasoned\.app\/mcp\//);
    expect(first.summary).toContain('Give this link to the user');
    expect(recipeSave.calls[0].authorization).toMatch(/^Bearer /);
    expect((recipeSave.calls[0].body as any).options).toEqual({ overwrite: false });
    // Storage identifier stays seasoned.app for id stability; agents must not open it.
    expect((recipeSave.calls[0].body as any).recipe.url).toMatch(/^https:\/\/seasoned\.app\/mcp\//);
    expect(gen.calls).toHaveLength(1);
    expect(gen.calls[0]).toMatchObject({
      path: '/feedback',
      body: { traceId: 'trace-mcp-123', event: 'recipe_saved', surface: 'mcp', recipeId: 'saved-id-1' },
    });

    const second = await callTool(client, 'recipe_save', args);
    expect(second.isError).toBe(false);
    expect(second.data).toMatchObject({ recipe_id: 'saved-id-1', already_saved: true });
    expect(gen.calls).toHaveLength(1); // duplicate 409 save does not double-report feedback

    // Feedback network failure never breaks recipe_save
    const throwingGen = { fetch: async () => { throw new Error('feedback down'); } } as unknown as Fetcher;
    const singleSave = fakeService({
      'POST /recipe/save': () => jsonResponse({ success: true, id: 'saved-id-2' }, 200),
    });
    const resilientClient = await connect(makeEnv({ RECIPE_SAVE: singleSave.binding, RECIPE_GEN: throwingGen }));
    const res = await callTool(resilientClient, 'recipe_save', { ...args, generation_trace_id: 'trace-err' });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ recipe_id: 'saved-id-2', feedback_recorded: false });
  });
});
