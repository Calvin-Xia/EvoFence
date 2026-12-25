import { decode } from '../protocol/index.js';
import type { ArtifactRef, ArtifactStore, StoreResult } from '../kernel/store/contracts.js';
import { storeFail, storeOk } from '../kernel/store/contracts.js';
import type { DigestPort } from '../kernel/store/identity.js';

/** S01: serialized UTF-8 content bound. */
const MAX_ARTIFACT_BYTES = 1024 * 1024;
/** S01: `ArtifactRef.location` is an opaque locator, not a URL with credentials. */
const CREDENTIAL_LOCATOR = /:\/\/[^\s/@]*:[^\s/@]*@/;
const encoder = new TextEncoder();

export interface StoredArtifact {
  readonly digest: string;
  readonly bytes: string;
}

/** Shared admission and immutable ID checks. SQLite wraps the entire put in one transaction. */
export function artifactStore(digest: DigestPort, backend: 'memory' | 'sqlite',
  read: (id: string) => StoredArtifact | undefined,
  write: (ref: ArtifactRef, bytes: string) => void, ids: () => readonly string[]): ArtifactStore {
  return {
    put(rawRef: ArtifactRef, bytes: string): StoreResult<{ readonly disposition: 'stored' | 'duplicate' }> {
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
      const existing = read(ref.id);
      if (existing !== undefined) {
        if (existing.digest === ref.digest && existing.bytes === bytes) return storeOk({ disposition: 'duplicate' });
        return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', `artifact ${ref.id} is immutable and already bound to ${existing.digest}`, [ref.id]);
      }
      write(ref, bytes);
      return storeOk({ disposition: 'stored' });
    },

    get(rawRef: ArtifactRef): StoreResult<string> {
      const decoded = decode('ArtifactRef', rawRef);
      if (!decoded.ok) return decoded;
      const ref = decoded.value;
      const stored = read(ref.id);
      if (stored === undefined) return storeFail('EFK_ARTIFACT_UNAVAILABLE', `artifact ${ref.id} is not stored`, [ref.id]);
      if (stored.digest !== ref.digest) {
        return storeFail('EFK_ARTIFACT_BINDING_MISMATCH', `artifact ${ref.id} is bound to ${stored.digest}, not ${ref.digest}`, [ref.id]);
      }
      // Only durable bytes can change outside this store. In memory we hold immutable strings.
      if (backend === 'sqlite' && digest.digest(stored.bytes) !== ref.digest) {
        return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', `stored bytes for ${ref.id} no longer match digest ${ref.digest}`, [ref.id]);
      }
      return storeOk(stored.bytes);
    },

    ids,
  };
}
