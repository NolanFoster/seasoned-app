/**
 * A small D1Database stand-in backed by a real in-memory SQLite (node:sqlite),
 * so tests exercise the worker's actual SQL: RETURNING, ON CONFLICT ... WHERE,
 * json_each and batch atomicity. The mock-based tests cannot check those.
 *
 * `beforeStatement` hooks run just before a matching statement executes. They
 * stand in for a concurrent request landing between a service's read and its
 * write.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

// Vite's resolver drops the `node:` prefix and cannot find a bare `sqlite`
// builtin, so load it through Node's own require.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = DatabaseSyncType;

type Hook = { match: RegExp; run: (db: DatabaseSync) => void; once: boolean; fired: boolean };

const MIGRATIONS = [
  '003_add_pantry_items.sql',
  '005_add_meal_plan_sync.sql',
  '007_add_pantry_ledger.sql',
  '008_add_document_revisions.sql',
];

function toSqlValue(value: unknown): null | number | bigint | string | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string' || value instanceof Uint8Array) return value;
  return String(value);
}

function plain(row: unknown): Record<string, unknown> {
  return { ...(row as Record<string, unknown>) };
}

export const SEEDED_USERS = ['user-a', 'user-b'];

const RETURNS_ROWS = /^\s*(SELECT|WITH|PRAGMA)\b|\bRETURNING\b/i;

class Statement {
  constructor(private readonly owner: SqliteD1, readonly sql: string, private readonly args: unknown[] = []) {}

  bind(...args: unknown[]): Statement {
    return new Statement(this.owner, this.sql, args);
  }

  execute(): { results: Record<string, unknown>[]; meta: { changes: number; last_row_id: number } } {
    this.owner.runHooks(this.sql);
    const statement = this.owner.raw.prepare(this.sql);
    const args = this.args.map(toSqlValue);
    if (RETURNS_ROWS.test(this.sql)) {
      const results = statement.all(...args).map(plain);
      return { results, meta: { changes: results.length, last_row_id: 0 } };
    }
    const info = statement.run(...args);
    return { results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.execute().results[0];
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    const { results, meta } = this.execute();
    return { results: results as T[], success: true, meta };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number }; results: unknown[] }> {
    const { results, meta } = this.execute();
    return { success: true, meta, results };
  }
}

export class SqliteD1 {
  readonly raw: DatabaseSync;
  private hooks: Hook[] = [];

  constructor() {
    this.raw = new DatabaseSync(':memory:');
    // D1 enforces foreign keys, and so does node:sqlite, so the user rows the
    // feature tables reference must exist.
    this.raw.exec('CREATE TABLE users (user_id TEXT PRIMARY KEY)');
    for (const userId of SEEDED_USERS) this.raw.prepare('INSERT INTO users (user_id) VALUES (?)').run(userId);
    for (const file of MIGRATIONS) {
      this.raw.exec(readFileSync(join(__dirname, '..', '..', 'migrations', file), 'utf8'));
    }
  }

  prepare(sql: string): Statement {
    return new Statement(this, sql);
  }

  /** D1 runs a batch as one transaction: any failing statement rolls back all. */
  async batch(statements: Statement[]): Promise<unknown[]> {
    this.raw.exec('BEGIN');
    try {
      const results = statements.map((statement) => statement.execute());
      this.raw.exec('COMMIT');
      return results;
    } catch (error) {
      this.raw.exec('ROLLBACK');
      throw error;
    }
  }

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  beforeStatement(match: RegExp, run: (db: DatabaseSync) => void, { once = true } = {}): void {
    this.hooks.push({ match, run, once, fired: false });
  }

  runHooks(sql: string): void {
    for (const hook of this.hooks) {
      if (hook.once && hook.fired) continue;
      if (!hook.match.test(sql)) continue;
      hook.fired = true;
      hook.run(this.raw);
    }
  }

  /** Convenience for assertions. */
  rows(sql: string, ...args: unknown[]): Record<string, unknown>[] {
    return this.raw.prepare(sql).all(...args.map(toSqlValue)).map(plain);
  }
}
