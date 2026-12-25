/** Read a system error code without assuming the thrown value is an Error. */
export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

export class EvoFenceError extends Error {
  /** Stable, machine-readable failure code (e.g. `INVALID_CONTRACT`). An open set. */
  readonly code: string;
  /** Optional structured context, only printed when `EVOFENCE_DEBUG` is set. */
  readonly details: unknown;

  constructor(code: string, message: string, details: unknown = undefined) {
    super(message);
    this.name = 'EvoFenceError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Fail-closed assertion used throughout the 0.3.0 sources.
 *
 * Deliberately *not* declared as a TS assertion function (`asserts condition`): callers pass
 * arbitrary expressions, not just identifiers, and no caller relies on narrowing. Keeping the
 * signature permissive keeps the JS -> TS migration behavior-identical.
 */
export function invariant(condition: unknown, code: string, message: string, details?: unknown): void {
  if (!condition) throw new EvoFenceError(code, message, details);
}
