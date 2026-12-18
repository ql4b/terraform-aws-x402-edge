/**
 * Origin Response Lambda@Edge handler.
 *
 * Settles the x402 payment only if the origin returned success (status < 400,
 * optionally narrowed by `settle_on_status`), so the client is not charged for
 * failed requests.
 */

import type { CloudFrontResponseEvent, CloudFrontResponseResult, Context } from 'aws-lambda';
import { SETTLE_DEADLINE_MARGIN_MS, settleDeadlineMs } from './lib/deadline';
import { createX402Middleware, MiddlewareResultType, type LambdaEdgeResponse } from './lib';
import { FACILITATOR_URL, ROUTES, PUBLIC_HOST, SUPPORTED, FACILITATOR_AUTH, OFFER_RECEIPT, SECRET_REPLICA_READS, SETTLE_STATUSES, SETTLEMENT_RECONCILE } from './config';

const x402 = createX402Middleware({
  facilitatorUrl: FACILITATOR_URL,
  routes: ROUTES,
  // publicHost is needed in origin-response too: the offer-receipt receipt hook
  // rebuilds the request adapter to derive the receipt's resourceUrl.
  publicHost: PUBLIC_HOST,
  supported: SUPPORTED,
  facilitatorAuth: FACILITATOR_AUTH,
  offerReceipt: OFFER_RECEIPT,
  secretReplicaReads: SECRET_REPLICA_READS,
  // Which origin statuses settle (below 400 when unset); only used here.
  settleStatuses: SETTLE_STATUSES,
  settlementReconcile: SETTLEMENT_RECONCILE,
});

export const handler = async (
  event: CloudFrontResponseEvent,
  context?: Context
): Promise<CloudFrontResponseResult | LambdaEdgeResponse> => {
  const request = event.Records[0].cf.request;
  const response = event.Records[0].cf.response;

  const result = await x402.processOriginResponse(request, response, {
    // Answer before the Lambda timeout kills the function (see lib/deadline.ts).
    // With reconcile on, keep back its whole time budget too, so the chain
    // read can finish before the runtime kills the function.
    settleDeadlineMs: settleDeadlineMs(
      context?.getRemainingTimeInMillis?.(),
      SETTLE_DEADLINE_MARGIN_MS + (SETTLEMENT_RECONCILE?.timeoutMs ?? 0)
    ),
  });

  if (result.type === MiddlewareResultType.RESPOND) {
    return result.response; // Settlement failed — 402 error
  }

  return result.response;
};
