# ---------------------------------------------------------------------------
# Payment configuration
# ---------------------------------------------------------------------------

variable "facilitator_url" {
  type        = string
  description = "Base URL of the x402 facilitator that verifies and settles payments (e.g. https://facilitator.payai.network or https://x402.org/facilitator). The facilitator must advertise the `exact` scheme on `network`. Facilitators that require an API key need `facilitator_auth` (Coinbase CDP: https://api.cdp.coinbase.com/platform/v2/x402). It submits settlements on-chain and fronts the gas; whether that is free or billed depends on the facilitator."

  validation {
    condition     = can(regex("^https://[^/]+", var.facilitator_url))
    error_message = "facilitator_url must be an https:// URL."
  }
}

variable "network" {
  type        = string
  description = "EVM network for payments, as a CAIP-2 id (e.g. `eip155:8453` for Base mainnet, `eip155:84532` for Base Sepolia). The bundled handler registers only the EVM `exact` scheme, so non-EVM networks are rejected."

  validation {
    condition     = can(regex("^eip155:[0-9]+$", var.network))
    error_message = "network must be an EVM CAIP-2 id of the form 'eip155:<chainId>'. Only the EVM exact scheme is supported by the bundled handler."
  }
}

variable "pay_to" {
  type        = string
  description = "Receiving wallet address (the seller). Every paid route settles to this address."

  validation {
    condition     = can(regex("^0x[0-9a-fA-F]{40}$", var.pay_to))
    error_message = "pay_to must be a 0x-prefixed 20-byte EVM address."
  }
}

variable "public_host" {
  type        = string
  description = "Public host name advertised in the challenge `resource.url` (e.g. `api.example.com`). Lambda@Edge only sees the `*.cloudfront.net` distribution domain, so set this when the distribution has a custom alias. Leave null to advertise the CloudFront domain."
  default     = null

  validation {
    condition     = var.public_host == null || can(regex("^[A-Za-z0-9.-]+$", var.public_host))
    error_message = "public_host must be a bare host name (no scheme, path or port), e.g. 'api.example.com'."
  }
}

variable "routes" {
  type = map(object({
    price               = string                 # e.g. "$0.001" (USD, resolved to the network's USDC)
    description         = optional(string)       # shown in the challenge resource
    mime_type           = optional(string)       # media type of the paid response
    service_name        = optional(string)       # provider metadata for discovery listings
    tags                = optional(list(string)) # provider metadata for discovery listings
    icon_url            = optional(string)       # provider metadata for discovery listings
    max_timeout_seconds = optional(number)       # authorization validity window
    extensions_json     = optional(string)       # jsonencode()d x402 extensions, e.g. { bazaar = {...} }
  }))
  description = <<-EOT
    Payment-gated routes, keyed by x402 route pattern. Patterns are `/path`,
    `/path/*` (trailing wildcard; also matches `/path` itself), `/a/[id]` or
    `/a/:id`, with an optional verb prefix (`GET /path`). Requests that match no
    route pass through to the origin untouched.

    Each paid path must also be covered by a CloudFront cache behavior that uses
    this module's `lambda_function_associations`, `cache_policy_id` and
    `origin_request_policy_id` — the route decides which requests require
    payment; the behavior decides which requests run the edge functions.

    `extensions_json` is a JSON string (use `jsonencode`) because extension
    objects differ in shape between routes, which a Terraform map type cannot
    hold. It is emitted verbatim as the challenge `extensions`.
  EOT

  validation {
    condition     = length(var.routes) > 0
    error_message = "routes must contain at least one route."
  }

  validation {
    condition     = alltrue([for k in keys(var.routes) : can(regex("^([A-Za-z]+ )?/", k))])
    error_message = "Each routes key must be an x402 route pattern starting with '/', optionally prefixed by an HTTP verb (e.g. 'GET /api/premium')."
  }

  validation {
    condition     = alltrue([for r in values(var.routes) : r.extensions_json == null || can(jsondecode(r.extensions_json))])
    error_message = "routes[*].extensions_json must be valid JSON (build it with jsonencode)."
  }
}

variable "settle_on_status" {
  type        = list(string)
  description = <<-EOT
    Origin statuses that settle a verified payment. Null (default) settles on
    any origin status below 400, which is the behavior of every earlier release.
    Settlement never happens on 4xx or 5xx; this setting can only narrow the set.

    Each entry is a preset or a status:
      - `"2xx"` (200-299) or `"3xx"` (300-399);
      - a single status, e.g. `"302"`;
      - an inclusive range, e.g. `"200-204"`.
    All values must be between 100 and 399.

    Choose by what your origin returns on a paid route:
      - `["2xx"]` when a redirect or `304` from the origin is not delivery, for
        example an ALB auth or HTTP-to-HTTPS redirect, an S3 website folder
        redirect, or a framework's trailing-slash or login redirect;
      - `["2xx", "302"]` when the origin delivers by redirecting to the
        content, for example a short-lived signed URL;
      - leave null to keep settling on any status below 400.

    2xx still includes `204` (no body) and `206` (partial content, so each range
    request is a separate payment); list exact statuses if that matters. The
    status is the only signal: a load balancer's `200` maintenance page settles.
  EOT
  default     = null

  validation {
    condition     = var.settle_on_status == null || length(coalesce(var.settle_on_status, [])) > 0
    error_message = "settle_on_status must list at least one preset or status, or be null for the default (any status below 400)."
  }

  validation {
    condition = var.settle_on_status == null || alltrue([
      for s in coalesce(var.settle_on_status, []) : can(regex("^(2xx|3xx|[1-3][0-9][0-9]|[1-3][0-9][0-9]-[1-3][0-9][0-9])$", s))
    ])
    error_message = "settle_on_status entries must be \"2xx\", \"3xx\", a status such as \"302\", or a range such as \"200-204\", all between 100 and 399. Settlement never happens on 4xx or 5xx."
  }

  validation {
    condition = var.settle_on_status == null || alltrue([
      for s in coalesce(var.settle_on_status, []) :
      !can(regex("^[0-9]+-[0-9]+$", s)) || try(tonumber(split("-", s)[0]) <= tonumber(split("-", s)[1]), false)
    ])
    error_message = "settle_on_status ranges must be written low-high, e.g. \"200-204\"."
  }
}

variable "facilitator_auth" {
  type = object({
    type              = string                # "cdp" (Coinbase CDP API key)
    secret_arn        = string                # full Secrets Manager secret ARN
    cache_ttl_seconds = optional(number, 300) # how long a fetched value is reused
  })
  description = <<-EOT
    Authenticate to a facilitator that requires an API key. Null (default) calls
    the facilitator unauthenticated.

    `type = "cdp"`: Coinbase CDP. The secret must be a JSON SecretString
    `{"apiKeyId": "...", "apiKeySecret": "..."}` holding a CDP Secret API key
    (Ed25519 base64 or EC P-256 PEM). Each verify/settle/supported call carries
    a JWT signed with it, bound to that request and valid for 120 seconds.

    Only the ARN is written to config.json. The edge functions read the value
    with `secretsmanager:GetSecretValue` on first use and reuse it for
    `cache_ttl_seconds`, so a rotated key is picked up without a redeploy. If
    the secret cannot be read, origin-request answers 503 and never forwards to
    the origin. The grant covers this secret name in any region (for future
    replica reads); the value is read from the region in the ARN. A secret
    encrypted with a customer managed KMS key also needs `kms:Decrypt` on that
    key, which this module does not grant.

    Not compatible with `bake_supported` (the plan-time /supported fetch is
    unauthenticated).
  EOT
  default     = null

  validation {
    condition     = var.facilitator_auth == null || try(var.facilitator_auth.type == "cdp", false)
    error_message = "facilitator_auth.type must be \"cdp\"."
  }

  validation {
    condition     = var.facilitator_auth == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.facilitator_auth.secret_arn))
    error_message = "facilitator_auth.secret_arn must be a full Secrets Manager secret ARN, including the 6-character suffix (e.g. arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf)."
  }

  validation {
    condition     = var.facilitator_auth == null || try(var.facilitator_auth.cache_ttl_seconds >= 0 && var.facilitator_auth.cache_ttl_seconds <= 3600, false)
    error_message = "facilitator_auth.cache_ttl_seconds must be between 0 and 3600."
  }
}

variable "offer_receipt" {
  type = object({
    enabled                = optional(bool, false)      # master opt-in switch
    signing_key_secret_arn = string                     # dedicated signing key secret, NOT pay_to
    format                 = optional(string, "eip712") # only "eip712" is implemented on this surface
    signer_did             = optional(string)           # e.g. "did:web:api.example.com"
    signer_kid             = optional(string)           # verificationMethod id in the DID doc
    include_tx_hash        = optional(bool, false)      # include the on-chain txHash in the receipt
    offer_validity_seconds = optional(number, 300)      # offer validUntil window
    cache_ttl_seconds      = optional(number, 300)      # signing-key secret cache, mirrors facilitator_auth
  })
  description = <<-EOT
    Opt-in x402 "Signed Offers & Receipts". Null (default) ⇒ the feature is
    entirely off: config.json gets no `offerReceipt` block, no new IAM is
    granted, and the 402 challenge and settlement PAYMENT-RESPONSE are
    byte-identical to today. Enabling it (`enabled = true`) makes the edge
    functions sign an offer per `accepts[]` entry into the 402 body
    `extensions` and a receipt into the PAYMENT-RESPONSE header on a settled
    200.

    `signing_key_secret_arn` MUST reference a DEDICATED signing key, SEPARATE
    from `pay_to`. The secret holds a hex secp256k1 private key (0x-prefixed, or
    a JSON `{"privateKey"|"signingKey": "0x..."}`). Only the ARN is written to
    config.json; the value is read from Secrets Manager at runtime (same
    SigV4/aws4fetch mechanism as `facilitator_auth`) and never enters Terraform
    state. The secret MUST pre-exist; enabling grants the edge role one extra
    `secretsmanager:GetSecretValue` on this ARN (region-wildcarded for future
    replica reads), and nothing else.

    `format = "eip712"` (the only value implemented here) uses secp256k1; the
    verifier recovers the signer ADDRESS from the signature. The MODULE SIGNS
    ONLY — it does NOT emit `/.well-known/did.json`. The consumer MUST host that
    DID document themselves, listing the signer address as a
    `verificationMethod` (type `EcdsaSecp256k1RecoveryMethod2020`,
    `blockchainAccountId = "eip155:<chainId>:<address>"`) for `signer_did`, so
    clients know which address to trust. `signer_did` and `signer_kid` are
    REQUIRED when `enabled = true` and have no default: a default would
    advertise an identity that is not yours. `signer_kid` must be a DID URL
    under `signer_did` (`<signer_did>#<fragment>`), must equal that
    verificationMethod id, and is metadata for EIP-712 (the verifier does not
    resolve it) but MUST match the published DID doc.
  EOT
  default     = null

  validation {
    condition = (
      var.offer_receipt == null || !try(var.offer_receipt.enabled, false) ||
      (try(length(trimspace(var.offer_receipt.signer_did)) > 0, false) && try(length(trimspace(var.offer_receipt.signer_kid)) > 0, false))
    )
    error_message = "offer_receipt.signer_did and offer_receipt.signer_kid are required when offer_receipt.enabled = true. There is no default: set them to the did:web you host at /.well-known/did.json and its verificationMethod id (e.g. did:web:api.example.com and did:web:api.example.com#key-1)."
  }

  # Only checks the shape once both are set; the block above reports absence.
  validation {
    condition = (
      var.offer_receipt == null || !try(var.offer_receipt.enabled, false) ||
      try(var.offer_receipt.signer_did == null || var.offer_receipt.signer_kid == null, true) ||
      try(
        can(regex("^did:[a-z0-9]+:.+", var.offer_receipt.signer_did)) &&
        substr(var.offer_receipt.signer_kid, 0, length(var.offer_receipt.signer_did) + 1) == "${var.offer_receipt.signer_did}#",
        false
      )
    )
    error_message = "offer_receipt.signer_did must be a DID (did:<method>:<id>, e.g. did:web:api.example.com) and offer_receipt.signer_kid must be a DID URL under it (<signer_did>#<fragment>, e.g. did:web:api.example.com#key-1)."
  }

  validation {
    condition     = var.offer_receipt == null || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+-[A-Za-z0-9]{6}$", var.offer_receipt.signing_key_secret_arn))
    error_message = "offer_receipt.signing_key_secret_arn must be a full Secrets Manager secret ARN, including the 6-character suffix (e.g. arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/offer-receipt-signing-key-AbCdEf)."
  }

  validation {
    condition     = var.offer_receipt == null || try(var.offer_receipt.format == "eip712", false)
    error_message = "offer_receipt.format must be \"eip712\" (the only format implemented by the bundled handler)."
  }

  validation {
    condition     = var.offer_receipt == null || try(var.offer_receipt.cache_ttl_seconds >= 0 && var.offer_receipt.cache_ttl_seconds <= 3600, false)
    error_message = "offer_receipt.cache_ttl_seconds must be between 0 and 3600."
  }

  validation {
    condition     = var.offer_receipt == null || try(var.offer_receipt.offer_validity_seconds > 0, false)
    error_message = "offer_receipt.offer_validity_seconds must be a positive number of seconds."
  }
}

# ---------------------------------------------------------------------------
# Cold-start optimization
# ---------------------------------------------------------------------------

variable "bake_supported" {
  type        = bool
  description = <<-EOT
    Fetch the facilitator's `/supported` response at plan time and bake it into
    config.json, so the edge functions do not call `GET /supported` on cold
    start. That call is the single blocking network round trip that dominates
    Lambda@Edge cold-start latency; verify and settle still reach the
    facilitator at request time.

    Default false keeps the live fetch (current behaviour). When true, the
    plan performs an HTTP GET to the facilitator's `/supported` endpoint, so it
    must be reachable and unauthenticated at plan time (the same constraint the
    handler already has). If the facilitator later stops advertising the
    configured network/scheme, verify fails at request time until the next
    apply re-bakes the value — the 402 challenge is unaffected.
  EOT
  default     = false
}

variable "supported_json" {
  type        = string
  description = <<-EOT
    Operator-supplied facilitator `/supported` response, as a JSON string,
    written into config.json so the edge functions do not call `GET /supported`
    on cold start. Unlike `bake_supported` there is no plan-time HTTP request,
    so it works with an authenticated facilitator (`facilitator_auth`).

    Pass the response body you fetched yourself, or trim it to the kinds this
    deployment uses, e.g.
    `jsonencode({ kinds = [{ x402Version = 2, scheme = "exact", network = "eip155:8453" }], extensions = [], signers = {} })`.
    It must contain a non-empty `kinds` array.

    Staleness is the trade: the value is a deploy-time snapshot. If the
    facilitator later stops advertising the configured network/scheme, verify
    fails at request time until you update this value and apply — the 402
    challenge is unaffected. Mutually exclusive with `bake_supported`.
  EOT
  default     = null

  validation {
    condition     = var.supported_json == null || try(length(jsondecode(var.supported_json).kinds) > 0, false)
    error_message = "supported_json must be a JSON object with a non-empty \"kinds\" array."
  }

  validation {
    condition     = var.supported_json == null || !var.bake_supported
    error_message = "supported_json and bake_supported are mutually exclusive: set one source for /supported."
  }
}

variable "secret_replica_reads" {
  type        = bool
  description = <<-EOT
    Read the Secrets Manager secrets (`facilitator_auth`, `offer_receipt`) from a
    replica in the region the edge function is executing in, falling back to the
    region in the secret ARN. Lambda@Edge runs near the viewer, so without a
    replica a cold container far from the secret pays a cross-region round trip
    (~1.2 s measured eu-central-1 to us-east-1, versus ~0.5 s in-region).

    Default false: reads go to the ARN's region only. Turn it on only after you
    have added Secrets Manager replicas for the edge regions you serve; with no
    replica the extra attempt only adds a fast failed call before the fallback.
    A failed replica read is logged and the replica is skipped for 15 minutes
    in that container, so a missing replica costs one failed call, not one per
    refresh.
    Replicas share the secret's name and ARN suffix, so the existing IAM grant
    (any region) already covers them. A secret encrypted with a customer
    managed KMS key needs `kms:Decrypt` on the replica's key too.

    Rotation: replicas sync from the primary; a value read from a replica can
    briefly lag a rotation. Credentials still expire after `cache_ttl_seconds`.
  EOT
  default     = false
}

variable "forwarded_headers" {
  type        = list(string)
  description = "Additional viewer headers the created origin request policy forwards to the origin, on top of `payment-signature` (which the edge function needs and is always included). Leave empty for S3 origins."
  default     = []

  validation {
    condition     = length(var.forwarded_headers) <= 9
    error_message = "CloudFront origin request policies allow 10 headers; payment-signature uses one, so at most 9 forwarded_headers."
  }
}

variable "forward_query_strings" {
  type        = bool
  description = "Whether the created origin request policy forwards all query strings to the origin."
  default     = true
}

variable "forward_cookies" {
  type        = bool
  description = "Whether the created origin request policy forwards all cookies to the origin."
  default     = false
}

# ---------------------------------------------------------------------------
# Edge functions
# ---------------------------------------------------------------------------

variable "runtime" {
  type        = string
  description = "Node.js runtime for both edge functions. The bundled handler targets Node.js 22."
  default     = "nodejs22.x"

  validation {
    condition     = can(regex("^nodejs(2[2-9]|[3-9][0-9])\\.x$", var.runtime))
    error_message = "runtime must be nodejs22.x or newer; the bundle is built for Node.js 22."
  }
}

variable "memory_size" {
  type        = number
  description = "Memory (MB) for both edge functions."
  default     = 256
}

variable "timeout" {
  type        = number
  description = "Timeout (seconds) for both edge functions. Covers the facilitator call on verify and settle. Origin-facing Lambda@Edge events allow up to 30 seconds."
  default     = 5

  validation {
    condition     = var.timeout >= 1 && var.timeout <= 30
    error_message = "timeout must be between 1 and 30 seconds for origin-request/origin-response Lambda@Edge functions."
  }
}

variable "settlement_reconcile" {
  type = object({
    enabled    = optional(bool, false)  # master opt-in switch
    rpc_url    = optional(string)       # HTTPS JSON-RPC endpoint of the settlement network
    timeout_ms = optional(number, 2000) # total budget for the chain reads
  })
  description = <<-EOT
    Opt-in recovery for an UNKNOWN settlement outcome. Null (default) keeps
    today's behavior: when the settle call hits its deadline, the buyer gets a
    `504` with `settlement: "unknown"`.

    With `enabled = true`, origin-response asks the chain before answering. For
    an EIP-3009 payment (USDC) it reads `authorizationState(from, nonce)` on the
    asset contract over `rpc_url`:
      - spent, with a matching `AuthorizationUsed` log: the transfer happened,
        so the origin's response is released with a `PAYMENT-RESPONSE` naming
        the transaction and an `x-x402-settlement: reconciled` header;
      - unspent and `validBefore` long past: it can never settle, so the buyer
        gets a `402` and may pay again;
      - anything else (RPC failure, unspent but still valid): stays unknown (`504`).

    Applies to a settle timeout, an error thrown while settling, and a
    `settlement_pending` result. Only EIP-3009 payments are reconciled; Permit2
    and ERC-7710 stay unknown. Read-only: no key, no transaction. A receipt from
    the offer-receipt extension is not issued on a reconciled response.

    `rpc_url` must be https and is baked into config.json, so use an endpoint
    without a secret in the URL, or accept that it is readable in the bundle. The
    edge function's own `timeout` must leave room: it has to be at least
    `timeout_ms` + 4.5 seconds (1.5 s response margin + 3 s for the settle call).
  EOT
  default     = null

  validation {
    condition     = var.settlement_reconcile == null || !try(var.settlement_reconcile.enabled, false) || try(startswith(var.settlement_reconcile.rpc_url, "https://") && length(var.settlement_reconcile.rpc_url) > 8, false)
    error_message = "settlement_reconcile.rpc_url is required and must be an https URL when settlement_reconcile.enabled = true."
  }

  validation {
    condition     = var.settlement_reconcile == null || try(var.settlement_reconcile.timeout_ms >= 500 && var.settlement_reconcile.timeout_ms <= 5000, false)
    error_message = "settlement_reconcile.timeout_ms must be between 500 and 5000."
  }
}
