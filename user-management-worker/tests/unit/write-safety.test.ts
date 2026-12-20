/**
 * Write-safety guarantees checked against a real SQLite engine: concurrent
 * changes between a service's read and its write must never be silently lost,
 * and a malformed body must be a 400, never a retryable 500.
 */
import { SignJWT } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { MealPlanService, isStaleWrite } from '../../src/services/meal-plan';
import { PantryLedgerConflictError, PantryLedgerService } from '../../src/services/pantry-ledger';
import { SqliteD1 } from '../helpers/sqlite-d1';

const SECRET = 'test-secret-that-is-long-enough-for-hs256';

function seedPantry(db: SqliteD1, rows: Array<{ id: number; name: string; quantity: number | null; unit?: string }>, userId = 'user-a') {
  for (const row of rows) {
    db.raw.prepare('INSERT INTO pantry_items (id, user_id, name, quantity, unit) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, userId, row.name, row.quantity, row.unit ?? null);
  }
}

function quantityOf(db: SqliteD1, id: number): unknown {
  return db.rows('SELECT quantity FROM pantry_items WHERE id = ?', id)[0]?.quantity;
}

function eventCount(db: SqliteD1): number {
  return Number(db.rows('SELECT COUNT(*) AS n FROM pantry_ledger_events')[0].n);
}

let uuid = 0;
beforeEach(() => {
  uuid = 0;
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => `uuid-${++uuid}` as `${string}-${string}-${string}-${string}-${string}`);
});

describe('pantry ledger confirm on SQLite', () => {
  const cook = (lines: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'debit_cook', source: 'navigator', lines, ...extra });

  it('applies a cook and records one event without exposing a server session id', async () => {
    const db = new SqliteD1();
    seedPantry(db, [{ id: 7, name: 'Milk', quantity: 2, unit: 'l' }]);
    const result = await new PantryLedgerService(db as never).confirm('user-a', cook([
      { pantryItemId: 7, nameNorm: 'milk', qty: 0.5, unit: 'l', action: 'update', remainingQuantity: 1.5 },
    ]) as never);

    expect(result.alreadyApplied).toBeUndefined();
    expect(result.event.cook_session_id).toBeNull();
    expect(quantityOf(db, 7)).toBe(1.5);
    expect(eventCount(db)).toBe(1);
  });

  it('refuses, and writes nothing, when an item changes between review and write', async () => {
    const db = new SqliteD1();
    seedPantry(db, [{ id: 7, name: 'Milk', quantity: 2, unit: 'l' }]);
    // Another device's cook lands after this request read the item.
    db.beforeStatement(/INSERT OR IGNORE INTO pantry_ledger_events/, (raw) => {
      raw.prepare('UPDATE pantry_items SET quantity = 1 WHERE id = 7').run();
    });

    await expect(new PantryLedgerService(db as never).confirm('user-a', cook([
      { pantryItemId: 7, nameNorm: 'milk', qty: 1, unit: 'l', action: 'update', remainingQuantity: 1 },
    ]) as never)).rejects.toBeInstanceOf(PantryLedgerConflictError);

    expect(quantityOf(db, 7)).toBe(1);
    expect(eventCount(db)).toBe(0);
  });

  it('applies no line of a multi-line cook when any one item moved', async () => {
    const db = new SqliteD1();
    seedPantry(db, [
      { id: 1, name: 'Flour', quantity: 500, unit: 'g' },
      { id: 2, name: 'Eggs', quantity: 6 },
    ]);
    db.beforeStatement(/INSERT OR IGNORE INTO pantry_ledger_events/, (raw) => {
      raw.prepare('UPDATE pantry_items SET quantity = 4 WHERE id = 2').run();
    });

    await expect(new PantryLedgerService(db as never).confirm('user-a', cook([
      { pantryItemId: 1, nameNorm: 'flour', qty: 200, unit: 'g', action: 'update', remainingQuantity: 300 },
      { pantryItemId: 2, nameNorm: 'eggs', qty: 2, action: 'update', remainingQuantity: 4 },
    ]) as never)).rejects.toBeInstanceOf(PantryLedgerConflictError);

    expect(quantityOf(db, 1)).toBe(500);
    expect(eventCount(db)).toBe(0);
  });

  it('guards removals the same way', async () => {
    const db = new SqliteD1();
    seedPantry(db, [{ id: 7, name: 'Milk', quantity: 2, unit: 'l' }]);
    db.beforeStatement(/INSERT OR IGNORE INTO pantry_ledger_events/, (raw) => {
      raw.prepare('UPDATE pantry_items SET quantity = 3 WHERE id = 7').run();
    });

    await expect(new PantryLedgerService(db as never).confirm('user-a', {
      type: 'debit_waste', source: 'pantry', lines: [{ pantryItemId: 7, nameNorm: 'milk', qty: null, action: 'remove' }],
    } as never)).rejects.toBeInstanceOf(PantryLedgerConflictError);

    expect(quantityOf(db, 7)).toBe(3);
  });

  it('reports a concurrent retry with the same cookSessionId as already applied, without a second debit', async () => {
    const db = new SqliteD1();
    seedPantry(db, [{ id: 7, name: 'Milk', quantity: 2, unit: 'l' }]);
    const service = new PantryLedgerService(db as never);
    const input = cook([
      { pantryItemId: 7, nameNorm: 'milk', qty: 1, unit: 'l', action: 'update', remainingQuantity: 1 },
    ], { cookSessionId: 'cook-1' });
    // The first attempt commits after the retry has already read the item.
    db.beforeStatement(/INSERT OR IGNORE INTO pantry_ledger_events/, () => {
      db.raw.exec("INSERT INTO pantry_ledger_events (user_id, type, cook_session_id, lines, source) VALUES ('user-a', 'debit_cook', 'cook-1', '[]', 'navigator')");
      db.raw.exec('UPDATE pantry_items SET quantity = 1 WHERE id = 7');
    });

    const result = await service.confirm('user-a', input as never);
    expect(result.alreadyApplied).toBe(true);
    expect(quantityOf(db, 7)).toBe(1);
    expect(eventCount(db)).toBe(1);
  });

  it('never touches another user\'s rows', async () => {
    const db = new SqliteD1();
    seedPantry(db, [{ id: 7, name: 'Milk', quantity: 2, unit: 'l' }], 'user-b');
    await expect(new PantryLedgerService(db as never).confirm('user-a', cook([
      { pantryItemId: 7, nameNorm: 'milk', qty: 1, action: 'remove' },
    ]) as never)).rejects.toBeInstanceOf(PantryLedgerConflictError);
    expect(quantityOf(db, 7)).toBe(2);
  });
});

describe('meal plan and grocery list stale-write check on SQLite', () => {
  it('refuses a grocery save when a newer one lands between its read and its write', async () => {
    const db = new SqliteD1();
    const service = new MealPlanService(db as never);
    await service.saveGroceryList('user-a', { items: [{ id: 'a', name: 'eggs' }], clientUpdatedAt: 1000 });
    db.beforeStatement(/INSERT INTO grocery_lists/, (raw) => {
      raw.prepare("UPDATE grocery_lists SET items = '[{\"id\":\"b\",\"name\":\"milk\"}]', client_updated_at = 5000 WHERE user_id = 'user-a'").run();
    });

    const result = await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: 2000 });
    expect(isStaleWrite(result)).toBe(true);
    if (isStaleWrite(result)) expect(result.current.clientUpdatedAt).toBe(5000);
    expect(db.rows('SELECT items FROM grocery_lists')[0].items).toContain('milk');
  });

  it('refuses a meal plan save the same way', async () => {
    const db = new SqliteD1();
    const service = new MealPlanService(db as never);
    await service.saveMealPlan('user-a', { mealPlan: {}, clientUpdatedAt: 1000 });
    db.beforeStatement(/INSERT INTO meal_plans/, (raw) => {
      raw.prepare("UPDATE meal_plans SET client_updated_at = 5000 WHERE user_id = 'user-a'").run();
    });
    const result = await service.saveMealPlan('user-a', { mealPlan: {}, clientUpdatedAt: 2000 });
    expect(isStaleWrite(result)).toBe(true);
  });

  it('still accepts an equal or newer timestamp', async () => {
    const db = new SqliteD1();
    const service = new MealPlanService(db as never);
    await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: 1000 });
    expect(isStaleWrite(await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: 1000 }))).toBe(false);
    expect(isStaleWrite(await service.saveGroceryList('user-a', { items: [], clientUpdatedAt: 1001 }))).toBe(false);
  });
});

async function token(userId = 'user-a') {
  return new SignJWT({ email: `${userId}@example.com` })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer('auth-worker.nolanfoster.workers.dev')
    .setAudience('seasoned-app')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));
}

async function call(path: string, method: string, body: string, { auth = true, db = new SqliteD1() } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Bearer ${await token()}`;
  const response = await app.fetch(new Request(`https://example.test${path}`, { method, headers, body }), {
    ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db,
  } as never);
  const raw = await response.json();
  return { status: response.status, body: (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown> };
}

describe('request body handling on /me routes', () => {
  it.each([
    ['/me/pantry-items', 'POST'],
    ['/me/pantry-items', 'PATCH'],
    ['/me/pantry-items/7', 'PATCH'],
    ['/me/pantry-ledger/propose', 'POST'],
    ['/me/pantry-ledger/propose-debits', 'POST'],
    ['/me/pantry-ledger/confirm', 'POST'],
    ['/me/pantry-ledger/confirm-debits', 'POST'],
    ['/me/pantry-ledger/waste', 'POST'],
    ['/me/meal-plan', 'PUT'],
    ['/me/grocery-list', 'PUT'],
    ['/me/recipe-notes', 'POST'],
    ['/me/culinary-profile', 'PUT'],
  ])('%s %s answers malformed JSON with 400 invalid_json', async (path, method) => {
    const { status, body } = await call(path, method, '{not json');
    expect(status).toBe(400);
    expect(body.code).toBe('invalid_json');
  });

  it('checks authentication before the body', async () => {
    const { status } = await call('/me/pantry-items', 'POST', '{not json', { auth: false });
    expect(status).toBe(401);
  });

  it('leaves the multipart pantry scan route alone', async () => {
    const { status } = await call('/me/pantry-scan', 'POST', 'not json');
    expect(status).toBe(503); // no AI binding in this environment
  });

  it('answers an empty pantry PATCH with 400 rather than a misleading 404', async () => {
    const db = new SqliteD1();
    seedPantry(db, [{ id: 7, name: 'Milk', quantity: 2 }]);
    const { status, body } = await call('/me/pantry-items/7', 'PATCH', '{}', { db });
    expect(status).toBe(400);
    expect(body.errors).toEqual(['Provide at least one field to update']);
  });
});

describe('scoped agent JWT enforcement (act claim)', () => {
  async function agentToken(scopes: string[], actor = 'mcp:test-client') {
    return new SignJWT({
      email: 'user-a@example.com',
      scope: scopes.join(' '),
      act: { sub: actor },
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('user-a')
      .setIssuer('auth-worker.nolanfoster.workers.dev')
      .setAudience('seasoned-app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(SECRET));
  }

  it('enforces per-route scopes when act claim is present and returns 403 forbidden_scope', async () => {
    const parseJson = async (res: Response) => {
      const raw = await res.json();
      return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
    };
    const db = new SqliteD1();
    const readOnlyToken = await agentToken(['pantry:read', 'grocery:read']);

    const allowedRead = await app.fetch(new Request('https://example.test/me/pantry-items', {
      headers: { authorization: `Bearer ${readOnlyToken}` },
    }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
    expect(allowedRead.status).toBe(200);

    const deniedWrite = await app.fetch(new Request('https://example.test/me/pantry-items', {
      method: 'POST',
      headers: { authorization: `Bearer ${readOnlyToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Flour' }),
    }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
    expect(deniedWrite.status).toBe(403);
    expect(await parseJson(deniedWrite)).toMatchObject({ code: 'forbidden_scope', requiredScope: 'pantry:write' });

    const deniedPlan = await app.fetch(new Request('https://example.test/me/meal-plan', {
      headers: { authorization: `Bearer ${readOnlyToken}` },
    }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
    expect(deniedPlan.status).toBe(403);
    expect(await parseJson(deniedPlan)).toMatchObject({ code: 'forbidden_scope', requiredScope: 'plan:read' });

    const deniedProfile = await app.fetch(new Request('https://example.test/me/culinary-profile', {
      headers: { authorization: `Bearer ${readOnlyToken}` },
    }), { ENVIRONMENT: 'preview', JWT_SECRET: SECRET, USER_DB: db } as never);
    expect(deniedProfile.status).toBe(403);
    expect(await parseJson(deniedProfile)).toMatchObject({ code: 'forbidden_scope', requiredScope: 'profile:read' });
  });
});
