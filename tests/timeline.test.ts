import type { Server } from 'node:http';
import type { Octokit } from '@octokit/rest';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeEvent, type HarnessEvent } from '../src/state/events.js';
import { runtimeServer, type RuntimeBinding } from '../src/runtime/server.js';
import type { RuntimeStore } from '../src/runtime/store.js';
import { buildTimeline, gaps, mapLimit, GitHubTimelineReader, union, type Timeline, type TimelineInput, type TimelineReader } from '../src/runtime/timeline.js';
import { config } from './helpers.js';

const min = 60000;
const at = (m: number) => new Date(Date.parse('2026-12-14T10:00:00Z') + m * min).toISOString();
const exec1 = '1'.repeat(32), exec2 = '2'.repeat(32), head = 'a'.repeat(40), merge = 'b'.repeat(40);
const job = (name: string, start: number, end: number | null) => ({ name, createdAt: at(start), startedAt: at(start), completedAt: end === null ? null : at(end), conclusion: end === null ? null : 'success' });
const input = (over: Partial<TimelineInput> = {}): TimelineInput => ({
  repository: 'owner/repo', now: at(120), truncated: false, requests: 7,
  issue: { number: 5, title: 'Task', url: 'https://github.com/owner/repo/issues/5', createdAt: at(-30), closedAt: at(70), managedAt: at(-30), readyAt: at(-10) },
  journal: [
    { at: at(0), type: 'intent', executionId: exec1 }, { at: at(20), type: 'result', executionId: exec1, status: 'failed' },
    { at: at(30), type: 'intent', executionId: exec2 }, { at: at(50), type: 'result', executionId: exec2, status: 'success' },
  ],
  pulls: [{ number: 9, url: 'https://github.com/owner/repo/pull/9', createdAt: at(51), mergedAt: at(65), closedAt: at(65), mergeSha: merge, heads: [head],
    journal: [{ at: at(60), type: 'merge_review', head }, { at: at(65), type: 'merge_completed', head }] }],
  runs: [
    { id: 1, url: 'u1', name: 'Factory Temporal executor', event: 'workflow_dispatch', headSha: 'c'.repeat(40), createdAt: at(3), startedAt: at(3), completedAt: at(18), conclusion: 'success',
      executionId: exec1, jobs: [job('code / validate', 3, 4), job('code / code', 4, 14), job('code / independent-validation / verify', 14, 18)] },
    { id: 2, url: 'u2', name: 'Test', event: 'pull_request', headSha: head, createdAt: at(52), startedAt: at(52), completedAt: at(57), conclusion: 'success', executionId: null, jobs: [] },
    { id: 3, url: 'u3', name: 'Test', event: 'push', headSha: merge, createdAt: at(66), startedAt: at(66), completedAt: at(71), conclusion: 'success', executionId: null, jobs: [] },
    { id: 4, url: 'u4', name: 'Software Factory Deploy', event: 'workflow_run', headSha: merge, createdAt: at(71), startedAt: at(71), completedAt: at(78), conclusion: 'success', executionId: null, jobs: [] },
    // Started by hand on the merge commit later (a promotion): not the task's work, no lane bar and no waiting before it.
    { id: 5, url: 'u5', name: 'Premium promote', event: 'workflow_dispatch', headSha: merge, createdAt: at(90), startedAt: at(90), completedAt: at(91), conclusion: 'success', executionId: null, jobs: [], byPerson: true },
  ],
  ...over,
});
const bars = (t: Timeline, lane: string) => t.lanes.find(l => l.id === lane)!.bars.map(b => [b.label, b.kind, (Date.parse(b.end) - Date.parse(b.start)) / min]);

describe('mapLimit', () => {
  it('keeps the input order and never runs more than the limit at once', async () => {
    let running = 0, peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async n => { running++; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, n)); running--; return n * 10; });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });
});

describe('task timeline', () => {
  it('splits each run into preparation, runner queue, coding, validation and collection', () => {
    const t = buildTimeline(input());
    expect(t.start).toBe(at(-10));
    // Between the runs, before the PR checks and from the green checks to the push CI nothing ran: waiting.
    // An open PR is a state, not work: it does not fill a gap.
    expect(bars(t, 'task')).toEqual([['Warten auf Start', 'wait', 10], ['Warten', 'wait', 10], ['Warten', 'wait', 2], ['Warten', 'wait', 9]]);
    expect(bars(t, `run-${exec1}`)).toEqual([['Vorbereitung', 'prepare', 3], ['Runner-Warteschlange', 'queue', 0], ['code / validate', 'prepare', 1], ['Coding', 'coding', 10], ['Validierung', 'validation', 4], ['Ergebnis übernehmen', 'collect', 2]]);
    // No Actions run found for the second execution: one bar from intent to result.
    expect(bars(t, `run-${exec2}`)).toEqual([['Lauf', 'run', 20]]);
    expect(t.lanes.find(l => l.id === `run-${exec2}`)!.label).toBe('Lauf 2');
  });

  it('takes the validation bar outcome from the execution result, not from the job conclusion (#763)', () => {
    const outcome = (validation?: string) => buildTimeline(input({ journal: [
      { at: at(0), type: 'intent', executionId: exec1 }, { at: at(20), type: 'result', executionId: exec1, status: 'blocked', ...(validation ? { validation } : {}) }] }))
      .lanes.find(l => l.id === `run-${exec1}`)!.bars.find(b => b.kind === 'validation')!.outcome;
    // The job reports success in all cases.
    expect(outcome('failed')).toBe('failure');
    expect(outcome('passed')).toBe('success');
    expect(outcome()).toBe('success');
  });

  it('shows the pull request, its checks and what ran on the merge commit', () => {
    const t = buildTimeline(input());
    expect(bars(t, 'pr-9')).toEqual([['PR #9 offen', 'pr', 14], ['Test', 'ci', 5]]);
    expect(t.lanes.find(l => l.id === 'pr-9')!.markers.map(m => m.label)).toEqual(['KI-Review', 'Gemergt']);
    expect(bars(t, `deploy-${merge}`)).toEqual([['Test', 'ci', 5], ['Software Factory Deploy', 'deploy', 7]]);
    expect(t.end).toBe(at(78));
  });

  it('leaves out skipped runs, which did no work and would stretch the lane', () => {
    const base = input();
    const t = buildTimeline(input({ runs: [...base.runs,
      { id: 5, url: 'u5', name: 'Software Factory Deploy', event: 'workflow_run', headSha: merge, createdAt: at(200), startedAt: at(200), completedAt: at(200), conclusion: 'skipped', executionId: null, jobs: [] },
      { id: 6, url: 'u6', name: 'Lint', event: 'pull_request', headSha: head, createdAt: at(53), startedAt: at(53), completedAt: at(53), conclusion: 'skipped', executionId: null, jobs: [] }] }));
    expect(bars(t, `deploy-${merge}`)).toEqual([['Test', 'ci', 5], ['Software Factory Deploy', 'deploy', 7]]);
    expect(bars(t, 'pr-9')).toEqual([['PR #9 offen', 'pr', 14], ['Test', 'ci', 5]]);
    expect(t.end).toBe(at(78));
  });

  it('leaves out foreign runs on the merge commit (dynamic, schedule) so they do not stretch the timeline', () => {
    const base = input();
    const t = buildTimeline(input({ runs: [...base.runs,
      { id: 7, url: 'u7', name: 'github_actions in /. - Update x', event: 'dynamic', headSha: merge, createdAt: at(185), startedAt: at(185), completedAt: at(188), conclusion: 'success', executionId: null, jobs: [] },
      { id: 8, url: 'u8', name: 'Nightly', event: 'schedule', headSha: merge, createdAt: at(200), startedAt: at(200), completedAt: at(202), conclusion: 'success', executionId: null, jobs: [] }] }));
    expect(bars(t, `deploy-${merge}`)).toEqual([['Test', 'ci', 5], ['Software Factory Deploy', 'deploy', 7]]);
    expect(t.end).toBe(at(78));
  });

  it('leaves out pull requests opened after the task was closed, like a release PR that only mentions it', () => {
    const base = input();
    const release = { number: 12, url: 'https://github.com/owner/repo/pull/12', createdAt: at(1500), mergedAt: at(1510), closedAt: at(1510), mergeSha: 'd'.repeat(40), heads: ['e'.repeat(40)], journal: [] };
    const t = buildTimeline(input({ pulls: [...base.pulls, release] }));
    expect(t.lanes.map(l => l.id)).not.toContain('pr-12');
    expect(t.end).toBe(at(78));
  });

  it('leaves out pull requests opened before the task origin, with their merge lane', () => {
    const base = input();
    const early = 'd'.repeat(40), earlyMerge = 'e'.repeat(40);
    const withEarly = buildTimeline(input({
      pulls: [{ number: 4, url: 'u', createdAt: at(-25), mergedAt: at(-15), closedAt: at(-15), mergeSha: earlyMerge, heads: [early], journal: [] }, ...base.pulls],
      runs: [...base.runs,
        { id: 20, url: 'u20', name: 'Test', event: 'pull_request', headSha: early, createdAt: at(-24), startedAt: at(-24), completedAt: at(-18), conclusion: 'success', executionId: null, jobs: [] },
        { id: 21, url: 'u21', name: 'Test', event: 'push', headSha: earlyMerge, createdAt: at(-14), startedAt: at(-14), completedAt: at(-12), conclusion: 'success', executionId: null, jobs: [] }],
    }));
    const without = buildTimeline(base);
    expect(withEarly.lanes.some(l => l.id === 'pr-4' || l.id === `deploy-${earlyMerge}`)).toBe(false);
    expect(withEarly.busyMs).toBe(without.busyMs);
    expect(withEarly.totals.ci).toBe(without.totals.ci);
    expect(withEarly.end).toBe(without.end);
  });

  it('counts only the part of a bar inside the window', () => {
    const base = input();
    const t = buildTimeline(input({ runs: [...base.runs,
      { id: 22, url: 'u22', name: 'Test', event: 'push', headSha: merge, createdAt: at(-20), startedAt: at(-20), completedAt: at(-5), conclusion: 'success', executionId: null, jobs: [] }] }));
    expect(t.busyMs).toBeLessThanOrEqual(t.leadMs);
    expect(t.totals.ci).toBe(buildTimeline(base).totals.ci + 5 * min);
  });

  it('finds the stretches no interval covers', () => {
    expect(gaps([[5, 10], [8, 12], [20, 30]], 0, 40)).toEqual([[0, 5], [12, 20], [30, 40]]);
    expect(gaps([[0, 50]], 0, 40)).toEqual([]);
  });

  it('counts busy time as the union of the work bars and the rest as idle time', () => {
    const t = buildTimeline(input());
    expect(t.leadMs).toBe(88 * min);
    // prepare..collect 0..20, run 30..50, CI 52..57, push CI and deploy 66..78
    expect(t.busyMs).toBe((20 + 20 + 5 + 12) * min);
    expect(t.idleMs).toBe(t.leadMs - t.busyMs);
    expect(t.totals.coding).toBe(10 * min);
    expect(t.totals.wait).toBe((10 + 10 + 2 + 9) * min);
  });

  it('keeps a running step open until now and waits until now without a start', () => {
    const running = buildTimeline(input({ journal: [{ at: at(0), type: 'intent', executionId: exec1 }], pulls: [], issue: { ...input().issue, closedAt: null },
      runs: [{ ...input().runs[0]!, completedAt: null, jobs: [job('code / code', 4, null)] }] }));
    const coding = running.lanes.find(l => l.id === `run-${exec1}`)!.bars.find(b => b.kind === 'coding')!;
    expect(coding).toMatchObject({ open: true, end: at(120) });
    const waiting = buildTimeline(input({ journal: [], pulls: [], runs: [], issue: { ...input().issue, closedAt: null } }));
    expect(waiting.lanes[0]!.bars[0]).toMatchObject({ kind: 'wait', open: true, end: at(120) });
  });

  it('merges overlapping intervals', () => {
    expect(union([[0, 10], [5, 15], [20, 25], [24, 30]])).toBe(25);
    expect(union([])).toBe(0);
  });
});

describe('reading a timeline from GitHub', () => {
  const journal = (data: HarnessEvent['data'], minute: number) => ({ id: minute, created_at: at(minute), user: { login: 'github-actions[bot]' },
    body: encodeEvent({ version: 1, key: `k${minute}`, at: at(minute), correlationId: 't', data }) });
  const workerInput = { contractVersion: '1.0' as const, repository: 'owner/repo', issueNumber: 5, taskVersion: 'a'.repeat(64), description: 'd', acceptanceCriteria: ['x'],
    contextReferences: [], executionId: exec1, allowedActions: ['publish_result' as const], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 as const }, operation: 'sha256' as const };
  const fake = () => {
    const calls: string[] = [];
    const oldHead = 'e'.repeat(40);
    const issueComments = [
      journal({ type: 'intent', input: workerInput, actionId: 'a'.repeat(64), attempt: 0 }, 0),
      journal({ type: 'result', result: { contractVersion: '1.0', executionId: exec1, issueNumber: 5, status: 'success', summary: 's', artifacts: [], error: null, proposedActions: [] } }, 20),
      { id: 99, created_at: at(21), user: { login: 'someone' }, body: 'not a journal entry' },
    ];
    const prComments = [journal({ type: 'merge_completed', prNumber: 9, head, mergeSha: merge }, 40)];
    const api = {
      issues: { listEventsForTimeline: 'timeline', listComments: 'comments',
        get: async () => { calls.push('issues.get'); return { data: { title: 'Task', html_url: 'https://github.com/owner/repo/issues/5', created_at: at(-30), closed_at: at(45) } }; } },
      pulls: { get: async () => { calls.push('pulls.get'); return { data: { html_url: 'p', created_at: at(21), merged_at: at(40), closed_at: at(40), merge_commit_sha: merge, head: { sha: head } } }; },
        listCommits: async () => { calls.push('pulls.listCommits'); return { data: [{ sha: oldHead }, { sha: head }] }; } },
      actions: {
        listWorkflowRunsForRepo: async (p: { branch?: string; head_sha?: string }) => {
          calls.push(`runs:${p.branch ?? p.head_sha}`);
          const runs = p.branch ? [{ id: 1, html_url: 'r', name: 'Factory Temporal executor', event: 'workflow_dispatch', head_sha: 'c'.repeat(40), head_branch: p.branch, created_at: at(2), run_started_at: at(2), updated_at: at(19), status: 'completed', conclusion: 'success' }]
            : p.head_sha === oldHead ? [{ id: 3, html_url: 'c', name: 'Test', event: 'pull_request', head_sha: oldHead, head_branch: 'sf/x', created_at: at(22), run_started_at: at(22), updated_at: at(30), status: 'completed', conclusion: 'failure' }]
            : p.head_sha === merge ? [{ id: 2, html_url: 'd', name: 'Software Factory Deploy', event: 'workflow_run', head_sha: merge, head_branch: 'main', created_at: at(41), run_started_at: at(41), updated_at: at(48), status: 'completed', conclusion: 'success' },
              { id: 6, html_url: 'p', name: 'Premium promote', event: 'workflow_dispatch', head_sha: merge, head_branch: 'main', created_at: at(55), run_started_at: at(55), updated_at: at(56), status: 'completed', conclusion: 'success', triggering_actor: { type: 'User' } }] : [];
          return { data: { workflow_runs: runs } };
        },
        listJobsForWorkflowRun: async () => { calls.push('jobs'); return { data: { jobs: [{ name: 'code / code', created_at: at(3), started_at: at(3), completed_at: at(15), conclusion: 'success' }] } }; },
      },
      paginate: { iterator: (route: string, p: { issue_number: number }) => {
        calls.push(`${route}:${p.issue_number}`);
        const rows = route === 'timeline' ? [{ event: 'labeled', created_at: at(-30), label: { name: 'harness:managed' } }, { event: 'labeled', created_at: at(-5), label: { name: 'harness:ready' } },
          { event: 'cross-referenced', source: { issue: { number: 9, pull_request: {}, repository: { full_name: 'Owner/Repo' } } } },
          { event: 'cross-referenced', source: { issue: { number: 3, pull_request: {}, repository: { full_name: 'other/repo' } } } }]
          : p.issue_number === 9 ? prComments : issueComments;
        return (async function* () { yield { data: rows }; })();
      } },
    };
    return { reader: new GitHubTimelineReader(api as unknown as Octokit, 'owner', 'repo', () => new Date(at(60))), calls };
  };

  it('reads the journal, the linked pull request and the Actions runs within a bounded number of requests', async () => {
    const { reader, calls } = fake();
    const t = await reader.read(5, ['github-actions[bot]']);
    expect(t.start).toBe(at(-5));
    expect(t.lanes.map(l => l.id)).toEqual(['task', `run-${exec1}`, 'pr-9', `deploy-${merge}`]);
    expect(t.lanes[1]!.bars.find(b => b.kind === 'coding')).toMatchObject({ start: at(3), end: at(15) });
    expect(t.lanes[3]!.bars[0]).toMatchObject({ kind: 'deploy', start: at(41), end: at(48) });
    expect(t.lanes[3]!.bars).toHaveLength(1); // the promotion a person started by hand is left out
    // The checks of an earlier head (before a rework) count too, not only those of the reviewed heads.
    expect(t.lanes[2]!.bars.find(b => b.kind === 'ci')).toMatchObject({ start: at(22), end: at(30), outcome: 'failure' });
    expect(calls).not.toContain('comments:3');
    expect(t.requests).toBe(calls.length);
    expect(t.requests).toBeLessThanOrEqual(14);
  });

  it('ignores journal comments of untrusted authors', async () => {
    const t = await fake().reader.read(5, ['sf-app[bot]']);
    expect(t.lanes.filter(l => l.id.startsWith('run-'))).toHaveLength(0);
  });
});

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))); });
describe('GET /v1/timeline', () => {
  it('serves the monitor and manager tokens, checks its query and caches per task', async () => {
    const managerToken = 'm'.repeat(32), workerToken = 'w'.repeat(32), monitorToken = 'q'.repeat(32);
    let reads = 0;
    const timeline: TimelineReader = { read: async (issue: number) => { reads++; if (issue === 404) throw Object.assign(new Error('Not Found'), { status: 404 }); return buildTimeline(input()); } };
    const binding = { repository: { repositoryId: 7, repository: 'Owner/Repo', config: async () => config() }, timeline } as unknown as RuntimeBinding;
    const server = runtimeServer({ managerToken, workerToken, monitorToken, bindings: [binding], store: {} as RuntimeStore });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
    const get = (path: string, token: string) => fetch(`http://127.0.0.1:${address.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const ok = await get('/v1/timeline?repository=owner/repo&issue=5', monitorToken);
    expect(ok.status).toBe(200);
    expect((await ok.json() as Timeline).issueNumber).toBe(5);
    expect((await get('/v1/timeline?repository=owner/repo&issue=5', managerToken)).status).toBe(200);
    expect(reads).toBe(1);
    expect((await get('/v1/timeline?repository=owner/repo&issue=5', workerToken)).status).toBe(401);
    expect((await get('/v1/timeline?repository=a%20b/c&issue=5', monitorToken)).status).toBe(400);
    expect((await get('/v1/timeline?repository=owner/repo&issue=x', monitorToken)).status).toBe(400);
    expect((await get('/v1/timeline?repository=other/repo&issue=5', monitorToken)).status).toBe(404);
    expect((await get('/v1/timeline?repository=owner/repo&issue=404', monitorToken)).status).toBe(404);
  });
});
