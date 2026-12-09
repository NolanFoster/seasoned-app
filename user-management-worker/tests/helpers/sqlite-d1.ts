/**
 * A small D1Database stand-in backed by a real in-memory SQLite (sql.js, the
 * SQLite engine compiled to WebAssembly, so it runs on every Node version CI
 * uses). Tests exercise the worker's actual SQL: RETURNING,
 * ON CONFLICT ... WHERE, json_each and batch atomicity, none of which the
 * mock-based tests can check.
 *
 * `beforeStatement` hooks run just before a matching statement executes. They
 * stand in for a concurrent request landing between a service's read and its
 * write.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import initSqlJs from 'sql.js';
import type { Database, SqlValue } from 'sql.js';

const SQL = await initSqlJs();

const MIGRATIONS = [
  '003_add_pantry_items.sql',
  '004_add_recipe_notes.sql',
  '005_add_meal_plan_sync.sql',
  '007_add_pantry_ledger.sql',
  '008_add_document_revisions.sql',
];

export const SEEDED_USERS = ['user-a', 'user-b'];

type Row = Record<string, unknown>;

function toSqlValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string' || value instanceof Uint8Array) return value;
  return String(value);
}

/** The subset of a synchronous SQLite handle the tests use directly. */
export class RawDb {
  constructor(private readonly db: Database) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string) {
    return {
      run: (...args: unknown[]) => {
        this.db.run(sql, args.map(toSqlValue));
        return { changes: this.db.getRowsModified() };
      },
      all: (...args: unknown[]) => this.query(sql, args),
    };
  }

  query(sql: string, args: unknown[]): Row[] {
    const statement = this.db.prepare(sql);
    try {
      statement.bind(args.map(toSqlValue));
      const rows: Row[] = [];
      while (statement.step()) rows.push(statement.getAsObject() as Row);
      return rows;
    } finally {
      statement.free();
    }
  }
}

type Hook = { match: RegExp; run: (db: RawDb) => void; once: boolean; fired: boolean };

const RETURNS_ROWS = /^\s*(SELECT|WITH|PRAGMA)\b|\bRETURNING\b/i;

class Statement {
  constructor(private readonly owner: SqliteD1, readonly sql: string, private readonly args: unknown[] = []) {}

  bind(...args: unknown[]): Statement {
    return new Statement(this.owner, this.sql, args);
  }

  execute(): { results: Row[]; meta: { changes: number } } {
    this.owner.runHooks(this.sql);
    if (RETURNS_ROWS.test(this.sql)) {
      const results = this.owner.raw.query(this.sql, this.args);
      return { results, meta: { changes: results.length } };
    }
    const { changes } = this.owner.raw.prepare(this.sql).run(...this.args);
    return { results: [], meta: { changes } };
  }

  async first<T = Row>(column?: string): Promise<T | null> {
    const row = this.execute().results[0];
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  async all<T = Row>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    const { results, meta } = this.execute();
    return { results: results as T[], success: true, meta };
  }

  async run(): Promise<{ success: true; meta: { changes: number }; results: unknown[] }> {
    const { results, meta } = this.execute();
    return { success: true, meta, results };
  }
}

export class SqliteD1 {
  readonly raw: RawDb;
  private hooks: Hook[] = [];

  constructor() {
    this.raw = new RawDb(new SQL.Database());
    // D1 enforces foreign keys, so the user rows the feature tables reference
    // must exist.
    this.raw.exec('PRAGMA foreign_keys = ON');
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

  beforeStatement(match: RegExp, run: (db: RawDb) => void, { once = true } = {}): void {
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
  rows(sql: string, ...args: unknown[]): Row[] {
    return this.raw.query(sql, args);
  }
}
