import type { CloudFrontRequest, CloudFrontResponse } from 'aws-lambda';
import type { x402HTTPResourceServer } from '@x402/core/server';
import { CloudFrontHTTPAdapter } from './adapter';
import { toLambdaResponse, LambdaEdgeResponse } from './responses';
import { createX402Server, type X402ServerConfig } from './server';
import { CredentialsUnavailableError } from './credentials';
import {
  isUndecodablePayment,
  withErrorMessage,
  settlementFailedBody,
  settlementTimeoutBody,
  UNDECODABLE_PAYMENT_ERROR,
} from './payment-errors';
import { isCanonicalRequestPath } from './request-path';
import { PENDING_SETTLEMENT_HEADER, prepareVerifiedRequestForOrigin } from './forward';
import { buildPendingSettlement, settlementDeclaredExtensions } from './settlement-context';
import { shouldSettle } from './settle-status';
import { SettlementTimeoutError, withDeadline } from './deadline';
import { reconcileEip3009 } from './reconcile';
import { encodePaymentResponseHeader } from '@x402/core/http';

/**
 * x402 middleware for Lambda@Edge — verify on origin-request, settle on
 * origin-response (only when the origin succeeded). Adapted verbatim from the
 * x402-foundation cloudfront-lambda-edge example; this is the protocol-correct
 * "verify -> forward -> settle-only-on-success" flow (verify is a read-only
 * preflight; the response is released only after settlement).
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
          // The core reports an undecodable PAYMENT-SIGNATURE as "Payment
          // required" (it drops the decode error). Say what is actually wrong.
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
              result.response.status,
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
      // Fail closed. Missing facilitator credentials are an availability
      // problem on our side, not a payment problem: 503, never a 402 the
      // client could act on, and never a pass-through to the origin.
      if (isCredentialsError(error)) {
        return {
          type: MiddlewareResultType.RESPOND,
          response: toLambdaResponse(
            503,
            { 'Content-Type': 'application/json', 'Retry-After': '5' },
            { error: 'Payment service temporarily unavailable' }
          ),
        };
      }
      return {
        type: MiddlewareResultType.RESPOND,
        response: toLambdaResponse(
          500,
          { 'Content-Type': 'application/json' },
          { error: 'Internal server error' }
        ),
      };
    }
  }

  type Reconciled =
    | { type: 'released'; result: OriginResponseResult }
    | { type: 'expired' }
    | { type: 'unknown' };

  /**
   * Opt-in chain check for an unknown settle outcome (see reconcile.ts). When the
   * authorization was spent on-chain it releases the origin's response with a
   * PAYMENT-RESPONSE naming the transaction. `expired` means the authorization
   * can never settle. Anything else, including a failed check, is `unknown`.
   */
  async function reconcileUnknown(
    paymentData: any,
    response: CloudFrontResponse,
    uri: string
  ): Promise<Reconciled> {
    const cfg = config.settlementReconcile;
    if (!cfg || !paymentData) return { type: 'unknown' };
    try {
      const r = await reconcileEip3009({
        payload: paymentData.payload,
        requirements: paymentData.requirements,
        rpcUrl: cfg.rpcUrl,
        timeoutMs: cfg.timeoutMs,
      });
      if (r.state === 'settled') {
        console.log('x402 origin-response reconciled on-chain: settled', r.transaction, uri);
        const network = String(paymentData.requirements?.network ?? '');
        response.headers['payment-response'] = [
          {
            key: 'PAYMENT-RESPONSE',
            value: encodePaymentResponseHeader({
              success: true,
              transaction: r.transaction,
              network,
              payer: r.payer,
            } as Parameters<typeof encodePaymentResponseHeader>[0]),
          },
        ];
        response.headers['x-x402-settlement'] = [{ key: 'x-x402-settlement', value: 'reconciled' }];
        return { type: 'released', result: { type: MiddlewareResultType.CONTINUE, response } };
      }
      console.error('x402 origin-response reconcile:', r.state, 'reason' in r ? r.reason : '', uri);
      return r.state === 'expired' ? { type: 'expired' } : { type: 'unknown' };
    } catch (err) {
      console.error('x402 origin-response reconcile failed:', err);
      return { type: 'unknown' };
    }
  }

  async function releaseIfSettledOnChain(
    paymentData: any,
    response: CloudFrontResponse,
    uri: string
  ): Promise<OriginResponseResult | null> {
    const r = await reconcileUnknown(paymentData, response, uri);
    return r.type === 'released' ? r.result : null;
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

    let paymentData: any;
    try {
      paymentData = JSON.parse(
        Buffer.from(pendingSettlement, 'base64').toString('utf-8')
      );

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
        for (const [key, value] of Object.entries(settlement.headers)) {
          response.headers[key.toLowerCase()] = [{ key, value: String(value) }];
        }
        return { type: MiddlewareResultType.CONTINUE, response };
      } else {
        // errorReason is a machine code and may reach the client (see
        // settlementFailedBody). errorMessage is free-form diagnostics for
        // operators: it can change between facilitators and releases and must
        // stay in the logs.
        console.error('Settlement failed:', settlement.errorReason, settlement.errorMessage);
        if (settlement.errorReason === 'settlement_pending') {
          // Non-terminal: the transfer may still confirm. Ask the chain.
          const released = await releaseIfSettledOnChain(paymentData, response, request.uri);
          if (released) return released;
        }
        return {
          type: MiddlewareResultType.RESPOND,
          response: toLambdaResponse(
            402,
            { 'Content-Type': 'application/json' },
            settlementFailedBody(settlement.errorReason)
          ),
        };
      }
    } catch (error) {
      const reconciled = await reconcileUnknown(paymentData, response, request.uri);
      if (reconciled.type === 'released') return reconciled.result;
      if (error instanceof SettlementTimeoutError) {
        if (reconciled.type === 'expired') {
          console.error('x402 origin-response settlement timeout: authorization expired unspent', request.uri);
          return {
            type: MiddlewareResultType.RESPOND,
            response: toLambdaResponse(
              402,
              { 'Content-Type': 'application/json' },
              settlementFailedBody('authorization_expired')
            ),
          };
        }
        // The facilitator call is still in flight and may complete: the
        // transfer can land on-chain after this response. Say so (504, not
        // 402) instead of inviting the payer to pay twice.
        console.error('x402 origin-response settlement timeout:', error.message, request.uri);
        return {
          type: MiddlewareResultType.RESPOND,
          response: toLambdaResponse(
            504,
            { 'Content-Type': 'application/json', 'x-x402-settlement': 'unknown' },
            settlementTimeoutBody()
          ),
        };
      }
      console.error('x402 origin-response settlement error:', error);
      return {
        type: MiddlewareResultType.RESPOND,
        response: toLambdaResponse(
          402,
          { 'Content-Type': 'application/json' },
          // The thrown error is logged above, not returned: its message can
          // carry internal hosts, secret ARNs or facilitator response text.
          settlementFailedBody()
        ),
      };
    }
  }

  return {
    processOriginRequest,
    processOriginResponse,
  };
}

export type X402Middleware = ReturnType<typeof createX402Middleware>;
