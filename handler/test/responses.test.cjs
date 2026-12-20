// Run with `npm test` (builds src/lib to test/.build first).
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodePaymentRequiredHeader } = require('@x402/core/http');
const { toLambdaResponse } = require('./.build/responses.cjs');
const { withErrorMessage, UNDECODABLE_PAYMENT_ERROR } = require('./.build/payment-errors.cjs');

const challenge = {
  x402Version: 2,
  error: 'Payment required',
  resource: { url: 'https://api.example.com/paid', description: 'paid', mimeType: 'application/json' },
  accepts: [
    {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '1000',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x0000000000000000000000000000000000000001',
      maxTimeoutSeconds: 300,
      extra: {},
    },
  ],
};

const headers = { 'Content-Type': 'application/json', 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(challenge) };

test('the 400 for an undecodable payment keeps the challenge, with the specific error', () => {
  const res = toLambdaResponse(400, withErrorMessage(headers, UNDECODABLE_PAYMENT_ERROR), {});
  assert.equal(res.status, '400');
  assert.ok(res.headers['payment-required'], 'challenge header kept');
  const body = JSON.parse(res.body);
  assert.equal(body.error, UNDECODABLE_PAYMENT_ERROR);
  assert.deepEqual(body.accepts, challenge.accepts);
});

test('a 402 still decodes the challenge into the body', () => {
  const res = toLambdaResponse(402, headers, {});
  assert.equal(res.status, '402');
  assert.equal(res.statusDescription, 'Payment Required');
  assert.equal(JSON.parse(res.body).error, 'Payment required');
});

test('a 400 without a challenge keeps its own body', () => {
  const res = toLambdaResponse(400, { 'Content-Type': 'application/json' }, { error: 'Bad request' });
  assert.deepEqual(JSON.parse(res.body), { error: 'Bad request' });
});
