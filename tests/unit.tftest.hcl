# Unit tests for terraform-aws-x402-edge.
# These run with `command = plan` — no real resources are created.

mock_provider "aws" {
  mock_data "aws_region" {
    defaults = {
      region = "us-east-1"
    }
  }
}

mock_provider "archive" {}

mock_provider "http" {}

variables {
  namespace       = "test"
  name            = "shop"
  facilitator_url = "https://facilitator.example"
  network         = "eip155:8453"
  pay_to          = "0x61A87C2387c249840610bccB40253DbD411AD572"
  routes = {
    "/api/premium/*" = {
      price       = "$0.01"
      description = "Premium data"
      mime_type   = "application/json"
    }
  }
}

# --- Edge functions ---

run "defaults_create_two_published_edge_functions" {
  command = plan

  assert {
    condition     = length(aws_lambda_function.edge) == 2
    error_message = "Expected one origin-request and one origin-response function."
  }

  assert {
    condition     = alltrue([for f in aws_lambda_function.edge : f.publish && f.runtime == "nodejs22.x" && f.architectures == tolist(["x86_64"])])
    error_message = "Edge functions must be published, nodejs22.x and x86_64."
  }

  assert {
    condition     = aws_lambda_function.edge["origin-request"].handler == "index.originRequestHandler" && aws_lambda_function.edge["origin-response"].handler == "index.originResponseHandler"
    error_message = "Each function must point at its handler export."
  }

  assert {
    condition     = aws_lambda_function.edge["origin-request"].function_name == "test-shop-x402-origin-request"
    error_message = "Function names must derive from module.this.id."
  }
}

run "role_trusts_lambda_and_edgelambda" {
  command = plan

  assert {
    condition     = toset(jsondecode(aws_iam_role.edge.assume_role_policy).Statement[0].Principal.Service) == toset(["lambda.amazonaws.com", "edgelambda.amazonaws.com"])
    error_message = "The role must trust both lambda and edgelambda."
  }
}

# --- Rendered config.json ---

run "config_renders_routes_in_x402_shape" {
  command = plan

  assert {
    condition     = jsondecode(output.config_json).facilitatorUrl == "https://facilitator.example"
    error_message = "facilitatorUrl missing from config."
  }

  assert {
    condition = jsondecode(output.config_json).routes["/api/premium/*"].accepts[0] == {
      scheme  = "exact"
      network = "eip155:8453"
      payTo   = "0x61A87C2387c249840610bccB40253DbD411AD572"
      price   = "$0.01"
    }
    error_message = "accepts must be rendered as a single exact/network/payTo/price entry."
  }

  assert {
    condition     = jsondecode(output.config_json).routes["/api/premium/*"].mimeType == "application/json"
    error_message = "mime_type must be rendered as mimeType."
  }
}

run "unset_optionals_are_omitted" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "publicHost")
    error_message = "publicHost must be omitted when public_host is null."
  }

  assert {
    condition     = !contains(keys(jsondecode(output.config_json).routes["/api/premium/*"]), "extensions")
    error_message = "extensions must be omitted when extensions_json is null."
  }

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "supported")
    error_message = "supported must be omitted when bake_supported is false (default)."
  }
}

run "bake_supported_fetches_and_embeds_supported" {
  command = plan

  variables {
    bake_supported = true
  }

  # Stand in for the facilitator's /supported response so the plan does not
  # reach the network. The handler reads config.supported verbatim.
  override_data {
    target = data.http.supported[0]
    values = {
      status_code   = 200
      response_body = "{\"kinds\":[{\"x402Version\":2,\"scheme\":\"exact\",\"network\":\"eip155:8453\"}],\"extensions\":[\"bazaar\"],\"signers\":{\"eip155:*\":[\"0xabc\"]}}"
    }
  }

  assert {
    condition     = jsondecode(output.config_json).supported.kinds[0].network == "eip155:8453"
    error_message = "bake_supported must embed the fetched /supported kinds into config.json."
  }

  assert {
    condition     = contains(jsondecode(output.config_json).supported.extensions, "bazaar")
    error_message = "bake_supported must embed the facilitator extensions."
  }
}

run "public_host_and_extensions_rendered_when_set" {
  command = plan

  variables {
    public_host = "api.example.com"
    routes = {
      "GET /v1/data" = {
        price           = "$0.001"
        extensions_json = jsonencode({ bazaar = { info = { name = "data" } } })
      }
    }
  }

  assert {
    condition     = jsondecode(output.config_json).publicHost == "api.example.com"
    error_message = "publicHost must be rendered when set."
  }

  assert {
    condition     = jsondecode(output.config_json).routes["GET /v1/data"].extensions.bazaar.info.name == "data"
    error_message = "extensions_json must be decoded into the route's extensions."
  }
}

# --- Facilitator auth (facilitator_auth) ---

run "no_facilitator_auth_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "facilitatorAuth")
    error_message = "facilitatorAuth must be omitted when facilitator_auth is null."
  }

  assert {
    condition     = length(aws_iam_role_policy.facilitator_secret) == 0
    error_message = "No secret grant without facilitator_auth."
  }
}

run "cdp_facilitator_auth_renders_arn_and_grants_read" {
  command = plan

  variables {
    facilitator_url = "https://api.cdp.coinbase.com/platform/v2/x402"
    facilitator_auth = {
      type       = "cdp"
      secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf"
    }
  }

  assert {
    condition = jsondecode(output.config_json).facilitatorAuth == {
      type            = "cdp"
      secretArn       = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf"
      cacheTtlSeconds = 300
    }
    error_message = "facilitatorAuth must carry type, the secret ARN and the default 300 s TTL."
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.facilitator_secret[0].policy).Statement[0].Action == "secretsmanager:GetSecretValue"
    error_message = "The grant must be GetSecretValue only."
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.facilitator_secret[0].policy).Statement[0].Resource == "arn:aws:secretsmanager:*:123456789012:secret:x402/cdp-AbCdEf"
    error_message = "The grant must cover exactly this secret, in any region (replicas)."
  }
}

run "facilitator_auth_unknown_type_fails" {
  command = plan

  variables {
    facilitator_auth = {
      type       = "bearer"
      secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf"
    }
  }

  expect_failures = [var.facilitator_auth]
}

run "facilitator_auth_partial_arn_fails" {
  command = plan

  variables {
    facilitator_auth = {
      type       = "cdp"
      secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp"
    }
  }

  expect_failures = [var.facilitator_auth]
}

run "facilitator_auth_with_bake_supported_fails" {
  command = plan

  variables {
    bake_supported = true
    facilitator_auth = {
      type       = "cdp"
      secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf"
    }
  }

  override_data {
    target = data.http.supported[0]
    values = {
      status_code   = 200
      response_body = "{\"kinds\":[{\"x402Version\":2,\"scheme\":\"exact\",\"network\":\"eip155:8453\"}]}"
    }
  }

  expect_failures = [data.http.supported]
}

# --- Offer-receipt (offer_receipt) ---

run "no_offer_receipt_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "offerReceipt")
    error_message = "offerReceipt must be omitted when offer_receipt is null (default)."
  }

  assert {
    condition     = length(aws_iam_role_policy.offer_receipt_secret) == 0
    error_message = "No signing-key grant without offer_receipt."
  }
}

run "offer_receipt_disabled_renders_nothing" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = false
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
    }
  }

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "offerReceipt")
    error_message = "offer_receipt.enabled = false must render NO offerReceipt block (≡ off)."
  }

  assert {
    condition     = length(aws_iam_role_policy.offer_receipt_secret) == 0
    error_message = "offer_receipt.enabled = false must grant no IAM (≡ off)."
  }
}

run "offer_receipt_enabled_renders_block_and_grants_read" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "did:web:api.example.com"
      signer_kid             = "did:web:api.example.com#key-1"
    }
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.enabled == true
    error_message = "offerReceipt.enabled must be true when enabled."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.format == "eip712"
    error_message = "offerReceipt.format must default to eip712."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.signingKeySecretArn == "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
    error_message = "offerReceipt.signingKeySecretArn must carry the input ARN."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.kid == "did:web:api.example.com#key-1"
    error_message = "offerReceipt.kid must carry the input signer_kid, never a default."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.signerDid == "did:web:api.example.com"
    error_message = "offerReceipt.signerDid must carry the input signer_did, never a default."
  }

  assert {
    condition     = !strcontains(output.config_json, "cloudless.sh")
    error_message = "No Cloudless identity may appear in a rendered config unless the caller set it."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.offerValiditySeconds == 300 && jsondecode(output.config_json).offerReceipt.cacheTtlSeconds == 300
    error_message = "offerReceipt must carry the default 300 s validity and cache TTL."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.includeTxHash == false
    error_message = "offerReceipt.includeTxHash must default to false."
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.offer_receipt_secret[0].policy).Statement[0].Action == "secretsmanager:GetSecretValue"
    error_message = "The signing-key grant must be GetSecretValue only."
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.offer_receipt_secret[0].policy).Statement[0].Resource == "arn:aws:secretsmanager:*:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
    error_message = "The signing-key grant must cover exactly this secret, in any region (replicas)."
  }
}

run "offer_receipt_custom_fields_rendered" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "did:web:api.example.com"
      signer_kid             = "did:web:api.example.com#key-1"
      include_tx_hash        = true
      offer_validity_seconds = 600
      cache_ttl_seconds      = 60
    }
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.signerDid == "did:web:api.example.com" && jsondecode(output.config_json).offerReceipt.kid == "did:web:api.example.com#key-1"
    error_message = "signer_did / signer_kid overrides must be rendered."
  }

  assert {
    condition     = jsondecode(output.config_json).offerReceipt.includeTxHash == true && jsondecode(output.config_json).offerReceipt.offerValiditySeconds == 600 && jsondecode(output.config_json).offerReceipt.cacheTtlSeconds == 60
    error_message = "include_tx_hash / offer_validity_seconds / cache_ttl_seconds overrides must be rendered."
  }
}

run "offer_receipt_partial_arn_fails" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key"
      signer_did             = "did:web:api.example.com"
      signer_kid             = "did:web:api.example.com#key-1"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_bad_format_fails" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "did:web:api.example.com"
      signer_kid             = "did:web:api.example.com#key-1"
      format                 = "jws"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_requires_signer_did_and_kid" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_requires_signer_kid" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "did:web:api.example.com"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_requires_signer_did" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_kid             = "did:web:api.example.com#key-1"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_rejects_blank_signer" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "  "
      signer_kid             = "  "
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_rejects_non_did_signer" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "api.example.com"
      signer_kid             = "api.example.com#key-1"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_rejects_kid_outside_signer_did" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = true
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
      signer_did             = "did:web:api.example.com"
      signer_kid             = "did:web:other.example.com#key-1"
    }
  }

  expect_failures = [var.offer_receipt]
}

run "offer_receipt_disabled_needs_no_signer" {
  command = plan

  variables {
    offer_receipt = {
      enabled                = false
      signing_key_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:cloudless-x402/offer-receipt-signing-key-AbCdEf"
    }
  }

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "offerReceipt")
    error_message = "A disabled offer_receipt needs no signer fields and renders nothing."
  }
}

# --- Policies and associations ---

run "origin_request_policy_forwards_payment_signature" {
  command = plan

  variables {
    forwarded_headers = ["Authorization"]
  }

  assert {
    condition     = toset(aws_cloudfront_origin_request_policy.this.headers_config[0].headers[0].items) == toset(["payment-signature", "authorization"])
    error_message = "The policy must forward payment-signature plus forwarded_headers (lowercased)."
  }

  assert {
    condition     = aws_cloudfront_origin_request_policy.this.cookies_config[0].cookie_behavior == "none" && aws_cloudfront_origin_request_policy.this.query_strings_config[0].query_string_behavior == "all"
    error_message = "Defaults: cookies none, query strings all."
  }
}

run "associations_cover_both_origin_events" {
  command = plan

  assert {
    condition     = [for a in output.lambda_function_associations : a.event_type] == ["origin-request", "origin-response"]
    error_message = "Associations must cover origin-request then origin-response."
  }

  assert {
    condition     = data.aws_cloudfront_cache_policy.disabled.name == "Managed-CachingDisabled"
    error_message = "Paid behaviors must use the managed CachingDisabled cache policy."
  }
}

# --- Guards and validation ---

run "non_us_east_1_provider_fails" {
  command = plan

  override_data {
    target = data.aws_region.current
    values = {
      region = "eu-west-1"
    }
  }

  expect_failures = [terraform_data.region_guard]
}

run "non_evm_network_fails" {
  command = plan

  variables {
    network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
  }

  expect_failures = [var.network]
}

run "route_key_without_leading_slash_fails" {
  command = plan

  variables {
    routes = {
      "api/premium" = { price = "$0.01" }
    }
  }

  expect_failures = [var.routes]
}

run "invalid_extensions_json_fails" {
  command = plan

  variables {
    routes = {
      "/api" = { price = "$0.01", extensions_json = "{not json" }
    }
  }

  expect_failures = [var.routes]
}

run "empty_routes_fails" {
  command = plan

  variables {
    routes = {}
  }

  expect_failures = [var.routes]
}

# --- Operator-supplied /supported (supported_json) ---

run "supported_json_embeds_without_plan_time_fetch" {
  command = plan

  variables {
    supported_json = jsonencode({
      kinds = [{ x402Version = 2, scheme = "exact", network = "eip155:8453" }]
    })
  }

  assert {
    condition     = jsondecode(local.edge_config_json).supported.kinds[0].network == "eip155:8453"
    error_message = "supported_json must be embedded into config.json."
  }

  assert {
    condition     = length(data.http.supported) == 0
    error_message = "supported_json must not trigger the plan-time /supported fetch."
  }
}

run "supported_json_works_with_facilitator_auth" {
  command = plan

  variables {
    facilitator_auth = {
      type       = "cdp"
      secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf"
    }
    supported_json = jsonencode({
      kinds = [{ x402Version = 2, scheme = "exact", network = "eip155:8453" }]
    })
  }

  assert {
    condition     = jsondecode(local.edge_config_json).supported.kinds[0].scheme == "exact"
    error_message = "supported_json must be accepted together with facilitator_auth."
  }
}

run "supported_json_without_kinds_fails" {
  command = plan

  variables {
    supported_json = jsonencode({ kinds = [] })
  }

  expect_failures = [var.supported_json]
}

run "supported_json_and_bake_supported_fail" {
  command = plan

  variables {
    bake_supported = true
    supported_json = jsonencode({
      kinds = [{ x402Version = 2, scheme = "exact", network = "eip155:8453" }]
    })
  }

  expect_failures = [var.supported_json]
}

# --- Execution-region secret reads (secret_replica_reads) ---

run "secret_replica_reads_off_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode(local.edge_config_json)), "secretReplicaReads")
    error_message = "secretReplicaReads must be omitted by default."
  }
}

run "secret_replica_reads_rendered_when_on" {
  command = plan

  variables {
    secret_replica_reads = true
  }

  assert {
    condition     = jsondecode(local.edge_config_json).secretReplicaReads == true
    error_message = "secret_replica_reads = true must render secretReplicaReads in config.json."
  }
}

# --- settle_on_status ---

run "settle_on_status_default_renders_nothing" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "settleStatuses")
    error_message = "settle_on_status = null (default) must render no settleStatuses key, keeping the below-400 behavior."
  }
}

run "settle_on_status_2xx_preset" {
  command = plan

  variables {
    settle_on_status = ["2xx"]
  }

  assert {
    condition     = jsonencode(jsondecode(output.config_json).settleStatuses) == jsonencode([[200, 299]])
    error_message = "The 2xx preset must render [[200, 299]]."
  }
}

run "settle_on_status_preset_status_and_range" {
  command = plan

  variables {
    settle_on_status = ["2xx", "302", "300-301"]
  }

  assert {
    condition     = jsonencode(jsondecode(output.config_json).settleStatuses) == jsonencode([[200, 299], [302, 302], [300, 301]])
    error_message = "Presets, single statuses and ranges must render as [low, high] pairs in input order."
  }
}

run "settle_on_status_3xx_preset" {
  command = plan

  variables {
    settle_on_status = ["3xx"]
  }

  assert {
    condition     = jsonencode(jsondecode(output.config_json).settleStatuses) == jsonencode([[300, 399]])
    error_message = "The 3xx preset must render [[300, 399]]."
  }
}

run "settle_on_status_rejects_4xx" {
  command = plan

  variables {
    settle_on_status = ["404"]
  }

  expect_failures = [var.settle_on_status]
}

run "settle_on_status_rejects_range_into_4xx" {
  command = plan

  variables {
    settle_on_status = ["200-404"]
  }

  expect_failures = [var.settle_on_status]
}

run "settle_on_status_rejects_unknown_preset" {
  command = plan

  variables {
    settle_on_status = ["4xx"]
  }

  expect_failures = [var.settle_on_status]
}

run "settle_on_status_rejects_reversed_range" {
  command = plan

  variables {
    settle_on_status = ["299-200"]
  }

  expect_failures = [var.settle_on_status]
}

run "settle_on_status_rejects_empty_list" {
  command = plan

  variables {
    settle_on_status = []
  }

  expect_failures = [var.settle_on_status]
}

# --- settlement_reconcile (opt-in chain check for an unknown settle outcome) ---

run "settlement_reconcile_default_renders_nothing" {
  command = plan

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "settlementReconcile")
    error_message = "settlement_reconcile = null (default) must render no settlementReconcile key."
  }
}

run "settlement_reconcile_disabled_renders_nothing" {
  command = plan

  variables {
    settlement_reconcile = {
      enabled = false
      rpc_url = "https://mainnet.base.org"
    }
  }

  assert {
    condition     = !contains(keys(jsondecode(output.config_json)), "settlementReconcile")
    error_message = "A disabled settlement_reconcile must render no settlementReconcile key."
  }
}

run "settlement_reconcile_enabled_renders_config" {
  command = plan

  variables {
    timeout = 10
    settlement_reconcile = {
      enabled    = true
      rpc_url    = "https://mainnet.base.org"
      timeout_ms = 2500
    }
  }

  assert {
    condition     = jsondecode(output.config_json).settlementReconcile.rpcUrl == "https://mainnet.base.org"
    error_message = "settlementReconcile.rpcUrl must carry rpc_url."
  }

  assert {
    condition     = jsondecode(output.config_json).settlementReconcile.timeoutMs == 2500
    error_message = "settlementReconcile.timeoutMs must carry timeout_ms."
  }
}

run "settlement_reconcile_timeout_ms_defaults_to_2000" {
  command = plan

  variables {
    timeout = 10
    settlement_reconcile = {
      enabled = true
      rpc_url = "https://mainnet.base.org"
    }
  }

  assert {
    condition     = jsondecode(output.config_json).settlementReconcile.timeoutMs == 2000
    error_message = "timeout_ms must default to 2000."
  }
}

run "settlement_reconcile_requires_rpc_url_when_enabled" {
  command = plan

  variables {
    timeout = 10
    settlement_reconcile = {
      enabled = true
    }
  }

  expect_failures = [var.settlement_reconcile]
}

run "settlement_reconcile_rejects_http_rpc_url" {
  command = plan

  variables {
    timeout = 10
    settlement_reconcile = {
      enabled = true
      rpc_url = "http://mainnet.base.org"
    }
  }

  expect_failures = [var.settlement_reconcile]
}

run "settlement_reconcile_rejects_out_of_range_timeout_ms" {
  command = plan

  variables {
    timeout = 10
    settlement_reconcile = {
      enabled    = true
      rpc_url    = "https://mainnet.base.org"
      timeout_ms = 9000
    }
  }

  expect_failures = [var.settlement_reconcile]
}

run "settlement_reconcile_needs_room_in_the_function_timeout" {
  command = plan

  variables {
    timeout = 5 # default; 2000 ms reconcile + 4.5 s of margin does not fit
    settlement_reconcile = {
      enabled = true
      rpc_url = "https://mainnet.base.org"
    }
  }

  expect_failures = [aws_lambda_function.edge]
}
