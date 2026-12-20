# Status contract

Which HTTP status and which x402 headers a client gets on a paid route, for every outcome, and why. This is the contract the handler is held to. Where it differs from the reference transport or from earlier releases, the table says so.

The "Reference transport" column is what `@x402/hono` and `@x402/express` answer with `@x402/core` at the pinned version (2.27.0). The "Earlier releases" column is the module before this contract. Every row is exercised by `handler/test/contract.test.cjs`, which runs the real core against a stub facilitator.

- [The rule](#the-rule)
- [Sources and precedence](#sources-and-precedence)
- [Request and verify](#request-and-verify-origin-request)
- [Origin](#origin)
- [Settle](#settle-origin-response)
- [Settle failure codes](#settle-failure-codes)
- [Decided](#decided)
- [Deferred](#deferred)
- [Upstream candidates](#upstream-candidates)

## The rule

The status class follows HTTP semantics (RFC 9110 §15.5, §15.6): it says which side erred. Whether money moved is a separate question, answered by `PAYMENT-RESPONSE`.

**The status says who erred.**

- **4xx: the client erred.** The request or the payment is the cause, and the client has to change something. `402`: the payment is missing or was not accepted; pay, or fix the payment. `400`: the request is malformed; fix it.
- **5xx: the server side erred, or cannot perform the request.** The server side is everything behind the paid URL: this module, the facilitator, the chain connection, the seller's configuration. The client did nothing wrong, so re-signing or paying again does not fix it. A 5xx carries no `Retry-After`; the client decides.

Bodies explain the error in short text. They do not say whether the condition is temporary or permanent: the status class, the `errorReason` in `PAYMENT-RESPONSE` and the guidance in this document carry that. The body is the server's to define (`specs/transports-v2/http.md`, "Response Body"); the x402 protocol data stays in the headers.

**`PAYMENT-RESPONSE`, when present, says what happened to the money.** It is the `SettleResponse` produced by `@x402/core`, passed through unchanged.

| `PAYMENT-RESPONSE` | Payment state |
|---|---|
| absent, before any settle call | Nothing was submitted. The authorization is unused on chain |
| `success: true` | Settled. `transaction` is the hash |
| `success: false`, `transaction: ""`, `errorReason` any code except `settlement_pending` | Not settled. `errorReason` is the code |
| `success: false`, `errorReason: settlement_pending`, `transaction` set | Broadcast, confirmation unknown. Reconcile on chain |
| `success: false`, `errorReason: settlement_pending`, `transaction: ""` | Reported pending, no hash given. Unknown, not "not settled". The core does not retry without a hash. Check the chain for the authorization, by payer and nonce, before paying again |
| absent, after a settle call | Unknown. Check the chain before paying again |

For `settlement_pending` the reason decides the state, with or without a hash: the empty `transaction` in the pending-without-hash row means the facilitator gave no hash, not that nothing was submitted.

The chain is the only authoritative record of whether money moved. Status and header are the module's best statement of it.

## Sources and precedence

The specification text, the SDK and the reference middleware do not always agree. This contract resolves them in this order:

1. **The chain**, for whether a payment settled.
2. **`@x402/core` at the pinned version** (`handler/package.json`), for header contents. Headers the core builds are passed through, never rewritten: clients parse them with the same core.
3. **The reference HTTP transport at the pinned version** (`@x402/hono` / `@x402/express`), for statuses. Lambda@Edge has no framework package, so `handler/src/lib/middleware.ts` is a port of that layer.
4. **The rule above**, where the reference contradicts it. Every such row is a listed deviation, with its reason, and a candidate upstream issue.

Spec references: `specs/transports-v2/http.md` ("Error Handling", "Settlement Response Delivery"), `specs/x402-specification-v2.md` §5.3 (`SettleResponse`) and §9 (error codes), and [docs.x402.org: Facilitator](https://docs.x402.org/core-concepts/facilitator) (insufficient balance, `settlement_pending`, timeouts).

## Request and verify (origin-request)

No settle call happens in this phase, so no row carries `PAYMENT-RESPONSE`: nothing was submitted to the chain.

| Outcome | Status | Headers | Reference transport | Earlier releases | |
|---|---|---|---|---|---|
| Non-canonical path | 400 | | n/a | 400 | |
| No `PAYMENT-SIGNATURE` | 402 | `PAYMENT-REQUIRED` | 402 | 402 | |
| `PAYMENT-SIGNATURE` not base64, or not JSON | 400 | `PAYMENT-REQUIRED` (with the specific `error`) | 402 | 402 | Deviation (spec transport table: malformed payload is 400) |
| Payment decodes but matches no requirements | 402 | `PAYMENT-REQUIRED` | 402 | 402 | |
| Facilitator refuses with a 2xx `isValid: false`, any code | 402 | `PAYMENT-REQUIRED`, `error` is the code | 402 | 402 | See [verify refusals](#verify-refusals) |
| Facilitator refuses with a non-2xx status (core throws `VerifyError`) | 402 | `PAYMENT-REQUIRED`, `error` is the code | 402, `error` is "code: message" | same as reference | The `onVerifyFailure` hook recovers the refusal so the challenge names the code alone |
| Facilitator credentials cannot be read | 503 | | 402, the error message as `error` | same as reference (503 + `Retry-After` only when read at initialization) | Deviation: the server side erred; the message can name the secret |
| Facilitator unusable on verify: timeout, invalid JSON, wrong shape (`FacilitatorResponseError`) | 502 | | 502 | 500 | |
| Transport error on the verify call (network error, non-2xx reply without a usable body) | 502 | | 402, the raw error as `error` | same as reference | Deviation: a failure at the facilitator boundary, not a refusal |
| Unhandled module error (server initialization) | 500 | | 500 | 500 | |

The core turns every verify error except `FacilitatorResponseError` into its 402 challenge, with the error message as `error`. The module's `onVerifyFailure` hook records the error against the request, so the middleware answers with the status for its cause instead (`handler/src/lib/failure-cause.ts`).

### Verify refusals

For x402 the client has one counterparty: the seller and its facilitator together. The client can only pay against what that pair advertises in the challenge. When the pair refuses a payment at verify, for any reason, it is judging the client's payment against its own offer, so the answer is the 402 challenge again: this payment is not acceptable here, and this is what is. That holds for every verify code, including `invalid_payment_requirements`, `unsupported_scheme` and `unexpected_verify_error`, even when the cause is a mismatch between what the seller advertises and what its facilitator supports. It is also what the core and the reference transport do.

Settle is different. By then the pair has already accepted the same payment, with the same requirements, at verify. A settle refusal on those grounds is the pair contradicting itself: an error inside the server side, so a 5xx (see [settle failure codes](#settle-failure-codes)).

## Origin

| Outcome | Status | Headers | Reference transport | Earlier releases |
|---|---|---|---|---|
| Origin status 400 or higher | the origin's | | not settled, passed through | same |
| Origin status not in `settle_on_status` | the origin's | | n/a (no such setting) | same |

The client is not charged in either case. The authorization stays unused and expires at `validBefore`.

## Settle (origin-response)

| Outcome | Status | `PAYMENT-RESPONSE` | Reference transport | Earlier releases | |
|---|---|---|---|---|---|
| Settled | the origin's (below 400) | core's, `success: true` | same, plus `Cache-Control` private, `Settlement-Overrides` stripped | same, without either | |
| Facilitator answers with a failure code (2xx `success: false`, or non-2xx thrown as `SettleError`) | per [the code table](#settle-failure-codes) | core's | 402 for every code | 402, no header | |
| `success: false` with no `errorReason` (core fills `Settlement failed`) | 402 | core's | 402 | 402, no header | |
| SDK facilitator timeout (`FacilitatorTimeoutError`) | 502 | none | 502 | 402 | See [timeouts](#timeouts) |
| Facilitator response unusable: invalid JSON, wrong shape (`FacilitatorResponseError`) | 502 | none | 502 | 402 | |
| Module settle deadline reached (the Lambda timeout minus a margin, `handler/src/lib/deadline.ts`) | 502 | none | n/a (no deadline) | 504 + `x-x402-settlement: unknown` | Same status as the SDK's timeout; the module-specific header is dropped |
| Transport error after the settle call was sent: network failure, non-2xx with an unparseable body | 502 | none | 402, with the raw error text as `errorReason` | 402, no header | Deviation: the failure is on the server side, and a 402 tells the client it erred |
| Facilitator credentials cannot be read | 503 | none | 402, with the error message as `errorReason` | 402, no header | Deviation: no settle request was sent; the server side erred |
| Module error before the settle call (pending-settlement header unreadable, server initialization) | 500 | none | 402 `{}` | 402 | Nothing was submitted, but the module erred, not the client |

The core folds a transport error or a credentials failure during settle into a `success: false` result, with the error message as `errorReason`. The module's `onSettleFailure` hook records the error against the payment payload, so the middleware can tell those apart from the facilitator's own answers (`handler/src/lib/failure-cause.ts`).

Every non-2xx response in this phase carries `Cache-Control: no-store` and replaces the origin's response, so the content is never released without settlement.

### Timeouts

Both settle timeouts answer 502: the SDK's (`FacilitatorTimeoutError`, from the facilitator client's `timeoutMs`) and the module's own deadline, which fires first on Lambda@Edge because the function timeout is far below the SDK's 90-second default. One status for one condition: the facilitator did not answer in time, and whether the transfer landed is unknown.

502 follows the core's own classification. `FacilitatorTimeoutError` extends `FacilitatorResponseError` "so HTTP middlewares surface it as a facilitator boundary failure (502) rather than an unhandled runtime error" (`@x402/core` 2.27.0, `types/facilitator.ts`). The same split runs through this contract: 502 is a failure at the facilitator boundary (timeout, unusable response, transport error), 500 is an unhandled error in the module. The body names the timeout. Neither carries `PAYMENT-RESPONSE`.

## Settle failure codes

Codes from `specs/x402-specification-v2.md` §9 that a facilitator returns in a `SettleResponse` at settle time. The reference transport returns 402 for all of them. In every row the header is the core's, unchanged.

| `errorReason` | Meaning | Who erred | Status | Condition | Client should |
|---|---|---|---|---|---|
| `insufficient_funds` | Payer lacks the tokens | client | 402 | permanent until funded | Fund the wallet, pay again |
| `invalid_exact_evm_payload_authorization_valid_after` | Authorization not yet valid | client | 402 | temporary | Wait for `validAfter`, or re-sign |
| `invalid_exact_evm_payload_authorization_valid_before` | Authorization expired | client | 402 | permanent | Re-sign |
| `invalid_exact_evm_payload_authorization_value_mismatch` | Amount differs from the requirements | client | 402 | permanent | Re-sign for the required amount |
| `invalid_exact_evm_payload_signature` | Signature invalid | client (see caveat) | 402 | permanent | Re-sign |
| `invalid_exact_evm_payload_recipient_mismatch` | `payTo` differs from the requirements | client | 402 | permanent | Re-sign to the required `payTo` |
| `invalid_network` | Payload network not supported | client | 402 | permanent | Pay on an offered network |
| `invalid_scheme` | Payload scheme invalid | client | 402 | permanent | Pay with an offered scheme |
| `invalid_payload` | Payload malformed | client | 402 | permanent | Rebuild the payment |
| `invalid_x402_version` | Protocol version not supported | client | 402 | permanent | Use the offered version |
| `invalid_transaction_state` | Transaction failed or was rejected on chain | unclear | 402 | permanent | Nothing moved. Check the chain, then pay again |
| `invalid_exact_evm_facilitator_insufficient_balance` | Facilitator cannot pay gas; the payment is valid | server side (facilitator) | 503 | temporary | Do not re-sign (spec). Retry later or elsewhere |
| `invalid_payment_requirements` | The seller's requirements are invalid, after verify accepted them | server side (seller and facilitator disagree) | 500 | permanent until the seller fixes it | Do not re-sign. Report to the seller |
| `unsupported_scheme` | Facilitator does not support the seller's scheme, after verify accepted it | server side (seller and facilitator disagree) | 500 | permanent until the seller fixes it | Do not re-sign. Report to the seller |
| `unexpected_settle_error` | Unexpected failure while settling | server side (facilitator) | 502 | unknown | Check the chain before paying again |
| `settlement_pending` | Reported pending, confirmation not established (the core retried once if the answer carried a hash) | server side (facilitator) | 402 for now, see [deferred](#deferred) | temporary | Reconcile `transaction` on chain; with no hash, look up the authorization by payer and nonce. Do not re-sign |
| any other code | Not in §9 (facilitator-specific) | unclear | 402, see [decided](#decided) | unknown | |

"Condition" is guidance for client authors, not something the module sends: temporary means the same request can succeed later without the client changing anything.

**Caveat: codes are best effort.** A facilitator gas shortfall can surface as a generic error or as a revert that looks like an invalid signature ([docs.x402.org: Facilitator](https://docs.x402.org/core-concepts/facilitator), "Detecting a shortfall behind an ambiguous failure"). Not every facilitator detects it. The mapping follows the code the facilitator returned. It cannot correct a wrong one.

## Decided

- **Unknown codes.** A facilitator-specific code outside §9 does not say which side erred. It defaults to 402, as in the reference, and the handler says so in a comment where the mapping falls through.
- **Where the status mapping lives.** The core folds transport errors into results that look like a refusal (a 402 challenge at verify, a `success: false` result at settle). The module tells them apart in the core's `onVerifyFailure` and `onSettleFailure` hooks, whose contexts carry the thrown `error` at the pinned 2.27.0: a thrown error arrives as itself (a plain `Error` for a transport failure, `FacilitatorResponseError` for an unusable response), a settle failure the facilitator returned arrives as a `SettleError` built from the result. The hooks record the error against the request (`handler/src/lib/failure-cause.ts`); the core's results and headers are read, never rewritten.
- **No condition statement in bodies.** RFC 9110 asks error bodies to say whether the condition is temporary or permanent (a SHOULD). The module does not: the status class, the `errorReason` in `PAYMENT-RESPONSE` and this document carry it. A field would need the condition of every code in the handler, a second table to keep in step with the spec.

## Deferred

**`settlement_pending`** gets its own analysis, together with the parked reconcile design (#44): its status, and whether the module checks the chain before answering. By the rule it is a server-side failure, so a 5xx that still carries the core's `PAYMENT-RESPONSE` with the hash. Until that analysis, it follows the reference: 402 with the core's header, which already carries the hash.

What the core does first (2.27.0): it retries settle once with the identical payload when the outcome is `settlement_pending` with a hash (`settleWithPendingRetry`), relying on the facilitator to reconcile against the broadcast transaction instead of sending a second one. Without a hash there is no retry: the first answer is the result, with the empty `transaction` passed through (see the state table above). If the retry is still pending it runs the `onSettleFailure` hooks, and a hook may return `{ recovered: true, result }` to turn the failure into a success. That hook is the natural place for a chain check, which keeps the reconcile design inside the core's flow.

Two facts for that analysis. The core's retry runs inside the module's settle deadline, so a slow pending answer followed by a slow retry is more likely to end in the deadline's 502. And whether the retry reconciles instead of broadcasting again depends on the facilitator's `PendingSettlementStore` finding the first broadcast; for a hosted facilitator such as CDP that is the facilitator's implementation, not the core's.

## Upstream candidates

- The core returns 402 for an undecodable `PAYMENT-SIGNATURE`; the transport table says 400.
- At verify, the core folds every error except `FacilitatorResponseError` (a network failure, unreadable credentials) into its 402 challenge, with the error message as `error`: a server-side failure reported as the client's, which can also expose internal text.
- The core returns 402, with the raw error text as `errorReason`, for a transport failure after the settle call was sent: a server-side failure reported as the client's error, with an outcome the facilitator docs call indeterminate.
- `invalid_exact_evm_facilitator_insufficient_balance` reaches the client as a 402, the status that asks for payment, while the spec says not to re-sign.
- `settlement_pending` reaches the client as a 402 although it is non-terminal.



=== FEEDBACK ===
