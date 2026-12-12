import { MetronApiError, MetronRateLimitError } from './errors.js';
import { RateLimitTracker } from './rateLimiter.js';
import { buildResources } from './resources.js';
import { abortable, sleep } from './util.js';

/** @typedef {import('./rateLimiter.js').RateLimitStatus} RateLimitStatus */
/** @typedef {import('./types.js').ArcApi} ArcApi */
/** @typedef {import('./types.js').CharacterApi} CharacterApi */
/** @typedef {import('./types.js').CreatorApi} CreatorApi */
/** @typedef {import('./types.js').ImprintApi} ImprintApi */
/** @typedef {import('./types.js').IssueApi} IssueApi */
/** @typedef {import('./types.js').PublisherApi} PublisherApi */
/** @typedef {import('./types.js').RoleApi} RoleApi */
/** @typedef {import('./types.js').SeriesApi} SeriesApi */
/** @typedef {import('./types.js').SeriesTypeApi} SeriesTypeApi */
/** @typedef {import('./types.js').TeamApi} TeamApi */
/** @typedef {import('./types.js').UniverseApi} UniverseApi */

const DEFAULT_BASE_URL = 'https://metron.cloud';

/**
 * @typedef {object} RequestOptions
 * @property {AbortSignal} [signal] - Aborts the in-flight `fetch`, or a pending proactive/retry wait, with the same `AbortError` `fetch` itself throws. Passed down from every resource method (`client.issue.get(id, { signal })`, etc.) and from `request()`/`paginate()` directly.
 */

/**
 * @typedef {object} OnThrottleInfo
 * @property {'proactive'|'retry'} reason - `'proactive'` when this request has not been sent yet and must wait first: an earlier response showed a counter exhausted, or another request on this client got a 429 whose `Retry-After` has not passed. `'retry'` when this request itself just got a 429 and is waiting out its `Retry-After`.
 * @property {number} waitMs - How long the client is about to sleep.
 * @property {string} url - The request URL being waited on.
 * @property {number} [attempt] - The retry attempt number that got the 429; only present for `reason: 'retry'`.
 * @property {'burst'|'sustained'} [limitType] - Which counter is driving the wait, when known.
 */

/**
 * @callback OnThrottleCallback
 * @param {OnThrottleInfo} info
 * @returns {void|Promise<void>}
 */

/**
 * @callback OnResponseCallback
 * @param {object} info
 * @param {string} info.url - The full URL that was requested (including query string).
 * @param {Response} info.response - The raw `fetch` response, as a clone: its body is still unread, so the callback can call `.json()`/`.text()` and inspect `.headers`/`.status` without affecting the client. Fired for every response received, including 429s that get retried and non-2xx errors. Read the clone or cancel it (`response.body?.cancel()`, not awaited: on Node's fetch a cancel on a cloned body may never settle) so it isn't left holding its buffered body until it is garbage-collected.
 * @param {number} info.attempt - Zero-based attempt number for this request (increments on 429 retries).
 * @returns {void|Promise<void>}
 */

/**
 * @typedef {object} MetronClientOptions
 * @property {string} token - Knox API token, generated from your account settings at metron.cloud.
 * @property {string} [baseUrl] - Override for testing against a different host.
 * @property {string} [userAgent]
 * @property {boolean} [autoThrottle] - Proactively pause before a request would exceed the tracked rate limit. Default true. Turning it off skips only the counter-based wait: requests still go out one at a time, and a 429's `Retry-After` is still waited out before this client sends anything else.
 * @property {number} [maxRetries] - Max retries on a 429 response before throwing MetronRateLimitError. Default 3.
 * @property {RateLimitStatus} [rateLimitStatus] - Previously-captured counters (from `getRateLimitStatus()`) to seed this client with. A fresh client otherwise starts with no rate-limit history, so `autoThrottle` can't help until its first response — this lets a caller that creates a short-lived `MetronClient` per request (rather than keeping one alive) persist the counters between calls and still throttle proactively instead of finding the limit by hitting it.
 * @property {OnThrottleCallback} [onThrottle] - Called immediately before the client sleeps for a rate limit, proactively or after a 429. A wait like this can run from seconds to minutes with nothing else observable happening — this is the hook for logging/UI feedback so it doesn't look indistinguishable from a hang. Purely informational: the client does not await it, and anything it throws (or an async hook rejects with) is ignored, so it can never fail the request.
 * @property {OnResponseCallback} [onResponse] - Called with the requested URL and the raw response for every response received, before the client processes it. The way for a parent app to log or capture exactly which endpoint was hit and what came back. May be async; the client awaits it, and if it throws, the request fails with that error. The request's `signal` cuts this await short too (rejecting with an `AbortError`), though the hook itself keeps running in the background.
 */

// Client for the read-only (list/retrieve) surface of the Metron API,
// authenticating with a Knox API token and honoring the rate-limit scheme
// described at https://github.com/Metron-Project/metron/blob/master/api/RATELIMIT.md
//
// A client sends one request at a time, however many callers use it at once.
// The rate-limit counters only describe the API's state as of the last
// response, so they can only gate the next request if that request is sent
// after the last response arrived. Requests sent side by side all see the
// same stale `remaining`, and requests that all slept until the same reset
// instant all wake and fire together, while the burst window frees only a
// slot or two at that instant. Both turn into bursts of 429s.
export class MetronClient {
  /** @param {MetronClientOptions} options */
  constructor({
    token,
    baseUrl = DEFAULT_BASE_URL,
    userAgent = 'shaligo/1.0 (+https://github.com/Metron-Project/shaligo)',
    autoThrottle = true,
    maxRetries = 3,
    rateLimitStatus,
    onThrottle,
    onResponse,
    // A zero-arg call falls through to the friendly runtime check below
    // rather than a native "cannot destructure" TypeError; `token` still
    // shows as required in the published types, since that's the real
    // contract for callers.
  } = /** @type {MetronClientOptions} */ ({})) {
    if (!token) {
      throw new Error('MetronClient requires an API token (see constructor options)');
    }

    this.token = token;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.userAgent = userAgent;
    this.autoThrottle = autoThrottle;
    this.maxRetries = maxRetries;
    this.onThrottle = onThrottle;
    this.onResponse = onResponse;
    this.rateLimiter = new RateLimitTracker();
    if (rateLimitStatus) {
      this.rateLimiter.restore(rateLimitStatus);
    }
    // Settles when the last request queued so far has finished sending; see `_takeTurn()`.
    /** @private @type {Promise<void>} */
    this._queueTail = Promise.resolve();
    // When the last 429's `Retry-After` runs out (ms since the epoch); nothing is sent before then.
    /** @private */
    this._retryAt = 0;
    // Whether the latest response was a 429. Its `Retry-After` then decides the wait, not the counters.
    /** @private */
    this._lastResponseThrottled = false;

    const resources = buildResources(this);
    this.arc = /** @type {ArcApi} */ (resources.arc);
    this.character = /** @type {CharacterApi} */ (resources.character);
    this.creator = /** @type {CreatorApi} */ (resources.creator);
    this.imprint = /** @type {ImprintApi} */ (resources.imprint);
    this.issue = /** @type {IssueApi} */ (resources.issue);
    this.publisher = /** @type {PublisherApi} */ (resources.publisher);
    this.role = /** @type {RoleApi} */ (resources.role);
    this.series = /** @type {SeriesApi} */ (resources.series);
    this.seriesType = /** @type {SeriesTypeApi} */ (resources.seriesType);
    this.team = /** @type {TeamApi} */ (resources.team);
    this.universe = /** @type {UniverseApi} */ (resources.universe);
  }

  /**
   * Last known state of both rate-limit counters, as reported by the most
   * recent response. Each counter is null until a request has been made.
   * @returns {RateLimitStatus}
   */
  getRateLimitStatus() {
    return { burst: this.rateLimiter.burst, sustained: this.rateLimiter.sustained };
  }

  /**
   * Issue a GET request against a Metron API path, e.g. `/api/series/`.
   * Prefer the resource namespaces (`client.series.list(...)`, etc.) for
   * the built-in endpoints; this is the low-level primitive they're built on.
   * @param {string} path
   * @param {Record<string, string|number|boolean|undefined|null>} [params]
   * @param {RequestOptions} [options]
   * @returns {Promise<any>}
   */
  request(path, params = {}, options = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    return this._requestUrl(url.toString(), options);
  }

  /**
   * Async generator yielding every result across all pages of a list
   * endpoint, sleeping/retrying as needed between page requests so callers
   * never have to think about the rate limit themselves.
   * @param {string} path
   * @param {Record<string, string|number|boolean|undefined|null>} [params]
   * @param {RequestOptions} [options]
   * @returns {AsyncGenerator<any>}
   */
  async *paginate(path, params = {}, options = {}) {
    let nextUrl;
    let page = await this.request(path, params, options);
    for (const item of page.results ?? []) yield item;
    nextUrl = page.next;

    while (nextUrl) {
      page = await this._requestUrl(nextUrl, options);
      for (const item of page.results ?? []) yield item;
      nextUrl = page.next;
    }
  }

  /**
   * @private
   * @param {string} urlString
   * @param {RequestOptions} [options]
   * @returns {Promise<any>}
   */
  async _requestUrl(urlString, options = {}) {
    const { signal } = options;
    const endTurn = await this._takeTurn(signal);
    try {
      for (let attempt = 0; ; attempt += 1) {
        await this._waitBeforeSending(urlString, attempt, signal);

        const response = await fetch(urlString, {
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/json',
            'User-Agent': this.userAgent,
          },
          signal,
        });

        this.rateLimiter.update(response.headers);
        const throttled = response.status === 429;
        const retryAfter = throttled ? Number(response.headers.get('retry-after')) || undefined : undefined;
        this._lastResponseThrottled = throttled;
        if (throttled) {
          // Applies to the whole client, not just this request: whatever is sent
          // next, a retry or another caller's request, waits it out first.
          this._retryAt = Date.now() + (retryAfter ?? 1) * 1000;
        } else {
          // The counters are up to date again, so the next request can be
          // checked against them. A 429 keeps the turn for its retries.
          endTurn();
        }

        if (this.onResponse) {
          await abortable(Promise.resolve(this.onResponse({ url: urlString, response: response.clone(), attempt })), signal);
        }

        if (throttled) {
          if (attempt >= this.maxRetries) {
            throw new MetronRateLimitError('Metron API rate limit exceeded and max retries reached', {
              status: response.status,
              body: await safeParseBody(response),
              url: urlString,
              retryAfter,
              limitType: this.rateLimiter.exhaustedLimitType(),
            });
          }
          // Release the unread 429 body now rather than holding its connection
          // and buffer through the wait until garbage collection gets to it.
          // Not awaited: on Node's fetch, cancelling one side of a `clone()`d
          // body (and there is one whenever `onResponse` is set) returns a
          // promise that never settles unless the other side is read.
          response.body?.cancel().catch(() => {});
          continue;
        }

        if (!response.ok) {
          throw new MetronApiError(`Metron API request failed with status ${response.status}`, {
            status: response.status,
            body: await safeParseBody(response),
            url: urlString,
          });
        }

        return response.json();
      }
    } finally {
      endTurn();
    }
  }

  /**
   * Waits until every request queued on this client before this one has been
   * sent and answered, then returns a function that lets the next one go.
   * The function may be called more than once. Aborting `signal` while
   * waiting takes this request out of the queue without holding up the ones
   * behind it.
   * @private
   * @param {AbortSignal} [signal]
   * @returns {Promise<() => void>}
   */
  async _takeTurn(signal) {
    const previous = this._queueTail;
    /** @type {() => void} */
    let endTurn = () => {};
    const ended = new Promise((resolve) => {
      endTurn = () => resolve(undefined);
    });
    // The next request waits for `previous` as well as this turn, so ending
    // this turn early (on an abort) can never let it overtake `previous`.
    this._queueTail = previous.then(() => ended);
    try {
      await abortable(previous, signal);
    } catch (err) {
      endTurn();
      throw err;
    }
    return endTurn;
  }

  /**
   * Sleeps for as long as the latest response says to before sending. Runs
   * before every attempt, retries included, and only once this request has
   * its turn, so it always reads the counters the previous response left.
   * After a 429, its `Retry-After` alone decides the wait: the server says
   * exactly when to try again, and the counters' reset time can lie further
   * out than that. Otherwise the wait is the counters' (with `autoThrottle`),
   * or what is left of an earlier 429's `Retry-After` if that is longer.
   * @private
   * @param {string} urlString
   * @param {number} attempt
   * @param {AbortSignal} [signal]
   */
  async _waitBeforeSending(urlString, attempt, signal) {
    const now = Date.now();
    let waitMs = Math.max(0, this._retryAt - now);
    let limitType = this.rateLimiter.exhaustedLimitType(now);
    if (this.autoThrottle && !this._lastResponseThrottled) {
      const { wait, kind } = this.rateLimiter.msUntilAvailable(now);
      // Small buffer past the reset instant to avoid clock-skew edge cases.
      if (wait > 0 && wait + 250 > waitMs) {
        waitMs = wait + 250;
        limitType = kind;
      }
    }
    if (waitMs <= 0) {
      signal?.throwIfAborted();
      return;
    }
    if (attempt > 0) {
      this._notifyThrottle({ reason: 'retry', waitMs, url: urlString, attempt: attempt - 1, limitType });
    } else {
      this._notifyThrottle({ reason: 'proactive', waitMs, url: urlString, limitType });
    }
    await sleep(waitMs, signal);
  }

  // `onThrottle` is purely informational, so a broken hook must not fail a
  // request that would otherwise have recovered after the wait, and an async
  // hook's rejection must not go unhandled (which terminates Node 15+ by
  // default). Errors from it are deliberately swallowed.
  /**
   * @private
   * @param {OnThrottleInfo} info
   */
  _notifyThrottle(info) {
    if (!this.onThrottle) return;
    try {
      const result = /** @type {unknown} */ (this.onThrottle(info));
      if (result && typeof (/** @type {any} */ (result).then) === 'function') {
        /** @type {PromiseLike<unknown>} */ (result).then(undefined, () => {});
      }
    } catch {
      // Ignored; see above.
    }
  }
}

/** @param {Response} response */
async function safeParseBody(response) {
  try {
    return await response.clone().json();
  } catch {
    return response.clone().text();
  }
}
