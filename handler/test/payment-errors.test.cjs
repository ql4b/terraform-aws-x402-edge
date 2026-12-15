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
