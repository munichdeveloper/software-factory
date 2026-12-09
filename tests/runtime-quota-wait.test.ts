import { afterEach, expect, it, vi } from 'vitest';
import { GitHubPause, quotaExhausted, quotaMaxWaitMs, quotaWaitMs, untilQuota } from '../src/runtime/quota.js';
import { startReconcileSchedule } from '../src/runtime/schedule.js';
import { QueueBoard } from '../src/runtime/queue.js';
import type { RuntimeBinding } from '../src/runtime/server.js';
import type { RuntimeStore } from '../src/runtime/store.js';
import { config, MemoryGitHub } from './helpers.js';
import { StaticPlanner } from '../src/llm/provider.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const exhausted = (resetSeconds: number, status = 403) => Object.assign(new Error('rate limit'), { status,
  response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSeconds), 'x-ratelimit-resource': 'core' } } });

it('recognises primary and secondary limits and caps the wait at 65 minutes', () => {
  expect(quotaExhausted(exhausted(2000), 0)).toEqual({ resetAt: 2000000, resource: 'core' });
  expect(quotaExhausted(Object.assign(new Error('x'), { status: 429, response: { headers: { 'retry-after': '30' } } }), 1000)).toEqual({ resetAt: 31000, resource: 'secondary' });
  expect(quotaExhausted(Object.assign(new Error('x'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '4999' } } }))).toBeNull();
  expect(quotaExhausted(new Error('boom'))).toBeNull();
  expect(quotaWaitMs(10 * 3600000, 0)).toBe(quotaMaxWaitMs);
});

it('waits for the reset at startup, logs one line and retries the step', async () => {
  let clock = 1_000_000; const log: Record<string, unknown>[] = [], slept: number[] = [];
  const pause = new GitHubPause(() => clock);
  const step = vi.fn(async () => { if (step.mock.calls.length === 1) throw exhausted(1100); return 'ok'; });
  const waiting = vi.fn();
  const result = await untilQuota('bind owner/repo', step, { pause, now: () => clock, log: l => log.push(l), waiting,
    sleep: async ms => { slept.push(ms); expect(pause.until()).not.toBeNull(); clock += ms; } });
  expect(result).toBe('ok'); expect(step).toHaveBeenCalledTimes(2); expect(waiting).toHaveBeenCalledTimes(1);
  expect(slept).toEqual([105000]);
  expect(log).toEqual([{ event: 'factory-github-quota-wait', step: 'bind owner/repo', resource: 'core', resetAt: new Date(1_100_000).toISOString(), waitSeconds: 105 }]);
  expect(pause.until()).toBeNull();
});

it('does not swallow any other startup error', async () => {
  const sleep = vi.fn(async () => {});
  await expect(untilQuota('bind', async () => { throw Object.assign(new Error('REPOSITORY_ID_MISMATCH'), { status: 404 }); }, { sleep, log: () => {} })).rejects.toThrow('REPOSITORY_ID_MISMATCH');
  await expect(untilQuota('bind', async () => { throw Object.assign(new Error('forbidden'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '10' } } }); }, { sleep, log: () => {} })).rejects.toThrow('forbidden');
  expect(sleep).not.toHaveBeenCalled();
});

it('a reconcile pass stops on a quota error, sends nothing before the reset and fails no task', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-07T17:00:00Z'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const resetAt = Date.now() + 600000, pause = new GitHubPause();
  const cfg = config(); cfg.execution.engine = 'temporal';
  const bindings = [1, 2].map(id => ({ repository: { repositoryId: id, github: new MemoryGitHub(), config: async () => cfg }, controller: { observations: vi.fn(async () => []) }, planner: new StaticPlanner() }) as unknown as RuntimeBinding);
  const tryLocked = vi.fn(async () => { throw exhausted(Math.floor(resetAt / 1000)); });
  const failed = vi.fn(), monitor = { failed: vi.fn(async () => {}) }, queue = new QueueBoard(undefined, 60); queue.failed = failed;
  queue.githubPausedUntil = () => pause.until();
  const schedule = startReconcileSchedule(bindings, { store: { tryLocked } as unknown as RuntimeStore, queue, monitor: monitor as never }, 60000, { pause });
  await vi.advanceTimersByTimeAsync(60000);
  expect(tryLocked).toHaveBeenCalledTimes(1); // the second repository was not tried
  expect(failed).not.toHaveBeenCalled(); expect(monitor.failed).not.toHaveBeenCalled();
  expect(warn.mock.calls.map(c => JSON.parse(c[0] as string).event)).toEqual(['factory-github-quota-wait']);
  expect(queue.view([]).githubPausedUntil).toBe(new Date(pause.until()!).toISOString());
  expect(schedule.nudge(1)).toBe(true); await vi.advanceTimersByTimeAsync(1000);
  await vi.advanceTimersByTimeAsync(500000);
  expect(tryLocked).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60000); // past the reset: the next pass runs
  expect(tryLocked).toHaveBeenCalledTimes(2);
  expect(queue.view([]).githubPausedUntil).toBeNull();
  await schedule.stop();
});
