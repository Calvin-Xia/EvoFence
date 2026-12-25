/**
 * `evofence.storage` — the memory reference implementations of the storage ports.
 *
 * The single entry point for this directory. Callers import from here, not from a leaf module, so
 * the internal file split can move without breaking a consumer. Ports are injected (`DigestPort`);
 * importing this module constructs no port backend, runs no external I/O, and installs no default
 * backend or implicit singleton.
 */
export { createMemoryEventStore, type MemoryEventStore } from './memory-event-store.js';
export { createMemorySnapshotStore, type MemorySnapshotStore } from './memory-snapshot-store.js';
export { createMemoryArtifactStore } from './memory-artifact-store.js';
export { createSqliteEventStore, type SqliteEventStore, type SqliteStoreOptions } from './sqlite-event-store.js';
export {
  createSqliteArtifactStore, createSqliteSnapshotStore, createSqliteStorage,
  type SqliteArtifactStore, type SqliteSnapshotStore, type SqliteStorage,
} from './sqlite-stores.js';
export * from '../kernel/store/index.js';
