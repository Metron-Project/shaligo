/**
 * @typedef {object} RateLimitCounter
 * @property {number} limit - Total requests allowed in this window.
 * @property {number} remaining - Requests remaining in the current window.
 * @property {Date} resetAt - When the counter resets.
 */

/**
 * @typedef {object} RateLimitStatus
 * @property {RateLimitCounter|null} burst - Null until a response has been seen.
 * @property {RateLimitCounter|null} sustained - Null until a response has been seen.
 */

// Tracks the two independent counters described in the Metron rate-limit
// scheme: a short "burst" window and a longer "sustained" window.
// https://github.com/Metron-Project/metron/blob/master/api/RATELIMIT.md
export class RateLimitTracker {
  constructor() {
    /** @type {RateLimitCounter|null} */
    this.burst = null;
    /** @type {RateLimitCounter|null} */
    this.sustained = null;
  }

  /** @param {Headers} headers */
  update(headers) {
    this.burst = this._readCounter(headers, 'burst') ?? this.burst;
    this.sustained = this._readCounter(headers, 'sustained') ?? this.sustained;
  }

  /**
   * Restores previously-captured counters, e.g. from `getRateLimitStatus()`
   * persisted somewhere and read back later. Lets a caller that can't keep a
   * `MetronClient` instance alive between requests — a stateless server
   * handler, most commonly — still get proactive throttling instead of
   * discovering the limit by hitting it. `resetAt` may be a `Date` or an ISO
   * string, since a round-trip through storage almost always serializes it.
   * A counter with a missing or unparseable `resetAt` or `remaining` is
   * dropped (treated as unknown) rather than restored.
   * @param {RateLimitStatus} [status]
   */
  restore(status) {
    this.burst = normalizeCounter(status?.burst);
    this.sustained = normalizeCounter(status?.sustained);
  }

  /**
   * @param {Headers} headers
   * @param {'burst'|'sustained'} kind
   * @returns {RateLimitCounter|null}
   */
  _readCounter(headers, kind) {
    const limit = headers.get(`x-ratelimit-${kind}-limit`);
    const remaining = headers.get(`x-ratelimit-${kind}-remaining`);
    const reset = headers.get(`x-ratelimit-${kind}-reset`);
    if (limit === null || remaining === null || reset === null) return null;
    return {
      limit: Number(limit),
      remaining: Number(remaining),
      resetAt: new Date(Number(reset) * 1000),
    };
  }

  // Sustained is checked first since it takes far longer to recover from;
  // there is no point reporting a short burst wait if the sustained
  // counter is also exhausted. A counter whose reset instant has already
  // passed is skipped, so `kind` always names the counter `wait` came from.
  /**
   * @param {number} [now]
   * @returns {{ wait: number, kind: 'burst'|'sustained'|undefined }} `wait` is
   *   milliseconds to wait before the next request (0 if none); `kind` is the
   *   counter driving that wait, or undefined when `wait` is 0.
   */
  msUntilAvailable(now = Date.now()) {
    for (const kind of /** @type {const} */ (['sustained', 'burst'])) {
      const counter = this[kind];
      if (counter && counter.remaining <= 0) {
        const wait = counter.resetAt.getTime() - now;
        if (wait > 0) return { wait, kind };
      }
    }
    return { wait: 0, kind: undefined };
  }

  /**
   * Which counter is currently exhausted and not yet reset, if any. Uses the
   * same check as `msUntilAvailable()`, so the two never disagree.
   * @param {number} [now]
   * @returns {'burst'|'sustained'|undefined}
   */
  exhaustedLimitType(now = Date.now()) {
    return this.msUntilAvailable(now).kind;
  }
}

// Restored state usually comes back from storage (JSON, a cache, a DB row),
// so nothing about its shape can be trusted. A counter that can't be read is
// dropped rather than kept: an Invalid Date or NaN `remaining` would make
// `msUntilAvailable()` compute NaN, and `NaN > 0` is false, which would
// silently turn throttling off for that counter.
/**
 * @param {unknown} counter
 * @returns {RateLimitCounter|null}
 */
function normalizeCounter(counter) {
  if (!counter || typeof counter !== 'object') return null;
  const { limit, remaining, resetAt } = /** @type {Record<string, unknown>} */ (counter);

  const remainingNum = toFiniteNumber(remaining);
  if (remainingNum === undefined) return null;

  let resetDate;
  if (resetAt instanceof Date) resetDate = resetAt;
  else if (typeof resetAt === 'string') resetDate = new Date(resetAt);
  else return null;
  if (Number.isNaN(resetDate.getTime())) return null;

  return { limit: Number(limit), remaining: remainingNum, resetAt: resetDate };
}

// `Number()` alone would turn null, '' and whitespace into 0, which for
// `remaining` would invent an exhausted counter out of missing data.
/**
 * @param {unknown} value
 * @returns {number|undefined}
 */
function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}
