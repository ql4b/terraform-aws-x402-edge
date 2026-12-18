// Run with `npm test` (builds src/lib to test/.build first).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  reconcileEip3009,
  eip3009Authorization,
  AUTHORIZATION_USED_TOPIC,
  EXPIRY_MARGIN_SECONDS,
} = require('./.build/reconcile.cjs');

const ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYER = '0xb614a98a5e22a17df765da74f97fd25daf6c1410';
const PAY_TO = '0x61A87C2387c249840610bccB40253DbD411AD572';
const NONCE = '0x7d92b73e92a852277c1023aa8534b38e0f4b89da7c9040d413c471448152c01b';
const TX = '0x0f35af9266b56a32bde22ac6a3003ffe5284200d330553e31bfaefe0b65d9684';
const VALID_BEFORE = 1_800_000_000;

const payload = (over = {}) => ({
  x402Version: 2,
  payload: {
    signature: '0x00',
    authorization: { from: PAYER, to: PAY_TO, value: '1000', validAfter: '0', validBefore: String(VALID_BEFORE), nonce: NONCE, ...over },
  },
});
const requirements = (over = {}) => ({
  scheme: 'exact',
  network: 'eip155:8453',
  amount: '1000',
  asset: ASSET,
  payTo: PAY_TO,
  extra: { name: 'USD Coin', version: '2' },
  ...over,
});

const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');

// A scripted JSON-RPC endpoint: handlers by method, recording the calls.
function rpc(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const h = handlers[body.method];
    if (!h) return { ok: true, json: async () => ({ error: { message: 'no handler' } }) };
    const out = typeof h === 'function' ? h(body) : h;
    if (out instanceof Error) throw out;
    if (out && out.http) return { ok: false, status: out.http, json: async () => ({}) };
    return { ok: true, json: async () => ({ result: out }) };
  };
  return { fetchImpl, calls };
}

const run = (r, over = {}) =>
  reconcileEip3009({
    payload: payload(),
    requirements: requirements(),
    rpcUrl: 'https://rpc.example',
    timeoutMs: 1000,
    nowSeconds: VALID_BEFORE - 30,
    fetchImpl: r.fetchImpl,
    ...over,
  });

test('spent nonce with an AuthorizationUsed log: settled, with the transaction and payer', async () => {
  const r = rpc({
    eth_call: word(1),
    eth_blockNumber: '0x100',
    eth_getLogs: [{ transactionHash: TX, removed: false }],
  });
  assert.deepEqual(await run(r), { state: 'settled', transaction: TX, payer: PAYER });
});

test('queries authorizationState on the asset with from and nonce, and filters logs by both', async () => {
  const r = rpc({ eth_call: word(1), eth_blockNumber: '0x100', eth_getLogs: [{ transactionHash: TX }] });
  await run(r);
  const call = r.calls.find((c) => c.method === 'eth_call').params[0];
  assert.equal(call.to, ASSET);
  assert.ok(call.data.startsWith('0xe94a0102'));
  assert.ok(call.data.includes(PAYER.slice(2).toLowerCase()));
  assert.ok(call.data.includes(NONCE.slice(2)));
  const logs = r.calls.find((c) => c.method === 'eth_getLogs').params[0];
  assert.equal(logs.address, ASSET);
  assert.equal(logs.topics[0], AUTHORIZATION_USED_TOPIC);
  assert.equal(logs.topics[1], '0x' + PAYER.slice(2).toLowerCase().padStart(64, '0'));
  assert.equal(logs.topics[2], NONCE);
});

test('spent nonce but no AuthorizationUsed log (for example a cancellation): unknown', async () => {
  const r = rpc({ eth_call: word(1), eth_blockNumber: '0x100', eth_getLogs: [] });
  assert.deepEqual(await run(r), { state: 'unknown', reason: 'spent_without_used_event' });
});

test('a log marked removed (reorg) does not count', async () => {
  const r = rpc({ eth_call: word(1), eth_blockNumber: '0x100', eth_getLogs: [{ transactionHash: TX, removed: true }] });
  assert.equal((await run(r)).state, 'unknown');
});

test('unspent and still valid: unknown (the transfer may still be in flight)', async () => {
  const r = rpc({ eth_call: word(0) });
  assert.deepEqual(await run(r), { state: 'unknown', reason: 'authorization_unspent_and_valid' });
});

test('unspent but validBefore passed beyond the margin: expired', async () => {
  const r = rpc({ eth_call: word(0) });
  assert.deepEqual(await run(r, { nowSeconds: VALID_BEFORE + EXPIRY_MARGIN_SECONDS + 1 }), { state: 'expired' });
});

test('unspent just past validBefore but inside the margin: still unknown', async () => {
  const r = rpc({ eth_call: word(0) });
  assert.equal((await run(r, { nowSeconds: VALID_BEFORE + 5 })).state, 'unknown');
});

test('RPC errors and HTTP failures are unknown, never settled', async () => {
  assert.deepEqual(await run(rpc({ eth_call: new Error('boom') })), { state: 'unknown', reason: 'rpc_error' });
  assert.equal((await run(rpc({ eth_call: { http: 503 } }))).state, 'unknown');
  assert.equal((await run(rpc({}))).state, 'unknown');
});

test('a malformed state response is unknown', async () => {
  assert.deepEqual(await run(rpc({ eth_call: '0x' })), { state: 'unknown', reason: 'bad_state_response' });
});

test('an RPC that never answers is unknown (timeout)', async () => {
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const res = await reconcileEip3009({
    payload: payload(), requirements: requirements(), rpcUrl: 'https://rpc.example', timeoutMs: 30, fetchImpl,
  });
  assert.deepEqual(res, { state: 'unknown', reason: 'rpc_timeout' });
});

test('non EIP-3009 methods and malformed payloads are not reconciled', async () => {
  const r = rpc({ eth_call: word(1) });
  assert.equal((await run(r, { requirements: requirements({ extra: { assetTransferMethod: 'permit2' } }) })).reason, 'not_eip3009');
  assert.equal((await run(r, { payload: { payload: { permit2Authorization: {} } } })).reason, 'not_eip3009');
  assert.equal((await run(r, { payload: payload({ nonce: '0x12' }) })).reason, 'not_eip3009');
  assert.equal(r.calls.length, 0, 'no RPC call is made for these');
});

test('assetTransferMethod eip3009 is accepted explicitly', async () => {
  const r = rpc({ eth_call: word(1), eth_blockNumber: '0x100', eth_getLogs: [{ transactionHash: TX }] });
  const res = await run(r, { requirements: requirements({ extra: { assetTransferMethod: 'eip3009' } }) });
  assert.equal(res.state, 'settled');
});

test('payTo or amount that disagree with the signed authorization are not released', async () => {
  const r = rpc({ eth_call: word(1), eth_blockNumber: '0x100', eth_getLogs: [{ transactionHash: TX }] });
  assert.equal((await run(r, { requirements: requirements({ payTo: '0x0000000000000000000000000000000000000001' }) })).reason, 'payto_mismatch');
  assert.equal((await run(r, { requirements: requirements({ amount: '2000' }) })).reason, 'amount_mismatch');
  assert.equal((await run(r, { requirements: requirements({ amount: undefined }) })).reason, 'amount_mismatch');
});

test('eip3009Authorization returns null without an authorization', () => {
  assert.equal(eip3009Authorization(null, requirements()), null);
  assert.equal(eip3009Authorization({}, requirements()), null);
});
