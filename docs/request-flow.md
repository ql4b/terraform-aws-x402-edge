# Request flow

What the two Lambda@Edge functions do on a paid route, phase by phase, and where each optional module feature appears. Optional steps are drawn as `opt` blocks labelled with the variable that enables them, so you can see what your configuration adds.

Which status and headers a client gets for each outcome, and the rule behind them, is in [status-contract.md](status-contract.md).

- [Overview](#overview)
- [Phase 1 - Challenge](#phase-1---challenge-the-unpaid-402)
- [Phase 2 - Verify](#phase-2---verify-the-paid-retry)
- [Phase 3 - Origin](#phase-3---origin)
- [Phase 4 - Settle](#phase-4---settle)
- [Facilitator configurations](#facilitator-configurations)
- [Cold starts and tuning](#cold-starts-and-tuning)

The four phases keep the same color in every diagram. The fills are translucent, so the diagrams read the same in light and dark mode.

## Overview

```mermaid
sequenceDiagram
    autonumber
    actor C as Client or agent
    participant CF as CloudFront (paid behavior)
    participant V as origin-request fn (verify)
    participant O as Your origin
    participant S as origin-response fn (settle)
    participant F as x402 facilitator (and chain)

    Note over C,V: 1 - Challenge
    C->>CF: request, no payment
    CF->>V: check payment
    V-->>CF: 402 with price and terms
    CF-->>C: 402

    Note over C,V: 2 - Verify
    C->>CF: request + signed payment
    CF->>V: check payment
    V->>F: verify
    F-->>V: valid
    V->>CF: forward to origin

    Note over CF,O: 3 - Origin
    CF->>O: the verified request
    O-->>CF: response

    Note over CF,F: 4 - Settle
    CF->>S: origin answered below 400
    S->>F: settle on chain
    F-->>S: settled
    S-->>CF: response + receipt header
    CF-->>C: 200 + response + PAYMENT-RESPONSE
```

`origin-request` and `origin-response` are two separate Lambda@Edge functions, each run in the AWS region nearest the viewer. A single request can reach them in different containers, one warm and one cold. The module is stateless: nothing is remembered between verify and settle except the internal `x-x402-pending-settlement` request header that carries the verified payment from the first function to the second. It holds what settlement needs as it was at verify time: the payment payload, the matched requirements, the distribution domain and, with offer-receipt, the receipt settings. Settlement uses these, not the second function's own config, because a deploy can land between the two. Receipts are the one best-effort part: when no receipt settings were carried, the settling function uses its own if offer-receipt is on there, and when it is off there no receipt is signed (see "Receipts are best effort" in the README). Payment never depends on the receipt.

## Phase 1 - Challenge: the unpaid 402

The client asks without paying and learns the price and terms. Nothing is charged, and your origin is not called. A client that already knows the terms can skip this phase and send `PAYMENT-SIGNATURE` on its first request.

```mermaid
sequenceDiagram
    actor C as Client or agent
    participant CF as CloudFront (paid behavior)
    participant OQ as origin-request fn
    participant SM as Secrets Manager
    participant F as x402 facilitator

    rect rgba(255,193,7,0.16)
    C->>CF: GET /paid/path (no payment)
    CF->>OQ: origin-request event
    opt first request in a container and supported is not baked
        opt facilitator_auth is set
            OQ->>SM: read the facilitator API key
            SM-->>OQ: key (cached for cache_ttl_seconds)
        end
        OQ->>F: GET /supported
        F-->>OQ: supported kinds
    end
    opt offer_receipt is enabled
        OQ->>SM: read the signing key
        SM-->>OQ: key (cached for cache_ttl_seconds)
    end
    OQ-->>CF: 402 + PAYMENT-REQUIRED (accepts, extensions, signed offer if enabled)
    CF-->>C: 402 Payment Required
    end
```

The first `opt` block is the cold-start cost of a facilitator that is not baked: the first request in each container fetches `/supported`, and with `facilitator_auth` it must read the API key first. Setting `supported_json` removes that call. The second `opt` only exists when `offer_receipt` is enabled.

## Phase 2 - Verify: the paid retry

The client signs an authorization and retries. The edge checks it with the facilitator before your origin runs. Nothing is charged at this stage.

```mermaid
sequenceDiagram
    actor C as Client or agent
    participant CF as CloudFront (paid behavior)
    participant OQ as origin-request fn
    participant SM as Secrets Manager
    participant F as x402 facilitator

    rect rgba(46,160,67,0.16)
    C->>C: sign a payment authorization (EIP-3009)
    C->>CF: GET /paid/path + PAYMENT-SIGNATURE header
    CF->>OQ: origin-request event
    opt facilitator_auth is set
        OQ->>SM: read the facilitator API key
        alt key cannot be read
            OQ-->>CF: 503 (fails closed, origin is never reached)
            CF-->>C: 503
        else key read
            SM-->>OQ: key (cached for cache_ttl_seconds)
            Note over OQ: sign a per-request JWT
        end
    end
    alt PAYMENT-SIGNATURE cannot be decoded (not base64, or not JSON)
        OQ-->>CF: 400 + PAYMENT-REQUIRED, error says the header is malformed
        CF-->>C: 400 (nothing is charged, the facilitator is not called)
    else payment decoded
    OQ->>F: POST /verify
    alt payment invalid
        F-->>OQ: invalid, with a reason
        OQ-->>CF: 402 with the specific error
        CF-->>C: 402 (nothing is charged)
    else facilitator unreachable, timed out or unusable
        OQ-->>CF: 502 (nothing is charged)
        CF-->>C: 502
    else payment valid
        F-->>OQ: valid
        OQ->>CF: forward without PAYMENT-SIGNATURE, + internal x-x402-pending-settlement header
    end
    end
    end
```

With `facilitator_auth`, the key is read at runtime and never stored in the deployment package. If it cannot be read, the request fails closed with a 503 and the origin is never reached. A `PAYMENT-SIGNATURE` header that cannot be decoded is a malformed request and gets a 400, as the HTTP transport specifies; the response still carries the challenge, with an `error` that says the header is malformed, so the client can build a valid payment. A payment that decodes but is refused gets a 402 whose `error` is the facilitator's reason code, whether the facilitator answered with a 2xx or a non-2xx status. A facilitator that cannot be reached, times out or returns an unusable response gets a 502: the failure is on the server side, not the client's. [status-contract.md](status-contract.md) lists every case.

## Phase 3 - Origin

CloudFront forwards the verified request to your origin, which needs no payment code. Caching must stay disabled on paid behaviors (use the module's `cache_policy_id` output), because `origin-request` only runs on a cache miss and a cached paid response would be served without verification.

```mermaid
sequenceDiagram
    participant CF as CloudFront (paid behavior)
    participant O as Your origin (S3, ALB, Function URL, anything)

    rect rgba(130,80,223,0.16)
    Note over CF,O: caching must be disabled on paid behaviors, so every paid request reaches the origin
    CF->>O: the verified request
    Note over O: the origin knows nothing about payments
    O-->>CF: response with a status code
    end
```

## Phase 4 - Settle

Settlement happens only if the origin answered below 400, so a failing origin never charges the client. `settle_on_status` can narrow that to the statuses you list (for example `2xx` only, so a redirect does not charge); it can never include a 4xx or 5xx. Any failure at settle time replaces the origin's response, so the content is never released without settlement.

When the facilitator answers with a failure, the response carries the core's `PAYMENT-RESPONSE` header unchanged (`success: false`, `errorReason`, `transaction`, `network`), so a client can match on the code. The status follows the code: 402 when the client erred (for example `insufficient_funds` or an expired authorization), 5xx when the server side did (503 for `invalid_exact_evm_facilitator_insufficient_balance`, 500 when the seller and facilitator disagree after verify, 502 for `unexpected_settle_error`). For `settlement_pending` the core first retries settle once; a payment still pending gets 402 with the broadcast transaction hash in the header. When the facilitator does not answer (timeout, network error, unusable response), the response is a 502 without `PAYMENT-RESPONSE`: whether the transfer landed is unknown, so the client should check the chain before paying again. [status-contract.md](status-contract.md) lists every case.

```mermaid
sequenceDiagram
    participant CF as CloudFront (paid behavior)
    participant OP as origin-response fn
    participant SM as Secrets Manager
    participant F as x402 facilitator
    participant B as Chain (EVM)
    actor C as Client or agent

    rect rgba(248,81,73,0.16)
    CF->>OP: origin-response event (origin status)
    alt origin status is 400 or higher
        OP-->>CF: pass the response through, skip settlement
        CF-->>C: the origin error (customer not charged)
    else origin succeeded
        opt facilitator_auth is set
            OP->>SM: read the facilitator API key
            SM-->>OP: key (cached for cache_ttl_seconds)
        end
        OP->>F: POST /settle
        F->>B: submit the transfer (the facilitator pays gas)
        B-->>F: confirmed
        alt settlement fails (facilitator answers)
            F-->>OP: failure, with a code
            OP-->>CF: 402 or 5xx by code + PAYMENT-RESPONSE (success false; replaces the origin response)
            CF-->>C: 402 or 5xx
        else no usable answer (timeout, network error, unusable response)
            OP-->>CF: 502, no PAYMENT-RESPONSE (outcome unknown; replaces the origin response)
            CF-->>C: 502
        else settled
            F-->>OP: settled + transaction hash
            opt offer_receipt is enabled
                OP->>SM: read the signing key
                SM-->>OP: key
                Note over OP: sign a receipt (EIP-712)
            end
            OP-->>CF: response + PAYMENT-RESPONSE header
            CF-->>C: 200 + response + PAYMENT-RESPONSE
        end
    end
    end
```

`origin-response` is a different function from `origin-request`, so an unpaid 402 does not warm it. The first paid request in a region pays its cold start.

## Facilitator configurations

The diagrams are the same for every facilitator. What changes is which optional steps appear.

| Configuration | Variables | What it adds to the flow |
|---|---|---|
| Facilitator without auth (for example `https://facilitator.payai.network`, `https://x402.org/facilitator`) | `facilitator_url` | Nothing extra. No secret reads and no JWT. |
| Keyed facilitator (Coinbase CDP) | `facilitator_url`, `facilitator_auth` | A Secrets Manager read in phases 1 (cold), 2 and 4, and a per-request JWT. Unreadable key means a 503 in phase 2. |
| `/supported` fetched live (default) | none | A `GET /supported` on the first request in each container (phase 1 diagram). |
| `/supported` baked at plan time | `bake_supported = true` | Removes the live call. Works only for a facilitator that needs no auth. |
| `/supported` supplied by you | `supported_json` | Removes the live call, also with `facilitator_auth`. A deploy-time snapshot: update it if the facilitator changes what it advertises. |
| Signed offers and receipts | `offer_receipt` | Signing-key read in phase 1, and a signed receipt in the phase 4 response. |
| Replica secret reads | `secret_replica_reads = true` | Secret reads go to a replica in the execution region first, then to the region in the ARN. Replicate the secret to the regions you serve before enabling it. |

## Cold starts and tuning

A container's first request does extra work: runtime init, reading secrets, and (unless baked) `GET /supported`. Warm requests skip all of it, so only the facilitator calls remain. Measurements from one deployment (Coinbase CDP, viewer in Madrid served from eu-central-1, origin Lambda in us-east-1, 2026-11-14 to 2026-11-16):

| Phase | Warm | Cold container |
|---|--:|--:|
| 1 - unpaid 402 | 4 to 10 ms | about 0.44 s (was 1.7 to 3.2 s before the changes below) |
| 2 - verify (`origin-request` total) | 150 to 290 ms | plus the cold items above |
| 3 - origin | depends on your origin (about 0.4 s here, cross-Atlantic hop included) | depends on your origin |
| 4 - settle (`origin-response` total) | 0.63 to 0.88 s | about 1.4 to 1.7 s |

The settle step is the facilitator plus chain confirmation (about 0.75 s) and is the same warm or cold. It is not something the module can speed up.

What moved the cold numbers in that deployment:

- **`memory_size`**: the cold secret read was CPU-bound. Going from 256 MB to 1024 MB cut it from about 1.0 s to about 0.26 s, and the cold 402 from about 1.75 s to about 0.44 s.
- **`supported_json`**: removed the secret read and the `GET /supported` from the unpaid path.
- **`secret_replica_reads`**: saved about 0.2 s when the edge region was far from the secret's region. It matters much less than memory.

These numbers depend on region, memory size, facilitator and origin, so treat them as an example and not a promise. The ordering (memory first, then a baked `/supported`) is the part likely to carry over.
