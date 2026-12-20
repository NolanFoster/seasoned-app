/**
 * The save worker archives a recipe by deleting its search node and restores it
 * (or syncs an edit) by posting the node again. These tests run the worker's
 * real SQL against an in-memory SQLite (sql.js) to pin down that:
 *   - a deleted node disappears from listings (it used to stay, because any
 *     ACTIVE metadata row matched),
 *   - re-posting an existing node updates it instead of failing on the id,
 *   - re-posting a deleted node brings it back,
 *   - edits never produce duplicate listings.
 * sql.js has no FTS5, so the full-text tables and triggers are left out and
 * /api/search is not exercised here; it shares the listing's metadata join.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import worker from '../src/index.js';

const SQL = await initSqlJs();

const SCHEMA = `
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, properties TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'DELETED')) DEFAULT 'ACTIVE'
  );
  CREATE TRIGGER nodes_metadata_ai AFTER INSERT ON nodes BEGIN
    INSERT INTO metadata (node_id, version, timestamp, status) VALUES (new.id, 1, CURRENT_TIMESTAMP, 'ACTIVE');
  END;
`;

function createD1() {
  const db = new SQL.Database();
  db.exec(SCHEMA);
  const run = (sql, args) => {
    const returnsRows = /^\s*(SELECT|WITH)\b/i.test(sql);
    if (!returnsRows) {
      db.run(sql, args);
      return { results: [], meta: { changes: db.getRowsModified() } };
    }
    const statement = db.prepare(sql);
    try {
      statement.bind(args);
      const results = [];
      while (statement.step()) results.push(statement.getAsObject());
      return { results, meta: { changes: results.length } };
    } finally {
      statement.free();
    }
  };
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    all: async () => ({ ...run(sql, args), success: true }),
    first: async () => run(sql, args).results[0] ?? null,
    run: async () => ({ ...run(sql, args), success: true }),
    execute: () => run(sql, args),
  });
  return {
    db,
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => s.execute());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

describe('recipe-search-db node lifecycle (archive / restore / edit)', () => {
  let env;

  const call = async (path, method = 'GET', body) => {
    const response = await worker.fetch(new Request(`https://search.test${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: response.status, body: await response.json() };
  };
  const node = (id, title) => ({ id, type: 'recipe', properties: { title, ingredients: [], tags: [] } });
  const listed = async () => (await call('/api/nodes?type=recipe')).body.nodes.map((n) => [n.id, n.properties.title]);

  beforeEach(() => {
    env = { ENVIRONMENT: 'test', SEARCH_DB: createD1() };
  });

  it('lists a freshly created node once', async () => {
    expect((await call('/api/nodes', 'POST', node('r1', 'Sloppy Joes'))).status).toBe(200);
    expect(await listed()).toEqual([['r1', 'Sloppy Joes']]);
  });

  it('hides a deleted node from listings', async () => {
    await call('/api/nodes', 'POST', node('r1', 'Test AI Recipe'));
    await call('/api/nodes', 'POST', node('r2', 'Linguine with Clams'));

    expect((await call('/api/nodes/r1', 'DELETE')).status).toBe(200);

    expect(await listed()).toEqual([['r2', 'Linguine with Clams']]);
  });

  it('answers 404 when deleting a node that was never indexed, without writing metadata', async () => {
    expect((await call('/api/nodes/ghost', 'DELETE')).status).toBe(404);
    expect(env.SEARCH_DB.db.exec('SELECT COUNT(*) FROM metadata')[0].values[0][0]).toBe(0);
  });

  it('keeps a node hidden when it is deleted twice', async () => {
    await call('/api/nodes', 'POST', node('r1', 'Dup'));
    await call('/api/nodes/r1', 'DELETE');
    await call('/api/nodes/r1', 'DELETE');
    expect(await listed()).toEqual([]);
  });

  it('updates an existing node when it is posted again (edit sync)', async () => {
    await call('/api/nodes', 'POST', node('r1', 'Classic Sloppy Joe'));
    expect((await call('/api/nodes', 'POST', node('r1', 'Classic Sloppy Joes'))).status).toBe(200);

    expect(await listed()).toEqual([['r1', 'Classic Sloppy Joes']]);
  });

  it('lists an edited node once, however many times it is edited', async () => {
    await call('/api/nodes', 'POST', node('r1', 'v1'));
    await call('/api/nodes', 'POST', node('r1', 'v2'));
    await call('/api/nodes/r1', 'PUT', { type: 'recipe', properties: { title: 'v3' } });
    expect(await listed()).toEqual([['r1', 'v3']]);
  });

  it('brings a deleted node back when it is posted again (restore)', async () => {
    await call('/api/nodes', 'POST', node('r1', 'Linguine with Clams'));
    await call('/api/nodes/r1', 'DELETE');
    expect(await listed()).toEqual([]);

    expect((await call('/api/nodes', 'POST', node('r1', 'Linguine with Clams'))).status).toBe(200);

    expect(await listed()).toEqual([['r1', 'Linguine with Clams']]);
  });

  it('does not add metadata versions when an active node is re-posted', async () => {
    await call('/api/nodes', 'POST', node('r1', 'v1'));
    await call('/api/nodes', 'POST', node('r1', 'v2'));
    expect(env.SEARCH_DB.db.exec('SELECT COUNT(*) FROM metadata')[0].values[0][0]).toBe(1);
  });
});
