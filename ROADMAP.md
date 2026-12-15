# Roadmap

Direction, not commitments. Items move as the
[x402 Foundation](https://github.com/x402-foundation/x402) working groups
settle their specs.

## Vision

Retrofit x402 onto sites and APIs that **already** sit behind CloudFront,
without changing them. The origin stays unaware of payments; you attach the
module's outputs to cache behaviors you already own.

Principles that follow from that:

- **The edge decides only what it can decide locally.** Anything static (the
  402 challenge, published terms, locally held keys) is answered at the edge
  with no remote call. Only real transactions (verify, settle) touch the
  network.
- **Unpaid traffic is cheap and predictable everywhere.** A request without
  payment must not depend on the distance between an edge location and a
  facilitator.
- **New behaviour lands behind flags; defaults keep current behaviour.**
  Upgrades within a major version are non-breaking. The exception is a fix that
  must tighten a default: it ships as a major (2.0 requires an explicit signer
  identity, see Security hardening).
- **The SDK stays the source of truth.** Challenges are produced by the real
  x402 SDK (at build/plan time or by a refresher), never re-implemented in
  edge code.
- **Mature in step with the Foundation.** The structure — viewer-side
  decision, origin-request check, origin-response settle — is meant to absorb
  the identity, directory and card acceptance work without a redesign.

Out of scope: a payment-aware regional origin (e.g. a function colocated with
the facilitator). That serves a different case — new APIs, not retrofits —
and belongs in a separate module.

**State is not ruled out; it is not built.** The edge split runs verify and
settle as two isolated Lambda@Edge invocations that hold no state of their own,
so a feature that must remember something across the lifecycle needs a service
the edge calls. That is feasible: the module already reads Secrets Manager
replicas from the edge (`secret_replica_reads`), and AWS documents Lambda@Edge
reading DynamoDB global tables. A state call on the paid path is the same kind of
network call as verify and settle, so it fits the first principle as long as
unpaid traffic never touches state. What decides whether a feature fits is the
consistency it needs:

- **Approximate is enough** (rate limiting, spend caps): eventually consistent
  replication, or no module state at all (a WAF rate-based rule).
- **Stateless is better** (step-up challenges): a signed, short-lived token.
- **Atomic is required** (idempotency / retry de-duplication, one-time nonces,
  replay protection): a strongly consistent conditional write, from one
  authority Region or a strongly consistent multi-Region table, at the cost of
  latency on the paid path.
- **A workflow with a ledger** (authorize → capture → void) most likely belongs
  in a stateful payment runtime the edge calls, not in the edge.

If any of this is built, the ground rules are: opt-in behind a flag; state
owned by the consumer and referenced by ARN, like `facilitator_auth`; touched
only on the paid path; fail closed when state is unreachable. Not scheduled.
Replay de-duplication is the first candidate (see Security hardening).
Idempotency the *facilitator* enforces on `/settle` needs no state at all and
already fits.

Do not rebuild what AWS WAF already provides natively. Bot Control label
pricing and Solana are covered by the WAF variant (below). Rate-based rules are
a WAF feature the variant does not wire today; if rate limiting is the need,
extending the variant is the first option to weigh before adding state here.
State at the edge is for what WAF has no equivalent for.

## Relationship to AWS WAF Monetize

AWS WAF has a native x402 monetization action (`MonetizationConfig` + a
`Monetize` rule with a `PriceMultiplier`). It emits a real x402 v2 `402`,
verifies `PAYMENT-SIGNATURE`, and settles on a 2xx — overlapping this module on
the basic flat-price case. It is the AWS-native alternative to this module for
the same "Direct" retrofit pattern (CloudFront in front of an unchanged
origin). This section records where they differ, honestly, so the module's
reason to exist stays clear.

The WAF variant is its own module,
[`ql4b/x402-waf/aws`](https://github.com/ql4b/terraform-aws-x402-waf) (v0.0.1,
in progress). It wires the web ACL, Bot Control labels and `monetize` rules, so
this project integrates with WAF instead of re-implementing it. Cover each path
with one of the two, not both: a request paid at WAF would reach the edge
functions for the same route and be asked to pay again, and that interaction has
not been tested.

Where WAF Monetize is the better choice:

- You already run (or want) AWS WAF on the path, and a flat per-request price
  fits the content.
- You want a managed action rather than functions to maintain.
- AWS's integrated facilitator is acceptable.

Where this module differs:

- **Facilitator choice.** This module is bring-your-own-facilitator:
  unauthenticated facilitators (PayAI, x402.org) as-is, and Coinbase CDP via
  `facilitator_auth` (v1.2, key in Secrets Manager). WAF
  Monetize uses AWS's integrated facilitator. If a specific facilitator — or no
  AWS payment dependency — matters, that is this module.
- **No WAF, no per-request WAF fee.** WAF Monetize requires a WAF web ACL,
  billed per evaluation on every request. On a cheap, high-volume route that
  evaluation fee can dominate a sub-cent price. This module adds no WAF cost.
- **Per-route discovery metadata.** This module emits per-route facilitator
  discovery metadata (for example Bazaar) in the 402; the WAF variant does not
  expose it. In the other direction, WAF knows who the client is through Bot
  Control labels and can price by it; this module sees only the payment.
- **Settlement timing is the same shape.** Both verify first, let the origin
  answer, and settle afterwards, so neither charges for a failed origin; if
  settlement fails the client gets a 402 and not the content. They differ in
  the threshold: this module settles on any status below 400, AWS WAF settles
  on 2xx (per AWS documentation). Narrowing this module to 2xx is under
  consideration (see Security hardening).

Not a competitor on everything: WAF Monetize prices *per request, fixed before
the response exists*. AWS's own "per-token" sample works around that with a
viewer-response CloudFront Function that measures the response, signs a tier
into a redirect path, and lets a `Monetize` rule scale the price — the same
edge primitives (CloudFront Functions, KeyValueStore for the signing secret,
HMAC in the CFF 2.0 runtime) this roadmap parks under "static challenge" and
the key-value-store refresher. Response-weight pricing is a possible axis here
too, but is not scheduled.

External references (AWS Builder Center, 2026): "Keep your CDN: add CloudFront
edge compute, WAF, and AI monetization" (the four overlay patterns —
Redirect / Direct / Loop / Gate; this module is *Direct*), and "Per-Token
Monetization of AI Traffic with AWS WAF and Amazon CloudFront" (the
self-pricing workaround and the "beyond tokens" negotiation axes — client
tiers via Web Bot Auth, license, freshness, QoS — which map to this project's
automated-access research direction).

## Why the next step is needed

A local trace of the v1.0 bundle (one route, facilitator in us-east-1, client
in Europe):

| Phase | Handler time | Cause |
| --- | --- | --- |
| 402, warm | 0.2–0.8 ms | no network |
| 402, cold | 400–530 ms | `initialize()` → `GET /supported` (~11 KB, ~4 round trips with TLS) |
| paid, `/verify` p50 | ~223 ms | 1 round trip + ~100 ms facilitator processing |

Handler CPU is negligible. With low traffic spread across regional edge
caches, most instances are cold, so the cold 402 is effectively the common
path; from regions far from the facilitator it plausibly approaches ~2 s (to
be confirmed per region from `Init Duration` in CloudWatch REPORT lines).

The `GET /supported` cost is paid more than once, and that compounds the
latency:

- The **origin-request** and **origin-response** functions are separate
  Lambdas, each with its own cold start, so a paid request that lands on two
  cold instances calls `/supported` **twice** — once before `/verify`, once
  before `/settle` — on top of the two transactional round trips.
- Each call is a *cold* HTTPS fetch (DNS + TCP + TLS + request), ~4 round
  trips, and the response is ~11 KB.
- The distance edge→facilitator is paid every time, and it varies by edge
  location: the farther the regional edge cache is from the facilitator, the
  larger every one of these calls — the opposite of predictable.
- The call is also exposed to the facilitator's rate limit and availability:
  a throttled or slow `/supported` stalls even an *unpaid* 402 on a cold
  instance, for a fact that did not need fetching.

For a route, `/supported` contributes one small fact
(`{"x402Version":2,"scheme":"exact","network":"eip155:8453"}`) and does not
change the `exact` challenge — so none of this latency buys anything that
isn't knowable at plan time. `bake_supported` (v1.1.0, shipped) removes every
one of these calls from the cold path; the measured result is below.

## Short term

### v1.1.0 — bake `/supported` at plan time (shipped)

Flag: `bake_supported` (default `false` = current behaviour).

When `true`, the facilitator's `/supported` response is fetched once at plan
time (`data "http"`, with a 200 postcondition) and embedded in `config.json`.
The handler serves it locally instead of calling `GET /supported` on cold
start — the single blocking round trip that dominated cold-start latency.
`verify`/`settle` still reach the facilitator; a stale baked value surfaces as
a `verify` failure until the next apply, never serving unpaid.

Measured on the Cloudless deployment after enabling it: unpaid-402 cold
duration dropped to ~45–55 ms (from hundreds of ms, up to ~2 s from distant
regions); Node init unchanged at ~150 ms. The remaining cold cost on the
*paid* path is the `/verify` round trip, which this does not touch.

### v1.2 — facilitator auth (CDP) — shipped (v1.2.0)

Needed for the Coinbase CDP facilitator, and for PayAI once its starter
allowance is used up. v1.2 covers CDP (`facilitator_auth.type = "cdp"`); other
keyed facilitators get their own `type` when needed.

- Input: a Secrets Manager ARN (`facilitator_auth.secret_arn`). The module
  grants `GetSecretValue` on that secret in any region and the handler caches
  the value per instance for `cache_ttl_seconds` (default 300).
- CDP JWTs (EdDSA / ES256) are signed with `node:crypto`; no CDP SDK in the
  bundle. Checked for parity with `@coinbase/cdp-sdk` `generateJwt`.
- Fail closed: an unreadable secret is a `503` at origin-request, never a
  pass-through.
- As shipped, the secret is read on every cold start, not only on the paid
  path: CDP's `/supported` requires auth, so `bake_supported` is unavailable
  and `initialize()` makes an authenticated `/supported` call. (v1.4.0's
  `supported_json` later removed that call; see below.)
- Follow-up: read the nearest Secrets Manager replica, chosen by the execution
  region (`AWS_REGION`) from a static map with the ARN's region as fallback —
  only where the per-fetch latency logs show it is worth it. The IAM grant
  already allows it.
- Not the default: baking the key into the deployment zip (replicated to
  every edge region, readable via `lambda:GetFunction`).
- Constraint, documented: **no IP allowlisting.** Lambda@Edge calls out from
  shared AWS ranges across many regions, so facilitator key allowlists and
  per-IP limits cannot be relied on.
- Plan-time `/supported` for CDP needs a JWT-signing step, not a plain
  `data "http"` (not done; this is what keeps `bake_supported` off for CDP).

### v1.3 – v1.5 — shipped

- **v1.3.0 — Signed Offers & Receipts** (`offer_receipt`, default off). The
  edge signs an offer per `accepts[]` entry and a receipt into
  `PAYMENT-RESPONSE`. The module signs only; the consumer hosts the DID
  document.
- **v1.4.0 — `supported_json`.** The facilitator's `/supported` supplied as
  operator config, so a keyed facilitator (CDP) also skips the cold-start call
  without the unauthenticated plan-time fetch.
- **v1.5.0 — `secret_replica_reads`.** Read the facilitator and signing-key
  secrets from a Secrets Manager replica in the execution region first, with
  the ARN's region as fallback.
- **v1.5.x — hardening fixes.** See Security hardening below.

## Security hardening

Findings from a threat-model pass of the module (Dec 2026). Direction, not
commitments, like the rest of this file. What the module can enforce itself is
listed separately from what only the consumer's distribution can.

### Shipped

- **Non-canonical request paths are rejected** before route matching (v1.5.4):
  encoded dot / slash / percent / backslash, dot-segments, `//` and control
  characters get a 400. The edge, the route table and the origin must agree on
  which resource a request names; accepting only canonical paths removes the
  need to guess how every hop interprets an unusual one.
- **`PAYMENT-SIGNATURE` is no longer forwarded to the origin** after
  verification (v1.5.5).
- **A failed settlement no longer returns thrown-error text** in the 402
  (v1.5.7). The facilitator's `errorReason` is returned as `details` only when
  it is a short machine code; free-form text, including `errorMessage`, stays
  in the logs.
- **Supply chain.** CI rebuilds `assets/edge/index.js` from `handler/` and
  fails if the committed bundle differs, so the minified bundle every consumer
  deploys has to match the reviewed source. Actions and release
  tooling are pinned, the workflow token is read-only by default with per-job
  grants, Dependabot proposes action updates, and `CODEOWNERS` covers the
  bundle, handler, IAM and release paths.
- **Explicit signer identity** (v2.0.0, breaking). `signer_did` and
  `signer_kid` lost their Cloudless defaults and are required when
  `offer_receipt` is enabled, so a deployment cannot advertise an identity it
  does not control.

### Known limits

These follow from the verify → forward → settle design and are stated so they
are not mistaken for guarantees.

- **Origin work is not payment-bound until settlement.** Verify is a read-only
  preflight, so concurrent requests carrying one valid authorization each reach
  the origin; only one settles, the rest get a 402 and no content. Keep paid
  origins cheap or idempotent, and put a rate-based rule on the paid behavior.
  A short-lived nonce reservation would close this; it needs a state call on the
  paid path (see Vision).
- **Settlement runs on any origin status below 400**, including 3xx, 304 and
  responses to `HEAD` / `OPTIONS`. Settling on `2xx` only is under
  consideration. It changes
  what a payer is charged for, so it needs a flag or a major version rather
  than a silent default change.
- **The signed payment payload travels to the origin** inside
  `x-x402-pending-settlement`, because origin-response has no other channel to
  it. The authorization is bound to `pay_to`, so it cannot redirect funds, but
  anyone who can read origin logs could submit it first. Open design question:
  seal the header with a key from Secrets Manager so the origin cannot read it,
  without adding edge state.
- **The facilitator is a single trusted party** for verify and settle. Multiple
  facilitators with fallback (follow-up step 2) improve availability, not trust.

### Consumer responsibilities

The module cannot enforce these on a distribution it does not own:

- Attach the module's cache policy (`Managed-CachingDisabled`) to every paid
  behavior. Origin-request only runs on a cache miss, so a cached paid response
  is served without verification.
- Make the origin reachable only through CloudFront (origin access control, VPC
  origin, or a secret header). A public origin bypasses the gate.
- Cover every paid method and path pattern with a behavior that carries the
  associations. A route key with a verb leaves the other methods unpaid.
- Prefer `supported_json` (reviewed, committed) to `bake_supported`, which
  bakes an unauthenticated plan-time fetch into every edge replica.

## Considered, not committed

### Static challenge at the viewer edge (valid; not scheduled)

A **viewer-request CloudFront Function** would return the 402 when
`payment-signature` is missing, with no cold start — removing the ~150 ms Node
init that `bake_supported` leaves on unpaid requests. The per-route challenge
would be rendered by the SDK at plan time and embedded in the function code
(`resource.url` filled per request).

Valid, but deliberately **not** on the TODO list yet. Open questions before it
earns a slot: whether a second runtime at the edge is worth ~150 ms once
`bake_supported` already removed the large cost; whether the challenge belongs
in function code (10 KB limit, a few routes) or a rewrite to a static object;
byte-exactness of a hand-assembled challenge vs. the SDK's; and whether the
edge-side design survives a possible move to a regional origin colocated with
the facilitator. Flagged here so the idea isn't lost, not as a commitment.

## Follow-up steps

Roughly in order; each its own release.

1. **Networks as a list (EVM).** One `accepts[]` entry per chain, same
   `payTo`. Grows each challenge template (counts against the function code
   limit).
2. **Multiple facilitators with precedence and fallback.** The SDK already
   supports several (earlier ones win). This, not a second network, gives
   resilience against a facilitator outage.
3. **Solana.** Re-add `ExactSvmScheme`; separate Solana `payTo`. AWS WAF already
   supports Solana, so weigh this against pointing Solana traffic at the WAF
   variant before building it here; the case for building it is a facilitator
   choice WAF does not offer.
4. **Key value store + refresher.** When templates outgrow the function code
   limit, or facilitator capability changes between deploys start to matter.
   The refresher runs the SDK on a schedule and after apply.
   - Keys by meaning, not by request: `kind:2|exact|eip155:8453`, templates
     under `route:GET /v1/...`. Request parameters never create keys
     (functions are read-only on the store).
   - 1 KB value limit → chunked templates behind a generation pointer
     (`cur:<route>` → `g<n>:<chunks>`), written chunks first, pointer last;
     on a missing chunk fall back to the previous generation or return 503.
   - A deleted `kind:` key acts as a kill switch (503 instead of offering
     terms the facilitator would reject).
   - The same kind is forwarded to origin-request/response in a header the
     function always overwrites.
5. **Dynamic pricing switch.** Per-route opt-out of the static 402 for routes
   whose price depends on request parameters; their 402 is built at
   origin-request.
