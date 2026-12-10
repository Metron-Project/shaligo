export { MetronClient } from './src/client.js';
export { MetronApiError, MetronRateLimitError } from './src/errors.js';

// Type-only re-exports so TypeScript consumers can
// `import type { OnThrottleCallback } from 'shaligo'` (the package's
// `exports` map rules out deep imports into src/ or dist/src/).
/** @typedef {import('./src/client.js').MetronClientOptions} MetronClientOptions */
/** @typedef {import('./src/client.js').RequestOptions} RequestOptions */
/** @typedef {import('./src/client.js').OnThrottleCallback} OnThrottleCallback */
/** @typedef {import('./src/client.js').OnThrottleInfo} OnThrottleInfo */
/** @typedef {import('./src/client.js').OnResponseCallback} OnResponseCallback */
/** @typedef {import('./src/rateLimiter.js').RateLimitStatus} RateLimitStatus */
/** @typedef {import('./src/rateLimiter.js').RateLimitCounter} RateLimitCounter */
