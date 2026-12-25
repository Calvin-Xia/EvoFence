/** Durable SQLite-backed `ArtifactStore` and `SnapshotStore` sharing one ACID file boundary. */
import type { ArtifactStore, SnapshotStore, StoredSnapshot } from '../kernel/store/contracts.js';
import { canonical, type DigestPort } from '../kernel/store/identity.js';
import { artifactStore, type StoredArtifact } from './artifact-store.js';
import { snapshotStore } from './snapshot-store.js';
import { openSqliteDatabase, type SqliteDatabase } from './sqlite-driver.js';
import { createSqliteEventStore, type SqliteEventStore } from './sqlite-event-store.js';

function closeDatabase(db: SqliteDatabase): void {
  if (!db.open) return;
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* read-only */ }
  db.close();
}

export interface SqliteArtifactStore extends ArtifactStore {
  close(): void;
}

export interface SqliteSnapshotStore extends SnapshotStore {
  close(): void;
}

export interface SqliteStorage {
  readonly events: SqliteEventStore;
  readonly artifacts: SqliteArtifactStore;
  readonly snapshots: SqliteSnapshotStore;
  close(): void;
}

export function createSqliteArtifactStore(options: {
  readonly filename?: string;
  readonly db?: SqliteDatabase;
  readonly digest: DigestPort;
}): SqliteArtifactStore {
  const ownDb = options.db === undefined;
  const db = options.db ?? openSqliteDatabase(options.filename ?? ':memory:');
  const { digest } = options;

  const selectOne = db.prepare<StoredArtifact>('SELECT digest, bytes FROM efk_artifacts WHERE artifact_id = ?');
  const insertOne = db.prepare('INSERT INTO efk_artifacts (artifact_id, digest, ref_json, bytes) VALUES (?, ?, ?, ?)');
  const listIds = db.prepare<{ artifact_id: string }>('SELECT artifact_id FROM efk_artifacts ORDER BY rowid ASC');

  const store = artifactStore(digest, 'sqlite', id => selectOne.get(id),
    (ref, bytes) => insertOne.run(ref.id, ref.digest, canonical(ref), bytes),
    () => listIds.all().map(r => r.artifact_id));
  return { ...store, put: db.transaction(store.put), close: () => { if (ownDb) closeDatabase(db); } };
}

export function createSqliteSnapshotStore(options: {
  readonly filename?: string;
  readonly db?: SqliteDatabase;
  readonly digest: DigestPort;
}): SqliteSnapshotStore {
  const ownDb = options.db === undefined;
  const db = options.db ?? openSqliteDatabase(options.filename ?? ':memory:');
  const { digest } = options;

  const selectOne = db.prepare<{ snapshot_json: string }>('SELECT snapshot_json FROM efk_snapshots WHERE session_id = ?');
  const upsertOne = db.prepare(
    'INSERT INTO efk_snapshots (session_id, snapshot_json) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET snapshot_json = excluded.snapshot_json',
  );

  const store = snapshotStore(digest, id => {
    const row = selectOne.get(id);
    return row === undefined ? undefined : JSON.parse(row.snapshot_json) as StoredSnapshot;
  }, snapshot => upsertOne.run(snapshot.sessionId, canonical(snapshot)));
  return { ...store, close: () => { if (ownDb) closeDatabase(db); } };
}

export function createSqliteStorage(options: { readonly filename: string; readonly digest: DigestPort }): SqliteStorage {
  const db = openSqliteDatabase(options.filename);
  const events = createSqliteEventStore({ db, digest: options.digest });
  const artifacts = createSqliteArtifactStore({ db, digest: options.digest });
  const snapshots = createSqliteSnapshotStore({ db, digest: options.digest });
  return {
    events,
    artifacts,
    snapshots,
    close: () => closeDatabase(db),
  };
}
