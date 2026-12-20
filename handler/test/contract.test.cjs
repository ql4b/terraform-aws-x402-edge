// Status contract scenarios (docs/status-contract.md), one test per row.
// Run with `npm test`. The middleware runs on the real @x402/core and
// ExactEvmScheme; only the facilitator is a stub, so the core's own behavior
// (challenge, payload matching, the settlement_pending retry, failure
// responses, hooks) is part of what is tested.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createX402Middleware,
  PENDING_SETTLEMENT_HEADER,
  CredentialsUnavailableError,
  UNDECODABLE_PAYMENT_ERROR,
  SettleError,
  VerifyError,
  FacilitatorResponseError,
  FacilitatorTimeoutError,
  encodePaymentSignatureHeader,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
} = require('./.build/contract-entry.cjs');

// The middleware logs every step; keep the test output to the results.
for (const method of ['log', 'error', 'warn']) console[method] = () => {};

const NETWORK = 'eip155:84532';
const PAY_TO = '0x' + '11'.repeat(20);
const PAYER = '0x' + '22'.repeat(20);
const TX = '0x' + 'ab'.repeat(32);
const DOMAIN = 'd111.cloudfront.net';
const SECRET_TEXT = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf';

const ROUTES = {
  '/paid': {
    accepts: { scheme: 'exact', network: NETWORK, payTo: PAY_TO, price: '$0.001' },
    description: 'paid',
    mimeType: 'application/json',
  },
};

/** Stub facilitator. `verify` / `settle` override the default happy answers. */
function stubFacilitator({ verify, settle, getSupported } = {}) {
  const calls = { verify: 0, settle: 0 };
  const client = {
    async getSupported() {
      if (getSupported) return getSupported();
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} };
    },
    async verify(payload, requirements) {
      calls.verify++;
      return verify ? verify(payload, requirements, calls.verify) : { isValid: true, payer: PAYER };
    },
    async settle(payload, requirements) {
      calls.settle++;
      return settle
        ? settle(payload, requirements, calls.settle)
        : { success: true, transaction: TX, network: NETWORK, payer: PAYER };
    },
  };
  return { client, calls };
}

function middleware(facilitator, extra = {}) {
  return createX402Middleware({
    facilitatorUrl: 'https://facilitator.invalid',
    routes: ROUTES,
    facilitatorClient: facilitator.client,
    ...extra,
  });
}

function cfRequest(headers = {}, uri = '/paid') {
  const h = {};
  for (const [name, value] of Object.entries(headers)) h[name.toLowerCase()] = [{ key: name, value }];
  return { uri, method: 'GET', querystring: '', clientIp: '198.51.100.7', headers: h };
}

function header(response, name) {
  return response.headers?.[name.toLowerCase()]?.[0]?.value;
}

function json(response) {
  return JSON.parse(response.body);
}

/** The route's first accepted requirement, read from a real 402 challenge. */
async function accepted(mw) {
  const out = await mw.processOriginRequest(cfRequest(), DOMAIN);
  return decodePaymentRequiredHeader(header(out.response, 'PAYMENT-REQUIRED')).accepts[0];
}

/** A structurally valid exact-EVM payment for the route (the stub does the verifying). */
async function paymentHeader(mw, mutate = (p) => p) {
  const requirement = await accepted(mw);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    x402Version: 2,
    resource: { url: `https://${DOMAIN}/paid`, description: 'paid', mimeType: 'application/json' },
    accepted: requirement,
    payload: {
      signature: '0x' + '33'.repeat(65),
      authorization: {
        from: PAYER,
        to: requirement.payTo,
        value: requirement.amount,
        validAfter: '0',
        validBefore: String(now + 300),
        nonce: '0x' + '44'.repeat(32),
      },
    },
  };
  return encodePaymentSignatureHeader(mutate(payload));
}

/** Run origin-request with a valid payment and return the request forwarded to the origin. */
async function verifiedRequest(mw) {
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assert.equal(out.type, 'continue', 'payment should verify');
  return out.request;
}

function originResponse(status = '200', headers = {}) {
  const h = {};
  for (const [name, value] of Object.entries(headers)) h[name.toLowerCase()] = [{ key: name, value }];
  return { status, statusDescription: 'OK', headers: h };
}

/** Verify, then settle against an origin that answered `status`. */
async function settleWith(facilitator, { status = '200', originHeaders, options, extra } = {}) {
  const mw = middleware(facilitator, extra);
  const request = await verifiedRequest(mw);
  return mw.processOriginResponse(request, originResponse(status, originHeaders), options);
}

/** A module-built error response: no-store, and no x402 header. */
function assertPlainError(out, status) {
  assert.equal(out.type, 'respond');
  assert.equal(out.response.status, String(status));
  assert.equal(header(out.response, 'Cache-Control'), 'no-store');
  assert.equal(header(out.response, 'PAYMENT-RESPONSE'), undefined);
  assert.equal(header(out.response, 'PAYMENT-REQUIRED'), undefined);
  assert.equal(header(out.response, 'Retry-After'), undefined);
  assert.equal(header(out.response, 'x-x402-settlement'), undefined);
}

/** A settle failure carrying the core's PAYMENT-RESPONSE. */
function assertSettleFailure(out, status, errorReason) {
  assert.equal(out.type, 'respond');
  assert.equal(out.response.status, String(status));
  assert.equal(header(out.response, 'Cache-Control'), 'no-store');
  const settleResponse = decodePaymentResponseHeader(header(out.response, 'PAYMENT-RESPONSE'));
  assert.equal(settleResponse.success, false);
  assert.equal(settleResponse.network, NETWORK);
  if (errorReason !== undefined) assert.equal(settleResponse.errorReason, errorReason);
  assert.equal(json(out.response).error, 'Settlement failed');
  return settleResponse;
}

// ---------------------------------------------------------------------------
// Request and verify (origin-request)
// ---------------------------------------------------------------------------

test('request: non-canonical path -> 400, before any facilitator call', async () => {
  const f = stubFacilitator();
  const out = await middleware(f).processOriginRequest(cfRequest({}, '/x/../paid'), DOMAIN);
  assert.equal(out.response.status, '400');
  assert.equal(f.calls.verify, 0);
});

test('request: no PAYMENT-SIGNATURE -> 402 + PAYMENT-REQUIRED', async () => {
  const f = stubFacilitator();
  const out = await middleware(f).processOriginRequest(cfRequest(), DOMAIN);
  assert.equal(out.response.status, '402');
  const challenge = decodePaymentRequiredHeader(header(out.response, 'PAYMENT-REQUIRED'));
  assert.equal(challenge.accepts[0].amount, '1000');
  assert.equal(challenge.accepts[0].payTo, PAY_TO);
  assert.equal(json(out.response).accepts[0].amount, '1000');
  assert.equal(f.calls.verify, 0);
});

test('request: PAYMENT-SIGNATURE not base64 -> 400 + PAYMENT-REQUIRED with the specific error', async () => {
  const f = stubFacilitator();
  const out = await middleware(f).processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': '%%%not-base64%%%' }), DOMAIN);
  assert.equal(out.response.status, '400');
  assert.equal(decodePaymentRequiredHeader(header(out.response, 'PAYMENT-REQUIRED')).error, UNDECODABLE_PAYMENT_ERROR);
  assert.equal(json(out.response).error, UNDECODABLE_PAYMENT_ERROR);
  assert.equal(f.calls.verify, 0);
});

test('request: PAYMENT-SIGNATURE base64 but not JSON -> 400', async () => {
  const f = stubFacilitator();
  const notJson = Buffer.from('hello').toString('base64');
  const out = await middleware(f).processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': notJson }), DOMAIN);
  assert.equal(out.response.status, '400');
  assert.ok(header(out.response, 'PAYMENT-REQUIRED'));
  assert.equal(f.calls.verify, 0);
});

test('request: payment decodes but matches no requirements -> 402', async () => {
  const f = stubFacilitator();
  const mw = middleware(f);
  const value = await paymentHeader(mw, (p) => ({ ...p, accepted: { ...p.accepted, amount: '1' } }));
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': value }), DOMAIN);
  assert.equal(out.response.status, '402');
  assert.ok(header(out.response, 'PAYMENT-REQUIRED'));
  assert.equal(f.calls.verify, 0);
});

test('verify: facilitator refuses with isValid false -> 402 challenge naming the reason', async () => {
  const f = stubFacilitator({ verify: () => ({ isValid: false, invalidReason: 'insufficient_funds', payer: PAYER }) });
  const mw = middleware(f);
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assert.equal(out.response.status, '402');
  assert.equal(decodePaymentRequiredHeader(header(out.response, 'PAYMENT-REQUIRED')).error, 'insufficient_funds');
});

test('verify: refusal with a server-side code is still the 402 challenge (verify refusals)', async () => {
  for (const code of ['invalid_payment_requirements', 'unsupported_scheme', 'unexpected_verify_error']) {
    const f = stubFacilitator({ verify: () => ({ isValid: false, invalidReason: code }) });
    const mw = middleware(f);
    const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
    assert.equal(out.response.status, '402', code);
    assert.equal(decodePaymentRequiredHeader(header(out.response, 'PAYMENT-REQUIRED')).error, code);
  }
});

test('verify: non-2xx refusal (thrown VerifyError) -> 402 challenge naming the code alone', async () => {
  // Without the recovery hook the core still answers 402, but with
  // "reason: message" as the challenge error.
  const f = stubFacilitator({
    verify: () => {
      throw new VerifyError(400, {
        isValid: false,
        invalidReason: 'invalid_exact_evm_payload_signature',
        invalidMessage: 'recovered signer does not match',
        payer: PAYER,
      });
    },
  });
  const mw = middleware(f);
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assert.equal(out.response.status, '402');
  assert.equal(
    decodePaymentRequiredHeader(header(out.response, 'PAYMENT-REQUIRED')).error,
    'invalid_exact_evm_payload_signature'
  );
});

test('verify: credentials cannot be read -> 503, no Retry-After, no raw message', async () => {
  // The core would fold this into a 402 challenge carrying the error message.
  const f = stubFacilitator({
    verify: () => {
      throw new CredentialsUnavailableError(`cannot read ${SECRET_TEXT}`);
    },
  });
  const mw = middleware(f);
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assertPlainError(out, 503);
  assert.ok(!JSON.stringify(out.response).includes(SECRET_TEXT));
});

test('verify: facilitator timeout (FacilitatorTimeoutError) -> 502 naming the timeout', async () => {
  const f = stubFacilitator({
    verify: () => {
      throw new FacilitatorTimeoutError('verify', 90000);
    },
  });
  const mw = middleware(f);
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assertPlainError(out, 502);
  assert.match(json(out.response).error, /verify request timed out after 90000ms/);
});

test('verify: unusable facilitator response (FacilitatorResponseError) -> 502', async () => {
  const f = stubFacilitator({
    verify: () => {
      throw new FacilitatorResponseError('Facilitator verify returned invalid JSON: <html>');
    },
  });
  const mw = middleware(f);
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assertPlainError(out, 502);
});

test('verify: transport error on the verify call -> 502, without the raw error text', async () => {
  // The core would fold this into a 402 challenge carrying the error message.
  const f = stubFacilitator({
    verify: () => {
      throw new Error(`Facilitator verify failed (500): ${SECRET_TEXT}`);
    },
  });
  const mw = middleware(f);
  const out = await mw.processOriginRequest(cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw) }), DOMAIN);
  assertPlainError(out, 502);
  assert.deepEqual(json(out.response), { error: 'Facilitator verify failed' });
  assert.ok(!out.response.body.includes(SECRET_TEXT));
});

test('verify: unhandled module error (server initialization) -> 500', async () => {
  const f = stubFacilitator({
    getSupported: () => {
      throw new Error('initialization failed');
    },
  });
  const out = await middleware(f).processOriginRequest(cfRequest(), DOMAIN);
  assertPlainError(out, 500);
  assert.deepEqual(json(out.response), { error: 'Internal Server Error' });
});

test('verify: valid payment is forwarded without PAYMENT-SIGNATURE, with a fresh pending header', async () => {
  const f = stubFacilitator();
  const mw = middleware(f);
  const request = cfRequest({ 'PAYMENT-SIGNATURE': await paymentHeader(mw), [PENDING_SETTLEMENT_HEADER]: 'spoofed' });
  const out = await mw.processOriginRequest(request, DOMAIN);
  assert.equal(out.type, 'continue');
  assert.equal(header(out.request, 'payment-signature'), undefined);
  const pending = header(out.request, PENDING_SETTLEMENT_HEADER);
  assert.ok(pending && pending !== 'spoofed');
  assert.equal(f.calls.verify, 1);
});

// ---------------------------------------------------------------------------
// Origin
// ---------------------------------------------------------------------------

test('origin: status 400 or higher is passed through and not settled', async () => {
  for (const status of ['404', '500']) {
    const f = stubFacilitator();
    const out = await settleWith(f, { status });
    assert.equal(out.type, 'continue', status);
    assert.equal(out.response.status, status);
    assert.equal(header(out.response, 'PAYMENT-RESPONSE'), undefined);
    assert.equal(f.calls.settle, 0, status);
  }
});

test('origin: status outside settle_on_status is passed through and not settled', async () => {
  const f = stubFacilitator();
  const out = await settleWith(f, { status: '302', extra: { settleStatuses: [[200, 299]] } });
  assert.equal(out.type, 'continue');
  assert.equal(out.response.status, '302');
  assert.equal(f.calls.settle, 0);
});

test('origin: a response without a pending settlement is untouched', async () => {
  const f = stubFacilitator();
  const response = originResponse('200');
  const out = await middleware(f).processOriginResponse(cfRequest(), response, {});
  assert.equal(out.type, 'continue');
  assert.equal(out.response, response);
  assert.equal(f.calls.settle, 0);
});

// ---------------------------------------------------------------------------
// Settle (origin-response)
// ---------------------------------------------------------------------------

test('settle: success -> origin status + PAYMENT-RESPONSE, private Cache-Control, overrides header stripped', async () => {
  const f = stubFacilitator();
  const out = await settleWith(f, {
    originHeaders: { 'Cache-Control': 'max-age=60', 'Settlement-Overrides': '{"amount":"1"}' },
  });
  assert.equal(out.type, 'continue');
  assert.equal(out.response.status, '200');
  const settleResponse = decodePaymentResponseHeader(header(out.response, 'PAYMENT-RESPONSE'));
  assert.equal(settleResponse.success, true);
  assert.equal(settleResponse.transaction, TX);
  assert.equal(header(out.response, 'Cache-Control'), 'max-age=60, private');
  assert.equal(header(out.response, 'Settlement-Overrides'), undefined);
  assert.equal(f.calls.settle, 1);
});

test('settle: success without an origin Cache-Control -> private', async () => {
  const out = await settleWith(stubFacilitator());
  assert.equal(header(out.response, 'Cache-Control'), 'private');
});

test('settle codes: client-side codes -> 402 + the core PAYMENT-RESPONSE', async () => {
  const clientCodes = [
    'insufficient_funds',
    'invalid_exact_evm_payload_authorization_valid_after',
    'invalid_exact_evm_payload_authorization_valid_before',
    'invalid_exact_evm_payload_authorization_value_mismatch',
    'invalid_exact_evm_payload_signature',
    'invalid_exact_evm_payload_recipient_mismatch',
    'invalid_network',
    'invalid_scheme',
    'invalid_payload',
    'invalid_x402_version',
    'invalid_transaction_state',
  ];
  for (const code of clientCodes) {
    const f = stubFacilitator({
      settle: () => ({ success: false, errorReason: code, transaction: '', network: NETWORK, payer: PAYER }),
    });
    const out = await settleWith(f);
    const settleResponse = assertSettleFailure(out, 402, code);
    assert.equal(settleResponse.payer, PAYER, code);
    assert.equal(json(out.response).details, code, code);
  }
});

test('settle codes: invalid_exact_evm_facilitator_insufficient_balance -> 503 + PAYMENT-RESPONSE', async () => {
  const code = 'invalid_exact_evm_facilitator_insufficient_balance';
  const f = stubFacilitator({ settle: () => ({ success: false, errorReason: code, transaction: '', network: NETWORK }) });
  assertSettleFailure(await settleWith(f), 503, code);
});

test('settle codes: seller and facilitator disagree after verify -> 500 + PAYMENT-RESPONSE', async () => {
  for (const code of ['invalid_payment_requirements', 'unsupported_scheme']) {
    const f = stubFacilitator({ settle: () => ({ success: false, errorReason: code, transaction: '', network: NETWORK }) });
    assertSettleFailure(await settleWith(f), 500, code);
  }
});

test('settle codes: unexpected_settle_error -> 502 + PAYMENT-RESPONSE', async () => {
  const code = 'unexpected_settle_error';
  const f = stubFacilitator({ settle: () => ({ success: false, errorReason: code, transaction: '', network: NETWORK }) });
  assertSettleFailure(await settleWith(f), 502, code);
});

test('settle codes: a code outside spec section 9 -> 402 (decided default)', async () => {
  const code = 'some_facilitator_specific_code';
  const f = stubFacilitator({ settle: () => ({ success: false, errorReason: code, transaction: '', network: NETWORK }) });
  assertSettleFailure(await settleWith(f), 402, code);
});

test('settle: success false without errorReason -> 402 + PAYMENT-RESPONSE', async () => {
  const f = stubFacilitator({ settle: () => ({ success: false, transaction: '', network: NETWORK }) });
  assertSettleFailure(await settleWith(f), 402);
});

test('settle: facilitator non-2xx refusal (thrown SettleError) -> status by its code', async () => {
  const f = stubFacilitator({
    settle: () => {
      throw new SettleError(400, { success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK });
    },
  });
  assertSettleFailure(await settleWith(f), 402, 'insufficient_funds');
});

test('settle codes: settlement_pending -> the core retries once, then 402 with the hash (deferred interim)', async () => {
  const f = stubFacilitator({
    settle: () => ({ success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK }),
  });
  const out = await settleWith(f);
  const settleResponse = assertSettleFailure(out, 402, 'settlement_pending');
  assert.equal(settleResponse.transaction, TX);
  assert.equal(f.calls.settle, 2);
});

test('settle: settlement_pending that confirms on the core retry -> success', async () => {
  const f = stubFacilitator({
    settle: (_p, _r, call) =>
      call === 1
        ? { success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK }
        : { success: true, transaction: TX, network: NETWORK, payer: PAYER },
  });
  const out = await settleWith(f);
  assert.equal(out.type, 'continue');
  assert.equal(decodePaymentResponseHeader(header(out.response, 'PAYMENT-RESPONSE')).success, true);
  assert.equal(f.calls.settle, 2);
});

// settlement_pending without a hash (docs/status-contract.md, state table): the
// core retries only when the answer carries a hash, so there is one settle call,
// and the core's PAYMENT-RESPONSE goes out with the empty transaction as is. The
// reason, not the hash, says "pending". These assert the header, status and call
// count only: the body text for pending is still the deferred interim.
function assertPendingWithoutHash(out, f) {
  assert.equal(out.type, 'respond');
  assert.equal(out.response.status, '402');
  assert.equal(header(out.response, 'Cache-Control'), 'no-store');
  const settleResponse = decodePaymentResponseHeader(header(out.response, 'PAYMENT-RESPONSE'));
  assert.equal(settleResponse.success, false);
  assert.equal(settleResponse.errorReason, 'settlement_pending');
  assert.equal(settleResponse.transaction, '');
  assert.equal(settleResponse.network, NETWORK);
  assert.equal(f.calls.settle, 1);
}

test('settle: settlement_pending without a hash -> no core retry, 402 with the core PAYMENT-RESPONSE and an empty transaction', async () => {
  const f = stubFacilitator({
    settle: () => ({ success: false, errorReason: 'settlement_pending', transaction: '', network: NETWORK }),
  });
  assertPendingWithoutHash(await settleWith(f), f);
});

test('settle: settlement_pending without a hash, thrown as SettleError -> same, one settle call', async () => {
  const f = stubFacilitator({
    settle: () => {
      throw new SettleError(500, { success: false, errorReason: 'settlement_pending', transaction: '', network: NETWORK });
    },
  });
  assertPendingWithoutHash(await settleWith(f), f);
});

test('settle: settlement_pending with a hash, thrown as SettleError -> the core retries once, then 402 with the hash', async () => {
  const f = stubFacilitator({
    settle: () => {
      throw new SettleError(500, { success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK });
    },
  });
  const out = await settleWith(f);
  assert.equal(out.type, 'respond');
  assert.equal(out.response.status, '402');
  const settleResponse = decodePaymentResponseHeader(header(out.response, 'PAYMENT-RESPONSE'));
  assert.equal(settleResponse.errorReason, 'settlement_pending');
  assert.equal(settleResponse.transaction, TX);
  assert.equal(f.calls.settle, 2);
});

test('settle: transport error after the call was sent -> 502, no PAYMENT-RESPONSE, no raw text', async () => {
  // The core would fold this into a 402 with the message as errorReason.
  const f = stubFacilitator({
    settle: () => {
      throw new Error(`Facilitator settle failed (500): ${SECRET_TEXT}`);
    },
  });
  const out = await settleWith(f);
  assertPlainError(out, 502);
  assert.deepEqual(json(out.response), { error: 'Facilitator settle failed' });
  assert.ok(!JSON.stringify(out.response).includes(SECRET_TEXT));
});

test('settle: unusable facilitator response (FacilitatorResponseError) -> 502, no PAYMENT-RESPONSE', async () => {
  const f = stubFacilitator({
    settle: () => {
      throw new FacilitatorResponseError('Facilitator settle returned invalid data: {}');
    },
  });
  assertPlainError(await settleWith(f), 502);
});

test('timeouts: the SDK facilitator timeout -> 502 naming the timeout, no PAYMENT-RESPONSE', async () => {
  const f = stubFacilitator({
    settle: () => {
      throw new FacilitatorTimeoutError('settle', 90000);
    },
  });
  const out = await settleWith(f);
  assertPlainError(out, 502);
  assert.match(json(out.response).error, /settle request timed out after 90000ms/);
});

test('timeouts: the module settle deadline -> 502 naming the deadline, no PAYMENT-RESPONSE', async () => {
  const f = stubFacilitator({ settle: () => new Promise(() => {}) });
  const out = await settleWith(f, { options: { settleDeadlineMs: 20 } });
  assertPlainError(out, 502);
  assert.match(json(out.response).error, /within 20 ms/);
  assert.match(json(out.response).error, /may have settled/);
});

test('settle: credentials cannot be read -> 503, no PAYMENT-RESPONSE', async () => {
  // The core would fold this into a 402 with the message as errorReason.
  const f = stubFacilitator({
    settle: () => {
      throw new CredentialsUnavailableError('facilitator credentials unavailable');
    },
  });
  assertPlainError(await settleWith(f), 503);
});

test('settle: unreadable pending settlement -> 500 before any settle call', async () => {
  const f = stubFacilitator();
  const request = cfRequest({ [PENDING_SETTLEMENT_HEADER]: Buffer.from('not json').toString('base64') });
  const out = await middleware(f).processOriginResponse(request, originResponse('200'), {});
  assertPlainError(out, 500);
  assert.equal(f.calls.settle, 0);
});

test('settle: unhandled module error (server initialization) -> 500', async () => {
  // Verify on a working middleware, then settle on one whose initialization fails.
  const request = await verifiedRequest(middleware(stubFacilitator()));
  const broken = stubFacilitator({
    getSupported: () => {
      throw new Error('initialization failed');
    },
  });
  const out = await middleware(broken).processOriginResponse(request, originResponse('200'), {});
  assertPlainError(out, 500);
  assert.equal(broken.calls.settle, 0);
});
