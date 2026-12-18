/**
 * Reconcile an unknown settlement outcome against the chain (EIP-3009 only).
 *
 * When the settle call does not answer (deadline, thrown error, or a pending
 * result) the seller does not know whether the facilitator broadcast the
 * transfer. For `transferWithAuthorization` the chain can answer: the token
 * contract records each spent authorization, readable through
 * `authorizationState(authorizer, nonce)`, and logs `AuthorizationUsed`
 * (indexed authorizer and nonce) with the transaction that spent it.
 *
 * Outcomes:
 * - `settled`:   the nonce is spent and an `AuthorizationUsed` log names the
 *                transaction. The transfer happened exactly as signed (the
 *                signature binds `to` and `value`), so the response can be
 *                released with that transaction as the receipt.
 * - `expired`:   the nonce is unspent and `validBefore` has passed (with a
 *                margin), so the authorization can never settle. A definite
 *                failure.
 * - `unknown`:   anything else (RPC failure, nonce unspent but still valid, a
 *                spent nonce with no matching event such as a cancellation, a
 *                payload that is not EIP-3009). Stay unknown.
 *
 * This reads state only. It never sends a transaction and holds no key.
 */

/** `authorizationState(address,bytes32)` */
const SELECTOR_AUTHORIZATION_STATE = '0xe94a0102';
/** keccak256("AuthorizationUsed(address,bytes32)") */
export const AUTHORIZATION_USED_TOPIC =
  '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';

/** Blocks scanned backwards for the AuthorizationUsed log (about 33 min on Base). */
export const LOG_LOOKBACK_BLOCKS = 1000;
/** Seconds after `validBefore` before an unspent nonce counts as expired. */
export const EXPIRY_MARGIN_SECONDS = 30;

export type ReconcileResult =
  | { state: 'settled'; transaction: string; payer: string }
  | { state: 'expired' }
  | { state: 'unknown'; reason: string };

export interface ReconcileInput {
  /** The verified payment payload (as carried in the pending-settlement header). */
  payload: unknown;
  /** The payment requirements it was verified under. */
  requirements: unknown;
  rpcUrl: string;
  /** Total time budget for all RPC calls, in milliseconds. */
  timeoutMs: number;
  /** Injected for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Unix seconds. Injected for tests. */
  nowSeconds?: number;
}

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES32 = /^0x[0-9a-fA-F]{64}$/;

interface Eip3009Authorization {
  from: string;
  to: string;
  value: string;
  validBefore: string;
  nonce: string;
}

/** The EIP-3009 authorization inside a payment payload, or null for other methods. */
export function eip3009Authorization(payload: unknown, requirements: unknown): Eip3009Authorization | null {
  const req = requirements as { asset?: unknown; extra?: { assetTransferMethod?: unknown } } | null;
  const method = req?.extra?.assetTransferMethod;
  if (method !== undefined && method !== 'eip3009') return null;
  const auth = (payload as { payload?: { authorization?: Partial<Eip3009Authorization> } } | null)?.payload
    ?.authorization;
  if (!auth) return null;
  const { from, to, value, validBefore, nonce } = auth;
  if (typeof from !== 'string' || !HEX_ADDRESS.test(from)) return null;
  if (typeof to !== 'string' || !HEX_ADDRESS.test(to)) return null;
  if (typeof nonce !== 'string' || !HEX_BYTES32.test(nonce)) return null;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  if (typeof validBefore !== 'string' || !/^\d+$/.test(validBefore)) return null;
  return { from, to, value, validBefore, nonce };
}

const pad32 = (hex: string): string => hex.toLowerCase().replace(/^0x/, '').padStart(64, '0');

export async function reconcileEip3009(input: ReconcileInput): Promise<ReconcileResult> {
  const { payload, requirements, rpcUrl, timeoutMs } = input;
  const doFetch = input.fetchImpl ?? fetch;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  const auth = eip3009Authorization(payload, requirements);
  if (!auth) return { state: 'unknown', reason: 'not_eip3009' };

  const req = requirements as { asset?: unknown; payTo?: unknown; amount?: unknown };
  const asset = req.asset;
  if (typeof asset !== 'string' || !HEX_ADDRESS.test(asset)) return { state: 'unknown', reason: 'no_asset' };
  // The payment was verified against these terms, so a mismatch means the
  // carried payload and requirements disagree: do not release on it.
  if (typeof req.payTo !== 'string' || req.payTo.toLowerCase() !== auth.to.toLowerCase()) {
    return { state: 'unknown', reason: 'payto_mismatch' };
  }
  try {
    if (BigInt(auth.value) < BigInt(String(req.amount))) return { state: 'unknown', reason: 'amount_mismatch' };
  } catch {
    return { state: 'unknown', reason: 'amount_mismatch' };
  }

  // A plain timer (not AbortSignal.timeout, whose timer is unreferenced) so the
  // budget holds however the surrounding event loop is kept alive.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(Object.assign(new Error('reconcile budget exceeded'), { name: 'TimeoutError' })),
    timeoutMs
  );
  const signal = controller.signal;
  let id = 0;
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    const res = await doFetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal,
    });
    if (!res.ok) throw new Error(`rpc http ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: unknown };
    if (body.error !== undefined || body.result === undefined) throw new Error('rpc error');
    return body.result;
  };

  try {
    const spent = await rpc('eth_call', [
      { to: asset, data: SELECTOR_AUTHORIZATION_STATE + pad32(auth.from) + pad32(auth.nonce) },
      'latest',
    ]);
    if (typeof spent !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(spent)) {
      return { state: 'unknown', reason: 'bad_state_response' };
    }
    const isSpent = BigInt(spent) === 1n;

    if (!isSpent) {
      return now > Number(auth.validBefore) + EXPIRY_MARGIN_SECONDS
        ? { state: 'expired' }
        : { state: 'unknown', reason: 'authorization_unspent_and_valid' };
    }

    const head = await rpc('eth_blockNumber', []);
    if (typeof head !== 'string' || !/^0x[0-9a-fA-F]+$/.test(head)) {
      return { state: 'unknown', reason: 'bad_block_number' };
    }
    const from = Math.max(Number(BigInt(head)) - LOG_LOOKBACK_BLOCKS, 0);
    const logs = await rpc('eth_getLogs', [
      {
        address: asset,
        fromBlock: '0x' + from.toString(16),
        toBlock: 'latest',
        topics: [AUTHORIZATION_USED_TOPIC, '0x' + pad32(auth.from), '0x' + pad32(auth.nonce)],
      },
    ]);
    const hit = Array.isArray(logs)
      ? (logs as Array<{ transactionHash?: unknown; removed?: unknown }>).find(
          (l) => typeof l.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(l.transactionHash) && l.removed !== true
        )
      : undefined;
    if (!hit) return { state: 'unknown', reason: 'spent_without_used_event' };
    return { state: 'settled', transaction: String(hit.transactionHash), payer: auth.from };
  } catch (err) {
    const name = (err as Error)?.name;
    return { state: 'unknown', reason: name === 'TimeoutError' || name === 'AbortError' ? 'rpc_timeout' : 'rpc_error' };
  } finally {
    clearTimeout(timer);
  }
}
