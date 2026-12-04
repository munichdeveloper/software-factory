import { describe, expect, it } from 'vitest';
import { detect, interventionRate, loadIncidents, loadInterventionRate, recordAction, resolveClosed, type Incident, type IncidentAction, type IncidentApproval, type IncidentReadStore, type Observation } from '../src/runtime/incidents.js';
import type { Execution, Task } from '../src/state/reconstruct.js';
import type { PullRequest } from '../src/types.js';
import type { AnalyticsCall, AnalyticsIssue } from '../src/runtime/analytics.js';
import { clock, issue } from './helpers.js';

const now = new Date(clock.getTime() + 3600000), version = 'a'.repeat(64), at = (minutes: number) => new Date(clock.getTime() + minutes * 60000).toISOString();
const execution = (attempt: number, over: Partial<Execution> = {}): Execution => ({
  input: { executionId: `${attempt}`.padStart(32, '0'), taskVersion: version, contextReferences: [], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 } } as Execution['input'],
  attempt, actionId: 'b'.repeat(64), at: at(0), active: false, ambiguous: false, timedOut: false, orphaned: false,
  runtime: { status: 'completed', phase: 'completed', createdAt: at(0) } as Execution['runtime'], ...over });
const failed = (attempt: number, status: 'failed' | 'blocked' | 'success' = 'failed') =>
  ({ contractVersion: '1.0', executionId: `${attempt}`.padStart(32, '0'), issueNumber: 1, status, summary: 's', artifacts: [], error: null, proposedActions: [] }) as Execution['result'];
const task = (over: Partial<Task> = {}, labels?: string[], state: 'open' | 'closed' = 'open'): Task => {
  const executions = over.executions ?? [];
  return { issue: { ...issue(1, labels), state }, version, status: 'running', desiredStatus: 'running', events: [], executions, latest: executions.at(-1), attemptsUsed: executions.length,
    nextAttempt: executions.length, attemptLimit: 3, blocked: false, hasOpenPR: false, hasClosingMerge: false, criteria: ['x'], reworkable: false, ...over };
};
const pr = (over: Partial<PullRequest> = {}): PullRequest => ({ number: 5, state: 'open', merged: false, closingIssues: [1], referencedIssues: [], headRefName: 'sf/issue-1/abc', ...over });
const observation = (tasks: Task[], prs: PullRequest[] = [pr()], over: Partial<Observation> = {}): Observation => ({ repository: 'o/r',
  snapshot: { issues: tasks.map(t => t.issue), comments: new Map(), prs, runs: [], defaultBranch: 'main', dependencyStates: new Map() }, tasks, trustedActors: ['factory[bot]'],
  now, interventions: [], progress: new Map(), previous: new Map(), ...over });

class MemoryStore implements IncidentReadStore {
  rows: Incident[] = []; approvalRows: (IncidentApproval & { repository: string })[] = []; issues: (AnalyticsIssue & { repository: string })[] = []; calls: AnalyticsCall[] = [];
  private chain = Promise.resolve();
  async incidentLocked<T>(_repository: string, _issueNumber: number, work: () => Promise<T>) {
    const run = this.chain.then(work); this.chain = run.then(() => {}, () => {}); return run;
  }
  async incidentsOfIssue(repository: string, n: number) { return this.rows.filter(r => r.repository === repository && r.issueNumber === n); }
  async openIncidents(repository: string) { return this.rows.filter(r => r.repository === repository && ['offen', 'eskaliert'].includes(r.result)); }
  async saveIncident(i: Incident) { if (i.id === null) { const saved = { ...i, id: this.rows.length + 1 }; this.rows.push(saved); return saved; } this.rows = this.rows.map(r => r.id === i.id ? i : r); return i; }
  async incidents(since: Date, repository?: string | null) { return this.rows.filter(r => Date.parse(r.occurredAt) >= since.getTime() && (!repository || r.repository === repository)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)); }
  async recordApprovals(repository: string, approvals: IncidentApproval[]) { for (const a of approvals) if (!this.approvalRows.some(r => r.repository === repository && r.key === a.key)) this.approvalRows.push({ repository, ...a }); }
  async incidentApprovals() { return this.approvalRows; }
  async analyticsCalls() { return this.calls; }
  async analyticsIssues() { return this.issues; }
}
const action = (over: Partial<IncidentAction> = {}): IncidentAction => ({ key: 'k1', at: at(0), repository: 'o/r', issueNumber: 1, prNumber: 5, trigger: 'foreign-commits', symptom: 's', measure: 'm',
  actor: 'person', module: 'other', escalation: false, ...over });

describe('detection', () => {
  it('(a) commits of another account on a Factory branch', () => {
    const found = detect(observation([task()], [pr()], { interventions: [{ kind: 'foreign-commits', pullRequest: 5, head: 'h1', authors: ['someone'], at: at(30) }],
      progress: new Map([[5, { pullRequest: 5, step: 'conflict', detail: null, risk: null, at: at(29) }]]) }));
    expect(found.actions).toMatchObject([{ trigger: 'foreign-commits', actor: 'person', issueNumber: 1, prNumber: 5, module: 'merge-conflict', escalation: false }]);
  });
  it('(b) a task closed through a pull request the Factory did not create', () => {
    const merged = pr({ state: 'closed', merged: true, mergedAt: at(40), headRefName: 'claude/fix', mergedBy: { login: 'someone', type: 'User' } });
    const found = detect(observation([task({}, [], 'closed')], [merged]));
    expect(found.actions).toMatchObject([{ trigger: 'replacement-pr', prNumber: 5, actor: 'person' }]);
    expect(found.closed).toEqual([{ issueNumber: 1, outcome: 'merged', at: at(40) }]);
    const own = detect(observation([task({}, [], 'closed')], [{ ...merged, headRefName: 'sf/issue-1/abc' }]));
    expect(own.actions).toEqual([]);
    expect(own.closed).toHaveLength(1);
  });
  it('(c) a person removes harness:blocked, harness:failed or sf:needs-human, edits a failed task, or closes the Factory PR', () => {
    const blocked = task({}, ['harness:managed']);
    blocked.issue.blockedLabelEvents = [{ id: 7, event: 'unlabeled', actor: 'someone', createdAt: at(30) }, { id: 8, event: 'unlabeled', actor: 'factory[bot]', createdAt: at(31) }];
    expect(detect(observation([blocked])).actions).toMatchObject([{ key: 'unlabel:harness:blocked:7', trigger: 'person-reset' }]);
    const t = task({ executions: [execution(0, { result: failed(0) })] }, ['harness:managed']);
    const previous = new Map([[1, { labels: ['harness:failed', 'sf:needs-human'], executionId: t.latest!.input.executionId, openPrs: [5] }]]);
    const reset = detect(observation([t], [pr({ state: 'closed' })], { previous }));
    expect(reset.actions.map(a => a.key).sort()).toEqual([`pr-closed:5`, `unlabel:harness:failed:1:${t.latest!.input.executionId}`, `unlabel:sf:needs-human:1:${t.latest!.input.executionId}`].sort());
    // The Factory's own removal of the label, and a new attempt, are no interventions.
    const own = detect(observation([t], [pr()], { previous, interventions: [{ kind: 'needs-human-cleared', pullRequest: 5, issueNumber: 1, at: at(30) }] }));
    expect(own.actions.map(a => a.key)).toEqual([`unlabel:harness:failed:1:${t.latest!.input.executionId}`]);
    const retried = detect(observation([t], [pr()], { previous: new Map([[1, { ...previous.get(1)!, executionId: 'older' }]]) }));
    expect(retried.actions.map(a => a.key)).not.toContain(`unlabel:harness:failed:1:${t.latest!.input.executionId}`);
    const edited = task({ executions: [execution(0, { result: failed(0) })] }, ['harness:managed']);
    edited.issue.contentEdits = [{ actor: 'someone', at: at(30), trusted: true }, { actor: 'factory[bot]', at: at(31), trusted: true }];
    expect(detect(observation([edited])).actions).toMatchObject([{ trigger: 'issue-edit', actor: 'person' }]);
  });
  it('(d) escalation: hand-over label, attempts used up, worker reports blocked', () => {
    expect(detect(observation([task()], [pr()], { interventions: [{ kind: 'escalation', pullRequest: 5, at: at(30) }] })).actions).toMatchObject([{ trigger: 'escalation', actor: 'factory', escalation: true }]);
    // A merge-conflict hand-over names its module; a hand-over on a pull request the Factory did not create is no Factory escalation.
    expect(detect(observation([task()], [pr()], { interventions: [{ kind: 'escalation', pullRequest: 5, at: at(30), step: 'conflict' }] })).actions)
      .toMatchObject([{ trigger: 'escalation', module: 'merge-conflict', escalation: true, prNumber: 5 }]);
    expect(detect(observation([task()], [pr({ headRefName: 'claude/fix' })], { interventions: [{ kind: 'escalation', pullRequest: 5, at: at(30) }] })).actions).toEqual([]);
    const exhausted = task({ executions: [execution(0, { result: failed(0) }), execution(1, { result: failed(1) }), execution(2, { result: failed(2) })], attemptLimit: 3 }, ['harness:managed']);
    expect(detect(observation([exhausted], [])).actions).toMatchObject([{ trigger: 'escalation', module: 'coding', escalation: true, actor: 'factory' }]);
    const blocked = task({ executions: [execution(0, { result: failed(0, 'blocked') })] }, ['harness:managed']);
    expect(detect(observation([blocked], [])).actions.map(a => a.symptom)).toContain('Worker meldet blocked');
  });
  it('approvals are counted and create no incident', () => {
    const granted = task({}, ['harness:managed']);
    granted.issue.managedAt = at(10);
    const found = detect(observation([granted], [pr()], { interventions: [{ kind: 'approval', pullRequest: 5, key: 'merge-approval:1:x', approval: 'merge-approval', at: at(20) }] }));
    expect(found.actions).toEqual([]);
    expect(found.approvals.map(a => a.kind).sort()).toEqual(['merge-approval', 'start-grant']);
  });
  it('ignores what happened before the last day', () => {
    const old = detect(observation([task()], [pr()], { interventions: [{ kind: 'foreign-commits', pullRequest: 5, head: 'h', authors: ['x'], at: new Date(now.getTime() - 3 * 86400000).toISOString() }] }));
    expect(old.actions).toEqual([]);
  });
});

describe('the log', () => {
  it('folds actions with the same trigger within 24 h into one incident, and not later ones', async () => {
    const store = new MemoryStore();
    expect(await recordAction(store, action())).toBe('created');
    expect(await recordAction(store, action({ key: 'k2', at: at(600) }))).toBe('extended');
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ actions: 2, lastActionAt: at(600), cause: 'unklar', result: 'offen' });
    expect(await recordAction(store, action({ key: 'k3', at: at(600 + 25 * 60) }))).toBe('created');
    expect(await recordAction(store, action({ key: 'k4', trigger: 'person-reset' }))).toBe('created');
    expect(store.rows).toHaveLength(3);
  });
  it('is idempotent: reading the same data again adds nothing', async () => {
    const store = new MemoryStore();
    await recordAction(store, action());
    expect(await recordAction(store, action())).toBe('duplicate');
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]!.actions).toBe(1);
  });
  it('stays free of duplicates when two reconciliations record the same action at once (store lock)', async () => {
    const store = new MemoryStore();
    expect(await Promise.all([recordAction(store, action()), recordAction(store, action())])).toEqual(expect.arrayContaining(['created', 'duplicate']));
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]!.actions).toBe(1);
  });
  it('a later intervention of a person resolves an escalated incident', async () => {
    const store = new MemoryStore();
    await recordAction(store, action({ key: 'e', trigger: 'escalation', actor: 'factory', escalation: true }));
    expect(store.rows[0]!.result).toBe('eskaliert');
    await recordAction(store, action({ key: 'p', trigger: 'person-reset', at: at(120) }));
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ result: 'gelöst', resolvedAt: at(120), actions: 2, escalation: true, actor: 'factory' });
  });
  it('closing a task resolves open incidents, or marks them failed when the task is given up', async () => {
    const store = new MemoryStore();
    await recordAction(store, action());
    await recordAction(store, action({ key: 'o', issueNumber: 2, trigger: 'escalation', actor: 'factory', escalation: true }));
    await resolveClosed(store, 'o/r', [{ issueNumber: 1, outcome: 'merged', at: at(50) }, { issueNumber: 2, outcome: 'abandoned', at: at(60) }]);
    expect(store.rows.map(r => [r.result, r.resolvedAt])).toEqual([['gelöst', at(50)], ['fehlgeschlagen', at(60)]]);
  });
});

describe('intervention rate', () => {
  const merged = (n: number, prNumber: number, mergedAt: string): AnalyticsIssue & { repository: string } => ({ repository: 'o/r', issueNumber: n, title: 't', state: 'closed', prNumber, mergedAt, mergedBy: 'factory' });
  const incident = (n: number, over: Partial<Incident> = {}): Incident => ({ id: n, repository: 'o/r', issueNumber: n, prNumber: null, trigger: 'escalation', symptom: 's', cause: 'unklar', measure: 'm', actor: 'factory',
    result: 'offen', actions: 1, module: 'coding', escalation: true, occurredAt: at(10), lastActionAt: at(10), resolvedAt: null, keys: [`k${n}`], ...over });
  const options = { from: new Date(clock.getTime() - 6 * 86400000), to: new Date(clock.getTime() + 86400000), bucket: 'day' as const };
  const call = (n: number): AnalyticsCall => ({ repository: 'o/r', step: 'coding', issueNumber: n, prNumber: null, executionId: null, selection: 'configured', routerChoice: null, routerProbability: null,
    agent: 'claude', model: 'm', effort: null, tokens: null, costUsd: 1, outcome: null, at: at(5) });
  it('divides incidents by completed tasks; a stack pull request counts as one task', () => {
    const view = interventionRate({ incidents: [incident(1), incident(3, { escalation: false, module: 'checks' })],
      issues: [merged(1, 10, at(20)), merged(2, 10, at(20)), merged(3, 11, at(25)), merged(4, 12, at(26))], calls: [call(1), call(1), call(3)],
      approvals: [{ repository: 'o/r', key: 'a', kind: 'merge-approval', at: at(1) }] }, options);
    expect(view.total).toMatchObject({ incidents: 2, escalations: 1, completedTasks: 3, interventionRate: 0.667, tasksWithIncidentShare: 0.667, codingRuns: 3, incidentsPerCodingRun: 0.667, approvals: 1,
      modules: { coding: 1, checks: 1, start: 0 } });
    expect(view.repositories).toHaveLength(1);
    expect(view.total.series).toHaveLength(8);
    expect(view.total.series.find(s => s.start === '2026-11-06')).toMatchObject({ incidents: 2, completedTasks: 3 });
    expect(view.total.series.find(s => s.start === '2026-11-05')).toMatchObject({ incidents: 0, interventionRate: null });
    expect(interventionRate({ incidents: [incident(1)], issues: [merged(1, 10, at(20))], calls: [], approvals: [] }, { ...options, bucket: 'week' }).total.series.map(s => s.start)).toEqual(['2026-10-26', '2026-11-02']);
  });
  it('counts an incident on the day its task completed, not the day it was reported', () => {
    const day = (d: number) => new Date(clock.getTime() + d * 86400000).toISOString();
    // Tasks 1 and 3 merged two and one days before; their hangs are reported late (today). Task 2 is still open.
    const view = interventionRate({ incidents: [incident(1, { occurredAt: day(0) }), incident(2, { occurredAt: day(0) }), incident(3, { occurredAt: day(0) })],
      issues: [merged(1, 10, day(-2)), merged(3, 11, day(-1))], calls: [], approvals: [] }, options);
    expect(view.total).toMatchObject({ incidents: 2, completedTasks: 2, interventionRate: 1, openIncidents: 1 });
    const bucket = (d: number) => view.total.series.find(s => s.start === day(d).slice(0, 10))!;
    expect(bucket(-2)).toMatchObject({ incidents: 1, completedTasks: 1, interventionRate: 1 });
    expect(bucket(-1)).toMatchObject({ incidents: 1, completedTasks: 1 });
    expect(bucket(0)).toMatchObject({ incidents: 0, completedTasks: 0, interventionRate: null, openIncidents: 1 });
  });
  it('is null without completed tasks, not 0 and no error', () => {
    const view = interventionRate({ incidents: [incident(1)], issues: [], calls: [], approvals: [] }, options);
    expect(view.total).toMatchObject({ incidents: 0, openIncidents: 1, completedTasks: 0, interventionRate: null, tasksWithIncidentShare: null, incidentsPerCodingRun: null });
    expect(interventionRate({ incidents: [], issues: [], calls: [], approvals: [] }, options).total.interventionRate).toBeNull();
  });
  it('is served from the store with defaults of 7 days and day buckets, and the incident list newest first', async () => {
    const store = new MemoryStore(), clockNow = new Date(clock.getTime() + 86400000);
    store.rows = [incident(1, { occurredAt: at(10) }), incident(2, { occurredAt: at(20) }), incident(3, { occurredAt: new Date(clock.getTime() - 10 * 86400000).toISOString() })];
    store.issues = [merged(1, 10, at(30))];
    const list = await loadIncidents(store, new URLSearchParams(), clockNow);
    expect(list.incidents.map(i => i.issueNumber)).toEqual([2, 1]);
    expect(list.incidents[0]).toMatchObject({ cause: 'unklar', actor: 'factory', result: 'offen', module: 'coding', escalation: true, effort: { actions: 1, durationMs: null, costUsd: null } });
    const rate = await loadInterventionRate(store, new URLSearchParams(), clockNow);
    expect(rate).toMatchObject({ bucket: 'day', days: 7 });
    expect(rate.total).toMatchObject({ incidents: 1, openIncidents: 1, completedTasks: 1, interventionRate: 1 });
    await expect(loadInterventionRate(store, new URLSearchParams('repository=bad'), clockNow)).rejects.toThrow('INVALID_REPOSITORY');
  });
});

