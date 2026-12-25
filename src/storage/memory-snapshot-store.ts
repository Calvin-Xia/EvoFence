/**
 * A memory reference `SnapshotStore` for versioned projections.
 *
 * A snapshot is a cached projection plus the journal position it covers and the schemaVersion that
 * wrote it. It is only ever a shortcut, never a second truth source: `recover` recomputes the prefix
 * from the journal and refuses a snapshot that does not match it. That is S25 / invariant 9 — a
 * schema, epoch or sequence gap cannot be papered over with a cached projection.
 *
 * `save` version-gates the schemaVersion it is asked to persist. `load` version-gates what it finds,
 * so a snapshot written by a different codec reports `EFK_RECOVERY_SCHEMA_MISMATCH` instead of being
 * silently reused.
 */
import type { SnapshotStore, StoredSnapshot } from '../kernel/store/contracts.js';
import type { DigestPort } from '../kernel/store/identity.js';
import { snapshotStore } from './snapshot-store.js';

export interface MemorySnapshotStore extends SnapshotStore {
  /** Install a snapshot directly, as a store written by an earlier process/codec would. */
  seed(snapshot: StoredSnapshot): void;
}

export function createMemorySnapshotStore(options: { readonly digest: DigestPort }): MemorySnapshotStore {
  const { digest } = options;
  const snapshots = new Map<string, StoredSnapshot>();

  const seed = (snapshot: StoredSnapshot) => { snapshots.set(snapshot.sessionId, snapshot); };
  return { ...snapshotStore(digest, id => snapshots.get(id), seed), seed };
}
