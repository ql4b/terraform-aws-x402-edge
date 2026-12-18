# terraform-aws-x402-edge

> Add x402 payments to paths of an existing CloudFront distribution

Terraform module that creates a pair of Lambda@Edge functions implementing the
[x402](https://github.com/x402-foundation/x402) payment protocol (v2, EVM
`exact` scheme), plus the cache and origin request policies a paid route needs.
It does not create or own a distribution: you attach its outputs to the cache
behaviors you want to charge for, and the origin behind them (S3, ALB, Lambda
Function URL, anything) stays unaware of payments.

Companion post: [One Request, One Price: x402 and the Payment Layer HTTP Never Shipped](https://cloudless.sh/log/x402-one-request-one-price/) on the cloudless blog: what x402 is for, the live reference implementation, and how this module adds it to a CloudFront distribution.

## What this is — and is not

This module **retrofits** x402 onto resources you already serve through
CloudFront: attach two edge functions to cache behaviors you own, and paths
that were free are now paid — no origin changes, no server to run.

That's a deliberate trade. The flow is inline in the CDN request path (verify
at origin-request, settle at origin-response), with no shared state between the
two phases. So it does one thing well — **gate existing paths** — and nothing
more.

If you need to *customize the payment flow* — idempotency, spend caps, rate
limiting, step-up challenges, the auth-capture authorize→capture→void lifecycle,
anything that must remember state between verify and settle — you've outgrown
the retrofit. That belongs in a stateful payment runtime: a different case (new
APIs, not retrofits), a separate module. See the ROADMAP.

## Features

- **Plugs into any distribution** — outputs `lambda_function_associations` for your own `ordered_cache_behavior` blocks
- **Verify, then settle on success** — origin-request verifies the payment or returns `402`; origin-response settles only when the origin answered `< 400` (or only the statuses you list in `settle_on_status`), so clients are not charged for failures
- **No edge build step** — the handler bundle ships prebuilt; your config is rendered to `config.json` and added to the deployment zip at plan time
- **Config changes are plain applies** — changing a price, payee or route publishes a new function version
- **Safe defaults enforced** — CachingDisabled for paid behaviors and an origin request policy that forwards `payment-signature`
- **Discovery metadata per route** — description, MIME type, service name, tags, icon and x402 extensions (e.g. Bazaar)
- **Keyed facilitators** — Coinbase CDP via an API key held in Secrets Manager (`facilitator_auth`), read at runtime and never baked into the zip
- **Signed offers & receipts (opt-in)** — sign a verifiable offer per `accepts[]` into the 402 and a receipt into `PAYMENT-RESPONSE` (`offer_receipt`); default off, additive, signing key in Secrets Manager

## Usage

```hcl
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

module "x402" {
  source  = "ql4b/x402-edge/aws"
  version = "~> 1.0"

  providers = { aws = aws.us_east_1 }

  facilitator_url = "https://facilitator.payai.network"
  network         = "eip155:8453" # Base mainnet
  pay_to          = "0xYourReceivingWallet"
  public_host     = "api.example.com"

  routes = {
    "/api/premium/*" = {
      price       = "$0.01"
      description = "Premium data, paid per request"
      mime_type   = "application/json"
    }
  }

  namespace = "myorg"
  name      = "api"
}
```

Then, in your distribution, add one behavior per paid path:

```hcl
ordered_cache_behavior {
  path_pattern             = "/api/premium/*"
  target_origin_id         = "api"
  viewer_protocol_policy   = "https-only"
  allowed_methods          = ["GET", "HEAD", "OPTIONS"]
  cached_methods           = ["GET", "HEAD"]
  cache_policy_id          = module.x402.cache_policy_id
  origin_request_policy_id = module.x402.origin_request_policy_id

  dynamic "lambda_function_association" {
    for_each = module.x402.lambda_function_associations
    content {
      event_type   = lambda_function_association.value.event_type
      lambda_arn   = lambda_function_association.value.lambda_arn
      include_body = lambda_function_association.value.include_body
    }
  }
}
```

> **Tip:** Always pin to a version constraint (e.g. `version = "~> 1.0"`). Browse
> available versions on the [Terraform Registry](https://registry.terraform.io/modules/ql4b/x402-edge/aws/latest) page.

## Requirements

- Terraform `>= 1.4` (uses `terraform_data` for the region guard)
- AWS provider `>= 6.0` (uses `aws_region.region`)
- The module's AWS provider must be in **us-east-1** (Lambda@Edge requirement); the plan fails otherwise
- Your distribution must be managed in Terraform (or you attach the associations yourself)

## How it works

```text
viewer -> CloudFront (paid behavior, CachingDisabled)
            origin-request  : no/invalid payment  -> 402 + PAYMENT-REQUIRED
                              valid payment        -> forward to origin
            origin           : your backend, unchanged
            origin-response : origin < 400         -> settle, add PAYMENT-RESPONSE
                              (settle_on_status set: only the listed statuses)
                              origin >= 400        -> pass through, no charge
```

A client that already knows the terms may send `PAYMENT-SIGNATURE` on its first
request; the `402` round trip is optional.

### Which origin statuses settle

By default a verified payment settles on any origin status below `400`. The
status is the only signal the edge has that the paid content was delivered, and
what it means depends on your origin. `settle_on_status` narrows the set; it can
never include a `4xx` or `5xx`.

| Your origin on a paid route | Set |
|---|---|
| Can redirect or return `304` without delivering: ALB auth or HTTP-to-HTTPS redirects, an S3 website folder redirect, a framework's trailing-slash or login redirect, ETag middleware | `["2xx"]` |
| Delivers by redirecting to the content, e.g. a short-lived signed URL | `["2xx", "302"]` (the status your origin uses) |
| Returns only `200` with a body, e.g. a Lambda Function URL you control | leave null, or `["200"]` to be exact |

Things `2xx` still includes: `204` (no body), `206` (partial content, so each
range request is a separate payment), and any `200` an intermediary generates,
such as a load balancer maintenance page. List exact statuses or ranges
(`"200-204"`) if those matter.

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

Each phase has its own diagram, with the optional steps (`facilitator_auth`,
`supported_json`, `offer_receipt`, `secret_replica_reads`) marked, in
[`docs/request-flow.md`](docs/request-flow.md).


Lambda@Edge has no environment variables. The module renders `facilitator_url`,
`network`, `pay_to`, `public_host` and `routes` into `config.json` and zips it
next to the generic handler (`assets/edge/index.js`). The handler fails at cold
start if the config is missing or invalid, rather than serving the origin
unpaid. Inspect the rendered file with the `config_json` output.

### When settlement does not answer

Settlement is the last step before the buyer gets the response, and the call to
the facilitator can stall. After the payment authorization is submitted, a stalled
or failed request is not the same as a failed payment: the transfer may already be
on-chain. The handler therefore bounds the settle call by a deadline derived from
the function `timeout` (the remaining time minus a margin) and answers with a
defined result instead of letting the runtime kill the function (which CloudFront
turns into an unexplained `503`).

| Outcome of the settle call | Buyer gets | Charged? |
|---|---|---|
| Settled | the origin's response and `PAYMENT-RESPONSE` | yes |
| Failed (terminal) | `402 Settlement failed` | no |
| No answer by the deadline | `504` with `{"settlement": "unknown"}` and `x-x402-settlement: unknown` | unknown |

The `504` is deliberately not a `402`: a `402` tells the payer to pay again for a
payment that may already have settled. Clients must treat the outcome as unknown
and reconcile on-chain before paying again.

Raise `timeout` (default 5 s) if your facilitator is slow; origin triggers allow up
to 30 s.

#### Chain reconciliation (`settlement_reconcile`, opt-in)

For EIP-3009 payments (USDC) the chain can settle the question. With
`settlement_reconcile.enabled = true`, an unknown outcome (a deadline, an error
thrown while settling, or a `settlement_pending` result) triggers a read-only
check on the asset contract over your `rpc_url`:

- `authorizationState(from, nonce)` is `true` and an `AuthorizationUsed` log names
  the transaction: the transfer happened exactly as signed, so the origin's
  response is released with a `PAYMENT-RESPONSE` carrying that transaction and an
  `x-x402-settlement: reconciled` header;
- it is `false` and `validBefore` is well past: the authorization can never settle,
  so the buyer gets a `402` and may pay again;
- anything else (RPC failure, `false` but still valid, a payload that is not
  EIP-3009) stays unknown: the `504` above.

```hcl
module "x402_edge" {
  # ...
  timeout = 10 # must be >= settlement_reconcile.timeout_ms + 4.5 s

  settlement_reconcile = {
    enabled    = true
    rpc_url    = "https://mainnet.base.org"
    timeout_ms = 2000
  }
}
```

It sends no transaction and holds no key. The RPC URL is written to `config.json`
in the bundle, so do not put a secret in it. A receipt from the offer-receipt
extension is not issued on a reconciled response. Permit2 and ERC-7710 payments
are not reconciled.

## Facilitators

Unauthenticated facilitators such as `https://facilitator.payai.network` and
`https://x402.org/facilitator` work as-is: set `facilitator_url` and nothing
else.

### Coinbase CDP (`facilitator_auth`)

The CDP facilitator requires every `verify`, `settle` and `supported` call to
carry a JWT signed with a CDP Secret API key. Store the key in Secrets Manager
and pass its ARN — never the value:

```bash
aws secretsmanager create-secret --region us-east-1 --name x402/cdp \
  --secret-string '{"apiKeyId":"<CDP key id>","apiKeySecret":"<CDP key secret>"}'
```

```hcl
module "x402_edge" {
  # ...
  facilitator_url = "https://api.cdp.coinbase.com/platform/v2/x402"
  facilitator_auth = {
    type       = "cdp"
    secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf"
    # cache_ttl_seconds = 300
  }
}
```

- **Only the ARN is in the zip.** Lambda@Edge has no environment variables and
  `config.json` ends up in state and in the deployment package, so the key is
  read at runtime with `secretsmanager:GetSecretValue` (the module adds that
  grant to the edge role) and reused for `cache_ttl_seconds`. A rotated key is
  picked up after the TTL, without a redeploy.
- **Both key types work**: Ed25519 (base64) and EC P-256 (PEM). JWTs are signed
  in the handler with `node:crypto`, bound to the single request
  (`uris: ["POST api.cdp.coinbase.com/platform/v2/x402/verify"]`) and valid for
  120 seconds.
- **Fails closed.** If the secret cannot be read or parsed, origin-request
  returns `503` with `Retry-After` and never forwards to the origin. A failure
  at settle time returns `402` and the client is not charged.
- **Cold start cost.** Each new container makes one `GetSecretValue` call to the
  secret's region, then an authenticated `GET /supported`. `bake_supported` is
  not available with `facilitator_auth` (the plan-time fetch is
  unauthenticated); pass `supported_json` instead to serve `/supported` from
  config and skip that call (a deploy-time snapshot: update it and apply if the
  facilitator changes what it advertises). Each fetch logs one line with the execution region and
  latency (`x402 facilitator secret fetch`).
- **Replicas.** The grant covers this secret name in any region, so adding
  Secrets Manager replicas needs no IAM change. Reads go to the region in the
  ARN unless `secret_replica_reads = true`, which tries a replica in the
  execution region first and falls back to the ARN's region. Replicate the
  secret to the edge regions you serve before turning it on.
- **KMS.** A secret encrypted with a customer managed key also needs
  `kms:Decrypt` on that key; attach it to `role_arn` yourself.
- **No IP allowlisting.** Lambda@Edge calls out from shared AWS ranges in many
  regions, so do not rely on facilitator-side IP allowlists for this key.

A complete deployment, including creating the key and the secret, is in
[`examples/cdp`](examples/cdp/).

## Signed offers & receipts (opt-in)

An opt-in [x402 "Signed Offers & Receipts"](https://docs.x402.org/extensions/offer-receipt)
capability. When enabled (`offer_receipt.enabled = true`), the edge functions
sign an **offer** per `accepts[]` entry into the 402 body `extensions`, and a
**receipt** into the `PAYMENT-RESPONSE` header on a settled 200 — portable
proof-of-interaction artifacts a client can verify, audit, or dispute.

Default is **off**: `offer_receipt = null` (the default) means `config.json`
gets no `offerReceipt` block, no extra IAM is granted, and the 402 challenge and
settlement response are byte-identical to before. Enabling is purely additive;
existing `~> 1.2` consumers are unaffected until they set the variable and move
to `~> 1.3`.

```hcl
module "x402_edge" {
  # ...
  offer_receipt = {
    enabled                = true
    signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/offer-receipt-signing-key-AbCdEf"
    signer_did             = "did:web:api.example.com"        # required: the did:web you host at /.well-known/did.json
    signer_kid             = "did:web:api.example.com#key-1"  # required: must equal the did.json verificationMethod id
    # include_tx_hash      = false
    # offer_validity_seconds = 300
    # cache_ttl_seconds    = 300
  }
}
```

- **`signer_did` and `signer_kid` are required** when `enabled = true`, and have
  no default. Before 2.0 they defaulted to a Cloudless `did:web`, which would
  have a deployment advertise an identity it does not control. `signer_kid` must
  be a DID URL under `signer_did` (`<signer_did>#<fragment>`). Upgrading from 1.x
  with `offer_receipt` enabled and neither set: set both to the DID you host,
  or the plan fails with a validation error. To keep the old identity (only if
  you control `x402.cloudless.sh`), set them to the previous defaults explicitly.
- **Dedicated signing key, in Secrets Manager, pre-existing.** The signing key
  MUST be a DEDICATED secp256k1 key, **separate from `pay_to`** (signing identity
  is not the payment address). Store the hex private key (0x-prefixed, or a JSON
  `{"privateKey": "0x..."}`) in Secrets Manager and pass its ARN. The secret
  MUST exist before you enable the feature. Only the ARN is written to
  `config.json`; the value is read at runtime with `secretsmanager:GetSecretValue`
  (enabling adds exactly one such grant, region-wildcarded like `facilitator_auth`)
  and never enters Terraform state or the bundle.

  ```bash
  aws secretsmanager create-secret --region us-east-1 \
    --name x402/offer-receipt-signing-key \
    --secret-string '0x<64-hex-char dedicated signing key>'
  ```

- **You must host `/.well-known/did.json` yourself.** The module **signs only**;
  it does NOT emit the DID document. For EIP-712 the verifier recovers the signer
  ADDRESS from the signature and checks it against the address published in your
  DID doc, so you MUST host one at `https://<signer_did host>/.well-known/did.json`
  binding the signer key's address:

  ```jsonc
  {
    "@context": [
      "https://www.w3.org/ns/did/v1",
      "https://w3id.org/security/suites/secp256k1recovery-2020/v2"
    ],
    "id": "did:web:api.example.com",
    "verificationMethod": [{
      "id": "did:web:api.example.com#key-1",          // must equal signer_kid
      "type": "EcdsaSecp256k1RecoveryMethod2020",
      "controller": "did:web:api.example.com",
      "blockchainAccountId": "eip155:8453:0x<signer address>"   // CAIP-10, your chainId + signer address
    }],
    "assertionMethod": ["did:web:api.example.com#key-1"]
  }
  ```

  `signer_kid` is metadata for EIP-712 (the verifier does not resolve it), but it
  MUST equal the `verificationMethod.id` published here, and `blockchainAccountId`
  MUST carry the signer key's address. If they do not match, clients reject the
  signatures.

- **Format.** Only `format = "eip712"` is implemented on this surface.
- **Cold-start cost.** Enabling adds one cached `GetSecretValue` for the signing
  key on the first invocation of a container (reused for `cache_ttl_seconds`);
  signing itself is local CPU, no hot-path network call. The committed bundle
  uses a lean `ox` secp256k1 signer (not `viem`) to limit size growth.
- **`include_tx_hash`.** When true, the receipt's `transaction` field carries
  the settlement transaction hash (the same value as `PAYMENT-RESPONSE`
  `transaction`). When false it is `""`. The field is always part of the signed
  EIP-712 receipt, so verifiers must accept either.
- **Receipts are best effort.** A paid exchange spans three invocations: the 402
  that issues the signed offer, the verify of the paid retry (origin-request) and
  settle (origin-response). They can run different function versions, and so
  different `config.json`, when a deploy lands in between. Settlement uses the
  receipt settings (`include_tx_hash`, `offer_validity_seconds`) in force at
  verify, carried in the internal pending-settlement header. If none were
  carried (offer-receipt was off at verify), the settling function uses its own
  settings when the feature is on there. A receipt is signed whenever the
  settling function has the feature on; if it is off there, no receipt is
  returned, since only a function with the feature on holds the signing key and
  its grant. Payment and the resource never depend on the receipt: a missing
  receipt does not mean the payment failed.
- **Key rotation.** The receipt is signed with the settling function's key and
  `signer_kid`. While rotating, keep both keys in `did.json` until every edge
  location runs the new version.

## Routes

`routes` is keyed by x402 route pattern:

| Pattern | Matches |
| ------- | ------- |
| `/api/data` | exactly `/api/data` |
| `/api/*` | `/api` and anything under it |
| `/items/[id]`, `/items/:id` | one path segment |
| `GET /api/data` | only that verb |

Requests that match no route pass through to the origin. The route decides
which requests require payment; the CloudFront behavior decides which requests
run the functions. Keep them covering the same paths. Note one difference:
x402's `/api/*` also matches `/api`, CloudFront's `/api/*` does not.

Extensions differ in shape between routes, so pass them as a JSON string:

```hcl
routes = {
  "/v1/data" = {
    price = "$0.001"
    extensions_json = jsonencode({
      bazaar = {
        info = {
          input  = { type = "http", method = "GET" }
          output = { example = { ok = true } }
        }
      }
    })
  }
}
```

## Constraints

**Caching must stay disabled on paid behaviors.** The origin-request function
only runs on a cache miss, so a cached paid response would be served without
verification. Use `cache_policy_id`.

**`payment-signature` must reach the function.** The function sees only the
headers the origin request policy forwards. Use `origin_request_policy_id`, or
your own policy that includes `payment-signature`. Add headers your origin needs
with `forwarded_headers`. After verification the function removes
`payment-signature` from the request, so a verified request reaches the origin
without it (the payment travels in the internal `x-x402-pending-settlement`
header instead). Keep that in mind for origins with a small request header
limit, such as Lambda Function URLs (about 10 KB).

**One function per event type.** A behavior that already has origin-request or
origin-response Lambda@Edge associations cannot also take these.

**Behavior order matters.** CloudFront uses the first matching behavior, so
paid patterns must precede broader patterns that match the same paths.

**Paths must be canonical.** Route matching uses the URI as received, so a
request whose path is not in canonical form is rejected with `400` before any
route is matched or the origin is reached: dot-segments (`.`, `..`), empty
segments (`//`), backslashes, control characters, malformed percent-escapes, and
percent-encoded dots, slashes, backslashes or percent signs (including double
encoding). This keeps route matching and the origin in agreement about which
resource a request names.

**Settlement costs gas.** The payer only signs (EIP-3009) and needs no ETH; the
facilitator submits the transfer on-chain and fronts the gas. Whether that is
free or billed depends on the facilitator you choose.

**Destroy is slow.** CloudFront must remove the edge replicas before the
functions can be deleted, which can take hours. Retry a destroy that fails on
the functions.

**Logs are regional.** Each replica logs to `/aws/lambda/us-east-1.<function>`
in the region nearest the viewer (see `function_names`).

## Outputs

- `lambda_function_associations` — origin-request and origin-response associations (qualified ARNs) for your paid behaviors
- `cache_policy_id` — managed CachingDisabled policy
- `origin_request_policy_id` — policy forwarding `payment-signature`
- `route_patterns` — configured route keys
- `config_json` — the rendered `config.json`

## Handler

The bundle in `assets/edge/index.js` is built from `handler/` (TypeScript,
adapted from the x402-foundation
[cloudfront-lambda-edge](https://github.com/x402-foundation/x402/tree/main/examples/typescript/servers/cloudfront-lambda-edge)
example). To rebuild after changing the handler:

```bash
cd handler && npm ci && npm run typecheck && npm run build
```

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| <a name="requirement_terraform"></a> [terraform](#requirement\_terraform) | >= 1.4 |
| <a name="requirement_archive"></a> [archive](#requirement\_archive) | >= 2.4 |
| <a name="requirement_aws"></a> [aws](#requirement\_aws) | >= 6.0 |
| <a name="requirement_http"></a> [http](#requirement\_http) | >= 3.4 |

## Providers

| Name | Version |
| ---- | ------- |
| <a name="provider_archive"></a> [archive](#provider\_archive) | >= 2.4 |
| <a name="provider_aws"></a> [aws](#provider\_aws) | >= 6.0 |
| <a name="provider_http"></a> [http](#provider\_http) | >= 3.4 |
| <a name="provider_terraform"></a> [terraform](#provider\_terraform) | n/a |

## Modules

| Name | Source | Version |
| ---- | ------ | ------- |
| <a name="module_this"></a> [this](#module\_this) | cloudposse/label/null | 0.25.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [aws_cloudfront_origin_request_policy.this](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudfront_origin_request_policy) | resource |
| [aws_iam_role.edge](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/iam_role) | resource |
| [aws_iam_role_policy.facilitator_secret](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/iam_role_policy) | resource |
| [aws_iam_role_policy.offer_receipt_secret](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/iam_role_policy) | resource |
| [aws_iam_role_policy_attachment.edge_basic](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/iam_role_policy_attachment) | resource |
| [aws_lambda_function.edge](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/lambda_function) | resource |
| [terraform_data.region_guard](https://registry.terraform.io/providers/hashicorp/terraform/latest/docs/resources/data) | resource |
| [archive_file.edge](https://registry.terraform.io/providers/hashicorp/archive/latest/docs/data-sources/file) | data source |
| [aws_cloudfront_cache_policy.disabled](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/data-sources/cloudfront_cache_policy) | data source |
| [aws_region.current](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/data-sources/region) | data source |
| [http_http.supported](https://registry.terraform.io/providers/hashicorp/http/latest/docs/data-sources/http) | data source |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| <a name="input_facilitator_url"></a> [facilitator\_url](#input\_facilitator\_url) | Base URL of the x402 facilitator that verifies and settles payments (e.g. https://facilitator.payai.network or https://x402.org/facilitator). The facilitator must advertise the `exact` scheme on `network`. Facilitators that require an API key need `facilitator_auth` (Coinbase CDP: https://api.cdp.coinbase.com/platform/v2/x402). It submits settlements on-chain and fronts the gas; whether that is free or billed depends on the facilitator. | `string` | n/a | yes |
| <a name="input_network"></a> [network](#input\_network) | EVM network for payments, as a CAIP-2 id (e.g. `eip155:8453` for Base mainnet, `eip155:84532` for Base Sepolia). The bundled handler registers only the EVM `exact` scheme, so non-EVM networks are rejected. | `string` | n/a | yes |
| <a name="input_pay_to"></a> [pay\_to](#input\_pay\_to) | Receiving wallet address (the seller). Every paid route settles to this address. | `string` | n/a | yes |
| <a name="input_routes"></a> [routes](#input\_routes) | Payment-gated routes, keyed by x402 route pattern. Patterns are `/path`,<br/>`/path/*` (trailing wildcard; also matches `/path` itself), `/a/[id]` or<br/>`/a/:id`, with an optional verb prefix (`GET /path`). Requests that match no<br/>route pass through to the origin untouched.<br/><br/>Each paid path must also be covered by a CloudFront cache behavior that uses<br/>this module's `lambda_function_associations`, `cache_policy_id` and<br/>`origin_request_policy_id` — the route decides which requests require<br/>payment; the behavior decides which requests run the edge functions.<br/><br/>`extensions_json` is a JSON string (use `jsonencode`) because extension<br/>objects differ in shape between routes, which a Terraform map type cannot<br/>hold. It is emitted verbatim as the challenge `extensions`. | <pre>map(object({<br/>    price               = string                 # e.g. "$0.001" (USD, resolved to the network's USDC)<br/>    description         = optional(string)       # shown in the challenge resource<br/>    mime_type           = optional(string)       # media type of the paid response<br/>    service_name        = optional(string)       # provider metadata for discovery listings<br/>    tags                = optional(list(string)) # provider metadata for discovery listings<br/>    icon_url            = optional(string)       # provider metadata for discovery listings<br/>    max_timeout_seconds = optional(number)       # authorization validity window<br/>    extensions_json     = optional(string)       # jsonencode()d x402 extensions, e.g. { bazaar = {...} }<br/>  }))</pre> | n/a | yes |
| <a name="input_additional_tag_map"></a> [additional\_tag\_map](#input\_additional\_tag\_map) | Additional key-value pairs to add to each map in `tags_as_list_of_maps`. Not added to `tags` or `id`.<br/>This is for some rare cases where resources want additional configuration of tags<br/>and therefore take a list of maps with tag key, value, and additional configuration. | `map(string)` | `{}` | no |
| <a name="input_attributes"></a> [attributes](#input\_attributes) | ID element. Additional attributes (e.g. `workers` or `cluster`) to add to `id`,<br/>in the order they appear in the list. New attributes are appended to the<br/>end of the list. The elements of the list are joined by the `delimiter`<br/>and treated as a single ID element. | `list(string)` | `[]` | no |
| <a name="input_bake_supported"></a> [bake\_supported](#input\_bake\_supported) | Fetch the facilitator's `/supported` response at plan time and bake it into<br/>config.json, so the edge functions do not call `GET /supported` on cold<br/>start. That call is the single blocking network round trip that dominates<br/>Lambda@Edge cold-start latency; verify and settle still reach the<br/>facilitator at request time.<br/><br/>Default false keeps the live fetch (current behaviour). When true, the<br/>plan performs an HTTP GET to the facilitator's `/supported` endpoint, so it<br/>must be reachable and unauthenticated at plan time (the same constraint the<br/>handler already has). If the facilitator later stops advertising the<br/>configured network/scheme, verify fails at request time until the next<br/>apply re-bakes the value — the 402 challenge is unaffected. | `bool` | `false` | no |
| <a name="input_context"></a> [context](#input\_context) | Single object for setting entire context at once.<br/>See description of individual variables for details.<br/>Leave string and numeric variables as `null` to use default value.<br/>Individual variable settings (non-null) override settings in context object,<br/>except for attributes, tags, and additional\_tag\_map, which are merged. | `any` | <pre>{<br/>  "additional_tag_map": {},<br/>  "attributes": [],<br/>  "delimiter": null,<br/>  "descriptor_formats": {},<br/>  "enabled": true,<br/>  "environment": null,<br/>  "id_length_limit": null,<br/>  "label_key_case": null,<br/>  "label_order": [],<br/>  "label_value_case": null,<br/>  "labels_as_tags": [<br/>    "unset"<br/>  ],<br/>  "name": null,<br/>  "namespace": null,<br/>  "regex_replace_chars": null,<br/>  "stage": null,<br/>  "tags": {},<br/>  "tenant": null<br/>}</pre> | no |
| <a name="input_delimiter"></a> [delimiter](#input\_delimiter) | Delimiter to be used between ID elements.<br/>Defaults to `-` (hyphen). Set to `""` to use no delimiter at all. | `string` | `null` | no |
| <a name="input_descriptor_formats"></a> [descriptor\_formats](#input\_descriptor\_formats) | Describe additional descriptors to be output in the `descriptors` output map.<br/>Map of maps. Keys are names of descriptors. Values are maps of the form<br/>`{<br/>   format = string<br/>   labels = list(string)<br/>}`<br/>(Type is `any` so the map values can later be enhanced to provide additional options.)<br/>`format` is a Terraform format string to be passed to the `format()` function.<br/>`labels` is a list of labels, in order, to pass to `format()` function.<br/>Label values will be normalized before being passed to `format()` so they will be<br/>identical to how they appear in `id`.<br/>Default is `{}` (`descriptors` output will be empty). | `any` | `{}` | no |
| <a name="input_enabled"></a> [enabled](#input\_enabled) | Set to false to prevent the module from creating any resources | `bool` | `null` | no |
| <a name="input_environment"></a> [environment](#input\_environment) | ID element. Usually used for region e.g. 'uw2', 'us-west-2', OR role 'prod', 'staging', 'dev', 'UAT' | `string` | `null` | no |
| <a name="input_facilitator_auth"></a> [facilitator\_auth](#input\_facilitator\_auth) | Authenticate to a facilitator that requires an API key. Null (default) calls<br/>the facilitator unauthenticated.<br/><br/>`type = "cdp"`: Coinbase CDP. The secret must be a JSON SecretString<br/>`{"apiKeyId": "...", "apiKeySecret": "..."}` holding a CDP Secret API key<br/>(Ed25519 base64 or EC P-256 PEM). Each verify/settle/supported call carries<br/>a JWT signed with it, bound to that request and valid for 120 seconds.<br/><br/>Only the ARN is written to config.json. The edge functions read the value<br/>with `secretsmanager:GetSecretValue` on first use and reuse it for<br/>`cache_ttl_seconds`, so a rotated key is picked up without a redeploy. If<br/>the secret cannot be read, origin-request answers 503 and never forwards to<br/>the origin. The grant covers this secret name in any region (for future<br/>replica reads); the value is read from the region in the ARN. A secret<br/>encrypted with a customer managed KMS key also needs `kms:Decrypt` on that<br/>key, which this module does not grant.<br/><br/>Not compatible with `bake_supported` (the plan-time /supported fetch is<br/>unauthenticated). | <pre>object({<br/>    type              = string                # "cdp" (Coinbase CDP API key)<br/>    secret_arn        = string                # full Secrets Manager secret ARN<br/>    cache_ttl_seconds = optional(number, 300) # how long a fetched value is reused<br/>  })</pre> | `null` | no |
| <a name="input_forward_cookies"></a> [forward\_cookies](#input\_forward\_cookies) | Whether the created origin request policy forwards all cookies to the origin. | `bool` | `false` | no |
| <a name="input_forward_query_strings"></a> [forward\_query\_strings](#input\_forward\_query\_strings) | Whether the created origin request policy forwards all query strings to the origin. | `bool` | `true` | no |
| <a name="input_forwarded_headers"></a> [forwarded\_headers](#input\_forwarded\_headers) | Additional viewer headers the created origin request policy forwards to the origin, on top of `payment-signature` (which the edge function needs and is always included). Leave empty for S3 origins. | `list(string)` | `[]` | no |
| <a name="input_id_length_limit"></a> [id\_length\_limit](#input\_id\_length\_limit) | Limit `id` to this many characters (minimum 6).<br/>Set to `0` for unlimited length.<br/>Set to `null` for keep the existing setting, which defaults to `0`.<br/>Does not affect `id_full`. | `number` | `null` | no |
| <a name="input_label_key_case"></a> [label\_key\_case](#input\_label\_key\_case) | Controls the letter case of the `tags` keys (label names) for tags generated by this module.<br/>Does not affect keys of tags passed in via the `tags` input.<br/>Possible values: `lower`, `title`, `upper`.<br/>Default value: `title`. | `string` | `null` | no |
| <a name="input_label_order"></a> [label\_order](#input\_label\_order) | The order in which the labels (ID elements) appear in the `id`.<br/>Defaults to ["namespace", "environment", "stage", "name", "attributes"].<br/>You can omit any of the 6 labels ("tenant" is the 6th), but at least one must be present. | `list(string)` | `null` | no |
| <a name="input_label_value_case"></a> [label\_value\_case](#input\_label\_value\_case) | Controls the letter case of ID elements (labels) as included in `id`,<br/>set as tag values, and output by this module individually.<br/>Does not affect values of tags passed in via the `tags` input.<br/>Possible values: `lower`, `title`, `upper` and `none` (no transformation).<br/>Set this to `title` and set `delimiter` to `""` to yield Pascal Case IDs.<br/>Default value: `lower`. | `string` | `null` | no |
| <a name="input_labels_as_tags"></a> [labels\_as\_tags](#input\_labels\_as\_tags) | Set of labels (ID elements) to include as tags in the `tags` output.<br/>Default is to include all labels.<br/>Tags with empty values will not be included in the `tags` output.<br/>Set to `[]` to suppress all generated tags.<br/>**Notes:**<br/>  The value of the `name` tag, if included, will be the `id`, not the `name`.<br/>  Unlike other `null-label` inputs, the initial setting of `labels_as_tags` cannot be<br/>  changed in later chained modules. Attempts to change it will be silently ignored. | `set(string)` | <pre>[<br/>  "default"<br/>]</pre> | no |
| <a name="input_memory_size"></a> [memory\_size](#input\_memory\_size) | Memory (MB) for both edge functions. | `number` | `256` | no |
| <a name="input_name"></a> [name](#input\_name) | ID element. Usually the component or solution name, e.g. 'app' or 'jenkins'.<br/>This is the only ID element not also included as a `tag`.<br/>The "name" tag is set to the full `id` string. There is no tag with the value of the `name` input. | `string` | `null` | no |
| <a name="input_namespace"></a> [namespace](#input\_namespace) | ID element. Usually an abbreviation of your organization name, e.g. 'eg' or 'cp', to help ensure generated IDs are globally unique | `string` | `null` | no |
| <a name="input_offer_receipt"></a> [offer\_receipt](#input\_offer\_receipt) | Opt-in x402 "Signed Offers & Receipts". Null (default) ⇒ the feature is<br/>entirely off: config.json gets no `offerReceipt` block, no new IAM is<br/>granted, and the 402 challenge and settlement PAYMENT-RESPONSE are<br/>byte-identical to today. Enabling it (`enabled = true`) makes the edge<br/>functions sign an offer per `accepts[]` entry into the 402 body<br/>`extensions` and a receipt into the PAYMENT-RESPONSE header on a settled<br/>200.<br/><br/>`signing_key_secret_arn` MUST reference a DEDICATED signing key, SEPARATE<br/>from `pay_to`. The secret holds a hex secp256k1 private key (0x-prefixed, or<br/>a JSON `{"privateKey"|"signingKey": "0x..."}`). Only the ARN is written to<br/>config.json; the value is read from Secrets Manager at runtime (same<br/>SigV4/aws4fetch mechanism as `facilitator_auth`) and never enters Terraform<br/>state. The secret MUST pre-exist; enabling grants the edge role one extra<br/>`secretsmanager:GetSecretValue` on this ARN (region-wildcarded for future<br/>replica reads), and nothing else.<br/><br/>`format = "eip712"` (the only value implemented here) uses secp256k1; the<br/>verifier recovers the signer ADDRESS from the signature. The MODULE SIGNS<br/>ONLY — it does NOT emit `/.well-known/did.json`. The consumer MUST host that<br/>DID document themselves, listing the signer address as a<br/>`verificationMethod` (type `EcdsaSecp256k1RecoveryMethod2020`,<br/>`blockchainAccountId = "eip155:<chainId>:<address>"`) for `signer_did`, so<br/>clients know which address to trust. `signer_did` and `signer_kid` are<br/>REQUIRED when `enabled = true` and have no default: a default would<br/>advertise an identity that is not yours. `signer_kid` must be a DID URL<br/>under `signer_did` (`<signer_did>#<fragment>`), must equal that<br/>verificationMethod id, and is metadata for EIP-712 (the verifier does not<br/>resolve it) but MUST match the published DID doc. | <pre>object({<br/>    enabled                = optional(bool, false)      # master opt-in switch<br/>    signing_key_secret_arn = string                     # dedicated signing key secret, NOT pay_to<br/>    format                 = optional(string, "eip712") # only "eip712" is implemented on this surface<br/>    signer_did             = optional(string)           # e.g. "did:web:api.example.com"<br/>    signer_kid             = optional(string)           # verificationMethod id in the DID doc<br/>    include_tx_hash        = optional(bool, false)      # include the on-chain txHash in the receipt<br/>    offer_validity_seconds = optional(number, 300)      # offer validUntil window<br/>    cache_ttl_seconds      = optional(number, 300)      # signing-key secret cache, mirrors facilitator_auth<br/>  })</pre> | `null` | no |
| <a name="input_public_host"></a> [public\_host](#input\_public\_host) | Public host name advertised in the challenge `resource.url` (e.g. `api.example.com`). Lambda@Edge only sees the `*.cloudfront.net` distribution domain, so set this when the distribution has a custom alias. Leave null to advertise the CloudFront domain. | `string` | `null` | no |
| <a name="input_regex_replace_chars"></a> [regex\_replace\_chars](#input\_regex\_replace\_chars) | Terraform regular expression (regex) string.<br/>Characters matching the regex will be removed from the ID elements.<br/>If not set, `"/[^a-zA-Z0-9-]/"` is used to remove all characters other than hyphens, letters and digits. | `string` | `null` | no |
| <a name="input_runtime"></a> [runtime](#input\_runtime) | Node.js runtime for both edge functions. The bundled handler targets Node.js 22. | `string` | `"nodejs22.x"` | no |
| <a name="input_secret_replica_reads"></a> [secret\_replica\_reads](#input\_secret\_replica\_reads) | Read the Secrets Manager secrets (`facilitator_auth`, `offer_receipt`) from a<br/>replica in the region the edge function is executing in, falling back to the<br/>region in the secret ARN. Lambda@Edge runs near the viewer, so without a<br/>replica a cold container far from the secret pays a cross-region round trip<br/>(~1.2 s measured eu-central-1 to us-east-1, versus ~0.5 s in-region).<br/><br/>Default false: reads go to the ARN's region only. Turn it on only after you<br/>have added Secrets Manager replicas for the edge regions you serve; with no<br/>replica the extra attempt only adds a fast failed call before the fallback.<br/>A failed replica read is logged and the replica is skipped for 15 minutes<br/>in that container, so a missing replica costs one failed call, not one per<br/>refresh.<br/>Replicas share the secret's name and ARN suffix, so the existing IAM grant<br/>(any region) already covers them. A secret encrypted with a customer<br/>managed KMS key needs `kms:Decrypt` on the replica's key too.<br/><br/>Rotation: replicas sync from the primary; a value read from a replica can<br/>briefly lag a rotation. Credentials still expire after `cache_ttl_seconds`. | `bool` | `false` | no |
| <a name="input_settle_on_status"></a> [settle\_on\_status](#input\_settle\_on\_status) | Origin statuses that settle a verified payment. Null (default) settles on<br/>any origin status below 400, which is the behavior of every earlier release.<br/>Settlement never happens on 4xx or 5xx; this setting can only narrow the set.<br/><br/>Each entry is a preset or a status:<br/>  - `"2xx"` (200-299) or `"3xx"` (300-399);<br/>  - a single status, e.g. `"302"`;<br/>  - an inclusive range, e.g. `"200-204"`.<br/>All values must be between 100 and 399.<br/><br/>Choose by what your origin returns on a paid route:<br/>  - `["2xx"]` when a redirect or `304` from the origin is not delivery, for<br/>    example an ALB auth or HTTP-to-HTTPS redirect, an S3 website folder<br/>    redirect, or a framework's trailing-slash or login redirect;<br/>  - `["2xx", "302"]` when the origin delivers by redirecting to the<br/>    content, for example a short-lived signed URL;<br/>  - leave null to keep settling on any status below 400.<br/><br/>2xx still includes `204` (no body) and `206` (partial content, so each range<br/>request is a separate payment); list exact statuses if that matters. The<br/>status is the only signal: a load balancer's `200` maintenance page settles. | `list(string)` | `null` | no |
| <a name="input_settlement_reconcile"></a> [settlement\_reconcile](#input\_settlement\_reconcile) | Opt-in recovery for an UNKNOWN settlement outcome. Null (default) keeps<br/>today's behavior: when the settle call hits its deadline, the buyer gets a<br/>`504` with `settlement: "unknown"`.<br/><br/>With `enabled = true`, origin-response asks the chain before answering. For<br/>an EIP-3009 payment (USDC) it reads `authorizationState(from, nonce)` on the<br/>asset contract over `rpc_url`:<br/>  - spent, with a matching `AuthorizationUsed` log: the transfer happened,<br/>    so the origin's response is released with a `PAYMENT-RESPONSE` naming<br/>    the transaction and an `x-x402-settlement: reconciled` header;<br/>  - unspent and `validBefore` long past: it can never settle, so the buyer<br/>    gets a `402` and may pay again;<br/>  - anything else (RPC failure, unspent but still valid): stays unknown (`504`).<br/><br/>Applies to a settle timeout, an error thrown while settling, and a<br/>`settlement_pending` result. Only EIP-3009 payments are reconciled; Permit2<br/>and ERC-7710 stay unknown. Read-only: no key, no transaction. A receipt from<br/>the offer-receipt extension is not issued on a reconciled response.<br/><br/>`rpc_url` must be https and is baked into config.json, so use an endpoint<br/>without a secret in the URL, or accept that it is readable in the bundle. The<br/>edge function's own `timeout` must leave room: it has to be at least<br/>`timeout_ms` + 4.5 seconds (1.5 s response margin + 3 s for the settle call). | <pre>object({<br/>    enabled    = optional(bool, false)  # master opt-in switch<br/>    rpc_url    = optional(string)       # HTTPS JSON-RPC endpoint of the settlement network<br/>    timeout_ms = optional(number, 2000) # total budget for the chain reads<br/>  })</pre> | `null` | no |
| <a name="input_stage"></a> [stage](#input\_stage) | ID element. Usually used to indicate role, e.g. 'prod', 'staging', 'source', 'build', 'test', 'deploy', 'release' | `string` | `null` | no |
| <a name="input_supported_json"></a> [supported\_json](#input\_supported\_json) | Operator-supplied facilitator `/supported` response, as a JSON string,<br/>written into config.json so the edge functions do not call `GET /supported`<br/>on cold start. Unlike `bake_supported` there is no plan-time HTTP request,<br/>so it works with an authenticated facilitator (`facilitator_auth`).<br/><br/>Pass the response body you fetched yourself, or trim it to the kinds this<br/>deployment uses, e.g.<br/>`jsonencode({ kinds = [{ x402Version = 2, scheme = "exact", network = "eip155:8453" }], extensions = [], signers = {} })`.<br/>It must contain a non-empty `kinds` array.<br/><br/>Staleness is the trade: the value is a deploy-time snapshot. If the<br/>facilitator later stops advertising the configured network/scheme, verify<br/>fails at request time until you update this value and apply — the 402<br/>challenge is unaffected. Mutually exclusive with `bake_supported`. | `string` | `null` | no |
| <a name="input_tags"></a> [tags](#input\_tags) | Additional tags (e.g. `{'BusinessUnit': 'XYZ'}`).<br/>Neither the tag keys nor the tag values will be modified by this module. | `map(string)` | `{}` | no |
| <a name="input_tenant"></a> [tenant](#input\_tenant) | ID element \_(Rarely used, not included by default)\_. A customer identifier, indicating who this instance of a resource is for | `string` | `null` | no |
| <a name="input_timeout"></a> [timeout](#input\_timeout) | Timeout (seconds) for both edge functions. Covers the facilitator call on verify and settle. Origin-facing Lambda@Edge events allow up to 30 seconds. | `number` | `5` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| <a name="output_cache_policy_id"></a> [cache\_policy\_id](#output\_cache\_policy\_id) | ID of the managed CachingDisabled cache policy. Paid behaviors must use it: a cache hit skips the origin-request function and would serve paid content unverified. |
| <a name="output_config_json"></a> [config\_json](#output\_config\_json) | The rendered config.json shipped in the edge zip, for inspection and debugging. |
| <a name="output_function_names"></a> [function\_names](#output\_function\_names) | Names of the edge functions, keyed by event type. Logs are written to /aws/lambda/us-east-1.<name> in the region nearest each viewer. |
| <a name="output_lambda_function_associations"></a> [lambda\_function\_associations](#output\_lambda\_function\_associations) | Lambda@Edge associations for each paid cache behavior: origin-request (verify) and origin-response (settle), as qualified (versioned) ARNs. Use with a dynamic lambda\_function\_association block. |
| <a name="output_origin_request_function_qualified_arn"></a> [origin\_request\_function\_qualified\_arn](#output\_origin\_request\_function\_qualified\_arn) | Qualified ARN of the origin-request (verify) function. |
| <a name="output_origin_request_policy_id"></a> [origin\_request\_policy\_id](#output\_origin\_request\_policy\_id) | ID of the origin request policy that forwards payment-signature (plus forwarded\_headers) to the edge function and origin. Paid behaviors must use it or an equivalent that forwards payment-signature. |
| <a name="output_origin_response_function_qualified_arn"></a> [origin\_response\_function\_qualified\_arn](#output\_origin\_response\_function\_qualified\_arn) | Qualified ARN of the origin-response (settle) function. |
| <a name="output_role_arn"></a> [role\_arn](#output\_role\_arn) | ARN of the edge functions' execution role. |
| <a name="output_route_patterns"></a> [route\_patterns](#output\_route\_patterns) | The configured x402 route patterns (keys of var.routes). Each must be covered by a paid cache behavior. |
<!-- END_TF_DOCS -->

## Security

- **Reporting a vulnerability:** privately, as described in [SECURITY.md](SECURITY.md).
  Do not open a public issue.
- **Threat model:** [THREAT_MODEL.md](THREAT_MODEL.md) covers trust boundaries,
  each threat with its status, what the module enforces and what your
  distribution must, and the accepted and open risks.
  [`threat_model.json`](threat_model.json) is the same model for
  [AWS Threat Composer](https://awslabs.github.io/threat-composer/).

## Releases

Versions, release notes and upgrade notes for breaking changes are on the
[GitHub Releases](https://github.com/ql4b/terraform-aws-x402-edge/releases) page.

## License

Apache 2.0 — see [LICENCE](LICENCE) for details.

<img src="https://ql4b.net/p.gif?s=readme&i=terraform-aws-x402-edge" width="1" height="1" alt="">
