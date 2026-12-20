import { SettleError, VerifyError } from '@x402/core/types';

/**
 * Which side a verify or settle failure came from, for the status contract
 * (docs/status-contract.md): 4xx when the client erred, 5xx when the server
 * side (this module, the facilitator, the seller's configuration) did.
 *
 * The core folds some facilitator failures into ordinary results before the
 * middleware sees them. At verify, any error other than a
 * FacilitatorResponseError (a network failure, unreadable credentials) becomes
 * a 402 challenge carrying the raw message. At settle, a transport failure
 * after the call was sent (a network error, a non-2xx reply with an unparseable
 * body) comes back as a `success: false` result, indistinguishable from a
 * facilitator's own answer. The core's `onVerifyFailure` / `onSettleFailure`
 * hooks see the thrown error first; they record it here so the middleware can
 * tell the cases apart.
 *
 * Records are keyed by object identity (the request's HTTP adapter, the payment
 * payload passed to `processSettlement`), so concurrent requests in one process
 * never mix and entries are garbage collected with the request.
 */

/** The error behind a verify failure, by the request's HTTP adapter. */
const verifyFailureCauses = new WeakMap<object, unknown>();

/** The error behind a settle failure, by the payment payload that was settled. */
const settleFailureCauses = new WeakMap<object, unknown>();

/** The request adapter the core passes along as `transportContext.request.adapter`. */
function adapterOf(transportContext: unknown): object | undefined {
  const adapter = (transportContext as { request?: { adapter?: unknown } } | undefined)?.request?.adapter;
  return adapter !== null && typeof adapter === 'object' ? adapter : undefined;
}

/**
 * Called from the core's `onVerifyFailure` hook for every error it does not
 * recover. The core then folds the error into a 402 challenge whose `error` is
 * the raw message (unless it is a FacilitatorResponseError, which it rethrows).
 */
export function recordVerifyFailure(transportContext: unknown, error: unknown): void {
  const adapter = adapterOf(transportContext);
  if (adapter) verifyFailureCauses.set(adapter, error);
}

/** The error recorded for a failed verify of the request served by `adapter`, if any. */
export function verifyFailureCause(adapter: unknown): unknown {
  if (adapter === null || typeof adapter !== 'object') return undefined;
  return verifyFailureCauses.get(adapter);
}

/** Called from the core's `onSettleFailure` hook with the context's payload and error. */
export function recordSettleFailure(paymentPayload: unknown, error: unknown): void {
  if (paymentPayload !== null && typeof paymentPayload === 'object') {
    settleFailureCauses.set(paymentPayload, error);
  }
}

/** The error recorded for a failed settlement of `paymentPayload`, if any. */
export function settleFailureCause(paymentPayload: unknown): unknown {
  if (paymentPayload === null || typeof paymentPayload !== 'object') return undefined;
  return settleFailureCauses.get(paymentPayload);
}

/**
 * True when a settle failure is the facilitator's own answer: a returned
 * `success: false` (the core hands the hook a SettleError built from it) or a
 * non-2xx reply carrying a SettleResponse (thrown as SettleError). Anything
 * else the core folded into a failure result is a transport error.
 */
export function isFacilitatorSettleAnswer(cause: unknown): boolean {
  return cause === undefined || cause instanceof SettleError;
}

/**
 * A facilitator that refuses a payment with a non-2xx status makes the core's
 * HTTP client throw a VerifyError instead of returning `isValid: false`. The
 * core would turn it into a 402 whose `error` is "reason: message". Recovered
 * into the refusal it carries, the 402 challenge names the code alone, the same
 * answer as for a 2xx refusal (docs/status-contract.md, "Verify refusals").
 * Returns undefined for any other error.
 */
export function verifyRefusalFrom(error: unknown):
  | { isValid: false; invalidReason: string; invalidMessage?: string; payer?: string }
  | undefined {
  if (!(error instanceof VerifyError)) return undefined;
  return {
    isValid: false,
    invalidReason: error.invalidReason ?? 'unexpected_verify_error',
    ...(error.invalidMessage !== undefined ? { invalidMessage: error.invalidMessage } : {}),
    ...(error.payer !== undefined ? { payer: error.payer } : {}),
  };
}

/**
 * Settle codes that are the server side's error, with their status
 * (docs/status-contract.md, "Settle failure codes").
 */
const SERVER_SIDE_SETTLE_CODES: Readonly<Record<string, number>> = {
  // The facilitator cannot pay gas; the payment is valid. The spec says the
  // client should not re-sign, so not the 402 that asks for payment.
  invalid_exact_evm_facilitator_insufficient_balance: 503,
  // Verify accepted the same requirements and scheme. Refusing them at settle
  // is the seller and its facilitator contradicting each other.
  invalid_payment_requirements: 500,
  unsupported_scheme: 500,
  // A failure inside the facilitator; whether the transfer landed is unknown.
  unexpected_settle_error: 502,
};

/** HTTP status for a settle failure the facilitator answered with `errorReason`. */
export function settleFailureStatus(errorReason: unknown): number {
  if (typeof errorReason === 'string' && Object.hasOwn(SERVER_SIDE_SETTLE_CODES, errorReason)) {
    return SERVER_SIDE_SETTLE_CODES[errorReason];
  }
  // Every other code is the client's error: 402, as in the reference transport.
  // That includes codes outside spec section 9: a facilitator-specific code does
  // not say which side erred, and the default follows the reference
  // (docs/status-contract.md, "Decided"). settlement_pending also lands here
  // until its own analysis (docs/status-contract.md, "Deferred"); the core's
  // PAYMENT-RESPONSE still carries the broadcast transaction hash.
  return 402;
}
