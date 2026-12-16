/**
 * Which origin statuses settle a verified payment.
 *
 * Settlement only ever happens on an origin status below 400: a failing origin
 * never charges the client. Within that, the operator can narrow the set
 * (`settle_on_status` in the Terraform module), for example to `2xx` only so a
 * redirect from an origin does not charge the payer. The module resolves
 * presets to inclusive `[low, high]` ranges before writing config.json; this
 * file only checks ranges.
 */

/** Inclusive status range, e.g. `[200, 299]` or `[302, 302]`. */
export type StatusRange = [number, number];

/** Upper bound for any settling status: 4xx and 5xx never settle. */
export const MAX_SETTLE_STATUS = 399;

/**
 * True when a verified payment should be settled for this origin status.
 * Without `ranges`, any status below 400 settles (the module's default).
 * With `ranges`, the status must also fall in one of them.
 */
export function shouldSettle(status: number, ranges?: readonly StatusRange[]): boolean {
  if (!Number.isInteger(status) || status > MAX_SETTLE_STATUS) return false;
  if (!ranges) return true;
  return ranges.some(([low, high]) => status >= low && status <= high);
}

/**
 * Validate `settleStatuses` from config.json. Returns the ranges, or throws:
 * a malformed value must fail the cold start, not silently change who pays.
 */
export function parseSettleStatuses(value: unknown): StatusRange[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('"settleStatuses" must be a non-empty array of [low, high] ranges');
  }
  return value.map((range, i) => {
    if (
      !Array.isArray(range) ||
      range.length !== 2 ||
      !Number.isInteger(range[0]) ||
      !Number.isInteger(range[1]) ||
      range[0] < 100 ||
      range[1] > MAX_SETTLE_STATUS ||
      range[0] > range[1]
    ) {
      throw new Error(
        `"settleStatuses"[${i}] must be [low, high] with 100 <= low <= high <= ${MAX_SETTLE_STATUS}`
      );
    }
    return [range[0], range[1]] as StatusRange;
  });
}
