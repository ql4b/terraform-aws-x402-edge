// Run with `npm test` (builds src/lib to test/.build first).
const test = require('node:test');
const assert = require('node:assert/strict');
const { settlementFailedBody } = require('./.build/payment-errors.cjs');

test('passes through a short facilitator reason code', () => {
  assert.deepEqual(settlementFailedBody('insufficient_funds'), {
    error: 'Settlement failed',
    details: 'insufficient_funds',
  });
  assert.deepEqual(settlementFailedBody('invalid_exact_evm_payload_authorization_valid_before'), {
    error: 'Settlement failed',
    details: 'invalid_exact_evm_payload_authorization_valid_before',
  });
});

test('no reason gives the bare error, as when an exception was thrown', () => {
  assert.deepEqual(settlementFailedBody(), { error: 'Settlement failed' });
  assert.deepEqual(settlementFailedBody(undefined), { error: 'Settlement failed' });
});

test('drops free text, which can carry internal detail', () => {
  const leaks = [
    'facilitator auth: GetSecretValue returned 403 AccessDeniedException',
    'fetch failed: connect ECONNREFUSED 10.0.3.7:443',
    'arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf is not authorized',
    'https://api.cdp.coinbase.com/platform/v2/x402/settle returned 500',
    'line one\nline two',
  ];
  for (const text of leaks) {
    assert.deepEqual(settlementFailedBody(text), { error: 'Settlement failed' }, text);
  }
});

test('drops an over-long reason', () => {
  assert.deepEqual(settlementFailedBody('a'.repeat(81)), { error: 'Settlement failed' });
  assert.equal(settlementFailedBody('a'.repeat(80)).details, 'a'.repeat(80));
});

test('drops non-string reasons', () => {
  for (const value of [null, 0, 402, {}, ['insufficient_funds'], new Error('boom')]) {
    assert.deepEqual(settlementFailedBody(value), { error: 'Settlement failed' });
  }
});

const { settlementFailedHeaders, UNEXPECTED_SETTLE_ERROR } = require('./.build/payment-errors.cjs');

function decodeResponseHeader(headers) {
  return JSON.parse(Buffer.from(headers['PAYMENT-RESPONSE'], 'base64').toString('utf-8'));
}

const TX = '0x' + 'ab'.repeat(32);
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';

test('settle failure header carries the facilitator code as a SettleResponse', () => {
  const headers = settlementFailedHeaders({
    errorReason: 'insufficient_funds',
    errorMessage: 'not used',
    transaction: '',
    network: 'eip155:8453',
    payer: PAYER,
  });
  assert.deepEqual(decodeResponseHeader(headers), {
    success: false,
    errorReason: 'insufficient_funds',
    transaction: '',
    network: 'eip155:8453',
    payer: PAYER,
  });
});

test('settle failure header keeps a broadcast transaction (settlement_pending)', () => {
  const decoded = decodeResponseHeader(
    settlementFailedHeaders({ errorReason: 'settlement_pending', transaction: TX, network: 'eip155:8453' })
  );
  assert.equal(decoded.errorReason, 'settlement_pending');
  assert.equal(decoded.transaction, TX);
  assert.equal('payer' in decoded, false);
});

test('settle failure header never carries free text or errorMessage', () => {
  const decoded = decodeResponseHeader(
    settlementFailedHeaders({
      errorReason: 'fetch failed: connect ECONNREFUSED 10.0.3.7:443',
      errorMessage: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:x402/cdp-AbCdEf',
      transaction: 'not a hash',
      network: 'eip155:8453',
      payer: 'someone else',
    })
  );
  assert.deepEqual(decoded, {
    success: false,
    errorReason: UNEXPECTED_SETTLE_ERROR,
    transaction: '',
    network: 'eip155:8453',
  });
});

test('a thrown settle error gets unexpected_settle_error', () => {
  const decoded = decodeResponseHeader(settlementFailedHeaders({ network: 'eip155:84532' }));
  assert.equal(decoded.errorReason, UNEXPECTED_SETTLE_ERROR);
  assert.equal(decoded.transaction, '');
});

test('no header without a usable network', () => {
  for (const network of [undefined, null, '', 42, 'eip155 8453', 'a'.repeat(81)]) {
    assert.deepEqual(settlementFailedHeaders({ errorReason: 'insufficient_funds', network }), {});
  }
});
