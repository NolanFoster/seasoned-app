import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { connect, makeEnv, tokenFor } from './helpers';
import { TOOL_SCOPES } from '../src/scopes';

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
};

async function post(body: unknown, headers: Record<string, string> = {}, env = makeEnv()) {
  return worker.fetch(new Request('https://mcp.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  }), env);
}

describe('HTTP surface', () => {
  it('serves a health check without auth', async () => {
    const response = await worker.fetch(new Request('https://mcp.test/health'), makeEnv());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', server: { name: 'seasoned' } });
  });

  it('answers unknown paths with 404 and preflight with CORS', async () => {
    expect((await worker.fetch(new Request('https://mcp.test/nope'), makeEnv())).status).toBe(404);
    const preflight = await worker.fetch(new Request('https://mcp.test/mcp', { method: 'OPTIONS' }), makeEnv());
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });

  it('requires a valid Seasoned token', async () => {
    const missing = await post(initialize);
    expect(missing.status).toBe(401);
    expect(missing.headers.get('WWW-Authenticate')).toContain('Bearer');

    const forged = await post(initialize, { Authorization: `Bearer ${await tokenFor('user-a', { secret: 'some-other-secret-that-is-long-enough' })}` });
    expect(forged.status).toBe(401);

    const expired = await post(initialize, { Authorization: `Bearer ${await tokenFor('user-a', { expiresIn: '-1m' })}` });
    expect(expired.status).toBe(401);
  });

  it('reports a missing JWT secret as a deployment fault (503), not a caller fault', async () => {
    const response = await post(initialize, { Authorization: `Bearer ${await tokenFor()}` }, makeEnv({ JWT_SECRET: undefined }));
    expect(response.status).toBe(503);
  });

  it('initializes with server instructions over plain JSON', async () => {
    const response = await post(initialize, { Authorization: `Bearer ${await tokenFor()}` });
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const body = await response.json() as any;
    expect(body.result.serverInfo).toMatchObject({ name: 'seasoned' });
    expect(body.result.instructions).toContain('pantry_record_usage is two-step');
    expect(body.result.instructions).toContain('Sharing recipes is human-in-the-loop');
    expect(body.result.instructions).toContain('seasoned.app/mcp');
  });
});

describe('tool catalog', () => {
  it('lists every tool with annotations a client can gate on', async () => {
    const client = await connect(makeEnv());
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    expect(Object.keys(byName).sort()).toEqual([
      'grocery_add_items', 'grocery_build_from_plan', 'grocery_list_get', 'grocery_mark_purchased',
      'grocery_remove_items', 'grocery_set_checked', 'grocery_update_item',
      'meal_plan_add', 'meal_plan_generate', 'meal_plan_get', 'meal_plan_move', 'meal_plan_remove',
      'pantry_add_items', 'pantry_batch_update_items', 'pantry_delete_item', 'pantry_history', 'pantry_list', 'pantry_plan_for_recipe', 'pantry_record_usage', 'pantry_update_item',
      'recipe_adapt', 'recipe_archive', 'recipe_generate', 'recipe_get', 'recipe_note_add', 'recipe_note_delete', 'recipe_note_update', 'recipe_notes_list', 'recipe_pairings', 'recipe_restore', 'recipe_save', 'recipe_share_link', 'recipe_update', 'recipes_cookable', 'recipes_search',
    ]);
    // A tool missing from TOOL_SCOPES is hidden from every OAuth client.
    expect(Object.keys(TOOL_SCOPES).sort()).toEqual(Object.keys(byName).sort());
    for (const name of ['pantry_list', 'pantry_plan_for_recipe', 'grocery_list_get', 'meal_plan_get', 'recipes_search', 'recipes_cookable', 'recipe_get', 'recipe_share_link', 'pantry_history']) {
      expect(byName[name].annotations?.readOnlyHint).toBe(true);
    }
    for (const name of ['recipe_update', 'recipe_archive', 'recipe_restore']) {
      // Reversible or field-level edits: clients should not treat them as destructive.
      expect(byName[name].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    }
    for (const name of ['pantry_record_usage', 'pantry_delete_item', 'grocery_remove_items', 'meal_plan_remove', 'recipe_note_delete']) {
      expect(byName[name].annotations?.destructiveHint).toBe(true);
    }
    // Verify pantry_update_item exposes scalar JSON Schema types (not nullable anyOf/OBJECT).
    const updateProps = byName.pantry_update_item.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(updateProps.quantity.type).toBe('number');
    expect(updateProps.unit.type).toBe('string');
    expect(updateProps.expires_on.type).toBe('string');
    expect(updateProps.clear_fields.type).toBe('array');
    expect(byName.pantry_batch_update_items.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    const batchItem = (byName.pantry_batch_update_items.inputSchema.properties as any).updates.items.properties;
    expect(batchItem.id.type).toBe('integer');
    expect(batchItem.quantity.type).toBe('number');
    expect(batchItem.clear_fields.type).toBe('array');
    const adaptProps = byName.recipe_adapt.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(adaptProps.elevation_style).toMatchObject({
      type: 'string',
      enum: ['chef_polish', 'faster_smarter', 'modern_precision', 'restaurant_depth'],
    });
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(30);
      expect(tool.inputSchema.type).toBe('object');
    }
    await client.close();
  });

  it('rejects arguments that fail the input schema without calling a backend', async () => {
    const client = await connect(makeEnv());
    const result = await client.callTool({ name: 'pantry_add_items', arguments: { items: [] } });
    expect(result.isError).toBe(true);
    await client.close();
  });
});
