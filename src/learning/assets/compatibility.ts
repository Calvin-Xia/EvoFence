import { decode } from '../../protocol/index.js';
import { attributeProducer, readArtifact } from '../../kernel/artifacts/index.js';
import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import type { StoreResult } from '../../kernel/store/index.js';
import { scopeViolations } from '../../kernel/policy/authority.js';
import type { AssetRevision, Compatibility, CompatibilityPolicy, QualificationContext, RegistryPorts } from './types.js';

const shape = (x: unknown, keys: readonly string[]): boolean => typeof x === 'object' && x !== null &&
  !Array.isArray(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
const hasKeys = (x: unknown, required: readonly string[], optional: readonly string[]): boolean => {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const keys = Object.keys(x);
  return required.every(k => Object.hasOwn(x, k)) && keys.every(k => required.includes(k) || optional.includes(k));
};
const nonempty = (x: unknown): x is readonly unknown[] => Array.isArray(x) && x.length > 0;
const ID_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,126}$/;

function validatePolicy(policy: unknown): boolean {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) return false;
  const p = policy as Record<string, unknown>;
  const allowed: Readonly<Record<string, readonly string[]>> = {
    repository: ['exact', 'repo-scoped'],
    task: ['exact', 'family', 'any'],
    host: ['exact', 'host-id'],
    model: ['exact', 'provider-model'],
  };
  return Object.entries(p).every(([k, v]) => Object.hasOwn(allowed, k) && typeof v === 'string' && allowed[k].includes(v));
}

function validateTaskPattern(task: unknown): StoreResult<true> {
  if (task === '*') return storeOk(true);
  if (typeof task === 'string' && task.endsWith('*') && ID_PREFIX.test(task.slice(0, -1))) return storeOk(true);
  const decoded = decode('Id', task);
  return decoded.ok ? storeOk(true) : decoded;
}

/** Boundary validation of local metadata; frozen DTOs use their existing codec. */
export function validateCompatibility(c: Compatibility): StoreResult<true> {
  const invalid = () => storeFail('EFK_SCHEMA_INVALID', 'asset compatibility must pin host/model/repository/task/protocol');
  if (!hasKeys(c, ['hosts', 'models', 'repositories', 'taskIds', 'protocolRef'], ['taskFamilies', 'policy']) ||
    !nonempty(c.hosts) || !nonempty(c.models) || !nonempty(c.repositories) || !nonempty(c.taskIds)) return invalid();
  for (const host of c.hosts) {
    if (!shape(host, ['hostId', 'version', 'manifestRef']) || typeof host.version !== 'string' || host.version.length === 0) return invalid();
    for (const [name, value] of [['Id', host.hostId], ['ArtifactRef', host.manifestRef]] as const) {
      const result = decode(name, value); if (!result.ok) return result;
    }
  }
  for (const model of c.models) {
    const result = decode('ModelRequirement', model); if (!result.ok) return result;
    if (model.providerModel === null || model.payloadRef === null) return invalid();
  }
  for (const repo of c.repositories) {
    if (!shape(repo, ['repoId', 'baseDigest'])) return invalid();
    if (repo.repoId !== '*') {
      const idResult = decode('Id', repo.repoId); if (!idResult.ok) return idResult;
    }
    if (repo.baseDigest !== null && repo.baseDigest !== '*') {
      const digestResult = decode('Digest', repo.baseDigest); if (!digestResult.ok) return digestResult;
    }
  }
  for (const task of c.taskIds) {
    const result = validateTaskPattern(task); if (!result.ok) return result;
  }
  if (c.taskFamilies !== undefined) {
    if (!nonempty(c.taskFamilies)) return invalid();
    for (const family of c.taskFamilies) {
      const result = decode('Id', family); if (!result.ok) return result;
    }
  }
  if (c.policy !== undefined && !validatePolicy(c.policy)) return invalid();
  const protocol = decode('ArtifactRef', c.protocolRef);
  return protocol.ok ? storeOk(true) : protocol;
}

export function validateContext(c: QualificationContext): StoreResult<true> {
  if (!hasKeys(c, ['hostId', 'hostVersion', 'hostManifestRef', 'hostSessionId', 'model', 'repoId', 'baseDigest', 'taskId', 'scope', 'at'], ['taskFamily']) ||
    typeof c.hostVersion !== 'string' || c.hostVersion.length === 0) return storeFail('EFK_SCHEMA_INVALID', 'invalid asset qualification context');
  for (const [name, value] of [
    ['Id', c.hostId], ['Id', c.hostSessionId], ['ArtifactRef', c.hostManifestRef], ['ModelRequirement', c.model],
    ['Id', c.repoId], ['Digest', c.baseDigest], ['Id', c.taskId], ['Scope', c.scope], ['Instant', c.at],
  ] as const) { const result = decode(name, value); if (!result.ok) return result; }
  if (c.taskFamily !== undefined) {
    const fam = decode('Id', c.taskFamily); if (!fam.ok) return fam;
  }
  return storeOk(true);
}

export function hostMatches(allowed: Compatibility, c: QualificationContext, policy?: CompatibilityPolicy): boolean {
  const mode = policy?.host ?? allowed.policy?.host ?? 'exact';
  return allowed.hosts.some(h => h.hostId === c.hostId &&
    (mode === 'host-id' || h.version === '*' ||
      (h.version === c.hostVersion && canonical(h.manifestRef) === canonical(c.hostManifestRef))));
}

export function modelMatches(allowed: Compatibility, c: QualificationContext, policy?: CompatibilityPolicy): boolean {
  const mode = policy?.model ?? allowed.policy?.model ?? 'exact';
  return allowed.models.some(m => mode === 'provider-model'
    ? m.providerModel === c.model.providerModel
    : canonical(m) === canonical(c.model));
}

export function repoMatches(allowed: Compatibility, c: QualificationContext, policy?: CompatibilityPolicy): boolean {
  const mode = policy?.repository ?? allowed.policy?.repository ?? 'exact';
  return allowed.repositories.some(r => (r.repoId === c.repoId || r.repoId === '*') &&
    (mode === 'repo-scoped' || r.baseDigest === null || r.baseDigest === '*' || r.baseDigest === c.baseDigest));
}

function taskFamilyPrefix(value: string): string {
  const match = /^([A-Za-z0-9._]+?)(?:[:/-]|$)/.exec(value);
  return match ? match[1] : value;
}

export function taskMatches(allowed: Compatibility, c: QualificationContext, policy?: CompatibilityPolicy): boolean {
  const mode = policy?.task ?? allowed.policy?.task ?? 'exact';
  if (mode === 'any' || allowed.taskIds.includes('*')) return true;
  if (allowed.taskIds.some(t => t === c.taskId || (t.endsWith('*') && c.taskId.startsWith(t.slice(0, -1))))) return true;
  if (allowed.taskFamilies?.some(fam => c.taskFamily === fam || c.taskId === fam ||
    c.taskId.startsWith(`${fam}:`) || c.taskId.startsWith(`${fam}-`) || c.taskId.startsWith(`${fam}/`))) return true;
  if (mode === 'family') {
    const targetPrefix = c.taskFamily ?? taskFamilyPrefix(c.taskId);
    return allowed.taskIds.some(t => taskFamilyPrefix(t) === targetPrefix);
  }
  return false;
}

export function compatible(revision: AssetRevision, c: QualificationContext, policy?: CompatibilityPolicy): boolean {
  const allowed = revision.compatibility;
  return hostMatches(allowed, c, policy) && modelMatches(allowed, c, policy) &&
    repoMatches(allowed, c, policy) && taskMatches(allowed, c, policy) &&
    scopeViolations(c.scope, revision.candidate.asset.scope).length === 0;
}

export function verifyCompatibilityEvidence(revision: AssetRevision, ports: RegistryPorts): StoreResult<true> {
  const c = revision.compatibility;
  const refs = [...c.hosts.map(h => h.manifestRef), ...c.models.map(m => m.payloadRef!), c.protocolRef];
  if (revision.candidate.asset.scope.workspaceRef !== null) refs.push(revision.candidate.asset.scope.workspaceRef);
  for (const ref of refs) {
    const producer = attributeProducer(ref); if (!producer.ok) return producer;
    const bytes = readArtifact(ref, 'asset-staging', revision.createdAt, ports.artifacts); if (!bytes.ok) return bytes;
  }
  return storeOk(true);
}
