/** An in-process handoff exists only while the caller that won the outbox CAS is dispatching. */
import type { Event } from '../../kernel/store/contracts.js';
import { canonical } from '../../kernel/store/identity.js';
import type { AuthorizedEffect } from './types.js';

interface Ownership {
  readonly claimId: string;
  readonly revision: number;
  readonly effect: string;
  consumed: boolean;
}

const ownership = new WeakMap<AuthorizedEffect, Ownership>();

export function handoffDispatch(authorized: AuthorizedEffect, claimId: string, revision: number): () => void {
  ownership.set(authorized, { claimId, revision, effect: canonical(authorized.effect), consumed: false });
  return () => { ownership.delete(authorized); };
}

export function ownsDispatch(authorized: AuthorizedEffect, event: Event): boolean {
  const owned = ownership.get(authorized);
  const effect = authorized.effect;
  return owned !== undefined && !owned.consumed && owned.effect === canonical(effect)
    && event.type === 'effect.dispatched' && event.eventId === owned.claimId && event.causedBy === owned.claimId
    && event.revision === owned.revision && event.sessionId === effect.binding.sessionId
    && event.epoch === effect.binding.epoch && event.payload.effectId === effect.effectId
    && canonical(event.payload.binding) === canonical(effect.binding);
}

export function consumeDispatch(authorized: AuthorizedEffect, event: Event): boolean {
  if (!ownsDispatch(authorized, event)) return false;
  ownership.get(authorized)!.consumed = true;
  return true;
}
