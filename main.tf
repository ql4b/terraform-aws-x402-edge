# ---------------------------------------------------------------------------
# x402 payment gate for an existing CloudFront distribution.
#
# Two Lambda@Edge functions from one generic bundle (assets/edge/index.js):
#   - origin-request:  verify the payment, or return a 402 challenge
#   - origin-response: settle only if the origin returned < 400 (optionally
#     narrowed to the statuses in settle_on_status)
#
# The module does not own a distribution. It outputs the associations and
# policies a consumer attaches to its own cache behaviors, so the origin
# (S3, ALB, Function URL, ...) stays unaware of payments.
#
# Lambda@Edge has no environment variables, so the deployment-specific config
# is rendered from the inputs and added to the zip as config.json next to the
# bundle. A config change is a new zip hash -> new published version -> new
# qualified ARN for the consumer's behaviors.
# ---------------------------------------------------------------------------

data "aws_region" "current" {}

# Lambda@Edge functions must live in us-east-1. Pass a us-east-1 provider
# (`providers = { aws = aws.us_east_1 }`) when the caller's default is elsewhere.
resource "terraform_data" "region_guard" {
  lifecycle {
    precondition {
      condition     = data.aws_region.current.region == "us-east-1"
      error_message = "terraform-aws-x402-edge must be instantiated with a us-east-1 AWS provider (Lambda@Edge requirement). Pass providers = { aws = aws.us_east_1 }."
    }
  }
}

# ---------------------------------------------------------------------------
# Optional plan-time /supported fetch (bake_supported)
# ---------------------------------------------------------------------------

# Fetch the facilitator's supported kinds at plan time so the handler can skip
# the cold-start GET /supported. Only requested when bake_supported = true.
data "http" "supported" {
  count = var.bake_supported && var.supported_json == null ? 1 : 0

  url    = "${var.facilitator_url}/supported"
  method = "GET"
  request_headers = {
    Accept = "application/json"
  }

  lifecycle {
    precondition {
      condition     = var.facilitator_auth == null
      error_message = "bake_supported cannot be combined with facilitator_auth: the plan-time GET /supported is unauthenticated. Set bake_supported = false; the handler then fetches /supported (authenticated) on cold start."
    }

    postcondition {
      condition     = self.status_code == 200
      error_message = "bake_supported: GET ${var.facilitator_url}/supported returned ${self.status_code}, expected 200. The facilitator must be reachable and unauthenticated at plan time."
    }
  }
}

locals {
  # Parsed /supported response (operator-supplied supported_json, or the
  # plan-time bake_supported fetch), or null when neither is set. jsondecode fails the
  # plan loudly if the body is not JSON, which is the right outcome.
  baked_supported = (
    var.supported_json != null ? jsondecode(var.supported_json) :
    var.bake_supported ? jsondecode(data.http.supported[0].response_body) : null
  )
}

# ---------------------------------------------------------------------------
# Rendered handler config (config.json)
# ---------------------------------------------------------------------------

locals {
  # Translate the snake_case route inputs into the x402 RoutesConfig shape the
  # handler expects. Unset optional attributes are omitted, not sent as null.
  x402_routes = {
    for pattern, r in var.routes : pattern => merge(
      {
        accepts = [merge(
          {
            scheme  = "exact"
            network = var.network
            payTo   = var.pay_to
            price   = r.price
          },
          r.max_timeout_seconds == null ? {} : { maxTimeoutSeconds = r.max_timeout_seconds },
        )]
      },
      r.description == null ? {} : { description = r.description },
      r.mime_type == null ? {} : { mimeType = r.mime_type },
      r.service_name == null ? {} : { serviceName = r.service_name },
      r.tags == null ? {} : { tags = r.tags },
      r.icon_url == null ? {} : { iconUrl = r.icon_url },
      r.extensions_json == null ? {} : { extensions = jsondecode(r.extensions_json) },
    )
  }

  edge_config = merge(
    {
      facilitatorUrl = var.facilitator_url
      routes         = local.x402_routes
    },
    var.public_host == null ? {} : { publicHost = var.public_host },
    local.baked_supported == null ? {} : { supported = local.baked_supported },
    var.secret_replica_reads ? { secretReplicaReads = true } : {},
    local.settle_status_ranges == null ? {} : { settleStatuses = local.settle_status_ranges },
    !try(var.settlement_reconcile.enabled, false) ? {} : {
      settlementReconcile = {
        rpcUrl    = var.settlement_reconcile.rpc_url
        timeoutMs = var.settlement_reconcile.timeout_ms
      }
    },
    var.facilitator_auth == null ? {} : {
      facilitatorAuth = {
        type            = var.facilitator_auth.type
        secretArn       = var.facilitator_auth.secret_arn
        cacheTtlSeconds = var.facilitator_auth.cache_ttl_seconds
      }
    },
    # Offer-receipt is opt-in. Gate strictly on `enabled` so a non-null but
    # disabled object renders NO offerReceipt key (≡ off). signer_did and
    # signer_kid have no default: variables.tf requires them when enabled, so a
    # deployment can never advertise someone else's did:web identity.
    !try(var.offer_receipt.enabled, false) ? {} : {
      offerReceipt = {
        enabled              = true
        format               = var.offer_receipt.format
        signingKeySecretArn  = var.offer_receipt.signing_key_secret_arn
        signerDid            = var.offer_receipt.signer_did
        kid                  = var.offer_receipt.signer_kid
        includeTxHash        = var.offer_receipt.include_tx_hash
        offerValiditySeconds = var.offer_receipt.offer_validity_seconds
        cacheTtlSeconds      = var.offer_receipt.cache_ttl_seconds
      }
    },
  )

  edge_config_json = jsonencode(local.edge_config)
}

# settle_on_status → inclusive [low, high] ranges for the handler. Presets are
# resolved here so the handler only checks numbers. Null renders no key, so
# the default (settle on any status below 400) leaves config.json unchanged.
locals {
  settle_status_presets = {
    "2xx" = [200, 299]
    "3xx" = [300, 399]
  }

  settle_status_ranges = var.settle_on_status == null ? null : [
    for s in var.settle_on_status : (
      contains(keys(local.settle_status_presets), s) ? local.settle_status_presets[s] :
      length(split("-", s)) == 2 ? [tonumber(split("-", s)[0]), tonumber(split("-", s)[1])] :
      [tonumber(s), tonumber(s)]
    )
  ]
}

data "archive_file" "edge" {
  type        = "zip"
  output_path = "${path.module}/.terraform/tmp/${module.this.id}-x402-edge.zip"

  source {
    content  = file("${path.module}/assets/edge/index.js")
    filename = "index.js"
  }

  source {
    content  = local.edge_config_json
    filename = "config.json"
  }
}

# ---------------------------------------------------------------------------
# Execution role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "edge" {
  name = "${module.this.id}-x402-edge"

  # Lambda@Edge needs both principals: lambda for the us-east-1 function,
  # edgelambda for the replicas CloudFront runs in edge locations.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = ["lambda.amazonaws.com", "edgelambda.amazonaws.com"] }
    }]
  })

  tags = module.this.tags
}

# Replica logs land in the region nearest the viewer, so the managed basic
# execution policy (CreateLogGroup/Stream + PutLogEvents in any region) is the
# right scope here.
resource "aws_iam_role_policy_attachment" "edge_basic" {
  role       = aws_iam_role.edge.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# Facilitator credentials (facilitator_auth): read-only access to one secret.
# The region segment is a wildcard so the same grant covers replicas of this
# secret (same name and suffix) when reads move to the nearest region; v1
# reads only from the region in the ARN unless secret_replica_reads is on.
locals {
  facilitator_secret_arn_parts = var.facilitator_auth == null ? [] : split(":", var.facilitator_auth.secret_arn)
  facilitator_secret_resource = var.facilitator_auth == null ? null : join(":", concat(
    slice(local.facilitator_secret_arn_parts, 0, 3),
    ["*"],
    slice(local.facilitator_secret_arn_parts, 4, length(local.facilitator_secret_arn_parts)),
  ))
}

resource "aws_iam_role_policy" "facilitator_secret" {
  count = var.facilitator_auth == null ? 0 : 1

  name = "${module.this.id}-x402-facilitator-secret"
  role = aws_iam_role.edge.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "ReadFacilitatorSecret"
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = local.facilitator_secret_resource
    }]
  })
}

# Offer-receipt signing key (offer_receipt): a SECOND read-only grant on the
# dedicated signing-key secret, only when the feature is enabled. Region
# wildcarded exactly like the facilitator secret above; off ⇒ no new IAM.
locals {
  offer_receipt_secret_arn_parts = !try(var.offer_receipt.enabled, false) ? [] : split(":", var.offer_receipt.signing_key_secret_arn)
  offer_receipt_secret_resource = !try(var.offer_receipt.enabled, false) ? null : join(":", concat(
    slice(local.offer_receipt_secret_arn_parts, 0, 3),
    ["*"],
    slice(local.offer_receipt_secret_arn_parts, 4, length(local.offer_receipt_secret_arn_parts)),
  ))
}

resource "aws_iam_role_policy" "offer_receipt_secret" {
  count = !try(var.offer_receipt.enabled, false) ? 0 : 1

  name = "${module.this.id}-x402-offer-receipt-secret"
  role = aws_iam_role.edge.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "ReadOfferReceiptSigningSecret"
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = local.offer_receipt_secret_resource
    }]
  })
}

# ---------------------------------------------------------------------------
# Edge functions
# ---------------------------------------------------------------------------

locals {
  edge_functions = {
    origin-request  = "index.originRequestHandler"
    origin-response = "index.originResponseHandler"
  }
}

resource "aws_lambda_function" "edge" {
  for_each = local.edge_functions

  #checkov:skip=CKV_AWS_50:X-Ray tracing is not supported by Lambda@Edge.
  #checkov:skip=CKV_AWS_115:Concurrency for Lambda@Edge replicas is governed by regional quotas, not a per-function reservation.
  #checkov:skip=CKV_AWS_116:Dead letter queues are not supported by Lambda@Edge.
  #checkov:skip=CKV_AWS_117:VPC configuration is not supported by Lambda@Edge.
  #checkov:skip=CKV_AWS_173:Lambda@Edge has no environment variables to encrypt.
  #checkov:skip=CKV_AWS_272:Code signing is out of scope; the bundle ships in this module and is pinned by source_code_hash.

  function_name    = "${module.this.id}-x402-${each.key}"
  description      = "x402 ${each.key == "origin-request" ? "payment verification" : "payment settlement"} (${each.key}) - ${module.this.id}"
  role             = aws_iam_role.edge.arn
  runtime          = var.runtime
  handler          = each.value
  architectures    = ["x86_64"] # Lambda@Edge does not support arm64
  filename         = data.archive_file.edge.output_path
  source_code_hash = data.archive_file.edge.output_base64sha256
  publish          = true # CloudFront requires a numbered version
  timeout          = var.timeout
  memory_size      = var.memory_size

  tags = module.this.tags

  depends_on = [terraform_data.region_guard]

  lifecycle {
    # Reconcile reserves its time budget inside the function timeout; too small a
    # timeout would leave the settle call itself almost no time.
    precondition {
      condition     = !try(var.settlement_reconcile.enabled, false) || try(var.timeout * 1000 >= var.settlement_reconcile.timeout_ms + 4500, false)
      error_message = "settlement_reconcile needs timeout >= settlement_reconcile.timeout_ms + 4.5 seconds, so the settle call still has time. Raise var.timeout or lower settlement_reconcile.timeout_ms."
    }
  }
}

# ---------------------------------------------------------------------------
# Policies for the consumer's paid cache behaviors
# ---------------------------------------------------------------------------

# Caching must be disabled on paid behaviors: origin-request only runs on a
# cache miss, so a cached paid response would be served without verification.
data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

# The origin-request function only sees headers the origin request policy
# forwards, so payment-signature must be in it. Kept minimal (no Host header),
# which is safe for S3 + OAC origins.
resource "aws_cloudfront_origin_request_policy" "this" {
  name    = "${module.this.id}-x402"
  comment = "x402 paid routes: forwards payment-signature to the origin-request edge function"

  headers_config {
    header_behavior = "whitelist"
    headers {
      items = distinct(concat(["payment-signature"], [for h in var.forwarded_headers : lower(h)]))
    }
  }

  query_strings_config {
    query_string_behavior = var.forward_query_strings ? "all" : "none"
  }

  cookies_config {
    cookie_behavior = var.forward_cookies ? "all" : "none"
  }
}
