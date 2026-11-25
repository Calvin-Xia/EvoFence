/** Nested protocol-version gating and cross-variant structural constraints kept out of frozen DEFS. */
import type { Def } from './defs.js';
import { fail, type ErrorCode, type ErrorEnvelope } from './errors.js';
import { DEFS, type DefName } from './objects/index.js';

const MAX_SCAN_DEPTH = 64;

export function refName(ref: string): DefName {
  return ref.slice('#/$defs/'.length) as DefName;
}

export function versionErrorFromFailure(
  keyword: string | undefined,
  message: string,
): ErrorEnvelope {
  const code: ErrorCode = keyword === 'const' || keyword === 'enum' ? 'EFK_PROTOCOL_UNSUPPORTED' : 'EFK_SCHEMA_INVALID';
  return fail(code, message);
}

/**
 * Scan nested objects/arrays along schema paths so any nested unsupported `protocol` envelope
 * raises `EFK_PROTOCOL_UNSUPPORTED` rather than collapsing into `EFK_SCHEMA_INVALID`.
 */
export function findNestedProtocolError(
  spec: Def,
  value: unknown,
  at: string,
  topName: DefName,
  validateSpec: (sub: Def, item: unknown, path: string, depth: number) => { keyword: string; message: string } | null,
  resolveDef: (ref: string) => Def | undefined,
  depth = 0,
): ErrorEnvelope | null {
  if (depth > MAX_SCAN_DEPTH || value === undefined) return null;

  if (spec.$ref !== undefined) {
    const targetName = refName(spec.$ref);
    if (targetName === 'ProtocolVersion' || targetName === 'AssetProtocolVersion') {
      const failure = validateSpec(DEFS[targetName], value, at, 0);
      if (failure === null) return null;
      const err = versionErrorFromFailure(failure.keyword, failure.message);
      if (err.code === 'EFK_PROTOCOL_UNSUPPORTED' || at === `${topName}.protocol`) return err;
      return null;
    }
    const target = resolveDef(spec.$ref);
    if (target !== undefined) {
      const err = findNestedProtocolError(target, value, at, topName, validateSpec, resolveDef, depth + 1);
      if (err !== null) return err;
    }
  }

  if (spec.anyOf !== undefined && value !== null && typeof value === 'object') {
    const nonNull = spec.anyOf.filter((branch) => branch.type !== 'null');
    if (nonNull.length === 1) {
      return findNestedProtocolError(nonNull[0], value, at, topName, validateSpec, resolveDef, depth + 1);
    }
  }

  if (Array.isArray(value) && spec.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      const err = findNestedProtocolError(spec.items, value[i], `${at}[${i}]`, topName, validateSpec, resolveDef, depth + 1);
      if (err !== null) return err;
    }
    return null;
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (spec.properties !== undefined) {
      if (Object.hasOwn(spec.properties, 'protocol') && Object.hasOwn(record, 'protocol')) {
        const err = findNestedProtocolError(spec.properties.protocol, record.protocol, `${at}.protocol`, topName, validateSpec, resolveDef, depth + 1);
        if (err !== null) return err;
      }
      for (const [key, sub] of Object.entries(spec.properties)) {
        if (key === 'protocol' || !Object.hasOwn(record, key)) continue;
        const err = findNestedProtocolError(sub, record[key], `${at}.${key}`, topName, validateSpec, resolveDef, depth + 1);
        if (err !== null) return err;
      }
    }
    if (spec.additionalProperties !== undefined && spec.additionalProperties !== false) {
      const known = new Set(Object.keys(spec.properties ?? {}));
      for (const [key, item] of Object.entries(record)) {
        if (known.has(key)) continue;
        const err = findNestedProtocolError(spec.additionalProperties, item, `${at}.${key}`, topName, validateSpec, resolveDef, depth + 1);
        if (err !== null) return err;
      }
    }
  }

  return null;
}

function failVariant(at: string, message: string): { keyword: string; message: string } {
  return { keyword: 'variant', message: `${at}: ${message}` };
}

function checkDecisionRecord(record: Record<string, unknown>, at: string): { keyword: string; message: string } | null {
  const kind = record.kind;
  if (kind === 'task') {
    if (record.evaluationReceiptRef !== null) return failVariant(at, 'task decision forbids non-null evaluationReceiptRef');
    if (record.activationReceiptRef !== null) return failVariant(at, 'task decision forbids non-null activationReceiptRef');
    if (record.capabilityJudgement !== null) return failVariant(at, 'task decision forbids non-null capabilityJudgement');
  } else if (kind === 'candidate' || kind === 'promotion') {
    if (record.contractRef !== null) return failVariant(at, `${kind} decision forbids non-null contractRef`);
    if (record.taskEvidenceRef !== null) return failVariant(at, `${kind} decision forbids non-null taskEvidenceRef`);
    if (record.activationReceiptRef !== null) return failVariant(at, `${kind} decision forbids non-null activationReceiptRef`);
  } else if (kind === 'activation') {
    if (record.contractRef !== null) return failVariant(at, 'activation decision forbids non-null contractRef');
    if (record.taskEvidenceRef !== null) return failVariant(at, 'activation decision forbids non-null taskEvidenceRef');
    if (record.evaluationReceiptRef !== null) return failVariant(at, 'activation decision forbids non-null evaluationReceiptRef');
    if (record.capabilityJudgement !== null) return failVariant(at, 'activation decision forbids non-null capabilityJudgement');
  }
  return null;
}

function checkEdgeSpec(record: Record<string, unknown>, at: string): { keyword: string; message: string } | null {
  const type = record.type;
  if (type === 'dependency') {
    if (record.when !== null || record.artifact !== null || record.expect !== null || record.maxAttempts !== null || record.relation !== null) {
      return failVariant(at, 'dependency edge forbids route/data/repair/provenance slots');
    }
  } else if (type === 'data') {
    if (record.when !== null || record.maxAttempts !== null || record.relation !== null) {
      return failVariant(at, 'data edge forbids when/maxAttempts/relation');
    }
  } else if (type === 'route') {
    if (record.when === null) return failVariant(at, 'route edge requires non-null when predicate');
    if (record.artifact !== null || record.expect !== null || record.maxAttempts !== null || record.relation !== null) {
      return failVariant(at, 'route edge forbids artifact/expect/maxAttempts/relation');
    }
  } else if (type === 'repair' || type === 'fallback') {
    if (record.when === null) return failVariant(at, `${type} edge requires non-null when predicate`);
    if (record.artifact !== null || record.expect !== null || record.relation !== null) {
      return failVariant(at, `${type} edge forbids artifact/expect/relation`);
    }
  } else if (type === 'provenance') {
    if (record.relation === null) return failVariant(at, 'provenance edge requires non-null relation');
    if (record.when !== null || record.artifact !== null || record.expect !== null || record.maxAttempts !== null) {
      return failVariant(at, 'provenance edge forbids when/artifact/expect/maxAttempts');
    }
  }
  return null;
}

function checkPredicate(record: Record<string, unknown>, at: string): { keyword: string; message: string } | null {
  const op = record.op;
  const children = record.children as unknown[];
  if (op === 'eq' || op === 'neq') {
    if (record.path === null) return failVariant(at, `${op} predicate requires non-null path`);
    if (children.length !== 0) return failVariant(at, `${op} predicate requires empty children`);
  } else if (op === 'all' || op === 'any') {
    if (record.path !== null || record.value !== null) return failVariant(at, `${op} predicate requires null path and value`);
    if (children.length < 1) return failVariant(at, `${op} predicate requires at least one child`);
  } else if (op === 'not') {
    if (record.path !== null || record.value !== null) return failVariant(at, 'not predicate requires null path and value');
    if (children.length !== 1) return failVariant(at, 'not predicate requires exactly one child');
  } else if (op === 'true') {
    if (record.path !== null || record.value !== null) return failVariant(at, 'true predicate requires null path and value');
    if (children.length !== 0) return failVariant(at, 'true predicate requires empty children');
  }
  return null;
}

function checkEffect(record: Record<string, unknown>, at: string): { keyword: string; message: string } | null {
  const kind = record.kind;
  const payload = record.payload as Record<string, unknown>;
  const targetIds = payload.targetIds as unknown[];
  const allowContext = kind === 'host.agent' || kind === 'host.delegate';
  const allowTool = kind === 'host.tool';
  const allowDelegate = kind === 'host.delegate';
  const allowTargets = kind === 'host.cancel' || kind === 'host.reconcile' || kind === 'timer.wait';
  const allowActivate = kind === 'host.activate';
  if (!allowContext && payload.context !== null) return failVariant(`${at}.payload`, `${String(kind)} forbids non-null context`);
  if (!allowTool && (payload.toolName !== null || payload.argumentsRef !== null)) {
    return failVariant(`${at}.payload`, `${String(kind)} forbids non-null toolName/argumentsRef`);
  }
  if (!allowDelegate && payload.graphRef !== null) return failVariant(`${at}.payload`, `${String(kind)} forbids non-null graphRef`);
  if (!allowTargets && targetIds.length > 0) return failVariant(`${at}.payload`, `${String(kind)} forbids non-empty targetIds`);
  if (!allowActivate && (payload.assetRef !== null || payload.previousSnapshot !== null)) {
    return failVariant(`${at}.payload`, `${String(kind)} forbids non-null assetRef/previousSnapshot`);
  }
  if (allowContext && payload.context === null) return failVariant(`${at}.payload.context`, `${String(kind)} requires context`);
  if (allowTool && (payload.toolName === null || payload.argumentsRef === null)) {
    return failVariant(`${at}.payload`, 'host.tool requires toolName and argumentsRef');
  }
  if (allowDelegate && payload.graphRef === null) return failVariant(`${at}.payload.graphRef`, 'host.delegate requires graphRef');
  if (allowTargets && targetIds.length === 0) return failVariant(`${at}.payload.targetIds`, `${String(kind)} requires targetIds`);
  if (allowActivate && (payload.assetRef === null || payload.previousSnapshot === null)) {
    return failVariant(`${at}.payload`, 'host.activate requires assetRef and previousSnapshot');
  }
  return null;
}

function checkEffectPayload(record: Record<string, unknown>, at: string): { keyword: string; message: string } | null {
  const hasTool = record.toolName !== null || record.argumentsRef !== null;
  const hasTargets = (record.targetIds as unknown[]).length > 0;
  const hasActivate = record.assetRef !== null || record.previousSnapshot !== null;
  const hasAgent = record.context !== null && record.graphRef === null;
  const hasDelegate = record.graphRef !== null;
  const activeVariants = [hasAgent, hasTool, hasDelegate, hasTargets, hasActivate].filter(Boolean).length;
  if (activeVariants > 1) return failVariant(at, 'EffectPayload mixes fields from incompatible effect kinds');
  return null;
}

export function checkSemanticVariant(
  defName: string | null,
  value: unknown,
  at: string,
): { keyword: string; message: string } | null {
  if (defName === null || value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  switch (defName) {
    case 'DecisionRecord':
      return checkDecisionRecord(record, at);
    case 'EdgeSpec':
      return checkEdgeSpec(record, at);
    case 'Predicate':
      return checkPredicate(record, at);
    case 'Effect':
      return checkEffect(record, at);
    case 'EffectPayload':
      return checkEffectPayload(record, at);
    default:
      return null;
  }
}
