/**
 * Batch pantry update (PATCH /me/pantry-items with `{ updates }`), checked against a real SQLite
 * engine: per-item results, partial failures, normalization shared with the single-item PATCH,
 * and isolation between users.
 */
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import app from '../../src/index';
import { MAX_PANTRY_BATCH_UPDATES, PantryService } from '../../src/services/pantry';
import { SqliteD1 } from '../helpers/sqlite-d1';

const SECRET = 'test-secret-that-is-long-enough-for-hs256';

type Seed = { id: number; name: string; quantity?: number | null; unit?: string | null; location?: string; expires_on?: string | null; user?: string };

function seed(db: SqliteD1, rows: Seed[]) {
  for (const row of rows) {
    db.raw.prepare('INSERT INTO pantry_items (id, user_id, name, quantity, unit, location, expires_on) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.user ?? 'user-a', row.name, row.quantity ?? null, row.unit ?? null, row.location ?? 'pantry', row.expires_on ?? null);
  }
}

function stored(db: SqliteD1, id: number) {
  return db.rows('SELECT name, quantity, unit, location, expires_on, tags FROM pantry_items WHERE id = ?', id)[0];
}

async function token(scopes?: string[]) {
  const jwt = new SignJWT({ email: 'user-a@example.com', ...(scopes ? { scope: scopes.join(' '), act: { sub: 'mcp:test' } } : {}) })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject('user-a')
    .setIssuer('auth-worker.nolanfoster.workers.dev')
    .setAudience('seasoned-app')
    .setIssuedAt()
    .setExpirationTime('5m');
  return jwt.sign(new TextEncoder().encode(SECRET));
}

async function batch(db: SqliteD1, body: unknown, { scopes, raw = false }: { scopes?: string[]; raw?: boolean } = {}) {
  const response = await app.fetch(new Request('https://example.test/me/pantry-items', {
    method: 'PATCH',
    headers: { authorization: `Bearer ${await token(scopes)}`, 'content-type': 'application/json' },
    body: raw ? String(body) : JSON.stringify(body),
  }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
  const parsed = await response.json();
  return { status: response.status, body: (typeof parsed === 'string' ? JSON.parse(parsed) : parsed) as any };
}

describe('PATCH /me/pantry-items (batch update)', () => {
  it('updates several items in one request and returns each result in order', async () => {
    const db = new SqliteD1();
    seed(db, [
      { id: 1, name: 'Milk', quantity: 1, unit: 'l', location: 'fridge' },
      { id: 2, name: 'Black beans', quantity: 2, unit: 'Cans' },
      { id: 3, name: 'Spinach', quantity: 1, expires_on: '2024-01-05' },
    ]);
    const { status, body } = await batch(db, { updates: [
      { id: 1, quantity: 3 },
      { id: 2, unit: 'Cans', location: 'other' },
      { id: 3, expires_on: null },
    ] });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.summary).toEqual({ requested: 3, updated: 3, failed: 0 });
    expect(body.data.results.map((r: any) => [r.index, r.id, r.status])).toEqual([[0, 1, 'updated'], [1, 2, 'updated'], [2, 3, 'updated']]);
    expect(body.data.results[0].item).toMatchObject({ id: 1, name: 'Milk', quantity: 3 });
    expect(stored(db, 1)).toMatchObject({ quantity: 3, unit: 'l', location: 'fridge' });
    // Same normalization as the single-item PATCH: unit spelling is cleaned, a cleared date stays cleared.
    expect(stored(db, 2)).toMatchObject({ unit: 'can', location: 'other' });
    expect(stored(db, 3)).toMatchObject({ expires_on: null });
  });

  it('reports failures per item and still applies the valid ones', async () => {
    const db = new SqliteD1();
    seed(db, [
      { id: 1, name: 'Milk', quantity: 1 },
      { id: 2, name: 'Rice', quantity: 2 },
      { id: 3, name: 'Eggs', quantity: 6 },
    ]);
    const { status, body } = await batch(db, { updates: [
      { id: 1, quantity: 5 },
      { id: 2, quantity: -1, expires_on: 'soon' },
      { id: 999, quantity: 1 },
      { id: 3 },
      { id: 'x', quantity: 1 },
      'nonsense',
      { id: 1, quantity: 9 },
    ] });
    expect(status).toBe(200);
    expect(body.data.summary).toEqual({ requested: 7, updated: 1, failed: 6 });
    const [ok, badFields, missing, empty, badId, notObject, repeat] = body.data.results;
    expect(ok).toMatchObject({ index: 0, id: 1, status: 'updated' });
    expect(badFields).toMatchObject({ index: 1, id: 2, status: 'failed', code: 'invalid' });
    expect(badFields.errors).toEqual(['quantity must be a non-negative number', 'expires_on must be a valid date in YYYY-MM-DD format']);
    expect(missing).toMatchObject({ index: 2, id: 999, status: 'failed', code: 'not_found' });
    expect(empty).toMatchObject({ index: 3, id: 3, status: 'failed', code: 'invalid', errors: ['Provide at least one field to update'] });
    expect(badId).toMatchObject({ index: 4, id: null, status: 'failed', code: 'invalid', errors: ['id must be a positive integer'] });
    expect(notObject).toMatchObject({ index: 5, id: null, status: 'failed', code: 'invalid' });
    expect(repeat).toMatchObject({ index: 6, id: 1, status: 'failed', code: 'duplicate_id' });
    // The first edit stands, the repeat never ran, and the rejected rows are untouched.
    expect(stored(db, 1)).toMatchObject({ quantity: 5 });
    expect(stored(db, 2)).toMatchObject({ quantity: 2, expires_on: null });
    expect(stored(db, 3)).toMatchObject({ quantity: 6 });
  });

  it('never touches another user\'s items and reports them as not found', async () => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Mine', quantity: 1 }, { id: 2, name: 'Theirs', quantity: 1, user: 'user-b' }]);
    const { body } = await batch(db, { updates: [{ id: 2, quantity: 50 }, { id: 1, quantity: 2 }] });
    expect(body.data.results.map((r: any) => r.status)).toEqual(['failed', 'updated']);
    expect(body.data.results[0].code).toBe('not_found');
    expect(stored(db, 2)).toMatchObject({ quantity: 1 });
  });

  it('reports a database error on one item without failing the others', async () => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Milk', quantity: 1 }, { id: 2, name: 'Rice', quantity: 1 }]);
    db.beforeStatement(/UPDATE pantry_items/, () => { throw new Error('disk I/O error: secret detail'); }, { once: true });
    const { status, body } = await batch(db, { updates: [{ id: 1, quantity: 2 }, { id: 2, quantity: 2 }] });
    expect(status).toBe(200);
    expect(body.data.results[0]).toMatchObject({ status: 'failed', code: 'update_failed', errors: ['The update could not be saved; try again'] });
    expect(JSON.stringify(body)).not.toContain('secret detail');
    expect(body.data.results[1]).toMatchObject({ status: 'updated' });
    expect(stored(db, 2)).toMatchObject({ quantity: 2 });
  });

  it.each([
    ['a missing updates list', {}],
    ['a non-array updates', { updates: { id: 1 } }],
    ['an empty list', { updates: [] }],
    ['an array body', [{ id: 1, quantity: 1 }]],
    ['too many updates', { updates: Array.from({ length: MAX_PANTRY_BATCH_UPDATES + 1 }, (_, i) => ({ id: i + 1, quantity: 1 })) }],
  ])('rejects %s with 400 and writes nothing', async (_label, payload) => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Milk', quantity: 1 }]);
    const { status, body } = await batch(db, payload);
    expect(status).toBe(400);
    expect(body).toMatchObject({ success: false, message: 'Invalid pantry batch update' });
    expect(body.errors).toHaveLength(1);
    expect(stored(db, 1)).toMatchObject({ quantity: 1 });
  });

  it('accepts exactly the maximum batch size', async () => {
    const db = new SqliteD1();
    const rows = Array.from({ length: MAX_PANTRY_BATCH_UPDATES }, (_, i) => ({ id: i + 1, name: `Item ${i + 1}`, quantity: 1 }));
    seed(db, rows);
    const { body } = await batch(db, { updates: rows.map((row) => ({ id: row.id, quantity: 2 })) });
    expect(body.data.summary).toEqual({ requested: MAX_PANTRY_BATCH_UPDATES, updated: MAX_PANTRY_BATCH_UPDATES, failed: 0 });
  });

  it('answers malformed JSON with 400 invalid_json and requires authentication', async () => {
    const db = new SqliteD1();
    const malformed = await batch(db, '{not json', { raw: true });
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_json');

    const anonymous = await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updates: [{ id: 1, quantity: 1 }] }),
    }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
    expect(anonymous.status).toBe(401);
  });

  it('requires the pantry:write scope for scoped agent tokens', async () => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Milk', quantity: 1 }]);
    const denied = await batch(db, { updates: [{ id: 1, quantity: 2 }] }, { scopes: ['pantry:read'] });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'forbidden_scope', requiredScope: 'pantry:write' });
    expect(stored(db, 1)).toMatchObject({ quantity: 1 });

    const allowed = await batch(db, { updates: [{ id: 1, quantity: 2 }] }, { scopes: ['pantry:write'] });
    expect(allowed.status).toBe(200);
    expect(stored(db, 1)).toMatchObject({ quantity: 2 });
  });

  it('ignores fields that are not pantry columns, so a batch cannot reassign ownership', async () => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Milk', quantity: 1 }]);
    const payload = '{"updates":[{"id":1,"quantity":2,"user_id":"user-b","created_at":"1999-01-01","__proto__":{"admin":true}}]}';
    const { body } = await batch(db, payload, { raw: true });
    expect(body.data.results[0]).toMatchObject({ status: 'updated', item: { user_id: 'user-a', quantity: 2 } });
    expect(db.rows('SELECT user_id FROM pantry_items WHERE id = 1')[0].user_id).toBe('user-a');
    expect(({} as any).admin).toBeUndefined();
  });

  it('caps tag processing at the stored maximum', async () => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Milk', quantity: 1 }]);
    const tags = Array.from({ length: 5000 }, (_, i) => `tag ${i}`);
    const { body } = await batch(db, { updates: [{ id: 1, tags }] });
    expect(body.data.results[0].item.tags).toEqual(tags.slice(0, 20));
  });

  it('is served by PantryService.batchUpdateItems with the same results', async () => {
    const db = new SqliteD1();
    seed(db, [{ id: 1, name: 'Milk', quantity: 1 }]);
    const outcome = await new PantryService(db as never).batchUpdateItems('user-a', [{ id: 1, name: 'WHOLE MILK' }, { id: 2, name: 'x' }]);
    expect(outcome.summary).toEqual({ requested: 2, updated: 1, failed: 1 });
    expect(outcome.results[1]).toMatchObject({ status: 'failed', code: 'not_found' });
  });
});
