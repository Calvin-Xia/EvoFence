/**
 * Lazy SQLite loader for durable `src/storage/` backends.
 *
 * `better-sqlite3` is loaded via `createRequire` ONLY when a SQLite store factory is actually
 * invoked, never at module import time. That keeps `evofence/storage/memory` zero-I/O on import
 * and guarantees `evofence/core` (`src/runtime/**`) never pulls SQLite into its module graph.
 */
import { createRequire } from 'node:module';

import type { SqliteDatabase as Database, SqliteOpenOptions as OpenOptions, SqliteRunResult as RunResult } from '../types/sqlite.js';
export type { SqliteStatement } from '../types/sqlite.js';
export type SqliteOpenOptions = Readonly<OpenOptions>;
export type SqliteRunResult = Readonly<RunResult>;

export interface SqliteDatabase extends Database {
  readonly inTransaction: boolean;
}

type SqliteFactory = new (filename: string, options?: SqliteOpenOptions) => SqliteDatabase;

const STORAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS efk_sessions (
  session_id TEXT PRIMARY KEY,
  initial_epoch INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  protocol_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  last_sequence INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS efk_events (
  session_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (session_id, sequence),
  UNIQUE (session_id, event_id),
  FOREIGN KEY (session_id) REFERENCES efk_sessions(session_id)
);
CREATE TABLE IF NOT EXISTS efk_effects (
  session_id TEXT NOT NULL,
  effect_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  effect_json TEXT NOT NULL,
  PRIMARY KEY (session_id, effect_id),
  UNIQUE (session_id, idempotency_key),
  FOREIGN KEY (session_id) REFERENCES efk_sessions(session_id)
);
CREATE TABLE IF NOT EXISTS efk_receipts (
  session_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  PRIMARY KEY (session_id, receipt_id),
  FOREIGN KEY (session_id) REFERENCES efk_sessions(session_id)
);
CREATE TABLE IF NOT EXISTS efk_requests (
  session_id TEXT NOT NULL,
  request_ordinal INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  outcome_json TEXT NOT NULL,
  request_json TEXT NOT NULL,
  PRIMARY KEY (session_id, request_id),
  UNIQUE (session_id, request_ordinal),
  FOREIGN KEY (session_id) REFERENCES efk_sessions(session_id)
);
CREATE TABLE IF NOT EXISTS efk_artifacts (
  artifact_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  ref_json TEXT NOT NULL,
  bytes TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS efk_snapshots (
  session_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS efk_session_metadata (
  session_id TEXT NOT NULL REFERENCES efk_sessions(session_id),
  namespace TEXT NOT NULL,
  bytes TEXT NOT NULL,
  PRIMARY KEY (session_id, namespace)
);
`;

export function openSqliteConnection(filename: string, options: SqliteOpenOptions = {}): SqliteDatabase {
  const require = createRequire(import.meta.url);
  const Database = require('better-sqlite3') as SqliteFactory;
  return new Database(filename, options);
}

export function openSqliteDatabase(filename: string, options: SqliteOpenOptions = {}): SqliteDatabase {
  const db = openSqliteConnection(filename, options);
  if (filename !== ':memory:' && !options.readonly) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }
  db.pragma('foreign_keys = ON');
  if (!options.readonly) {
    db.exec(STORAGE_SCHEMA_SQL);
  }
  return db;
}
