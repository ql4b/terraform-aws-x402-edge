/**
 * Deadline for the settle call on origin-response.
 *
 * `processSettlement` has no timeout of its own. When the facilitator is slow
 * the Lambda runtime kills the function first (`Status: timeout`), the catch
 * block never runs, and CloudFront answers 503 LambdaExecutionError even though
 * the transfer may already be on-chain. A deadline shorter than the function
 * timeout lets the handler answer with a defined error instead.
 */

/** Time kept back from the Lambda timeout for logging and building the response. */
export const SETTLE_DEADLINE_MARGIN_MS = 1500;

export class SettlementTimeoutError extends Error {
  constructor(public readonly deadlineMs: number) {
    super(`settlement did not finish within ${deadlineMs} ms`);
    this.name = 'SettlementTimeoutError';
  }
}

/**
 * Milliseconds the settle call may take, from `context.getRemainingTimeInMillis()`
 * at the start of the handler. Undefined when the remaining time is unknown, in
 * which case no deadline is applied (the previous behaviour).
 */
export function settleDeadlineMs(
  remainingMs: number | undefined,
  marginMs: number = SETTLE_DEADLINE_MARGIN_MS
): number | undefined {
  if (remainingMs === undefined || !Number.isFinite(remainingMs)) return undefined;
  return Math.max(Math.floor(remainingMs - marginMs), 1);
}

/**
 * Reject with SettlementTimeoutError if `work` has not settled after `ms`.
 * `work` keeps running; only the wait is abandoned. With `ms` undefined the
 * promise is returned unchanged.
 */
export function withDeadline<T>(work: Promise<T>, ms: number | undefined): Promise<T> {
  if (ms === undefined) return work;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SettlementTimeoutError(ms)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
