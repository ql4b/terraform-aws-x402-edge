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
 * Body of a settlement-failure response. `details` carries the facilitator's
 * reason only when it is a short machine code. The x402 data is in the core's
 * PAYMENT-RESPONSE header, passed through unchanged; the body is the module's
 * own (specs/transports-v2/http.md, "Response Body").
 */
export function settlementFailedBody(reason?: unknown): { error: string; details?: string } {
  const body: { error: string; details?: string } = { error: 'Settlement failed' };
  if (typeof reason === 'string' && SAFE_SETTLEMENT_REASON.test(reason)) {
    body.details = reason;
  }
  return body;
}

/**
 * Body of the 502 returned when the settle call does not finish before the
 * module's deadline. The payment may or may not have settled, so this is a 5xx,
 * not the 402 that asks for payment.
 */
export function settlementTimeoutBody(deadlineMs: number): { error: string } {
  return {
    error: `Settlement did not finish within ${deadlineMs} ms. The payment may have settled: check the chain before paying again.`,
  };
}

/** Body of a 503 when the facilitator credentials cannot be read. */
export const CREDENTIALS_UNAVAILABLE_BODY = { error: 'Payment service temporarily unavailable' } as const;

/**
 * Body of a 502 for a transport failure on a facilitator call (network error,
 * non-2xx reply without a usable body). Fixed text: the underlying message can
 * carry the facilitator's response body; it goes to the logs.
 */
export function facilitatorCallFailedBody(operation: 'verify' | 'settle'): { error: string } {
  return { error: `Facilitator ${operation} failed` };
}

/** Body of a 500, as in the reference transport. */
export const INTERNAL_ERROR_BODY = { error: 'Internal Server Error' } as const;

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
