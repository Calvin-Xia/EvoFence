/**
 * A memory reference `ArtifactStore` for immutable evidence.
 *
 * Content addressing is the whole contract: bytes are stored under `ArtifactRef.id` and verified
 * against `ArtifactRef.digest` on the way in, so "the file exists" never stands in for "this is the
 * artifact that was produced". An id is immutable — the same id with a different digest is refused,
 * never overwritten. Two `SCHEMAS.md` S01 boundary rules also live here because this is where bytes
 * enter: the locator may not carry a credential, and serialized content is bounded at 1 MiB.
 *
 * Secret *detection* inside content is a PrivacyPolicy gate, not an artifact-store rule, and is not
 * implemented here; a credential embedded in the locator is the case this store can decide.
 */
import type { ArtifactStore } from '../kernel/store/contracts.js';
import type { DigestPort } from '../kernel/store/identity.js';
import { artifactStore, type StoredArtifact } from './artifact-store.js';

export function createMemoryArtifactStore(options: { readonly digest: DigestPort }): ArtifactStore {
  const blobs = new Map<string, StoredArtifact>();
  return artifactStore(options.digest, 'memory', id => blobs.get(id),
    (ref, bytes) => blobs.set(ref.id, { digest: ref.digest, bytes }), () => [...blobs.keys()]);
}
