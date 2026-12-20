import { decodePaymentRequiredHeader } from '@x402/core/http';

/**
 * Lambda@Edge response format.
 */
export interface LambdaEdgeResponse {
  status: string;
  statusDescription?: string;
  body?: string;
  headers?: Record<string, Array<{ key: string; value: string }>>;
}

/**
 * Convert an HTTP response to Lambda@Edge response format.
 * For 402 responses (and a 400 that carries PAYMENT-REQUIRED), decodes the
 * PAYMENT-REQUIRED header and includes it in the body so the challenge is
 * human/machine-readable in the response payload.
 *
 * Adapted from the x402-foundation cloudfront-lambda-edge example.
 */
export function toLambdaResponse(
  status: number,
  headers: Record<string, string>,
  body?: unknown
): LambdaEdgeResponse {
  const lambdaHeaders: Record<string, Array<{ key: string; value: string }>> = {};

  for (const [key, value] of Object.entries(headers)) {
    lambdaHeaders[key.toLowerCase()] = [{ key, value }];
  }

  // For 402 responses, and the 400 for an undecodable PAYMENT-SIGNATURE (which
  // keeps the challenge), decode PAYMENT-REQUIRED and use it as the body
  let responseBody = body;
  if ((status === 402 || status === 400) && headers['PAYMENT-REQUIRED']) {
    try {
      responseBody = decodePaymentRequiredHeader(headers['PAYMENT-REQUIRED']);
    } catch {
      // Fall back to original body if decoding fails
    }
  }

  return {
    status: String(status),
    statusDescription: status === 402 ? 'Payment Required' : undefined,
    headers: lambdaHeaders,
    body: responseBody
      ? typeof responseBody === 'string'
        ? responseBody
        : JSON.stringify(responseBody)
      : undefined,
  };
}
