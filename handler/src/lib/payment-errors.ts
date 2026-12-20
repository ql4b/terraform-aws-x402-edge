import {
  decodePaymentRequiredHeader,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';

/**
 * `@x402/core` treats an undecodable PAYMENT-SIGNATURE header as if no header
 * had been sent (extractPayment swallows the decode error), so the client gets
 * the same generic "Payment required" for a malformed payment as for none.
 * Every later failure is already distinct (no matching requirements, the
 * facilitator's invalidReason, a thrown error), so this is the only case to fix.
 */
export const UNDECODABLE_PAYMENT_ERROR =
  'Invalid PAYMENT-SIGNATURE header: it must be a base64-encoded JSON x402 payment payload. Build one from an entry in accepts[] and retry.';

/** True when a PAYMENT-SIGNATURE header is present but cannot be decoded. */
export function isUndecodablePayment(headerValue: string | undefined): boolean {
  if (!headerValue) return false;
  try {
    decodePaymentSignatureHeader(headerValue);
    return false;
  } catch {
    return true;
  }
}

/**
 * Facilitators report a failed settlement with a short machine code (for
 * example `insufficient_funds`). That is useful to the payer and safe to show.
 * Anything else (free text, a stack, a URL) is not.
 */
const SAFE_SETTLEMENT_REASON = /^[A-Za-z0-9_.:-]{1,80}$/;

/**
 * Body of the 402 returned when settlement fails. `details` carries the
 * facilitator's reason only when it is a short machine code. Text from a thrown
 * error is never included: it can name internal hosts, secret ARNs or
 * facilitator response bodies. That detail goes to the logs instead.
 */
export function settlementFailedBody(reason?: unknown): { error: string; details?: string } {
  const body: { error: string; details?: string } = { error: 'Settlement failed' };
  if (typeof reason === 'string' && SAFE_SETTLEMENT_REASON.test(reason)) {
    body.details = reason;
  }
  return body;
}

/**
 * Spec §9 code for a settlement failure with no usable facilitator code (an
 * exception, or a reason that is free text).
 */
export const UNEXPECTED_SETTLE_ERROR = 'unexpected_settle_error';

/** A transaction hash or payer address: alphanumeric, optionally 0x-prefixed. */
const SAFE_CHAIN_VALUE = /^(0x)?[A-Za-z0-9]{1,128}$/;

/**
 * PAYMENT-RESPONSE header for a 402 settlement failure. The HTTP transport
 * carries the SettleResponse in this header on failure as well as on success
 * (specs/transports-v2/http.md, "Settlement Response Delivery"), so a client
 * can match on `errorReason` instead of parsing the body.
 *
 * Built here rather than taken from the core's result: the core puts
 * `errorMessage`, and for some failures the message of a thrown error, into
 * its header. That text can name internal hosts or secret ARNs. Only a short
 * machine code goes out (else `unexpected_settle_error`), `errorMessage` is
 * never set, and `transaction` / `payer` are passed only when they look like
 * chain values. Returns no header when the network is unknown, since the
 * SettleResponse requires it.
 */
export function settlementFailedHeaders(settlement: {
  errorReason?: unknown;
  transaction?: unknown;
  network?: unknown;
  payer?: unknown;
}): Record<string, string> {
  const { network } = settlement;
  if (typeof network !== 'string' || !SAFE_SETTLEMENT_REASON.test(network)) return {};
  const reason = settlementFailedBody(settlement.errorReason).details ?? UNEXPECTED_SETTLE_ERROR;
  const chainValue = (v: unknown) => (typeof v === 'string' && SAFE_CHAIN_VALUE.test(v) ? v : undefined);
  const payer = chainValue(settlement.payer);
  return {
    'PAYMENT-RESPONSE': encodePaymentResponseHeader({
      success: false,
      errorReason: reason,
      transaction: chainValue(settlement.transaction) ?? '',
      network: network as `${string}:${string}`,
      ...(payer ? { payer } : {}),
    }),
  };
}

/**
 * Body of the 504 returned when the settle call does not finish before its
 * deadline. The payment may or may not have settled, so this is deliberately not
 * a 402: a 402 tells the payer to pay again. `settlement: "unknown"` is the
 * machine-readable signal; the payer should check the chain before retrying.
 */
export function settlementTimeoutBody(): { error: string; settlement: 'unknown'; message: string } {
  return {
    error: 'Settlement timed out',
    settlement: 'unknown',
    message:
      'The payment may have been settled. Do not pay again before checking the chain for your transfer; the request can be retried once its status is known.',
  };
}

/**
 * Replace the generic `error` in a 402's PAYMENT-REQUIRED header. The response
 * body is derived from that header, so one change covers both. Returns the
 * headers unchanged if the header is absent or cannot be re-encoded.
 */
export function withErrorMessage(headers: Record<string, string>, message: string): Record<string, string> {
  const encoded = headers['PAYMENT-REQUIRED'];
  if (!encoded) return headers;
  try {
    const paymentRequired = decodePaymentRequiredHeader(encoded);
    return { ...headers, 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ ...paymentRequired, error: message }) };
  } catch {
    return headers;
  }
}
