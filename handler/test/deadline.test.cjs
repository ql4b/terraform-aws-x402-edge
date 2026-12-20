// Run with `npm test` (builds src/lib to test/.build first).
const test = require('node:test');
const assert = require('node:assert/strict');
const { withDeadline, settleDeadlineMs, SettlementTimeoutError } = require('./.build/deadline.cjs');
const { settlementTimeoutBody } = require('./.build/payment-errors.cjs');

const never = () => new Promise(() => {});
const after = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));

test('settleDeadlineMs keeps a margin below the remaining Lambda time', () => {
  assert.equal(settleDeadlineMs(15000), 13500);
  assert.equal(settleDeadlineMs(5000, 1000), 4000);
});

test('settleDeadlineMs is undefined when the remaining time is unknown, and never below 1', () => {
  assert.equal(settleDeadlineMs(undefined), undefined);
  assert.equal(settleDeadlineMs(NaN), undefined);
  assert.equal(settleDeadlineMs(100), 1);
});

test('withDeadline rejects with SettlementTimeoutError when the work never finishes', async () => {
  await assert.rejects(withDeadline(never(), 20), (e) => e instanceof SettlementTimeoutError && e.deadlineMs === 20);
});

test('withDeadline passes through the result when the work finishes in time', async () => {
  assert.equal(await withDeadline(after(5, 'ok'), 500), 'ok');
});

test('withDeadline passes through the work\'s own rejection', async () => {
  await assert.rejects(withDeadline(Promise.reject(new Error('boom')), 500), /boom/);
});

test('withDeadline without a deadline returns the promise unchanged', async () => {
  const p = after(5, 'x');
  assert.equal(withDeadline(p, undefined), p);
});

test('timeout body names the deadline and says the payment may have settled', () => {
  const b = settlementTimeoutBody(13500);
  assert.deepEqual(Object.keys(b), ['error']);
  assert.match(b.error, /13500 ms/);
  assert.match(b.error, /may have settled/);
  assert.match(b.error, /check the chain before paying again/);
});
