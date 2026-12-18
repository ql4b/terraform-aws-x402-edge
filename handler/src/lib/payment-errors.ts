import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http';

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
