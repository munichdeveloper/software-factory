import { describe, expect, it } from 'vitest';
import { GitHubUsage } from '../src/runtime/github-app.js';
import { QuotaReserve, rateLimitReset } from '../src/runtime/quota.js';
import { RunnerFallback, type RunnerRepositoryPort } from '../src/runtime/runners.js';

const reset = 1794499586; // 16:06 UTC
const headers = (used: number, limit = 5000, at = reset) => ({ 'x-ratelimit-used': String(used), 'x-ratelimit-remaining': String(limit - used), 'x-ratelimit-reset': String(at), 'x-ratelimit-resource': 'core' });
const route = 'GET /repos/{owner}/{repo}/issues';
function usage(clock = { ms: reset * 1000 - 3600000 }) {
  const lines: Record<string, unknown>[] = [], reserve = new QuotaReserve(() => clock.ms, line => lines.push(line));
  return { lines, reserve, clock, usage: new GitHubUsage(reserve, line => lines.push(line), () => clock.ms) };
}

describe('foreign share of the limit window', () => {
  it('is the growth of used minus the broker\'s own counted requests in the interval', () => {
    const { usage: u } = usage();
    u.record(route, headers(100));                 // first request: used was 99 before it
    u.record(route, headers(101));
    u.record(route, headers(150));                 // 48 requests of other users in between
    u.record(route, headers(150), undefined, true); // 304: not counted by GitHub, not counted as own
    expect(u.flush()).toMatchObject({ event: 'github-requests', total: 4, notModified: 1, foreign: { 'core@16:06': 48 } });
    u.record(route, headers(160));                  // next interval: +10 of which 1 is ours (150 to 160)
    expect(u.flush()).toMatchObject({ foreign: { 'core@16:06': 9 } });
  });
  it('is zero when the broker explains the whole growth and never negative', () => {
    const { usage: u } = usage();
    u.record(route, headers(10)); u.record(route, headers(11)); u.record(route, headers(11));
    expect(u.flush()).toMatchObject({ foreign: { 'core@16:06': 0 } });
  });
});

describe('github-quota-low', () => {
  it('is written once per window under 20 % with own and foreign share', () => {
    const { usage: u, lines } = usage();
    u.record(route, headers(3000)); u.record(route, headers(3500));
    expect(lines.filter(l => l.event === 'github-quota-low')).toEqual([]);
    u.record(route, headers(4100)); u.record(route, headers(4200)); u.record(route, headers(4300));
    expect(lines.filter(l => l.event === 'github-quota-low')).toEqual([{ event: 'github-quota-low', window: 'core@16:06', remaining: 900, limit: 5000, own: 3, foreign: 1098 }]);
    u.record(route, headers(10, 5000, reset + 3600));
    u.record(route, headers(4500, 5000, reset + 3600));
    expect(lines.filter(l => l.event === 'github-quota-low')).toHaveLength(2);
  });
});

describe('quota reserve', () => {
  it('defers below 10 % once per window and ends at the reset time GitHub reports', () => {
    const { usage: u, reserve, clock, lines } = usage();
    u.record(route, headers(4400)); u.record(route, headers(4499));
    expect(reserve.deferred()).toBe(false);
    u.record(route, headers(4501)); u.record(route, headers(4600));
    expect(reserve.deferred()).toBe(true); expect(reserve.until()).toBe(reset * 1000);
    expect(lines.filter(l => l.event === 'github-quota-reserve')).toEqual([{ event: 'github-quota-reserve', window: 'core@16:06', remaining: 499, limit: 5000, until: new Date(reset * 1000).toISOString() }]);
    clock.ms = reset * 1000 - 1; expect(reserve.deferred()).toBe(true);
    clock.ms = reset * 1000; expect(reserve.deferred()).toBe(false);
    // The next window starts full: no deferral, and a new deferral is logged again.
    u.record(route, headers(5, 5000, reset + 3600)); expect(reserve.deferred()).toBe(false);
    u.record(route, headers(4800, 5000, reset + 3600)); expect(reserve.deferred()).toBe(true);
    expect(lines.filter(l => l.event === 'github-quota-reserve')).toHaveLength(2);
  });
  it('ignores other resources than core', () => {
    const { usage: u, reserve } = usage();
    u.record('POST /graphql', { ...headers(4900), 'x-ratelimit-resource': 'graphql' });
    expect(reserve.deferred()).toBe(false);
  });
});

describe('rateLimitReset', () => {
  const error = (status: number, h: Record<string, string>) => Object.assign(new Error('x'), { status, response: { headers: h } });
  it('knows a rate-limit 403 by x-ratelimit-remaining 0 and nothing else', () => {
    expect(rateLimitReset(error(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }))).toBe(reset * 1000);
    expect(rateLimitReset(error(403, { 'x-ratelimit-remaining': '17', 'x-ratelimit-reset': String(reset) }))).toBeNull();
    expect(rateLimitReset(error(403, {}))).toBeNull();
    expect(rateLimitReset(error(500, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }))).toBeNull();
    expect(rateLimitReset(new Error('x'))).toBeNull();
  });
});

describe('runner fallback under the reserve', () => {
  const repo = (id: number, failing: boolean) => ({ repositoryId: id, repository: `o/r${id}`, calls: 0,
    async isPrivate() { return true; },
    async variable() { this.calls++; if (failing) throw Object.assign(new Error('x'), { status: 403 }); return null; } });
  it('skips its variable lookups while deferred and logs a repeated 403 once per repository and window', async () => {
    const repos = [repo(1, true), repo(2, true)], logs: Record<string, unknown>[] = [];
    let deferred = false, window = 1;
    const fallback = new RunnerFallback(repos as unknown as RunnerRepositoryPort[], { log: l => logs.push(l), deferred: () => deferred, window: () => window });
    await fallback.switched(); await fallback.switched(); await fallback.pass();
    expect(logs.filter(l => l.event === 'runner-fallback-failed').map(l => [l.repositoryId, l.stage])).toEqual([[1, 'variable'], [2, 'variable']]);
    expect(repos[0]!.calls).toBe(3);
    deferred = true;
    await fallback.switched(); expect(await fallback.pass()).toBe('unchanged');
    expect(repos[0]!.calls).toBe(3);
    deferred = false; window = 2;
    await fallback.switched();
    expect(logs.filter(l => l.event === 'runner-fallback-failed')).toHaveLength(4);
  });
});
