/** Scoped gates run inside the native waterfalls, preserving the host's permissions. */
import { canonical } from '../../kernel/store/index.js';
import { fail } from '../../protocol/index.js';
import { err, ok, type HostObservation, type HostResult } from '../../runtime/host-port/index.js';
import { resolveMaxPreSteps } from './composition.js';
import { childAdmitted } from './delegation-guards.js';
import { updateRecord } from './delegation-evidence.js';
import type { NativeAgent } from './types.js';
import type { DelegationContext, DelegationPorts, DelegationRecord } from './delegation-types.js';

interface PreStepMessageShape {
  readonly role?: string;
  readonly source?: { readonly kind?: string; readonly senderSessionId?: string; readonly messageId?: string };
}

function active(ctx: DelegationContext, ports: DelegationPorts, agent: NativeAgent): HostResult<DelegationRecord | null> {
  const rows = ports.store.list();
  if (!rows.ok) return rows;
  const membership = ctx.agentTeams.tryMembership(agent);
  if (membership === undefined || membership.role !== 'teammate') return ok(null);
  const record = rows.value.find(r => r.teamId === membership.id && r.phase !== 'settled'
    && (r.childId === agent.id || (r.childId === null && r.childName === membership.name)));
  if (record === undefined) return ok(null);
  return record.childId === null
    ? updateRecord(ports, record.key, latest => latest.childId === null ? { childId: agent.id } : null)
    : ok(record);
}

function isChildSettlementNotice(message: unknown, parentId: string, rows: readonly DelegationRecord[]): boolean {
  const msg = message as PreStepMessageShape;
  return msg?.role === 'user' && msg.source?.kind === 'subagent-settled'
    && rows.some(r => r.parentId === parentId && r.childId === msg.source?.senderSessionId);
}

function isStaleTeamMessage(message: unknown, record: DelegationRecord, rows: readonly DelegationRecord[]): boolean {
  const msg = message as PreStepMessageShape;
  if (msg?.role !== 'user' || msg.source?.kind !== 'team-message') return false;
  const msgId = msg.source.messageId;
  if (msgId === undefined) return false;
  if (record.plan.target.kind === 'existing' && record.messageId !== null && msgId !== record.messageId) return true;
  return rows.some(r => r.messageId === msgId && (r.key !== record.key || r.interrupted === true
    || r.phase === 'settled' || r.receipt?.status === 'cancelled'));
}

export function installDelegationHooks(ctx: DelegationContext, ports: DelegationPorts): () => void {
  const maxPreSteps = resolveMaxPreSteps(ports.composition);
  const removers: (() => void)[] = [
    ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
      const rows = ports.store.list();
      // Reject unrequested standalone subagent-settled wakeups on the Lead (step 1 with only notices),
      // while preserving active Lead turns (step > 1 or real user prompt) by stripping the notice.
      const userMessages = (messages as PreStepMessageShape[]).filter(m => m.role === 'user');
      if (userMessages.some(m => m.source?.kind === 'subagent-settled')) {
        if (!rows.ok) return { kind: 'reject' };
        const hasChildNotice = userMessages.some(m => isChildSettlementNotice(m, agent.id, rows.value));
        if (hasChildNotice) {
          const allChildNotices = userMessages.every(m => isChildSettlementNotice(m, agent.id, rows.value));
          if ((step ?? 1) === 1 && allChildNotices) return { kind: 'reject' };
          const decision = await next();
          if (decision.kind !== 'enter') return decision;
          return {
            ...decision,
            messages: decision.messages.filter(m => !isChildSettlementNotice(m, agent.id, rows.value)),
          };
        }
      }
      const found = active(ctx, ports, agent);
      if (!found.ok) return { kind: 'reject' };
      if (found.value === null) return next();
      const record = found.value;
      if (rows.ok && (messages as unknown[]).some(m => isStaleTeamMessage(m, record, rows.value))) {
        updateRecord(ports, record.key, latest => latest.phase === 'settled' ? null : { unconfirmed: true });
        return { kind: 'reject' };
      }
      const maxChildSteps = Math.min(maxPreSteps, record.grant.budget.maxRequests);
      let allowed = false;
      const recorded = updateRecord(ports, record.key, latest => {
        const count = latest.preSteps + 1;
        allowed = count <= maxChildSteps && childAdmitted(ctx, ports, latest)
          && agent.options.maxTokens !== undefined && agent.options.maxTokens <= latest.grant.budget.maxOutputTokens;
        return { preSteps: count, unconfirmed: latest.unconfirmed || !allowed };
      });
      if (!recorded.ok || !allowed) return { kind: 'reject' };
      return next();
    }),
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.agent === undefined) return next();
      const found = active(ctx, ports, exec.agent);
      if (!found.ok) return { kind: 'deny', reason: found.error.code };
      if (found.value === null) return next();
      const record = found.value;
      if (!childAdmitted(ctx, ports, record)) return { kind: 'deny', reason: 'EFK_AUTHORITY_DENIED' };
      const admitted = await ports.allowChild(record.grant, exec);
      if (!admitted.ok) return { kind: 'deny', reason: admitted.error.code };
      const saved = updateRecord(ports, record.key, latest => latest.phase === 'settled'
        ? null
        : { gatedCalls: latest.gatedCalls.includes(exec.callId) ? latest.gatedCalls : [...latest.gatedCalls, exec.callId] });
      return saved.ok ? next() : { kind: 'deny', reason: saved.error.code };
    }),
    ctx.on('tools/execute', (exec, next) => {
      if (exec.agent === undefined) return next();
      const found = active(ctx, ports, exec.agent);
      if (found.ok && found.value !== null) {
        updateRecord(ports, found.value.key, latest => {
          const prior = latest.dispatchedCalls ?? [];
          return prior.includes(exec.callId) ? null : { dispatchedCalls: [...prior, exec.callId] };
        });
      }
      return next();
    }),
    ctx.on('tools/result', (exec, result) => {
      if (exec.agent === undefined) return;
      const found = active(ctx, ports, exec.agent);
      if (!found.ok || found.value === null) return;
      updateRecord(ports, found.value.key, latest => {
        const resultCalls = latest.resultCalls.includes(exec.callId)
          ? latest.resultCalls : [...latest.resultCalls, exec.callId];
        const prevErrors = latest.errorCalls ?? [];
        const errorCalls = result.isError && !prevErrors.includes(exec.callId)
          ? [...prevErrors, exec.callId] : prevErrors;
        return { resultCalls, errorCalls };
      });
    }),
  ];
  if (typeof ctx.tools.guard === 'function') {
    removers.push(ctx.tools.guard(exec => {
      if (exec.agent === undefined) return undefined;
      const found = active(ctx, ports, exec.agent);
      if (!found.ok) return found.error.code;
      if (found.value === null) return undefined;
      if (!childAdmitted(ctx, ports, found.value)) return 'EFK_AUTHORITY_DENIED';
      if (!found.value.gatedCalls.includes(exec.callId)) {
        updateRecord(ports, found.value.key, latest => latest.phase === 'settled' ? null : { unconfirmed: true });
        return 'EFK_AUTHORITY_DENIED';
      }
      return undefined;
    }));
  }
  return () => { for (const remove of removers.reverse()) remove(); };
}
export async function board(ctx: DelegationContext, ports: DelegationPorts): Promise<HostResult<HostObservation>> {
  const rows = ports.store.list();
  if (!rows.ok) return rows;
  const state = ports.readKernel();
  if (!state.ok) return state;
  for (const record of rows.value) {
    if (record.taskId === null) continue;
    const claim = state.value.scheduler.claims.find(c => c.claimId === record.claimId
      && canonical(c.binding) === canonical(record.effect.binding));
    if (claim === undefined || claim.binding.epoch !== state.value.epoch) {
      const caller = ports.authority().caller;
      const task = caller.session.snapshotEvents().findLast(e => e.type === 'team/task' && e.data.task?.id === record.taskId)?.data.task;
      if (task?.ownerId !== undefined) {
        if (task.ownerId !== record.childId) return err(fail('EFK_HOST_BOARD_AUTHORITY_CONFLICT', 'native projection owner changed outside the kernel', [record.taskId]));
        // Kernel released the real claim. Release only its exact native projection; no new owner.
        await ctx.agentTeams.updateTask(caller, { taskId: record.taskId,
          expectedRevision: (task as typeof task & { revision: number }).revision, action: 'release' });
      }
      continue;
    }
    const projected = ports.projectBoard({ taskId: record.taskId, ownerSessionId: record.childId!,
      nodeId: claim.binding.nodeId, attemptId: claim.binding.attemptId, ownerClaimId: claim.claimId });
    if (!projected.ok) return projected;
  }
  // Native enumeration (base HostPort) catches independent owners and changed mappings.
  return ports.base.observe(ports.authority().caller.id);
}
