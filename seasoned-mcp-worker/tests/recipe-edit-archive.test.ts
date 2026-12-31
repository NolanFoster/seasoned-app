import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server';
import { isToolAllowed } from '../src/scopes';
import { callTool, connect, fakeService, jsonResponse, makeEnv, tokenFor } from './helpers';

const stored = {
  id: 'r1',
  title: 'Classic Sloppy Joe',
  description: 'Messy and good.',
  ingredients: ['1 lb beef'],
  instructions: ['Brown the beef.'],
  prepTime: 'PT10M',
  cookTime: 'PT20M',
  servings: '4',
  version: 3,
};

/** The save worker as the MCP worker sees it. Handlers can be overridden per test. */
function recipeService(routes: Parameters<typeof fakeService>[0] = {}, recipe: Record<string, unknown> = stored) {
  return fakeService({
    'GET /api/recipes/r1': () => recipe,
    'PUT /recipe/update': ({ body }) => ({ success: true, id: body.recipeId, recipe: { ...recipe, ...body.updates, version: (recipe.version as number) + 1 } }),
    'POST /recipe/archive': () => ({ success: true, id: 'r1', archived: true, archivedAt: '2026-03-01T00:00:00.000Z', alreadyInState: false, version: 4, searchSynced: true }),
    'POST /recipe/restore': () => ({ success: true, id: 'r1', archived: false, alreadyInState: false, version: 5, searchSynced: true }),
    ...routes,
  });
}

const ARCHIVED = { ...stored, archivedAt: '2026-02-01T00:00:00.000Z' };
const writes = (service: ReturnType<typeof fakeService>) => service.calls.filter((call) => call.method !== 'GET');

describe('recipe_update', () => {
  it('maps fields onto the stored recipe, acts as the caller, and returns the edited recipe', async () => {
    const save = recipeService();
    const token = await tokenFor('user-a');
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }), token);

    const result = await callTool(client, 'recipe_update', {
      id: 'r1',
      name: 'Classic Sloppy Joes',
      ingredients: ['1 lb ground beef', '1 onion'],
      recipe_yield: 6,
      expected_version: 3,
    });

    expect(result.isError).toBe(false);
    expect(result.summary).toBe('Updated Classic Sloppy Joes (name, recipe_yield, ingredients).');
    expect(result.data.recipe).toMatchObject({ id: 'r1', name: 'Classic Sloppy Joes', ingredients: ['1 lb ground beef', '1 onion'], recipe_yield: '6' });
    expect(result.data.updated_fields).toEqual(['name', 'recipe_yield', 'ingredients']);
    expect(result.data.version).toBe(4);

    const put = writes(save)[0];
    expect(put).toMatchObject({ method: 'PUT', path: '/recipe/update' });
    expect(put.body).toEqual({
      recipeId: 'r1',
      updates: { title: 'Classic Sloppy Joes', ingredients: ['1 lb ground beef', '1 onion'], servings: '6' },
      options: { expectedVersion: 3 },
    });
    expect(put.authorization).toBe(`Bearer ${token}`);
  });

  it('sends only the fields it was given, and no version guard unless asked', async () => {
    const save = recipeService();
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    await callTool(client, 'recipe_update', { id: 'r1', instructions: ['Brown the beef.', 'Simmer 20 minutes.'] });

    expect(writes(save)[0].body).toEqual({ recipeId: 'r1', updates: { instructions: ['Brown the beef.', 'Simmer 20 minutes.'] } });
  });

  it('clears times and description with empty strings', async () => {
    const save = recipeService();
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    await callTool(client, 'recipe_update', { id: 'r1', prep_time: '', cook_time: '', description: '' });

    expect(writes(save)[0].body.updates).toEqual({ prepTime: null, cookTime: null, description: '' });
  });

  it('refuses to run with nothing to change, before touching the backend', async () => {
    const save = recipeService();
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_update', { id: 'r1' });

    expect(result.isError).toBe(true);
    expect(result.data.error.code).toBe('invalid_input');
    expect(save.calls).toHaveLength(0);
  });

  it.each([
    ['an empty ingredient list', { ingredients: [] }],
    ['a blank title', { name: '   ' }],
    ['a zero version', { name: 'X', expected_version: 0 }],
    ['an unknown-length step', { instructions: ['x'.repeat(2001)] }],
  ])('rejects %s at the schema', async (_label, args) => {
    const save = recipeService();
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await client.callTool({ name: 'recipe_update', arguments: { id: 'r1', ...args } });

    expect(result.isError).toBe(true);
    expect(save.calls).toHaveLength(0);
  });

  it('does not edit an archived recipe and says how to proceed', async () => {
    const save = recipeService({}, ARCHIVED);
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_update', { id: 'r1', name: 'New' });

    expect(result.isError).toBe(true);
    expect(result.data.error.code).toBe('conflict');
    expect(result.data.error.message).toContain('recipe_restore');
    expect(writes(save)).toHaveLength(0);
  });

  it('reports a recipe that does not exist', async () => {
    const save = recipeService({ 'GET /api/recipes/nope': () => jsonResponse({ error: 'Recipe not found' }, 404) });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_update', { id: 'nope', name: 'X' });

    expect(result.data.error.code).toBe('not_found');
    expect(writes(save)).toHaveLength(0);
  });

  it('reports a recipe the caller does not own as forbidden, not as bad input', async () => {
    const save = recipeService({
      'PUT /recipe/update': () => jsonResponse({ success: false, code: 'not_owner', error: 'Only the person who saved this recipe can change it' }, 403),
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_update', { id: 'r1', name: 'Mine now' });

    expect(result.isError).toBe(true);
    expect(result.data.error.code).toBe('forbidden');
    expect(result.data.error.message).toContain('Only the person who saved this recipe');
    expect(result.data.error.message).not.toMatch(/fix the input/i);
  });

  it('reports a stale expected_version as a conflict to re-read', async () => {
    const save = recipeService({
      'PUT /recipe/update': () => jsonResponse({ success: false, code: 'version_conflict', error: 'The recipe changed since it was read. Read it again and retry.', currentVersion: 4 }, 409),
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_update', { id: 'r1', name: 'Stale', expected_version: 3 });

    expect(result.data.error.code).toBe('conflict');
    expect(result.data.error.message).toContain('Read it again');
  });

  it('tells the user to sign in again when the session was rejected', async () => {
    const save = recipeService({ 'PUT /recipe/update': () => jsonResponse({ error: 'Invalid or expired authentication token' }, 401) });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    expect((await callTool(client, 'recipe_update', { id: 'r1', name: 'X' })).data.error.code).toBe('unauthorized');
  });
});

describe('recipe_archive and recipe_restore', () => {
  it('archives as the caller and reports what changed', async () => {
    const save = recipeService();
    const token = await tokenFor('user-a');
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }), token);

    const result = await callTool(client, 'recipe_archive', { id: 'r1' });

    expect(result.isError).toBe(false);
    expect(result.summary).toBe('Archived Classic Sloppy Joe.');
    expect(result.data).toEqual({
      recipe_id: 'r1',
      name: 'Classic Sloppy Joe',
      archived: true,
      archived_at: '2026-03-01T00:00:00.000Z',
      already_in_state: false,
      search_index_updated: true,
    });
    expect(writes(save)).toHaveLength(1);
    expect(writes(save)[0]).toMatchObject({ method: 'POST', path: '/recipe/archive', body: { recipeId: 'r1' }, authorization: `Bearer ${token}` });
  });

  it('is safe to repeat', async () => {
    const save = recipeService({
      'POST /recipe/archive': () => ({ success: true, id: 'r1', archived: true, archivedAt: '2026-03-01T00:00:00.000Z', alreadyInState: true, version: 4, searchSynced: true }),
    }, ARCHIVED);
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_archive', { id: 'r1' });

    expect(result.isError).toBe(false);
    expect(result.summary).toBe('Classic Sloppy Joe was already archived.');
    expect(result.data.already_in_state).toBe(true);
  });

  it('warns when the search index could not be updated, and says how to retry', async () => {
    const save = recipeService({
      'POST /recipe/archive': () => ({ success: true, id: 'r1', archived: true, alreadyInState: false, version: 4, searchSynced: false }),
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_archive', { id: 'r1' });

    expect(result.isError).toBe(false);
    expect(result.summary).toContain('call recipe_archive again');
    expect(result.data.search_index_updated).toBe(false);
  });

  it('restores an archived recipe', async () => {
    const save = recipeService({}, ARCHIVED);
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_restore', { id: 'r1' });

    expect(result.summary).toBe('Restored Classic Sloppy Joe.');
    expect(result.data).toMatchObject({ recipe_id: 'r1', archived: false, already_in_state: false, search_index_updated: true });
    expect(writes(save)[0]).toMatchObject({ method: 'POST', path: '/recipe/restore', body: { recipeId: 'r1' } });
  });

  it('reports restoring a recipe that was not archived as a no-op', async () => {
    const save = recipeService({
      'POST /recipe/restore': () => ({ success: true, id: 'r1', archived: false, alreadyInState: true, version: 3, searchSynced: true }),
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    const result = await callTool(client, 'recipe_restore', { id: 'r1' });

    expect(result.summary).toBe('Classic Sloppy Joe was not archived.');
  });

  it.each(['recipe_archive', 'recipe_restore'])('%s reports forbidden and unknown recipes distinctly', async (tool) => {
    const route = tool === 'recipe_archive' ? 'POST /recipe/archive' : 'POST /recipe/restore';
    const save = recipeService({
      [route]: () => jsonResponse({ success: false, code: 'not_owner', error: 'Only the person who saved this recipe can change it' }, 403),
      'GET /api/recipes/gone': () => jsonResponse({ error: 'Recipe not found' }, 404),
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));

    expect((await callTool(client, tool, { id: 'r1' })).data.error.code).toBe('forbidden');
    expect((await callTool(client, tool, { id: 'gone' })).data.error.code).toBe('not_found');
  });

  it('has no permanent delete tool', async () => {
    const client = await connect(makeEnv());
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toEqual(expect.arrayContaining(['recipe_update', 'recipe_archive', 'recipe_restore']));
    expect(names.filter((name) => /recipe.*(delete|remove)/.test(name))).toEqual(['recipe_note_delete']);
  });
});

describe('recipe_get', () => {
  it('returns the version to edit against, and flags archived recipes', async () => {
    const live = await connect(makeEnv({ RECIPE_SAVE: recipeService().binding }));
    const read = await callTool(live, 'recipe_get', { id: 'r1' });
    expect(read.data.version).toBe(3);
    expect(read.data.archived).toBeUndefined();
    expect(read.data.share_url).toBe('https://recipe.example.test/recipe/r1');
    expect(read.summary).toBe('Classic Sloppy Joe: 1 ingredient(s), 1 step(s).');

    const gone = await connect(makeEnv({ RECIPE_SAVE: recipeService({}, ARCHIVED).binding }));
    const archived = await callTool(gone, 'recipe_get', { id: 'r1' });
    expect(archived.data).toMatchObject({ archived: true, archived_at: '2026-02-01T00:00:00.000Z' });
    expect(archived.data.share_url).toBeUndefined();
    expect(archived.summary).toContain('archived');
  });
});

describe('recipe_share_link', () => {
  it('returns a human-openable view URL and refuses archived or missing recipes', async () => {
    const live = await connect(makeEnv({ RECIPE_SAVE: recipeService().binding }));
    const shared = await callTool(live, 'recipe_share_link', { id: 'r1' });
    expect(shared.isError).toBe(false);
    expect(shared.data).toMatchObject({
      recipe_id: 'r1',
      name: 'Classic Sloppy Joe',
      share_url: 'https://recipe.example.test/recipe/r1',
      human_in_the_loop: true,
    });
    expect(shared.summary).toContain('Give this link to the user');
    expect(shared.summary).toContain('https://recipe.example.test/recipe/r1'); // some clients show only the text
    expect(shared.data.guidance).toContain('seasoned.app/mcp');

    const archived = await callTool(
      await connect(makeEnv({ RECIPE_SAVE: recipeService({}, ARCHIVED).binding })),
      'recipe_share_link',
      { id: 'r1' },
    );
    expect(archived.isError).toBe(true);
    expect(archived.data.error.code).toBe('conflict');
    expect(archived.summary).toContain('archived');

    const missing = await callTool(live, 'recipe_share_link', { id: 'missing' });
    expect(missing.isError).toBe(true);
    expect(missing.data.error.code).toBe('not_found');

    const unconfigured = await callTool(
      await connect(makeEnv({ RECIPE_SAVE: recipeService().binding, RECIPE_VIEW_BASE_URL: undefined })),
      'recipe_share_link',
      { id: 'r1' },
    );
    expect(unconfigured.isError).toBe(true);
    expect(unconfigured.data.error.code).toBe('unavailable');
  });

  it.each([
    ['live', () => stored, 'https://recipe.example.test/recipe/r1'],
    ['archived', () => ({ ...stored, archivedAt: '2026-02-01T00:00:00.000Z' }), undefined],
    ['unreadable', () => jsonResponse({ error: 'down' }, 500), undefined],
  ])('recipe_save on an already saved, %s recipe only links to a page that opens', async (_state, read, expected) => {
    const save = fakeService({
      'POST /recipe/save': () => jsonResponse({ error: 'Recipe already exists', id: 'r1' }, 409),
      'GET /api/recipes/r1': read,
    });
    const client = await connect(makeEnv({ RECIPE_SAVE: save.binding }));
    const res = await callTool(client, 'recipe_save', { name: 'Classic Sloppy Joe', ingredients: ['1 lb beef'], instructions: ['Brown the beef.'] });
    expect(res.isError).toBe(false);
    expect(res.data.already_saved).toBe(true);
    expect(res.data.share_url).toBe(expected);
  });

  it('is available with recipes:read alone', async () => {
    expect(isToolAllowed('recipe_share_link', ['recipes:read'])).toBe(true);
    expect(isToolAllowed('recipe_share_link', ['recipes:write'])).toBe(false);
  });
});

describe('permissions', () => {
  it('requires recipes:write (plus recipes:read to edit) and nothing weaker', () => {
    expect(isToolAllowed('recipe_update', ['recipes:read', 'recipes:write'])).toBe(true);
    expect(isToolAllowed('recipe_update', ['recipes:write'])).toBe(false);
    expect(isToolAllowed('recipe_update', ['recipes:read'])).toBe(false);
    expect(isToolAllowed('recipe_archive', ['recipes:write'])).toBe(true);
    expect(isToolAllowed('recipe_archive', ['recipes:read', 'pantry:write'])).toBe(false);
    expect(isToolAllowed('recipe_restore', ['recipes:write'])).toBe(true);
    expect(isToolAllowed('recipe_restore', ['recipes:read'])).toBe(false);
    for (const tool of ['recipe_update', 'recipe_archive', 'recipe_restore']) {
      expect(isToolAllowed(tool, null)).toBe(true); // full-access session token
    }
  });

  async function toolsFor(scopes: string[] | null) {
    const server = createServer(makeEnv(), 'downstream-token', () => new Date(), scopes, 'user-a');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'scope-test', version: '1.0.0' });
    await client.connect(clientTransport);
    return (await client.listTools()).tools.map((tool) => tool.name);
  }

  it('hides the write tools from an OAuth client that only granted read access', async () => {
    const names = await toolsFor(['recipes:read']);
    expect(names).toContain('recipe_get');
    expect(names).toContain('recipe_share_link');
    for (const hidden of ['recipe_update', 'recipe_archive', 'recipe_restore']) expect(names).not.toContain(hidden);
  });

  it('shows archive and restore, but not edit, with recipes:write alone', async () => {
    const names = await toolsFor(['recipes:write']);
    expect(names).toEqual(expect.arrayContaining(['recipe_archive', 'recipe_restore']));
    expect(names).not.toContain('recipe_update');
  });

  it('shows all three with recipes:read and recipes:write', async () => {
    expect(await toolsFor(['recipes:read', 'recipes:write'])).toEqual(expect.arrayContaining(['recipe_update', 'recipe_archive', 'recipe_restore']));
  });

  it('does not reach the backend for a tool the grant does not include', async () => {
    const save = recipeService();
    const server = createServer(makeEnv({ RECIPE_SAVE: save.binding }), 'downstream-token', () => new Date(), ['recipes:read'], 'user-a');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'scope-test', version: '1.0.0' });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: 'recipe_archive', arguments: { id: 'r1' } }).catch((error) => ({ isError: true, error }));

    expect(result.isError).toBe(true);
    expect(save.calls).toHaveLength(0);
  });
});
