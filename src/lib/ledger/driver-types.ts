/** The ledger imports driver contracts without loading the session storage backend. */
import type { SqliteDatabase, SqliteOpenOptions } from '../../types/sqlite.js';
export type { SqliteDatabase, SqliteOpenOptions, SqliteRunResult, SqliteStatement } from '../../types/sqlite.js';

/** The `better-sqlite3` default export: a constructor for {@link SqliteDatabase}. */
export interface SqliteFactory {
  new (filename: string, options?: SqliteOpenOptions): SqliteDatabase;
}
