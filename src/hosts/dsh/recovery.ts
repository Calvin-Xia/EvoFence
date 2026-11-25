/** Session recovery state persistence & reconstruction across native resume. */
import { decode, fail } from '../../protocol/index.js';
import { canonical } from '../../kernel/store/index.js';
import { err, ok, type HostResult, type Receipt, type Usage } from '../../runtime/host-port/index.js';
import type { RuntimeState } from '../../runtime/session/index.js';
import { identity, invocationUsage } from './mapping.js';
import type { BoardLink, DshComposition, DshSession } from './types.js';

export interface RecoverySnapshot {
  readonly receipts: Readonly<Record<string, Receipt>>;
  readonly usages: Readonly<Record<string, readonly Usage[]>>;
  readonly boardLinks: Readonly<Record<string, BoardLink>>;
}

const NAMESPACE = 'evofence-dsh-recovery-v1';

function recoveryError(session: DshSession) {
  return fail('EFK_EFFECT_UNKNOWN', 'DSH recovery data is unavailable or does not match the journal', [session.request.sessionId]);
}

export function saveRecoverySnapshot(composition: DshComposition, session: DshSession): HostResult<void> {
  const metadata = composition.ports.store.sessionMetadata;
  if (metadata === undefined) return ok(undefined);
  const snapshot: RecoverySnapshot = {
    receipts: Object.fromEntries(session.receipts),
    usages: Object.fromEntries(session.usages),
    boardLinks: Object.fromEntries(session.boardLinks),
  };
  try { return metadata.write(session.request.sessionId, NAMESPACE, canonical(snapshot)); }
  catch { return err(recoveryError(session)); }
}

function mergeSnapshot(composition: DshComposition, session: DshSession, state: RuntimeState): HostResult<void> {
  try {
    const read = composition.ports.store.sessionMetadata?.read(session.request.sessionId, NAMESPACE);
    if (read === undefined) return ok(undefined);
    if (!read.ok) return read;
    if (read.value === null) return ok(undefined);
    const snapshot = JSON.parse(read.value) as RecoverySnapshot;
    const dispatched = new Set(state.outbox.entries.filter(entry => entry.state !== 'intended').map(entry => entry.effectId));
    for (const [effectId, raw] of Object.entries(snapshot.receipts)) {
      if (!dispatched.has(effectId)) continue;
      const effect = state.effects[effectId];
      const decoded = decode('Receipt', raw);
      if (!decoded.ok || raw.effectId !== effectId || canonical(raw.binding) !== canonical(effect.binding)
        || canonical(raw.protocol) !== canonical(effect.protocol)
        || (raw.status !== 'unknown' && raw.observability.length === 0)) return err(recoveryError(session));
      const existing = session.receipts.get(effectId);
      if (existing === undefined || (existing.status === 'unknown' && raw.status !== 'unknown')) session.receipts.set(effectId, raw);
    }
    for (const [effectId, rows] of Object.entries(snapshot.usages)) {
      if (!dispatched.has(effectId) || !session.receipts.has(effectId)) continue;
      if (!Array.isArray(rows) || rows.some(row => !decode('Usage', row).ok)) return err(recoveryError(session));
      session.usages.set(effectId, rows);
    }
    for (const [taskId, link] of Object.entries(snapshot.boardLinks)) {
      if (link.taskId !== taskId || ![taskId, link.ownerSessionId, link.nodeId, link.attemptId, link.ownerClaimId]
        .every(id => decode('Id', id).ok)) return err(recoveryError(session));
      session.boardLinks.set(taskId, link);
    }
    return ok(undefined);
  } catch { return err(recoveryError(session)); }
}

/** Rebuild from the journal and transcript, then use host-private recovery for non-journalled data. */
export function restoreSessionState(
  composition: DshComposition,
  session: DshSession,
  openedState: RuntimeState,
): HostResult<void> {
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

  const recovered = mergeSnapshot(composition, session, openedState);
  if (!recovered.ok) return recovered;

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

  return ok(undefined);
}
