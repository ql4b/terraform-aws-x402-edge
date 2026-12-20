import type { CloudFrontRequest, CloudFrontResponse } from 'aws-lambda';
import type { x402HTTPResourceServer } from '@x402/core/server';
import { SETTLEMENT_OVERRIDES_HEADER, withPrivateCacheControl } from '@x402/core/server';
import { getFacilitatorResponseError } from '@x402/core/types';
import { CloudFrontHTTPAdapter } from './adapter';
import { toLambdaResponse, LambdaEdgeResponse } from './responses';
import { createX402Server, type X402ServerConfig } from './server';
import { CredentialsUnavailableError } from './credentials';
import {
  isUndecodablePayment,
  withErrorMessage,
  settlementFailedBody,
  settlementTimeoutBody,
  facilitatorCallFailedBody,
  CREDENTIALS_UNAVAILABLE_BODY,
  INTERNAL_ERROR_BODY,
  UNDECODABLE_PAYMENT_ERROR,
} from './payment-errors';
import {
  isFacilitatorSettleAnswer,
  settleFailureCause,
  settleFailureStatus,
  verifyFailureCause,
} from './failure-cause';
import { isCanonicalRequestPath } from './request-path';
import { PENDING_SETTLEMENT_HEADER, prepareVerifiedRequestForOrigin } from './forward';
import { buildPendingSettlement, settlementDeclaredExtensions } from './settlement-context';
import { shouldSettle } from './settle-status';
import { SettlementTimeoutError, withDeadline } from './deadline';

/**
 * x402 middleware for Lambda@Edge — verify on origin-request, settle on
 * origin-response (only when the origin succeeded). Adapted from the
 * x402-foundation cloudfront-lambda-edge example; this is the protocol-correct
 * "verify -> forward -> settle-only-on-success" flow (verify is a read-only
 * preflight; the response is released only after settlement).
 *
 * Lambda@Edge has no x402 framework package, so this is the module's HTTP
 * transport layer: a port of the reference middleware (`@x402/hono`,
 * `@x402/express`) at the pinned `@x402/core` version. Statuses and headers
 * follow docs/status-contract.md; every deviation from the reference is listed
 * there with its reason.
 */

/** Result types for middleware processing. */
export const MiddlewareResultType = {
  /** Continue processing — forward request/response to next step. */
  CONTINUE: 'continue',
  /** Respond immediately — return response to client. */
  RESPOND: 'respond',
} as const;

export type MiddlewareResultType =
  (typeof MiddlewareResultType)[keyof typeof MiddlewareResultType];

/** x402 HTTP process result types (from @x402/core). */
export const HTTPProcessResultType = {
  NO_PAYMENT_REQUIRED: 'no-payment-required',
  PAYMENT_VERIFIED: 'payment-verified',
  PAYMENT_ERROR: 'payment-error',
} as const;

export type HTTPProcessResultType =
  (typeof HTTPProcessResultType)[keyof typeof HTTPProcessResultType];

export type OriginRequestResult =
  | { type: typeof MiddlewareResultType.CONTINUE; request: CloudFrontRequest }
  | { type: typeof MiddlewareResultType.RESPOND; response: LambdaEdgeResponse };

export type OriginResponseResult =
  | { type: typeof MiddlewareResultType.CONTINUE; response: CloudFrontResponse }
  | { type: typeof MiddlewareResultType.RESPOND; response: LambdaEdgeResponse };

/** True when `error` (or anything in its `cause` chain) is a credentials failure. */
function isCredentialsError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof CredentialsUnavailableError) return true;
  }
  return false;
}

/** A JSON error response the module builds itself (not one of the core's). */
function errorResponse(status: number, body: unknown): LambdaEdgeResponse {
  return toLambdaResponse(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body);
}

export function createX402Middleware(config: X402ServerConfig) {
  let serverPromise: Promise<x402HTTPResourceServer> | null = null;

  const getServer = async (): Promise<x402HTTPResourceServer> => {
    if (!serverPromise) {
      // Do not cache a failed initialization (e.g. facilitator or Secrets
      // Manager briefly unreachable): the next request retries instead of the
      // container failing every request until it is recycled.
      serverPromise = createX402Server(config).catch((error) => {
        serverPromise = null;
        throw error;
      });
    }
    return serverPromise;
  };

  async function processOriginRequest(
    request: CloudFrontRequest,
    distributionDomain: string
  ): Promise<OriginRequestResult> {
    console.log('x402 origin-request:', request.uri);

    // Security: strip any pre-existing settlement header to prevent a client
    // from injecting a "already-verified" marker and bypassing payment.
    delete request.headers[PENDING_SETTLEMENT_HEADER];

    // Route matching below uses the URI exactly as received, while CloudFront
    // and the origin may interpret an unusual path differently. Only match and
    // forward canonical paths; see request-path.ts.
    if (!isCanonicalRequestPath(request.uri)) {
      console.log('x402 origin-request: non-canonical path rejected');
      return {
        type: MiddlewareResultType.RESPOND,
        response: toLambdaResponse(
          400,
          { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
          { error: 'Bad request' }
        ),
      };
    }

    try {
      const server = await getServer();
      const adapter = new CloudFrontHTTPAdapter(request, distributionDomain, config.publicHost);

      const context = {
        adapter,
        path: adapter.getPath(),
        method: adapter.getMethod(),
        paymentHeader: adapter.getHeader('payment-signature'),
      };

      const result = await server.processHTTPRequest(context);

      switch (result.type) {
        case HTTPProcessResultType.NO_PAYMENT_REQUIRED:
          return { type: MiddlewareResultType.CONTINUE, request };

        case HTTPProcessResultType.PAYMENT_ERROR: {
          // An error on the verify call that the core folded into its 402
          // challenge (with the raw message as `error`) is the server side's,
          // not a refusal of the payment (docs/status-contract.md).
          const verifyCause = verifyFailureCause(adapter);
          if (verifyCause !== undefined) {
            console.error('x402 origin-request verify error:', verifyCause);
            if (isCredentialsError(verifyCause)) {
              // Our side cannot authenticate to the facilitator. A 5xx, without
              // Retry-After: the client decides whether to retry.
              return { type: MiddlewareResultType.RESPOND, response: errorResponse(503, CREDENTIALS_UNAVAILABLE_BODY) };
            }
            // Transport failure on the verify call (network error, non-2xx reply
            // without a usable body): the facilitator boundary, 502. Deviation:
            // the reference answers with the core's 402.
            return { type: MiddlewareResultType.RESPOND, response: errorResponse(502, facilitatorCallFailedBody('verify')) };
          }

          // The core reports an undecodable PAYMENT-SIGNATURE as "Payment
          // required" (it drops the decode error). That is a malformed request,
          // not a missing payment: the HTTP transport maps it to 400
          // (specs/transports-v2/http.md, "Error Handling"). The challenge stays
          // in the response, with an error that says what is wrong, so the
          // client can build a valid payment without another round trip.
          const undecodable =
            result.response.status === 402 && isUndecodablePayment(context.paymentHeader);
          console.log(
            undecodable
              ? 'Payment signature header could not be decoded'
              : context.paymentHeader
                ? 'Payment invalid'
                : 'Payment required'
          );
          return {
            type: MiddlewareResultType.RESPOND,
            response: toLambdaResponse(
              undecodable ? 400 : result.response.status,
              undecodable
                ? withErrorMessage(result.response.headers, UNDECODABLE_PAYMENT_ERROR)
                : result.response.headers,
              result.response.body
            ),
          };
        }

        case HTTPProcessResultType.PAYMENT_VERIFIED:
          console.log('Payment verified, forwarding to origin (settlement deferred)');

          // What origin-response needs to settle, all from verify time (see
          // buildPendingSettlement): payload and matched requirements, plus with
          // offer-receipt the receipt declaration from this config and the
          // distributionDomain (origin-response events do not carry it).
          const paymentData = JSON.stringify(
            buildPendingSettlement(result, config.offerReceipt, distributionDomain)
          );

          const pendingSettlement = Buffer.from(paymentData).toString('base64');
          const forwardedHeaderBytes = prepareVerifiedRequestForOrigin(request, pendingSettlement);
          console.log(
            JSON.stringify({
              msg: 'x402 forwarding to origin',
              forwardedHeaderBytes,
              pendingSettlementBytes: pendingSettlement.length,
            })
          );

          return { type: MiddlewareResultType.CONTINUE, request };
      }

      throw new Error('Unexpected result type');
    } catch (error) {
      console.error('x402 origin-request error:', error);
      // Fail closed: never a pass-through to the origin. Statuses per
      // docs/status-contract.md, "Request and verify".
      if (isCredentialsError(error)) {
        // Our side cannot reach the facilitator. A 5xx, without Retry-After:
        // the client decides whether to retry.
        return { type: MiddlewareResultType.RESPOND, response: errorResponse(503, CREDENTIALS_UNAVAILABLE_BODY) };
      }
      const facilitatorError = getFacilitatorResponseError(error);
      if (facilitatorError) {
        // Timeout or unusable response at the facilitator boundary: 502, as in
        // the reference transport. The core's message names the condition.
        return {
          type: MiddlewareResultType.RESPOND,
          response: errorResponse(502, { error: facilitatorError.message }),
        };
      }
      // Anything else is an unhandled error in the module: 500, as in the reference.
      return { type: MiddlewareResultType.RESPOND, response: errorResponse(500, INTERNAL_ERROR_BODY) };
    }
  }

  async function processOriginResponse(
    request: CloudFrontRequest,
    response: CloudFrontResponse,
    options: { settleDeadlineMs?: number } = {}
  ): Promise<OriginResponseResult> {
    const pendingSettlement = request.headers[PENDING_SETTLEMENT_HEADER]?.[0]?.value;

    if (!pendingSettlement) {
      return { type: MiddlewareResultType.CONTINUE, response };
    }

    const status = parseInt(response.status, 10);
    console.log('x402 origin-response:', request.uri, 'status:', status);

    // Only settle if the origin succeeded (below 400, optionally narrowed by
    // settleStatuses): the customer is not charged for failures, nor for
    // statuses the operator excluded (for example redirects).
    if (!shouldSettle(status, config.settleStatuses)) {
      console.log(
        status >= 400
          ? 'Origin failed, skipping settlement - customer not charged'
          : 'Origin status not in settleStatuses, skipping settlement - customer not charged'
      );
      return { type: MiddlewareResultType.CONTINUE, response };
    }

    // Unreadable pending-settlement data is the module's own error, before any
    // settle call: nothing was submitted to the chain (status contract, 500).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON from our own origin-request
    let paymentData: any;
    try {
      paymentData = JSON.parse(Buffer.from(pendingSettlement, 'base64').toString('utf-8'));
    } catch (error) {
      console.error('x402 origin-response: pending settlement unreadable:', error);
      return { type: MiddlewareResultType.RESPOND, response: errorResponse(500, INTERNAL_ERROR_BODY) };
    }

    try {
      const server = await getServer();

      // Receipt half (opt-in, best effort; see settlementDeclaredExtensions):
      // the declaration carried from verify, else this function's own when
      // offer-receipt is on here. The offer-receipt hook signs a receipt into
      // PAYMENT-RESPONSE only when settlement gets a declaration AND a transport
      // context whose adapter yields the resourceUrl. Rebuild the adapter from the
      // forwarded distributionDomain (origin-response events lack it) and
      // config.publicHost, so the receipt's resourceUrl matches the offer's.
      const declaredExtensions = settlementDeclaredExtensions(paymentData, config.offerReceipt);
      let settlement;
      if (declaredExtensions) {
        const adapter = new CloudFrontHTTPAdapter(
          request,
          paymentData.distributionDomain ?? '',
          config.publicHost
        );
        settlement = await withDeadline(
          server.processSettlement(
            paymentData.payload,
            paymentData.requirements,
            declaredExtensions,
            { request: { adapter, path: adapter.getPath(), method: adapter.getMethod() } }
          ),
          options.settleDeadlineMs
        );
      } else {
        settlement = await withDeadline(
          server.processSettlement(paymentData.payload, paymentData.requirements),
          options.settleDeadlineMs
        );
      }

      if (settlement.success) {
        console.log('Payment settled successfully');
        // As the reference transport: add the core's PAYMENT-RESPONSE, keep
        // shared caches from storing settlement metadata, and never pass the
        // origin's settlement-overrides header to the client.
        for (const [key, value] of Object.entries(settlement.headers)) {
          response.headers[key.toLowerCase()] = [{ key, value: String(value) }];
        }
        const cacheControl = response.headers['cache-control']?.[0]?.value;
        response.headers['cache-control'] = [
          { key: 'Cache-Control', value: withPrivateCacheControl(cacheControl) },
        ];
        delete response.headers[SETTLEMENT_OVERRIDES_HEADER.toLowerCase()];
        return { type: MiddlewareResultType.CONTINUE, response };
      }

      // errorReason is a machine code; errorMessage is free-form diagnostics
      // for operators and stays in the logs.
      console.error('Settlement failed:', settlement.errorReason, settlement.errorMessage);

      const cause = settleFailureCause(paymentData.payload);
      if (isCredentialsError(cause)) {
        // The facilitator credentials could not be read, so no settle request
        // was sent: our side cannot perform the request.
        return { type: MiddlewareResultType.RESPOND, response: errorResponse(503, CREDENTIALS_UNAVAILABLE_BODY) };
      }
      if (!isFacilitatorSettleAnswer(cause)) {
        // A transport failure after the settle call was sent, which the core
        // folds into a 402 with the raw error text as errorReason. The failure
        // is on the server side and whether the transfer landed is unknown:
        // 502, without PAYMENT-RESPONSE (deviation from the reference).
        console.error('x402 origin-response settle transport error:', cause);
        return { type: MiddlewareResultType.RESPOND, response: errorResponse(502, facilitatorCallFailedBody('settle')) };
      }

      // The facilitator's own answer: the core's response headers (including
      // PAYMENT-RESPONSE) unchanged, with the status for its code.
      return {
        type: MiddlewareResultType.RESPOND,
        response: toLambdaResponse(
          settleFailureStatus(settlement.errorReason),
          settlement.response.headers,
          settlementFailedBody(settlement.errorReason)
        ),
      };
    } catch (error) {
      if (error instanceof SettlementTimeoutError) {
        // The facilitator call is still in flight and may complete: the
        // transfer can land on-chain after this response. 502, the same status
        // as the core's own facilitator timeout, not the 402 that asks the
        // payer to pay again.
        console.error('x402 origin-response settlement timeout:', error.message, request.uri);
        return {
          type: MiddlewareResultType.RESPOND,
          response: errorResponse(502, settlementTimeoutBody(error.deadlineMs)),
        };
      }
      console.error('x402 origin-response settlement error:', error);
      if (isCredentialsError(error)) {
        return { type: MiddlewareResultType.RESPOND, response: errorResponse(503, CREDENTIALS_UNAVAILABLE_BODY) };
      }
      const facilitatorError = getFacilitatorResponseError(error);
      if (facilitatorError) {
        // The core rethrows facilitator-boundary errors (timeout, unusable
        // response) instead of folding them into a 402: 502, as in the reference.
        return {
          type: MiddlewareResultType.RESPOND,
          response: errorResponse(502, { error: facilitatorError.message }),
        };
      }
      // Unhandled error in the module (for example server initialization).
      return { type: MiddlewareResultType.RESPOND, response: errorResponse(500, INTERNAL_ERROR_BODY) };
    }
  }

  return {
    processOriginRequest,
    processOriginResponse,
  };
}

export type X402Middleware = ReturnType<typeof createX402Middleware>;
