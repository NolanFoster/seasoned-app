// Recipe archive / restore / edit through the real worker, real JWT verification
// and the real RecipeSaver Durable Object over an in-memory KV.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker, { RecipeSaver } from '../src/index.js';
import { JWT_AUDIENCE, JWT_ISSUER } from '../src/auth.js';
import { generateRecipeId } from '../../shared/kv-storage.js';

vi.mock('../../shared/kv-storage.js', () => ({
  compressData: vi.fn().mockImplementation(async (data) => JSON.stringify(data)),
  decompressData: vi.fn().mockImplementation(async (data) => JSON.parse(data)),
  generateRecipeId: vi.fn()
}));

const SECRET = 'test-jwt-secret-for-recipe-save-worker-32b';
const INTERNAL = 'internal-clipper-secret';

const b64 = (value) => btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function jwt(payload) {
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({
    iss: JWT_ISSUER, aud: JWT_AUDIENCE, exp: Math.floor(Date.now() / 1000) + 600, ...payload
  }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${body}`)));
  let binary = '';
  for (const byte of sig) binary += String.fromCharCode(byte);
  return `${header}.${body}.${b64(binary)}`;
}

const userToken = (sub) => jwt({ sub });
const agentToken = (sub, scope) => jwt({ sub, scope, act: { sub: 'seasoned-mcp' } });

describe('recipe archive, restore and edit', () => {
  let env;
  let kv;
  let saver;
  let searchCalls;
  let alice;
  let bob;

  const call = (path, { method = 'POST', body, token, headers = {} } = {}) => worker.fetch(new Request(`https://save.test${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env, { waitUntil: vi.fn() });

  const json = async (response) => ({ status: response.status, body: await response.json() });
  const stored = (id) => JSON.parse(kv.get(id));
  const seed = (id, record) => kv.set(id, JSON.stringify({ id, version: 1, title: 'Seeded', ingredients: ['1 egg'], instructions: ['Cook.'], ...record }));
  const saveAs = async (token, url, extra = {}) => json(await call('/recipe/save', {
    token,
    body: { recipe: { url, title: 'Classic Sloppy Joe', ingredients: ['1 lb beef'], instructions: ['Brown the beef.'], ...extra }, options: { overwrite: false } }
  }));
  const searchWrites = (method) => searchCalls.filter(([url, init]) => String(url).includes('/api/nodes') && (init?.method || 'GET') === method);

  beforeEach(async () => {
    kv = new Map();
    searchCalls = [];
    vi.mocked(generateRecipeId).mockImplementation(async (url) => `id-${String(url).split('/').pop()}`);
    global.fetch = vi.fn(async (url, init) => {
      searchCalls.push([url, init]);
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
    });
    const operations = new Map();
    const state = {
      id: { toString: () => 'do-test' },
      storage: { get: async (key) => operations.get(key), put: async (key, value) => { operations.set(key, value); },
        list: async ({ prefix }) => new Map([...operations].filter(([key]) => key.startsWith(prefix)))
      },
      blockConcurrencyWhile: async (fn) => fn()
    };
    env = {
      ...createMockEnv(),
      JWT_SECRET: SECRET,
      INTERNAL_API_TOKEN: INTERNAL,
      SEARCH_DB_INTERNAL_TOKEN: 'search-token',
      ENVIRONMENT: 'production',
      RECIPE_STORAGE: {
        get: async (key) => kv.get(key) ?? null,
        put: async (key, value) => { kv.set(key, value); },
        delete: async (key) => { kv.delete(key); }
      },
      EMBEDDING_QUEUE: { sendBatch: vi.fn().mockResolvedValue(undefined) }
    };
    saver = new RecipeSaver(state, env);
    saver.processRecipeImages = vi.fn(async (recipe) => recipe);
    saver.calculateAndAddNutrition = vi.fn(async (recipe) => ({ ...recipe, nutrition: { calories: 100 } }));
    env.RECIPE_SAVER = { idFromName: vi.fn(() => 'do'), get: vi.fn(() => ({ fetch: (request) => saver.fetch(request) })) };
    alice = await userToken('alice');
    bob = await userToken('bob');
  });

  describe('my recipes', () => {
    const mine = async (token, query = '', headers) => json(await call(`/api/my-recipes${query}`, { method: 'GET', token, headers }));
    const ids = (result) => result.body.recipes.map((recipe) => recipe.id);

    it('lists only what the signed-in user saved, newest first, without private fields', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await saveAs(alice, 'https://example.com/first');
        vi.advanceTimersByTime(1000);
        await saveAs(alice, 'https://example.com/second');
        await saveAs(bob, 'https://example.com/bobs');
      } finally {
        vi.useRealTimers();
      }

      const result = await mine(alice);
      expect(result.status).toBe(200);
      expect(ids(result)).toEqual(['id-second', 'id-first']);
      expect(result.body.nextOffset).toBeNull();
      expect(result.body.recipes[0].title).toBe('Classic Sloppy Joe');
      expect(result.body.recipes[0].ownerId).toBeUndefined();
    });

    it('lists a recipe someone else had already saved', async () => {
      await saveAs(alice, 'https://example.com/shared');
      expect((await saveAs(bob, 'https://example.com/shared')).body.success).toBe(false);

      expect(ids(await mine(bob))).toEqual(['id-shared']);
      expect(stored('id-shared').ownerId).toBe('alice');
    });

    it('hides archived and deleted recipes, and shows restored ones again', async () => {
      await saveAs(alice, 'https://example.com/kept');
      await saveAs(alice, 'https://example.com/gone');
      kv.delete('id-gone');
      await call('/recipe/archive', { token: alice, body: { recipeId: 'id-kept' } });
      expect(ids(await mine(alice))).toEqual([]);

      await call('/recipe/restore', { token: alice, body: { recipeId: 'id-kept' } });
      expect(ids(await mine(alice))).toEqual(['id-kept']);
    });

    it('pages through the list', async () => {
      for (const name of ['a', 'b', 'c']) await saveAs(alice, `https://example.com/${name}`);

      const first = await mine(alice, '?limit=2');
      const second = await mine(alice, `?limit=2&offset=${first.body.nextOffset}`);
      expect(first.body.nextOffset).toBe(2);
      expect(second.body.nextOffset).toBeNull();
      expect([...ids(first), ...ids(second)].sort()).toEqual(['id-a', 'id-b', 'id-c']);
    });

    it('requires sign-in and never trusts a client-supplied identity', async () => {
      await saveAs(alice, 'https://example.com/private');
      const spoof = { 'X-Seasoned-User': 'alice' };

      expect((await mine(undefined, '', spoof)).status).toBe(401);
      expect((await json(await call('/recipe/mine', { method: 'GET', headers: spoof }))).status).toBe(401);
      expect(ids(await mine(bob, '', spoof))).toEqual([]);
    });

    it('still saves the recipe when the list entry cannot be written', async () => {
      const put = saver.state.storage.put;
      saver.state.storage.put = async (key, value) => {
        if (key.startsWith('saved:')) throw new Error('storage down');
        return put(key, value);
      };
      expect((await saveAs(alice, 'https://example.com/resilient')).body.success).toBe(true);
      expect(kv.has('id-resilient')).toBe(true);
    });
  });

  describe('ownership', () => {
    it('records the saving user as owner without ever returning the owner id', async () => {
      const saved = await saveAs(alice, 'https://example.com/sloppy-joe');

      expect(saved.status).toBe(200);
      expect(stored('id-sloppy-joe').ownerId).toBe('alice');
      expect(saved.body.recipe.ownerId).toBeUndefined();

      const read = await json(await call('/api/recipes/id-sloppy-joe', { method: 'GET' }));
      expect(read.status).toBe(200);
      expect(read.body.title).toBe('Classic Sloppy Joe');
      expect(read.body.ownerId).toBeUndefined();
    });

    it('ignores owner and archive fields supplied in a saved recipe', async () => {
      await saveAs(alice, 'https://example.com/sneaky', { ownerId: 'bob', archivedAt: '2020-01-01T00:00:00.000Z', archivedBy: 'bob' });

      const record = stored('id-sneaky');
      expect(record.ownerId).toBe('alice');
      expect(record.archivedAt).toBeUndefined();
      expect(record.archivedBy).toBeUndefined();
    });

    it('does not let a client choose its own identity header', async () => {
      await saveAs(alice, 'https://example.com/mine');

      const spoof = await json(await call('/recipe/update', {
        method: 'PUT',
        token: bob,
        headers: { 'X-Seasoned-User': 'alice', 'X-Seasoned-Auth-Mode': 'internal' },
        body: { recipeId: 'id-mine', updates: { title: 'Hijacked' } }
      }));

      expect(spoof.status).toBe(403);
      expect(stored('id-mine').title).toBe('Classic Sloppy Joe');
    });

    it('blocks an overwrite save by someone else and keeps the owner on the owner\'s overwrite', async () => {
      await saveAs(alice, 'https://example.com/overwrite');
      const overwrite = async (token) => json(await call('/recipe/save', {
        token,
        body: { recipe: { url: 'https://example.com/overwrite', title: 'Replaced', ingredients: ['x'], instructions: ['y'] }, options: { overwrite: true } }
      }));

      expect((await overwrite(bob)).status).toBe(403);
      expect(stored('id-overwrite').title).toBe('Classic Sloppy Joe');

      expect((await overwrite(alice)).status).toBe(200);
      expect(stored('id-overwrite')).toMatchObject({ title: 'Replaced', ownerId: 'alice' });
    });

    it('leaves recipes saved before ownership was recorded editable by any signed-in user', async () => {
      seed('legacy', { title: 'Old recipe' });

      const edited = await json(await call('/recipe/update', { method: 'PUT', token: bob, body: { recipeId: 'legacy', updates: { title: 'Old recipe (fixed)' } } }));

      expect(edited.status).toBe(200);
      expect(stored('legacy').title).toBe('Old recipe (fixed)');
    });
  });

  describe('editing', () => {
    beforeEach(async () => { await saveAs(alice, 'https://example.com/edit-me'); });

    it('lets the owner fix fields, bumps the version and re-syncs the search index', async () => {
      const edited = await json(await call('/recipe/update', {
        method: 'PUT',
        token: alice,
        body: { recipeId: 'id-edit-me', updates: { title: 'Classic Sloppy Joes', ingredients: ['1 lb ground beef', '1 onion'], instructions: ['Brown the beef.', 'Simmer.'] } }
      }));

      expect(edited.status).toBe(200);
      expect(edited.body.recipe).toMatchObject({ title: 'Classic Sloppy Joes', version: 2 });
      expect(edited.body.recipe.ownerId).toBeUndefined();
      expect(stored('id-edit-me')).toMatchObject({ title: 'Classic Sloppy Joes', ingredients: ['1 lb ground beef', '1 onion'], ownerId: 'alice' });

      const synced = JSON.parse(searchWrites('POST').at(-1)[1].body);
      expect(synced).toMatchObject({ id: 'id-edit-me', properties: { title: 'Classic Sloppy Joes' } });
    });

    it('refuses to let an edit rewrite ids, ownership, versions or archive state', async () => {
      const edited = await json(await call('/recipe/update', {
        method: 'PUT',
        token: alice,
        body: { recipeId: 'id-edit-me', updates: { title: 'Fine', id: 'other', ownerId: 'bob', version: 99, createdAt: '1999-01-01', archivedAt: '2020-01-01' } }
      }));

      expect(edited.status).toBe(200);
      expect(stored('id-edit-me')).toMatchObject({ id: 'id-edit-me', ownerId: 'alice', version: 2, title: 'Fine' });
      expect(stored('id-edit-me').archivedAt).toBeUndefined();
      expect(stored('id-edit-me').createdAt).not.toBe('1999-01-01');
    });

    it('rejects an edit by someone who does not own the recipe', async () => {
      const edited = await json(await call('/recipe/update', { method: 'PUT', token: bob, body: { recipeId: 'id-edit-me', updates: { title: 'Mine now' } } }));

      expect(edited.status).toBe(403);
      expect(edited.body).toMatchObject({ success: false, code: 'not_owner' });
      expect(stored('id-edit-me').title).toBe('Classic Sloppy Joe');
    });

    it.each([
      ['an empty title', { title: '   ' }],
      ['a non-text title', { title: 5 }],
      ['an overlong title', { title: 'x'.repeat(301) }],
      ['ingredients that are not a list', { ingredients: 'flour' }],
      ['instructions that are not a list', { instructions: 'mix' }],
      ['only protected fields', { ownerId: 'bob', version: 3 }],
      ['no fields', {}],
      ['updates that are not an object', 'title=Hacked'],
      ['updates given as a list', ['title']]
    ])('rejects %s with 400 and changes nothing', async (_label, updates) => {
      const edited = await json(await call('/recipe/update', { method: 'PUT', token: alice, body: { recipeId: 'id-edit-me', updates } }));

      expect(edited.status).toBe(400);
      expect(edited.body.success).toBe(false);
      expect(stored('id-edit-me').version).toBe(1);
    });

    it('rejects an edit made from a stale copy', async () => {
      await call('/recipe/update', { method: 'PUT', token: alice, body: { recipeId: 'id-edit-me', updates: { description: 'v2' } } });

      const stale = await json(await call('/recipe/update', {
        method: 'PUT', token: alice, body: { recipeId: 'id-edit-me', updates: { title: 'Stale' }, options: { expectedVersion: 1 } }
      }));
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: 'version_conflict', currentVersion: 2 });
      expect(stored('id-edit-me').title).toBe('Classic Sloppy Joe');

      const current = await json(await call('/recipe/update', {
        method: 'PUT', token: alice, body: { recipeId: 'id-edit-me', updates: { title: 'Current' }, options: { expectedVersion: 2 } }
      }));
      expect(current.status).toBe(200);
    });

    it('answers a missing recipe without creating one', async () => {
      const edited = await json(await call('/recipe/update', { method: 'PUT', token: alice, body: { recipeId: 'nope', updates: { title: 'X' } } }));

      expect(edited.status).toBe(400);
      expect(edited.body.error).toMatch(/not found/i);
      expect(kv.has('nope')).toBe(false);
    });
  });

  describe('archive and restore', () => {
    beforeEach(async () => { await saveAs(alice, 'https://example.com/dupe'); searchCalls.length = 0; });

    const archive = (token, recipeId = 'id-dupe') => call('/recipe/archive', { token, body: { recipeId } });
    const restore = (token, recipeId = 'id-dupe') => call('/recipe/restore', { token, body: { recipeId } });

    it('archives without deleting: the record stays, the search entry goes', async () => {
      const result = await json(await archive(alice));

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ success: true, id: 'id-dupe', archived: true, alreadyInState: false, searchSynced: true });
      expect(result.body.archivedAt).toEqual(expect.any(String));
      expect(stored('id-dupe')).toMatchObject({ title: 'Classic Sloppy Joe', archivedBy: 'alice', version: 2 });
      expect(searchWrites('DELETE')).toHaveLength(1);
      expect(String(searchWrites('DELETE')[0][0])).toContain('/api/nodes/id-dupe');
      expect(env.RECIPE_IMAGES.delete).not.toHaveBeenCalled();
    });

    it('still serves an archived recipe by id, flagged archived, so planned meals keep working', async () => {
      await archive(alice);

      const read = await json(await call('/api/recipes/id-dupe', { method: 'GET' }));

      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ title: 'Classic Sloppy Joe', archivedAt: expect.any(String) });
      expect(read.body.archivedBy).toBeUndefined();
      expect(read.body.ownerId).toBeUndefined();
    });

    it('is idempotent and re-syncs search on a repeat so a failed first attempt can heal', async () => {
      await archive(alice);
      const versionAfterFirst = stored('id-dupe').version;

      const again = await json(await archive(alice));

      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ archived: true, alreadyInState: true });
      expect(stored('id-dupe').version).toBe(versionAfterFirst);
      expect(searchWrites('DELETE')).toHaveLength(2);
    });

    it('reports when the search index could not be updated, and a retry repairs it', async () => {
      global.fetch = vi.fn(async () => ({ ok: false, status: 500, text: async () => 'down' }));
      const first = await json(await archive(alice));
      expect(first.body).toMatchObject({ success: true, archived: true, searchSynced: false });

      global.fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
      const retry = await json(await archive(alice));
      expect(retry.body).toMatchObject({ alreadyInState: true, searchSynced: true });
    });

    it('refuses edits to an archived recipe until it is restored', async () => {
      await archive(alice);

      const blocked = await json(await call('/recipe/update', { method: 'PUT', token: alice, body: { recipeId: 'id-dupe', updates: { title: 'Nope' } } }));
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('archived');
      expect(searchWrites('POST')).toHaveLength(0);

      await restore(alice);
      const allowed = await json(await call('/recipe/update', { method: 'PUT', token: alice, body: { recipeId: 'id-dupe', updates: { title: 'Fixed' } } }));
      expect(allowed.status).toBe(200);
    });

    it('restores: back in search, queued for embedding, archive markers cleared', async () => {
      await archive(alice);
      searchCalls.length = 0;

      const result = await json(await restore(alice));

      expect(result.body).toMatchObject({ success: true, archived: false, alreadyInState: false, searchSynced: true });
      expect(stored('id-dupe').archivedAt).toBeUndefined();
      expect(stored('id-dupe').archivedBy).toBeUndefined();
      expect(stored('id-dupe').ownerId).toBe('alice');
      expect(JSON.parse(searchWrites('POST')[0][1].body)).toMatchObject({ id: 'id-dupe', type: 'recipe', properties: { title: 'Classic Sloppy Joe' } });
      expect(env.EMBEDDING_QUEUE.sendBatch).toHaveBeenLastCalledWith([{ body: 'id-dupe' }]);
    });

    it('still restores when the embedding queue is unavailable', async () => {
      await archive(alice);
      env.EMBEDDING_QUEUE.sendBatch.mockRejectedValueOnce(new Error('queue down'));

      const result = await json(await restore(alice));

      expect(result.status).toBe(200);
      expect(result.body.archived).toBe(false);
    });

    it('treats restoring a recipe that is not archived as a no-op', async () => {
      const result = await json(await restore(alice));

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ archived: false, alreadyInState: true });
      expect(stored('id-dupe').version).toBe(1);
    });

    it('rejects archive and restore by someone who does not own the recipe', async () => {
      expect((await json(await archive(bob))).status).toBe(403);
      expect(stored('id-dupe').archivedAt).toBeUndefined();

      await archive(alice);
      expect((await json(await restore(bob))).status).toBe(403);
      expect(stored('id-dupe').archivedAt).toEqual(expect.any(String));
    });

    it('lets the internal service token archive an owned recipe', async () => {
      const result = await json(await call('/recipe/archive', { body: { recipeId: 'id-dupe' }, headers: { 'X-Internal-Auth': INTERNAL } }));

      expect(result.status).toBe(200);
      expect(stored('id-dupe').archivedAt).toEqual(expect.any(String));
    });

    it('answers 404 for an unknown recipe and 400 without an id', async () => {
      expect((await json(await archive(alice, 'missing'))).status).toBe(404);
      expect((await json(await call('/recipe/archive', { token: alice, body: {} }))).status).toBe(400);
      expect((await json(await call('/recipe/restore', { token: alice, body: { recipeId: 7 } }))).status).toBe(400);
    });

    it('lets legacy recipes without an owner be archived by any signed-in user, and stamps no owner', async () => {
      seed('legacy', { title: 'Test AI Recipe' });

      const result = await json(await archive(bob, 'legacy'));

      expect(result.status).toBe(200);
      expect(stored('legacy')).toMatchObject({ archivedBy: 'bob' });
      expect(stored('legacy').ownerId).toBeUndefined();
    });
  });

  describe('authentication and scopes', () => {
    beforeEach(async () => { await saveAs(alice, 'https://example.com/guarded'); });

    it.each([
      ['PUT', '/recipe/update', { recipeId: 'id-guarded', updates: { title: 'X' } }],
      ['POST', '/recipe/archive', { recipeId: 'id-guarded' }],
      ['POST', '/recipe/restore', { recipeId: 'id-guarded' }]
    ])('requires a token for %s %s', async (method, path, body) => {
      const response = await call(path, { method, body });

      expect(response.status).toBe(401);
    });

    it.each([
      ['PUT', '/recipe/update', { recipeId: 'id-guarded', updates: { title: 'X' } }],
      ['POST', '/recipe/archive', { recipeId: 'id-guarded' }],
      ['POST', '/recipe/restore', { recipeId: 'id-guarded' }]
    ])('rejects an agent token without recipes:write on %s %s', async (method, path, body) => {
      const token = await agentToken('alice', 'recipes:read pantry:write');

      const response = await json(await call(path, { method, token, body }));

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'forbidden_scope', requiredScope: 'recipes:write' });
      expect(stored('id-guarded').version).toBe(1);
    });

    it('accepts an agent token with recipes:write for its own user\'s recipe, and still checks ownership', async () => {
      const aliceAgent = await agentToken('alice', 'recipes:read recipes:write');
      const bobAgent = await agentToken('bob', 'recipes:read recipes:write');

      expect((await json(await call('/recipe/archive', { token: bobAgent, body: { recipeId: 'id-guarded' } }))).status).toBe(403);
      expect((await json(await call('/recipe/archive', { token: aliceAgent, body: { recipeId: 'id-guarded' } }))).status).toBe(200);
    });
  });

  describe('hard delete and batch writes honor ownership', () => {
    beforeEach(async () => { await saveAs(alice, 'https://example.com/kept'); });

    it('does not let another user hard-delete', async () => {
      const denied = await json(await call('/recipe/delete', { method: 'DELETE', token: bob, body: { recipeId: 'id-kept' } }));

      expect(denied.status).toBe(403);
      expect(kv.has('id-kept')).toBe(true);
    });

    it('lets the owner hard-delete', async () => {
      const done = await json(await call('/recipe/delete', { method: 'DELETE', token: alice, body: { recipeId: 'id-kept' } }));

      expect(done.status).toBe(200);
      expect(kv.has('id-kept')).toBe(false);
    });

    it('applies ownership to batched updates and deletes', async () => {
      const batch = await json(await call('/batch', {
        token: bob,
        body: { operations: [
          { id: 'u', type: 'update', data: { recipeId: 'id-kept', updates: { title: 'Mine now' } } },
          { id: 'd', type: 'delete', data: { recipeId: 'id-kept' } }
        ] }
      }));

      expect(batch.body.results.map((r) => r.success)).toEqual([false, false]);
      expect(kv.has('id-kept')).toBe(true);
      expect(stored('id-kept').title).toBe('Classic Sloppy Joe');

      // A forged identity header on the batch request changes nothing: the verified token decides.
      const spoofed = await json(await call('/batch', {
        token: bob,
        headers: { 'X-Seasoned-User': 'alice', 'X-Seasoned-Auth-Mode': 'internal' },
        body: { operations: [{ id: 'u', type: 'update', data: { recipeId: 'id-kept', updates: { title: 'Spoofed' } } }] }
      }));
      expect(spoofed.body.results[0].success).toBe(false);
      expect(stored('id-kept').title).toBe('Classic Sloppy Joe');

      const asOwner = await json(await call('/batch', {
        token: alice,
        body: { operations: [{ id: 'u', type: 'update', data: { recipeId: 'id-kept', updates: { title: 'Renamed' } } }] }
      }));
      expect(asOwner.body.results[0].success).toBe(true);
    });
  });
});
