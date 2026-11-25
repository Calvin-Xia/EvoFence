import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import type { StoreResult } from '../../kernel/store/index.js';
import { createPromotionService } from '../../learning/promotion/index.js';
import type { QualificationContext } from '../../learning/assets/index.js';
import { records } from './journal.js';
import { begin } from './plan.js';
import { recover } from './recovery.js';
import type { MonitorInput, OrdinaryTaskView, RevocationPorts, RevocationRecord, SessionInvalidationEvent } from './types.js';

/** No constructor I/O. The promotion session is the sole durable truth; no timer or default host. */
export function createRevocationService(ports: RevocationPorts) {
  let tail = Promise.resolve();
  const listeners = new Set<(event: SessionInvalidationEvent) => void | Promise<void>>();
  function serial<T>(action: () => T | Promise<T>): Promise<T> {
    const result = tail.then(action);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  async function emitInvalidations(record: RevocationRecord): Promise<void> {
    for (const event of record.invalidatedSessions ?? []) {
      const callbacks = [...listeners];
      if (ports.onSessionInvalidated) callbacks.unshift(ports.onSessionInvalidated);
      // Durable invalidations remain queryable even when one callback cannot receive delivery.
      await Promise.allSettled(callbacks.map(listener => Promise.resolve().then(() => listener(event))));
    }
  }
  const promotion = createPromotionService(ports.promotion);
  function ordinaryView(context: QualificationContext): OrdinaryTaskView {
    const versions = promotion.activatedVersions(context);
    return versions.ok ? { versions: versions.value, evolutionError: null } : { versions: [],
      evolutionError: storeFail(versions.error.code, 'learning context unavailable; ordinary task continues').error };
  }
  return {
    monitor(input: MonitorInput) {
      const copy = JSON.parse(canonical(input)) as MonitorInput;
      return serial(() => {
        const journal = ports.promotion.journal.exportSession(ports.promotion.sessionId);
        const alreadyExists = journal.ok
          ? (records(ports, journal.value) as StoreResult<readonly RevocationRecord[]>)
          : null;
        const hadPrior = alreadyExists?.ok === true && alreadyExists.value.some(r => r.requestId === copy.requestId);
        return { result: begin(ports, copy), hadPrior };
      }).then(async ({ result, hadPrior }) => {
        if (result.ok && result.value !== null && !hadPrior) await emitInvalidations(result.value);
        return result;
      });
    },
    recover(requestId: string) { return serial(() => recover(ports, requestId)); },
    inspect() {
      const journal = ports.promotion.journal.exportSession(ports.promotion.sessionId);
      return journal.ok ? records(ports, journal.value) : journal;
    },
    invalidations(requestId?: string): StoreResult<readonly SessionInvalidationEvent[]> {
      const journal = ports.promotion.journal.exportSession(ports.promotion.sessionId);
      if (!journal.ok) return journal;
      const loaded = records(ports, journal.value);
      if (!loaded.ok) return loaded;
      const filtered = requestId === undefined
        ? loaded.value
        : loaded.value.filter(r => r.requestId === requestId);
      return storeOk(filtered.flatMap(r => r.invalidatedSessions ?? []));
    },
    onSessionInvalidated(listener: (event: SessionInvalidationEvent) => void | Promise<void>): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ordinaryView,
    /** The owning runtime executes the already-authorized ordinary task, outside the learning queue. */
    runOrdinary<T>(context: QualificationContext, task: (view: OrdinaryTaskView) => Promise<StoreResult<T>>): Promise<StoreResult<T>> {
      return task(ordinaryView(context));
    },
  };
}
