/** Default in-memory DSH composition (zero SQLite / external SDK dependency) and loop bounds. */
import { createHash, randomUUID } from 'node:crypto';
import { fail } from '../../protocol/index.js';
import { err, ok, type ArtifactRef, type Effect, type HostResult } from '../../runtime/host-port/index.js';
import type { CreateSessionRequest, PolicyPort, SessionPorts } from '../../runtime/session/index.js';
import { createMemoryArtifactStore, createMemoryEventStore, type DigestPort } from '../../storage/index.js';
import type {
  DshComposition, DshObservation, NativeAgent, NativeExecution, NativeHelpers,
  NativeToolDefinition, ProjectionState,
} from './types.js';

const DEFAULT_MULTI_STEP_LIMIT = 8;

export interface DefaultDshCompositionOptions {
  readonly version?: string;
  readonly helpers?: Partial<NativeHelpers>;
  readonly ports?: Partial<Omit<SessionPorts, 'host'>>;
  readonly sessionFor?: (agent: NativeAgent) => CreateSessionRequest | null;
  readonly usageSource?: 'synthetic' | 'host-normalized';
  readonly allowTool?: (effect: Effect, exec: NativeExecution) => Promise<HostResult<void>>;
  readonly onObservation?: (observation: DshObservation) => void;
  readonly maxPreSteps?: number;
  readonly allowMultiStepToolLoop?: boolean;
}

/** Resolve the bounded pre-step ceiling for one admitted host.agent invocation. */
export function resolveMaxPreSteps(composition: Pick<DshComposition, 'maxPreSteps' | 'allowMultiStepToolLoop'>): number {
  if (composition.allowMultiStepToolLoop === false) {
    if (composition.maxPreSteps !== undefined && (!Number.isSafeInteger(composition.maxPreSteps) || composition.maxPreSteps < 1)) {
      throw new Error('DSH composition maxPreSteps must be a positive safe integer');
    }
    return 1;
  }
  if (composition.maxPreSteps !== undefined) {
    if (!Number.isSafeInteger(composition.maxPreSteps) || composition.maxPreSteps < 1) {
      throw new Error('DSH composition maxPreSteps must be a positive safe integer');
    }
    return composition.maxPreSteps;
  }
  return composition.allowMultiStepToolLoop === true ? DEFAULT_MULTI_STEP_LIMIT : 1;
}

function toJsonParameters(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (raw.type === 'object') return { ...raw };
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(raw)) {
    if (spec === null || typeof spec !== 'object') continue;
    const entry = spec as { type?: string; required?: boolean; description?: string };
    const prop: Record<string, unknown> = { type: typeof entry.type === 'string' ? entry.type : 'string' };
    if (typeof entry.description === 'string') prop.description = entry.description;
    properties[key] = prop;
    if (entry.required === true) required.push(key);
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function defaultDefineTool(definition: NativeToolDefinition): unknown {
  const parameters = toJsonParameters(definition.parameters);
  const required = Array.isArray(parameters.required) ? parameters.required as string[] : [];
  const properties = (parameters.properties ?? {}) as Record<string, { type?: string }>;
  return {
    name: definition.name,
    description: definition.description,
    parameters,
    output: definition.output,
    async execute(args: unknown, exec: NativeExecution): Promise<unknown> {
      const record = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {};
      for (const field of required) {
        if (record[field] === undefined) throw new Error(`Missing required argument "${field}" for ${definition.name}`);
      }
      for (const [field, schema] of Object.entries(properties)) {
        if (record[field] !== undefined && schema.type === 'string' && typeof record[field] !== 'string') {
          throw new TypeError(`Argument "${field}" for ${definition.name} must be a string`);
        }
      }
      return definition.execute(record, exec);
    },
  };
}

function defaultProjectionSchema(): { parse(value: unknown): ProjectionState & Record<string, unknown> } {
  return {
    parse(value: unknown): ProjectionState & Record<string, unknown> {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('evofenceNative projection must be an object');
      }
      const record = value as Record<string, unknown>;
      if (typeof record.hostSessionId !== 'string') throw new TypeError('evofenceNative.hostSessionId must be a string');
      if (typeof record.lastSeq !== 'number' || !Number.isInteger(record.lastSeq)) {
        throw new TypeError('evofenceNative.lastSeq must be an integer');
      }
      if (typeof record.requests !== 'number' || !Number.isInteger(record.requests) || record.requests < 0) {
        throw new TypeError('evofenceNative.requests must be a non-negative integer');
      }
      return { ...record, hostSessionId: record.hostSessionId, lastSeq: record.lastSeq, requests: record.requests };
    },
  };
}

function defaultPolicyPort(): PolicyPort {
  const refuse = (
    code: Parameters<typeof fail>[0],
    message: string,
    refs: readonly string[],
  ) => ({ ok: false as const, error: fail(code, message, refs) });
  return {
    inspect(seed, node, _binding, now) {
      const grant = seed.grants[0];
      const op = seed.operations[node.nodeId];
      const capabilities = op === undefined ? [] : [op.kind];
      const rawScope = grant?.scope ?? { workspaceRef: null, readResources: [], writeResources: [], artifactScopes: [], trustDomain: 'same-user' as const };
      const scope = { ...rawScope, workspaceRef: (rawScope.workspaceRef ?? null) as ArtifactRef | null };
      const authority = grant === undefined
        ? refuse('EFK_AUTHORITY_DENIED', 'session seed declares no authority grant', [node.nodeId])
        : grant.revoked
          ? refuse('EFK_GRANT_REVOKED', 'authority grant has been revoked', [grant.grantId])
          : grant.expiresAt !== null && now >= grant.expiresAt
            ? refuse('EFK_GRANT_EXPIRED', 'authority grant has expired', [grant.grantId])
            : {
                ok: true as const,
                value: {
                  scope,
                  capabilities,
                  nodeIds: [node.nodeId],
                  maxDelegationDepth: grant.remainingDepth,
                  expiresAt: grant.expiresAt,
                  trustDomain: scope.trustDomain,
                },
              };
      return {
        policy: {
          policyId: 'dsh-default-policy',
          evolutionMode: 'optional',
          evolutionCapabilities: [],
          requireTrustDomain: 'same-user',
          requireCompleteUsage: false,
        },
        authority,
        negotiation: {
          ok: true as const,
          value: {
            status: 'executable' as const,
            taskDigest: seed.graphRef.digest,
            manifestDigest: seed.graphRef.digest,
            satisfied: [],
            gaps: [],
            selectedAlternatives: [],
            approvalRefs: [],
          },
        },
      };
    },
    resume(seed, _state, request) {
      return request.manifestRef.digest === seed.graphRef.digest
        ? { ok: true as const, value: undefined }
        : refuse('EFK_SOURCE_PIN_DRIFT', 'resume manifest digest differs from pinned graph', [request.manifestRef.id]);
    },
  };
}

/** Construct a lightweight in-memory DshComposition without SQLite or host credentials. */
export function createDefaultDshComposition(options: DefaultDshCompositionOptions = {}): DshComposition {
  const digest: DigestPort = options.ports?.digest ?? {
    digest: bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
  const clock = options.ports?.clock ?? { now: () => Date.now() };
  const store = options.ports?.store ?? createMemoryEventStore({ digest });
  const artifacts = options.ports?.artifacts ?? createMemoryArtifactStore({ digest });
  const policy = options.ports?.policy ?? defaultPolicyPort();
  const evaluator = options.ports?.evaluator ?? {
    issuer: { actorId: 'dsh-default-evaluator', kind: 'evaluator' as const, identityRef: null },
    evaluateTask: async () => err(fail('EFK_CAPABILITY_UNSUPPORTED', 'no independent evaluator configured in default DSH composition')),
  };
  const helpers: NativeHelpers = {
    message: options.helpers?.message ?? ((text: string) => ({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })),
    defineTool: options.helpers?.defineTool ?? defaultDefineTool,
    projectionSchema: options.helpers?.projectionSchema ?? defaultProjectionSchema(),
  };
  return {
    version: options.version ?? '0.2.0-rc.2',
    helpers,
    ports: {
      store,
      artifacts,
      clock,
      digest,
      policy,
      evaluator,
      leaseTtlMs: options.ports?.leaseTtlMs ?? 60_000,
      effectTtlMs: options.ports?.effectTtlMs ?? 60_000,
      maxConcurrentAgents: options.ports?.maxConcurrentAgents ?? 1,
      depth: options.ports?.depth ?? 0,
      maxDepth: options.ports?.maxDepth ?? 1,
    },
    sessionFor: options.sessionFor ?? (() => null),
    usageSource: options.usageSource ?? 'host-normalized',
    allowTool: options.allowTool ?? (async () => ok(undefined)),
    onObservation: options.onObservation ?? (() => {}),
    ...(options.maxPreSteps !== undefined ? { maxPreSteps: options.maxPreSteps } : {}),
    ...(options.allowMultiStepToolLoop !== undefined ? { allowMultiStepToolLoop: options.allowMultiStepToolLoop } : {}),
  };
}
