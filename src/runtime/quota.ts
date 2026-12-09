/**
 * The installation's core rate limit as GitHub reports it, shared by everything in the broker that reads GitHub
 * (software-factory#530, 2026-12-06: 11 minutes at 0 failed every reconcile and two finished executions).
 *
 * Below `reserveFraction` of the window, non-essential reads (the ops agent's observation pass, the runner fallback's
 * variable lookups, reconcile passes of idle repositories) are deferred until the reset time GitHub reports, so the
 * steps that must not fail (publication, merges, status comments of running tasks) still have requests left.
 */
export const lowFraction = 0.2, reserveFraction = 0.1;
export class QuotaReserve {
  private window: { reset: number; limit: number; remaining: number; logged: boolean } | undefined;
  constructor(private now: () => number = Date.now, private log: (line: Record<string, unknown>) => void = line => console.log(JSON.stringify(line))) {}
  /** The latest core window GitHub reported; a report for an older window than the known one is ignored. */
  observe(used: number, remaining: number, resetSeconds: number) {
    const known = this.window;
    if (known && known.reset > resetSeconds) return;
    if (known && known.reset === resetSeconds) { known.remaining = Math.min(known.remaining, remaining); known.limit = Math.max(known.limit, used + remaining); }
    else this.window = { reset: resetSeconds, limit: used + remaining, remaining, logged: false };
    const w = this.window!;
    if (w.limit > 0 && w.remaining < w.limit * reserveFraction && !w.logged) {
      w.logged = true;
      this.log({ event: 'github-quota-reserve', window: windowName('core', w.reset), remaining: w.remaining, limit: w.limit, until: new Date(w.reset * 1000).toISOString() });
    }
  }
  /** True while the core window is under the reserve and has not reset yet. */
  deferred(): boolean {
    const w = this.window;
    return !!w && w.limit > 0 && w.remaining < w.limit * reserveFraction && this.now() < w.reset * 1000;
  }
  /** When the deferral ends (epoch milliseconds), or null when none applies. */
  until(): number | null { return this.deferred() ? this.window!.reset * 1000 : null; }
  /** An identifier of the current limit window for "once per window" decisions. */
  windowId(): number { return this.window && this.now() < this.window.reset * 1000 ? this.window.reset : Math.floor(this.now() / 3600000) * 3600; }
}
export const windowName = (resource: string, resetSeconds: number) => `${resource}@${new Date(resetSeconds * 1000).toISOString().slice(11, 16)}`;
export const quota = new QuotaReserve();

/**
 * The reset time (epoch milliseconds) when `error` is a GitHub answer that says the rate limit is used up
 * (403 or 429 with `x-ratelimit-remaining: 0`); null for every other error, a 403 for permissions included.
 */
export function rateLimitReset(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const { status, response } = error as { status?: unknown; response?: { headers?: Record<string, unknown> } };
  if (status !== 403 && status !== 429) return null;
  const headers = response?.headers ?? {};
  if (String(headers['x-ratelimit-remaining']) !== '0') return null;
  const reset = Number(headers['x-ratelimit-reset']);
  return Number.isFinite(reset) && reset > 0 ? reset * 1000 : null;
}

/** Safety margin after the reset time, and the longest single wait (one limit window plus five minutes). */
export const quotaMarginMs = 5000, quotaMaxWaitMs = 65 * 60000;
/**
 * What an exhausted GitHub limit looks like: the primary limit (403 or 429 with `x-ratelimit-remaining: 0`, see
 * `rateLimitReset`) or a secondary limit (403 or 429 with `retry-after`). `resetAt` is epoch milliseconds, `resource`
 * the limit's resource name (`core` where GitHub does not say). Null for every other error.
 */
export function quotaExhausted(error: unknown, now: number = Date.now()): { resetAt: number; resource: string } | null {
  const primary = rateLimitReset(error);
  const { response } = (error ?? {}) as { response?: { headers?: Record<string, unknown> } };
  const headers = response?.headers ?? {};
  const resource = typeof headers['x-ratelimit-resource'] === 'string' && headers['x-ratelimit-resource'] ? headers['x-ratelimit-resource'] : 'core';
  if (primary !== null) return { resetAt: primary, resource };
  const { status } = (error ?? {}) as { status?: unknown };
  if (status !== 403 && status !== 429) return null;
  const retry = Number(headers['retry-after']);
  return Number.isFinite(retry) && retry > 0 ? { resetAt: now + retry * 1000, resource: 'secondary' } : null;
}
/** How long to wait for a reset time: until then plus a small margin, at most 65 minutes. */
export const quotaWaitMs = (resetAt: number, now: number = Date.now()) => Math.min(Math.max(resetAt - now, 0) + quotaMarginMs, quotaMaxWaitMs);

/**
 * The broker-wide pause of GitHub work (software-factory#588): set when GitHub says the quota is used up. While it lasts
 * the scoped GitHub clients send no request and the reconcile schedule starts no pass.
 */
export class GitHubPause {
  private until_ = 0;
  constructor(private now: () => number = Date.now) {}
  /** Pauses until `untilMs` (epoch milliseconds); never shortens a pause. */
  pause(untilMs: number) { if (untilMs > this.until_) this.until_ = untilMs; }
  /** The end of the pause (epoch milliseconds), or null when none applies. */
  until(): number | null { return this.now() < this.until_ ? this.until_ : null; }
}
export const githubPause = new GitHubPause();

/** The error the scoped clients throw while paused instead of sending a request; it reads as an exhausted primary limit. */
export function pausedError(untilMs: number) {
  return Object.assign(new Error('GITHUB_QUOTA_PAUSED'), { status: 403,
    response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(untilMs / 1000)) } } });
}

interface WaitOptions { pause?: GitHubPause; now?: () => number; sleep?: (ms: number) => Promise<void>; log?: (line: Record<string, unknown>) => void;
  /** Called before the wait starts (the broker starts serving its HTTP API there). */
  waiting?: () => Promise<void> | void }
/**
 * Runs a startup step; when GitHub answers that the quota is used up, logs `factory-github-quota-wait`, waits for the
 * reset (plus a margin, at most 65 minutes) and runs the step again. Every other error is thrown unchanged.
 */
export async function untilQuota<T>(step: string, run: () => Promise<T>, options: WaitOptions = {}): Promise<T> {
  const pause = options.pause ?? githubPause, now = options.now ?? Date.now, sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const log = options.log ?? (line => console.log(JSON.stringify(line)));
  for (;;) {
    try { return await run(); } catch (error) {
      const exhausted = quotaExhausted(error, now());
      if (!exhausted) throw error;
      const wait = quotaWaitMs(exhausted.resetAt, now());
      pause.pause(now() + wait);
      log({ event: 'factory-github-quota-wait', step, resource: exhausted.resource, resetAt: new Date(exhausted.resetAt).toISOString(), waitSeconds: Math.ceil(wait / 1000) });
      await options.waiting?.();
      await sleep(wait);
    }
  }
}
