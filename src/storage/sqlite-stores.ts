/** Durable SQLite-backed `ArtifactStore` and `SnapshotStore` sharing one ACID file boundary. */
import { decode, isSupportedSchemaVersion } from '../protocol/index.js';
import type {
  ArtifactRef, ArtifactStore, Event, Recovery, SnapshotInput, SnapshotStore, StoreResult, StoredSnapshot,
} from '../kernel/store/contracts.js';
import { storeFail, storeOk } from '../kernel/store/contracts.js';
import { canonical, identityDigest, type DigestPort } from '../kernel/store/identity.js';
import { replay, verifyProjection } from '../kernel/store/projection.js';
import { openSqliteDatabase, type SqliteDatabase } from './sqlite-driver.js';
import { createSqliteEventStore, type SqliteEventStore } from './sqlite-event-store.js';

const MAX_ARTIFACT_BYTES = 1024 * 1024;
const CREDENTIAL_LOCATOR = /:\/\/[^\s/@]*:[^\s/@]*@/;
const encoder = new TextEncoder();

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

  const selectOne = db.prepare<{ digest: string; bytes: string }>('SELECT digest, bytes FROM efk_artifacts WHERE artifact_id = ?');
  const insertOne = db.prepare('INSERT INTO efk_artifacts (artifact_id, digest, ref_json, bytes) VALUES (?, ?, ?, ?)');
  const listIds = db.prepare<{ artifact_id: string }>('SELECT artifact_id FROM efk_artifacts ORDER BY rowid ASC');

  const putTx = db.transaction((rawRef: ArtifactRef, bytes: string): StoreResult<{ readonly disposition: 'stored' | 'duplicate' }> => {
    const decoded = decode('ArtifactRef', rawRef);
    if (!decoded.ok) return decoded;
    const ref = decoded.value;
    if (CREDENTIAL_LOCATOR.test(ref.location)) {
      return storeFail('EFK_PRIVACY_VIOLATION', `artifact locator for ${ref.id} carries a credential`, [ref.id]);
    }
    const size = encoder.encode(bytes).length;
    if (size > MAX_ARTIFACT_BYTES) {
      return storeFail('EFK_SCHEMA_INVALID', `artifact ${ref.id} is ${size} bytes, over the ${MAX_ARTIFACT_BYTES}-byte bound`, [ref.id]);
    }
    if (digest.digest(bytes) !== ref.digest) {
      return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', `artifact ${ref.id} bytes do not match ${ref.digest}`, [ref.id]);
    }
    const existing = selectOne.get(ref.id);
    if (existing !== undefined) {
      if (existing.digest === ref.digest && existing.bytes === bytes) return storeOk({ disposition: 'duplicate' });
      return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', `artifact ${ref.id} is immutable and already bound to ${existing.digest}`, [ref.id]);
    }
    insertOne.run(ref.id, ref.digest, canonical(ref), bytes);
    return storeOk({ disposition: 'stored' });
  });

  return {
    put: (rawRef, bytes) => putTx(rawRef, bytes),
    get(rawRef: ArtifactRef): StoreResult<string> {
      const decoded = decode('ArtifactRef', rawRef);
      if (!decoded.ok) return decoded;
      const ref = decoded.value;
      const stored = selectOne.get(ref.id);
      if (stored === undefined) return storeFail('EFK_ARTIFACT_UNAVAILABLE', `artifact ${ref.id} is not stored`, [ref.id]);
      if (stored.digest !== ref.digest) {
        return storeFail('EFK_ARTIFACT_BINDING_MISMATCH', `artifact ${ref.id} is bound to ${stored.digest}, not ${ref.digest}`, [ref.id]);
      }
      if (digest.digest(stored.bytes) !== ref.digest) {
        return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', `stored bytes for ${ref.id} no longer match digest ${ref.digest}`, [ref.id]);
      }
      return storeOk(stored.bytes);
    },
    ids: () => listIds.all().map(r => r.artifact_id),
    close: () => {
      if (ownDb && db.open) {
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore read-only */ }
        db.close();
      }
    },
  };
}

function snapshotBodyOf(snapshot: StoredSnapshot | SnapshotInput): SnapshotInput {
  return {
    sessionId: snapshot.sessionId, revision: snapshot.revision, epoch: snapshot.epoch,
    sequence: snapshot.sequence, schemaVersion: snapshot.schemaVersion, projection: snapshot.projection,
  };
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

  const loadOne = (sessionId: string): StoreResult<StoredSnapshot | null> => {
    const row = selectOne.get(sessionId);
    if (row === undefined) return storeOk(null);
    const snapshot = JSON.parse(row.snapshot_json) as StoredSnapshot;
    if (!isSupportedSchemaVersion(snapshot.schemaVersion)) {
      return storeFail('EFK_RECOVERY_SCHEMA_MISMATCH', `snapshot for ${sessionId} was written by schemaVersion ${snapshot.schemaVersion}`, [sessionId]);
    }
    if (identityDigest(digest, snapshotBodyOf(snapshot)) !== snapshot.digest) {
      return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', `snapshot for ${sessionId} does not match its digest`, [sessionId]);
    }
    return storeOk(snapshot);
  };

  return {
    save(input: SnapshotInput): StoreResult<StoredSnapshot> {
      if (!isSupportedSchemaVersion(input.schemaVersion)) {
        return storeFail('EFK_PROTOCOL_UNSUPPORTED', `snapshot for ${input.sessionId} uses schemaVersion ${input.schemaVersion}`, [input.sessionId]);
      }
      if (input.projection.sessionId !== input.sessionId) {
        return storeFail('EFK_INVARIANT_VIOLATION', `projection for ${input.projection.sessionId} cannot cover session ${input.sessionId}`, [input.sessionId]);
      }
      const snapshot: StoredSnapshot = { ...snapshotBodyOf(input), digest: identityDigest(digest, snapshotBodyOf(input)) };
      upsertOne.run(input.sessionId, canonical(snapshot));
      return storeOk(snapshot);
    },
    load: (sessionId) => loadOne(sessionId),
    recover(sessionId: string, events: readonly Event[]): StoreResult<Recovery> {
      const loaded = loadOne(sessionId);
      if (!loaded.ok) return loaded;
      const full = replay(events);
      if (!full.ok) return full;
      const snapshot = loaded.value;
      if (snapshot === null) return storeOk({ projection: full.value, usedSnapshot: false, replayedFrom: 0 });
      if (snapshot.sessionId !== sessionId) {
        return storeFail('EFK_INVARIANT_VIOLATION', `snapshot ${snapshot.sessionId} cannot recover session ${sessionId}`, [sessionId]);
      }
      const lastSequence = full.value.lastSequence ?? -1;
      if (snapshot.sequence > lastSequence) {
        return storeFail('EFK_RECOVERY_SEQUENCE_GAP', `snapshot for ${sessionId} covers sequence ${snapshot.sequence}, journal ends at ${lastSequence}`, [sessionId]);
      }
      if ((snapshot.projection.lastSequence ?? -1) !== snapshot.sequence) {
        return storeFail('EFK_RECOVERY_SEQUENCE_GAP', `snapshot for ${sessionId} claims sequence ${snapshot.sequence} but its projection ends at ${snapshot.projection.lastSequence}`, [sessionId]);
      }
      const prefix = events.filter(event => event.sequence <= snapshot.sequence);
      const verified = verifyProjection(snapshot.projection, prefix);
      if (!verified.ok) return verified;
      const tail = events.filter(event => event.sequence > snapshot.sequence);
      const merged = replay(tail, snapshot.projection);
      if (!merged.ok) return merged;
      return storeOk({ projection: merged.value, usedSnapshot: true, replayedFrom: snapshot.sequence + 1 });
    },
    close: () => {
      if (ownDb && db.open) {
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore read-only */ }
        db.close();
      }
    },
  };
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
    close: () => {
      if (db.open) {
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore read-only */ }
        db.close();
      }
    },
  };
}
