// src/lib/campaigns/broadcasts/pacing.ts
// Keeps the broadcast engine's provider calls under Resend's rate limit. No I/O here.
//
// Resend's documented default is 2 requests per second per team (resend.com/docs/api-reference/introduction, "Rate
// limit"); nothing in this repo assumed a figure before Dec 9. One provider call every 600 ms (about 1.7 per second)
// leaves room for the other Hub email on the same key (the campaign engine, notifications).
//
// The pacer is per server instance: every broadcast worked in one instance shares it, and so does the cron tick, which
// works all broadcasts one after another in one invocation. Two staff tabs can land on two instances, so it is not a
// global guarantee. The backstop is that a 429 is now a deferral (run.ts): a collision costs a short delay, not a
// failed row.

/** Milliseconds between two provider calls from one server instance. */
export const PROVIDER_INTERVAL_MS = 600
/** After a 429 the next call in this instance waits at least this long. */
export const RATE_LIMITED_PAUSE_MS = 2_000

export interface Pacer {
  /** Resolves when this caller may call the provider. Slots are reserved in call order, so concurrent callers queue. */
  wait(): Promise<void>
  /** Called after a 429: pushes the next slot out. */
  rateLimited(): void
}

export function createPacer(intervalMs: number, clock: () => number = () => Date.now(),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Pacer {
  let next = 0
  return {
    async wait() {
      const now = clock()
      const at = Math.max(now, next)
      next = at + intervalMs
      if (at > now) await sleep(at - now)
    },
    rateLimited() {
      next = Math.max(next, clock() + RATE_LIMITED_PAUSE_MS)
    },
  }
}

/** One per server instance, shared by every broadcast this instance works. */
export const sharedPacer: Pacer = createPacer(PROVIDER_INTERVAL_MS)
