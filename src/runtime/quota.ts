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
