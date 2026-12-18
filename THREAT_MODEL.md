# Threat model

Threat model for `ql4b/x402-edge/aws`, a Terraform module that adds an
[x402](https://github.com/x402-foundation/x402) pay-per-request gate to an
existing Amazon CloudFront distribution with two Lambda@Edge functions.

- **Reviewed against:** v2.0.0 (December 2026).
- **Method:** STRIDE over the module's components, trust boundaries and data
  flows, then each threat and mitigation checked against the source.
- **What was verified:** by reading the Terraform and handler source, by the
  module's unit tests (`terraform test`, handler `npm test`), and by CI.
- **Machine-readable copy:** [`threat_model.json`](threat_model.json), for import
  into [AWS Threat Composer](https://awslabs.github.io/threat-composer/).
- **What was not:** no penetration test, and no adversarial traffic against a
  live distribution. Claims about how CloudFront or an origin interprets a
  request are from documentation and code, not observed attacks.

This file describes the design and its limits. To report a vulnerability, see
[SECURITY.md](SECURITY.md); do not open a public issue.

## Scope

In scope: the module's Terraform (`main.tf`, `variables.tf`), the edge handler
(`handler/`) and the committed bundle it builds (`assets/edge/index.js`), and
the module's release pipeline.

Out of scope: the consumer's distribution, origin and AWS account; the x402
facilitator; the payer's wallet and client; the blockchain. Where the module's
security depends on any of these, it is listed under
[Consumer responsibilities](#consumer-responsibilities) or
[Accepted and open risks](#accepted-and-open-risks).

## System

```
 Client ──HTTPS──▶ CloudFront (consumer-owned) ──▶ origin-request  ──▶ Origin (consumer-owned)
                        │                            │   verify               │
                        │                            ▼                        ▼
                        │                        Facilitator ◀── settle ── origin-response
                        │                            ▲
                        └────────────────── Secrets Manager (keys, by ARN)
```

1. **origin-request** (Lambda@Edge) runs on a cache miss for a paid behavior.
   It strips any client-supplied internal settlement header, rejects
   non-canonical paths, and either returns a `402` challenge, asks the
   facilitator to verify the payment, or passes the request through when the
   path is not a paid route.
2. On a verified payment the request goes to the origin with the payment held
   in an internal header for step 3. The client's `PAYMENT-SIGNATURE` header is
   removed.
3. **origin-response** settles with the facilitator only if the origin answered
   below `400`, then releases the response. If settlement fails, the client gets
   a `402` instead of the content.

The module owns no distribution. Consumers attach its outputs (Lambda@Edge
associations, an origin request policy, the `Managed-CachingDisabled` cache
policy) to their own cache behaviors.

## Assets

| Asset | Why it matters |
|---|---|
| Paid origin content | Releasing it without payment is the main loss. |
| Signed payment authorization | Lets the holder settle the payer's funds to `pay_to`. |
| Facilitator API key (optional, e.g. Coinbase CDP) | Authenticates verify and settle calls. |
| Offer/receipt signing key (optional) | Signs offers and receipts under the operator's DID. |
| `config.json` (routes, prices, `pay_to`, secret ARNs) | Decides what is gated and who gets paid. |
| Edge bundle `assets/edge/index.js` | The code every consumer deploys. |

## Trust boundaries

| Boundary | Crossing | Control |
|---|---|---|
| Internet → edge | client request | The payment is the only credential; verified by the facilitator. |
| Edge → origin | forwarded request | Consumer's origin access control. The module cannot enforce it. |
| Edge → facilitator | verify, settle | HTTPS (`facilitator_url` must be `https://`); API key if configured. |
| Edge → Secrets Manager | key reads | Execution role: `GetSecretValue` on the configured secrets only, plus basic Lambda logging. |
| Source → consumer deployment | release, Registry, `terraform apply` | CI checks, pinned tooling, code owners. |

## Threat actors

- **Payment-evading client.** Wants paid content for free or cheaper.
- **Supply-chain attacker.** Wants to change what every consumer deploys.
- **Party with origin access.** Can read origin logs or request data.
- **Compromised or malicious facilitator.** Trusted to say who paid.
- **Denial-of-service actor.** Wants real buyers to fail.
- **Mistaken operator.** Misconfigures the distribution or the module.

## Threats and mitigations

Status: **Mitigated** (fixed in the module), **Consumer** (depends on how the
distribution is built), **Accepted** (a property of the design, documented),
**Open** (known, not yet addressed).

| ID | Threat (STRIDE) | Status | Mitigation |
|---|---|---|---|
| TM-01 | A client injects the internal "already verified" header to skip payment (Tampering) | Mitigated | origin-request deletes the header from every incoming request before any check. |
| TM-02 | A path that CloudFront routes to a paid behavior but the route table does not match, e.g. encoded `/`, dot-segments, `//` (Elevation of privilege) | Mitigated (v1.5.4) | Non-canonical paths are rejected with `400` before route matching. |
| TM-03 | A misconfiguration fails open: missing config, unreadable secret, facilitator error (Elevation of privilege) | Mitigated | The handler refuses to start on a missing or invalid config; unreadable secrets give `503` and other errors `500`, never a pass-through. |
| TM-04 | A paid response is served from cache without verification (Elevation of privilege) | Consumer | origin-request only runs on a cache miss. The module outputs `Managed-CachingDisabled`; the consumer must attach it to every paid behavior. |
| TM-05 | The origin is reached without CloudFront (Elevation of privilege) | Consumer | Origin access control, a VPC origin, or a secret header. Outside the module. |
| TM-06 | A tampered bundle or dependency ships to every consumer (Tampering) | Mitigated | CI rebuilds the bundle from `handler/` and fails on any difference. Handler dependencies are pinned exactly. Code owners cover the bundle, handler, IAM and release paths. Changes reach `main` only through a pull request. |
| TM-07 | A compromised action or tool in the release job publishes a malicious version (Elevation of privilege) | Mitigated | Actions pinned by commit SHA and tool versions pinned, in a shared CI workflow pinned by commit. Read-only workflow token with per-job grants; Dependabot for updates. CI pushes nothing to `main`, which requires a pull request; release tags cannot be deleted or moved. |
| TM-08 | Secrets exposed in the bundle, state, logs or `lambda:GetFunction` (Information disclosure) | Mitigated | Only ARNs are configured. Values are read at runtime, cached briefly, never logged; a failed refresh is not served from a stale value. |
| TM-09 | Offers and receipts advertise an identity the operator does not control (Spoofing) | Mitigated (v2.0.0) | `signer_did` and `signer_kid` are required when offer receipts are enabled; no default. |
| TM-10 | Error responses leak internal detail: hosts, ARNs, facilitator text (Information disclosure) | Mitigated (v1.5.7) | The `402` carries the facilitator's reason only as a short machine code; other text goes to logs. |
| TM-11 | One valid payment replayed in concurrent requests: each reaches the origin, one settles (Denial of service / cost) | Accepted | Verify is a read-only check, so origin work is not payment-bound until settlement. The other requests get a `402` and no content. Keep paid origins cheap or idempotent; add a rate-based rule. |
| TM-12 | The payer moves funds between verify and settle (Tampering) | Accepted | Settlement fails, so no content is released; the origin work is lost. |
| TM-13 | Settlement on a `3xx`, `304` or other non-content response (Repudiation) | Consumer (v2.1.0) | By default the module settles on any status below `400`. `settle_on_status` narrows it, e.g. `2xx` only, or `2xx` plus the redirect an origin uses to deliver; it cannot include `4xx` or `5xx`. Choose by what the origin returns (README: Which origin statuses settle). A paid `HEAD` (`200`, no body) still settles; not addressed. |
| TM-14 | The signed payment travels to the origin and can be read from origin logs and submitted first (Information disclosure) | Open | Bound to `pay_to`, so funds cannot be redirected. Keeping it away from the origin is an open design question ([#36](https://github.com/ql4b/terraform-aws-x402-edge/issues/36)). |
| TM-15 | The facilitator returns a false result or withholds settlement (Spoofing) | Accepted | The facilitator is a trusted party by design; choose it deliberately and prefer an authenticated one. |
| TM-16 | A poisoned plan-time `/supported` response is baked into every replica (Tampering) | Consumer | `bake_supported` fetches without authentication at plan time. Prefer `supported_json`, reviewed and committed. |
| TM-17 | Floods of invalid payments exhaust the facilitator's quota or edge capacity (Denial of service) | Consumer | Add a rate-based AWS WAF rule on paid behaviors. |
| TM-18 | The settle call does not answer, so the payer may have paid and received nothing (Repudiation) | Mitigated | The settle call has a deadline below the function timeout; on expiry the buyer gets a `504` with `settlement: "unknown"`, never a `402` that invites a second payment. With `settlement_reconcile` (EIP-3009 only) the handler reads `authorizationState` on-chain and releases the response when the authorization was spent. Residual: with it off, or for Permit2 and ERC-7710, the transfer can still land after the `504` and the payer gets no response. A client must reconcile before paying again. |

## Consumer responsibilities

The module cannot enforce these on a distribution it does not own:

- Attach `Managed-CachingDisabled` to every paid behavior.
- Make the origin reachable only through CloudFront.
- Cover every paid method and path pattern with a behavior carrying the module's
  associations. A route key with a verb (`GET /path`) leaves other methods
  unpaid by design.
- Keep paid origins cheap or idempotent (TM-11).
- Treat what the origin logs, including internal request headers, as sensitive
  (TM-14).
- Prefer `supported_json` to `bake_supported`.
- Add a rate-based AWS WAF rule if paid routes see abusive traffic.

## Accepted and open risks

The design runs verify and settle as two isolated invocations that hold no
state of their own. TM-11, TM-12 and TM-14 follow from that. Closing TM-11 needs
a state call on the paid path, such as a short-lived nonce reservation; that is
possible but not built. See [ROADMAP.md](ROADMAP.md).

## Changes to this document

- **2026-12 (v2.0.0):** initial version.
- **2026-12 (v2.1.0):** TM-13 moves from Open to Consumer (`settle_on_status`).
- **2026-12:** TM-18 added (settlement outcome unknown after the deadline).
