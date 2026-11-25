/** The host-visible `evofenceNative` projection, plus a one-shot report when it cannot register. */
import { fail } from '../../protocol/index.js';
import { emitObservation } from './health.js';
import type { DshComposition, DshSession, NativeContext } from './types.js';

export interface NativeProjection {
  /** Disposer for the host registration. */
  readonly dispose: () => void;
  /** Report a deferred registration failure on a bound session, at most once. */
  flush(session: DshSession): void;
}

export function registerNativeProjection(ctx: NativeContext, composition: DshComposition,
  firstSession: () => DshSession | undefined): NativeProjection {
  let fault: ReturnType<typeof fail> | null = null;
  let reported = false;
  function flush(session: DshSession): void {
    if (fault === null || reported || session.disposed) return;
    reported = true;
    emitObservation(session, composition, { type: 'projection/register-failed',
      hostSessionId: session.agent.id, seq: null, callId: null, isError: true });
  }
  function failRegistration(): void {
    fault = fail('EFK_EFFECT_UNKNOWN', 'session projection registration failed; the evofenceNative view is unavailable');
    if (typeof ctx.logger?.warn === 'function') {
      ctx.logger.warn('[evofence] session projection registration failed; the evofenceNative view is unavailable');
    }
    const bound = firstSession();
    if (bound !== undefined) flush(bound);
  }
  const schema = composition.helpers.projectionSchema;
  const dispose = ctx.sessionProjections.register({ key: 'evofenceNative', stateVersion: 1, stateSchema: schema,
    init: header => ({ hostSessionId: header.id, lastSeq: -1, requests: 0 }),
    apply: (state, event) => ({ ...state, lastSeq: event.seq,
      requests: state.requests + (event.type === 'assistant/message' || event.type === 'assistant/attempt' ? 1 : 0) }),
    wire: { viewSchema: schema, view: state => ({ hostSessionId: state.hostSessionId, lastSeq: state.lastSeq, requests: state.requests }) } });
  // The registration handle is a thenable; a rejection only reaches this binding if it is observed.
  // Keep working without the native view, but say so once instead of leaving a silent hole.
  void Promise.resolve(dispose).then(undefined, failRegistration);
  return { dispose, flush };
}
