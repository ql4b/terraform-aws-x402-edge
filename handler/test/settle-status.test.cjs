// Run with `npm test` (builds src/lib to test/.build first).
const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldSettle, parseSettleStatuses } = require('./.build/settle-status.cjs');

test('default (no ranges): any status below 400 settles, 4xx and 5xx never', () => {
  for (const s of [200, 201, 204, 206, 301, 302, 304, 307, 399]) assert.equal(shouldSettle(s), true, String(s));
  for (const s of [400, 402, 403, 404, 429, 500, 502, 503]) assert.equal(shouldSettle(s), false, String(s));
});

test('2xx only: redirects and 304 do not settle', () => {
  const r = [[200, 299]];
  for (const s of [200, 201, 204, 206]) assert.equal(shouldSettle(s, r), true, String(s));
  for (const s of [301, 302, 304, 307, 308, 404, 500]) assert.equal(shouldSettle(s, r), false, String(s));
});

test('2xx plus a single redirect status (redirect-as-delivery)', () => {
  const r = [[200, 299], [302, 302]];
  assert.equal(shouldSettle(302, r), true);
  assert.equal(shouldSettle(301, r), false);
  assert.equal(shouldSettle(304, r), false);
  assert.equal(shouldSettle(200, r), true);
});

test('ranges can never make a 4xx or 5xx settle', () => {
  // parseSettleStatuses rejects these, but shouldSettle holds the line too.
  assert.equal(shouldSettle(404, [[100, 599]]), false);
  assert.equal(shouldSettle(500, [[500, 599]]), false);
});

test('a non-numeric status never settles', () => {
  assert.equal(shouldSettle(Number.NaN), false);
  assert.equal(shouldSettle(Number.NaN, [[200, 299]]), false);
  assert.equal(shouldSettle(200.5), false);
});

test('parseSettleStatuses accepts valid ranges', () => {
  assert.deepEqual(parseSettleStatuses([[200, 299]]), [[200, 299]]);
  assert.deepEqual(parseSettleStatuses([[200, 299], [302, 302]]), [[200, 299], [302, 302]]);
  assert.deepEqual(parseSettleStatuses([[100, 399]]), [[100, 399]]);
});

test('parseSettleStatuses rejects malformed or widening values', () => {
  const bad = [
    undefined, null, 'x', {}, [], [200], [[200]], [[200, 299, 300]],
    [['200', '299']], [[299, 200]], [[99, 200]], [[200, 400]], [[400, 499]], [[200.5, 299]],
  ];
  for (const v of bad) assert.throws(() => parseSettleStatuses(v), undefined, JSON.stringify(v));
});
