/** Session recovery state persistence & reconstruction across native resume. */
import { canonical, type EventStore } from '../../kernel/store/index.js';
import type { Receipt, Usage } from '../../runtime/host-port/index.js';
import type { RuntimeState } from '../../runtime/session/index.js';
import { identity, invocationUsage } from './mapping.js';
import type { BoardLink, DshComposition, DshSession, NativeContext, NativeTask } from './types.js';

export interface RecoverySnapshot {
  readonly receipts: Readonly<Record<string, Receipt>>;
  readonly usages: Readonly<Record<string, readonly Usage[]>>;
  readonly dispatched: Readonly<Record<string, string>>;
  readonly boardLinks: Readonly<Record<string, BoardLink>>;
}

const storeRecovery = new WeakMap<EventStore, Map<string, RecoverySnapshot>>();

function cloneSnapshot(session: DshSession): RecoverySnapshot {
  return structuredClone({
    receipts: Object.fromEntries(session.receipts),
    usages: Object.fromEntries(session.usages),
    dispatched: Object.fromEntries(session.dispatched),
    boardLinks: Object.fromEntries(session.boardLinks),
  });
}

function readProjectionRecovery(ctx: NativeContext, session: DshSession): RecoverySnapshot | undefined {
  const cell = ctx.sessionProjections.stateOf?.(session.agent.session, 'evofenceNative');
  const raw = cell?.recovery;
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined;
  return raw as RecoverySnapshot;
}

/** Persist the session's host maps onto both the store-scoped recovery map and evofenceNative projection. */
export function saveRecoverySnapshot(ctx: NativeContext, composition: DshComposition, session: DshSession): void {
  const snapshot = cloneSnapshot(session);
  let bySession = storeRecovery.get(composition.ports.store);
  if (bySession === undefined) {
    bySession = new Map();
    storeRecovery.set(composition.ports.store, bySession);
  }
  bySession.set(session.agent.id, snapshot);
  const cell = ctx.sessionProjections.stateOf?.(session.agent.session, 'evofenceNative');
  if (cell !== undefined) cell.recovery = structuredClone(snapshot);
}

function mergeSnapshot(session: DshSession, snapshot: RecoverySnapshot | undefined): void {
  if (snapshot === undefined) return;
  for (const [k, v] of Object.entries(snapshot.dispatched ?? {})) {
    if (!session.dispatched.has(k)) session.dispatched.set(k, v);
  }
  for (const [k, v] of Object.entries(snapshot.receipts ?? {})) {
    const existing = session.receipts.get(k);
    if (existing === undefined || (existing.status === 'unknown' && v.status !== 'unknown')) {
      session.receipts.set(k, structuredClone(v));
    }
  }
  for (const [k, v] of Object.entries(snapshot.usages ?? {})) {
    if (!session.usages.has(k)) session.usages.set(k, structuredClone(v));
  }
  for (const [k, v] of Object.entries(snapshot.boardLinks ?? {})) {
    if (!session.boardLinks.has(k)) session.boardLinks.set(k, structuredClone(v));
  }
}

/** Reconstruct receipts, usages, dispatched keys and boardLinks from kernel state, snapshotEvents and projection recovery. */
export function restoreSessionState(
  ctx: NativeContext,
  composition: DshComposition,
  session: DshSession,
  openedState: RuntimeState,
): void {
  for (const entry of openedState.outbox.entries) {
    if (entry.state === 'intended') continue;
    const effect = openedState.effects[entry.effectId];
    if (effect !== undefined) session.dispatched.set(effect.idempotencyKey, canonical(effect));
  }
  for (const event of openedState.events) {
    if (event.type !== 'receipt.applied' && event.type !== 'receipt.archived') continue;
    const refId = event.payload.objectRef?.id;
    if (refId === undefined) continue;
    const r = openedState.receipts[refId] as Receipt | undefined;
    if (r !== undefined) session.receipts.set(r.effectId, r);
  }
  for (const r of Object.values(openedState.receipts) as Receipt[]) {
    if (!session.receipts.has(r.effectId)) session.receipts.set(r.effectId, r);
  }

  mergeSnapshot(session, readProjectionRecovery(ctx, session));
  mergeSnapshot(session, storeRecovery.get(composition.ports.store)?.get(session.agent.id));

  const events = session.agent.session.snapshotEvents();
  for (const [effectId, r] of session.receipts) {
    if (session.usages.has(effectId)) continue;
    if (r.observability.length > 0) {
      const obsSet = new Set(r.observability);
      const matched = events.filter(e => obsSet.has(identity(composition, 'dsh-event', [session.agent.id, e.seq])));
      if (matched.length > 0) {
        const inv = invocationUsage(session, composition, matched);
        if (inv.ok && inv.value.length > 0) {
          session.usages.set(effectId, inv.value);
          continue;
        }
      }
    }
    if (r.usage.length > 0) session.usages.set(effectId, r.usage);
  }

  const tasks = new Map<string, NativeTask>();
  for (const event of events) {
    if (event.type === 'team/task' && event.data.task !== undefined) tasks.set(event.data.task.id, event.data.task);
  }
  for (const task of tasks.values()) {
    if (task.status === 'deleted' || task.ownerId === undefined || session.boardLinks.has(task.id)) continue;
    const desc = (task as NativeTask & { description?: string }).description;
    if (typeof desc === 'string' && desc.startsWith('projection-only:')) {
      const claimId = desc.slice('projection-only:'.length);
      const claim = openedState.scheduler.claims.find(c => c.claimId === claimId);
      if (claim !== undefined) {
        session.boardLinks.set(task.id, {
          taskId: task.id,
          ownerSessionId: task.ownerId,
          nodeId: claim.binding.nodeId,
          attemptId: claim.binding.attemptId,
          ownerClaimId: claim.claimId,
        });
      }
    }
  }

  saveRecoverySnapshot(ctx, composition, session);
}
