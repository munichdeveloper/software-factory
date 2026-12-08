import { describe, expect, it } from 'vitest';
import type { AnalyticsCall, AnalyticsIssue } from '../src/runtime/analytics.js';
import { conflictMetrics } from '../src/runtime/conflicts.js';
import { waitEvents, type StoredRuntimeEvent } from '../src/runtime/events.js';
import type { Task } from '../src/state/reconstruct.js';

const from = new Date('2026-11-10T00:00:00Z'), to = new Date('2026-11-20T00:00:00Z');
const event = (over: Partial<StoredRuntimeEvent>): StoredRuntimeEvent => ({ id: 1, repository: 'owner/repo', key: 'k', type: 'pr_conflict', issueNumber: 1, taskVersion: 'v', executionId: null,
  at: '2026-11-15T10:00:00.000Z', recordedAt: '2026-11-15T10:00:00.000Z', data: {}, ...over });
const issue = (over: Partial<AnalyticsIssue & { repository: string }>): AnalyticsIssue & { repository: string } => ({ repository: 'owner/repo', issueNumber: 1, title: 't', state: 'closed',
  prNumber: 10, mergedAt: '2026-11-16T10:00:00.000Z', mergedBy: 'factory', ...over });
const call = (over: Partial<AnalyticsCall>): AnalyticsCall => ({ repository: 'owner/repo', step: 'coding', issueNumber: 1, prNumber: null, executionId: null, selection: 'router',
  routerChoice: null, routerProbability: null, agent: 'claude', model: 'm', effort: null, tokens: null, costUsd: 1, outcome: 'success', at: '2026-11-15T11:00:00.000Z', ...over });

describe('conflict metrics', () => {
  it('counts conflicts, resolutions, rework cost and start waits per repository', () => {
    const exec = 'a'.repeat(32);
    const events = [
      event({ issueNumber: 1, key: 'c1', data: { prNumber: 10, resolution: 'rework' } }),
      event({ issueNumber: 1, key: 'c2', data: { prNumber: 10, resolution: 'person' } }),
      event({ issueNumber: 2, key: 'c3', data: { prNumber: 11, resolution: 'regenerate' } }),
      event({ type: 'conflict_rework_run', key: 'r1', executionId: exec, data: { attempt: 1 } }),
      event({ type: 'start_wait_ended', key: 'w1', issueNumber: 5, data: { code: 'WAITS_FOR_PR_LIMIT', waitedMs: 600000 } }),
      event({ type: 'start_wait_ended', key: 'w2', issueNumber: 6, data: { code: 'WAITS_FOR_OVERLAP', waitedMs: 300000 } }),
      event({ type: 'start_wait_ended', key: 'w3', issueNumber: 7, data: { code: 'WAITS_FOR_OVERLAP', waitedMs: 60000 }, at: '2026-11-01T00:00:00.000Z' }),
      event({ repository: 'owner/other', key: 'o1', data: { prNumber: 3, resolution: 'person' } })
    ];
    const issues = [issue({}), issue({ issueNumber: 2, prNumber: 11 }), issue({ issueNumber: 3, prNumber: 12 }), // Closed pull requests are not stored on the issue (prNumber stays null): known from a call that names the pull request.
      issue({ issueNumber: 4, prNumber: null, mergedAt: null, mergedBy: null, outcome: 'abandoned', closedAt: '2026-11-17T00:00:00.000Z' }),
      issue({ issueNumber: 10, prNumber: null, mergedAt: null, mergedBy: null, outcome: 'abandoned', closedAt: '2026-11-17T00:00:00.000Z' }),
      issue({ issueNumber: 8, prNumber: null, mergedAt: null, mergedBy: null }), issue({ issueNumber: 9, prNumber: 14, mergedAt: '2026-10-01T00:00:00.000Z' })];
    const calls = [call({ issueNumber: 4, prNumber: 13, step: 'review', costUsd: 0 }), call({ issueNumber: 10, prNumber: null, costUsd: 0 }),
      call({ executionId: exec, costUsd: 1.5 }), call({ executionId: exec, step: 'review', costUsd: 0.25 }), call({ executionId: 'b'.repeat(32), costUsd: 9 })];
    const view = conflictMetrics(events, calls, issues, { from, to });
    const repo = view.repositories.find(r => r.repository === 'owner/repo')!;
    expect(repo.pullRequests).toEqual({ merged: 3, closed: 1, total: 4 });
    expect(repo.withConflict).toBe(2); expect(repo.conflictShare).toBe(0.5);
    expect(repo.resolved).toEqual({ regenerated: 1, rework: 1, person: 1 });
    expect(repo.conflictRework).toEqual({ runs: 1, costUsd: 1.75 });
    expect(repo.startWaits).toEqual({ prLimit: { count: 1, waitedMs: 600000 }, overlap: { count: 1, waitedMs: 300000 }, total: { count: 2, waitedMs: 900000 } });
    expect(view.repositories.map(r => r.repository)).toEqual(['owner/other', 'owner/repo']);
    expect(view.total.resolved.person).toBe(2);
    expect(view.target.conflictShare).toBe(0.1);
    expect(conflictMetrics(events, calls, issues, { from, to, repository: 'owner/other' }).repositories).toHaveLength(1);
  });
  it('is empty without events', () => {
    const view = conflictMetrics([], [], [], { from, to });
    expect(view.repositories).toEqual([]); expect(view.total.conflictShare).toBeNull();
  });
});

describe('start wait events', () => {
  const task = (n: number, version = 'v1'): Task => ({ issue: { number: n, state: 'open' }, version, hasOpenPR: false, executions: [] }) as unknown as Task;
  it('emits one event with the waiting time when a wait ends, and keeps a continuing wait', () => {
    const t0 = new Date('2026-11-15T10:00:00Z'), t1 = new Date('2026-11-15T10:10:00Z'), t2 = new Date('2026-11-15T10:25:00Z');
    const first = waitEvents([task(1)], new Map([[1, 'WAITS_FOR_OVERLAP']]), new Map(), t0);
    expect(first.events).toEqual([]);
    const again = waitEvents([task(1)], new Map([[1, 'WAITS_FOR_OVERLAP']]), first.next, t1);
    expect(again.events).toEqual([]); expect(again.next.get(1)?.at).toBe(t0.toISOString());
    const ended = waitEvents([task(1)], new Map([[1, null]]), again.next, t2);
    expect(ended.events).toHaveLength(1);
    expect(ended.events[0]).toMatchObject({ type: 'start_wait_ended', issueNumber: 1, data: { code: 'WAITS_FOR_OVERLAP', waitedMs: 25 * 60000 } });
    expect(ended.next.size).toBe(0);
  });
  it('keeps a wait for a task the run did not evaluate, and ends it when the task was evaluated otherwise or closed', () => {
    const t0 = new Date('2026-11-15T10:00:00Z'), t1 = new Date('2026-11-15T10:10:00Z');
    const first = waitEvents([task(1)], new Map([[1, 'WAITS_FOR_PR_LIMIT']]), new Map(), t0);
    const aborted = waitEvents([task(1, 'v2')], new Map(), first.next, t1);
    expect(aborted.events).toEqual([]); expect(aborted.next.get(1)?.at).toBe(t0.toISOString());
    const started = waitEvents([task(1)], new Map([[1, null]]), first.next, t1);
    expect(started.events).toMatchObject([{ data: { code: 'WAITS_FOR_PR_LIMIT', waitedMs: 600000 } }]); expect(started.next.size).toBe(0);
    const changed = waitEvents([task(1)], new Map([[1, 'WAITS_FOR_OVERLAP']]), first.next, t1);
    expect(changed.events).toHaveLength(1); expect(changed.next.get(1)).toMatchObject({ code: 'WAITS_FOR_OVERLAP', at: t1.toISOString() });
    expect(waitEvents([], new Map(), first.next, t1).events).toHaveLength(1);
  });
});
