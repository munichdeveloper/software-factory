import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { latestRunnerRelease, persistentPoolLog, refusedForBilling, RemoteRunnerPool, RunnerDispenser, RunnerFallback, runnerLabel, runPageSize, startRunnerFallback, type RunnerJob, type RunnerRepositoryPort, type RunnerRun } from '../src/runtime/runners.js';

const refusedJob = (runId: number): RunnerJob => ({ id: runId * 10, runId, status: 'completed', conclusion: 'failure', labels: ['ubuntu-latest'],
  runnerId: null, steps: 0, startedAt: '2026-11-17T15:08:58Z', completedAt: '2026-11-17T15:09:00Z' });
const failedTest = (runId: number): RunnerJob => ({ ...refusedJob(runId), runnerId: 7, steps: 5, completedAt: '2026-11-17T15:12:00Z' });

class FakeRepo implements RunnerRepositoryPort {
  variableValue: { value: string; updatedAt: string } | null = null;
  reruns: number[] = []; sets: (string | null)[] = []; configs = 0;
  runList: RunnerRun[] = []; jobList = new Map<number, RunnerJob[]>(); queued: RunnerRun[] = [];
  constructor(public repositoryId: number, public repository: string, public privateRepo = true, private now = () => new Date()) {}
  async isPrivate() { return this.privateRepo; }
  async variable() { this.variableCalls++; return this.variableValue; }
  async setVariable(value: string | null) { this.sets.push(value); this.variableValue = value === null ? null : { value, updatedAt: this.now().toISOString() }; }
  variableCalls = 0; runsCalls = 0;
  inProgress: RunnerRun[] = []; pending: RunnerRun[] = []; failRuns = false; statuses: (string | undefined)[] = []; pages: number[] = [];
  async runs(_since: Date | null, status?: string, page = 1) {
    this.runsCalls++; this.statuses.push(status); this.pages.push(page);
    if (this.failRuns) throw Object.assign(new Error('x'), { status: 502 });
    const all = status === 'completed' ? this.runList : status === undefined ? [...this.queued, ...this.runList] : status === 'queued' ? this.queued : status === 'in_progress' ? this.inProgress : status === 'pending' ? this.pending : [];
    return all.slice((page - 1) * runPageSize, page * runPageSize);
  }
  async jobs(runId: number) { return this.jobList.get(runId) ?? []; }
  /** A run's own status: as listed queued, in progress or pending, otherwise ended. */
  async run(runId: number) {
    return this.queued.find(r => r.id === runId) ?? this.inProgress.find(r => r.id === runId) ?? this.pending.find(r => r.id === runId)
      ?? { id: runId, status: 'completed', conclusion: 'success', createdAt: new Date().toISOString() };
  }
  async rerunFailedJobs(runId: number) { this.reruns.push(runId); }
  async jitConfig(name: string) { this.configs++; return `jit:${this.repository}:${name}`; }
}
const quiet = { log: () => {} };

describe('refusedForBilling', () => {
  it('recognises a job GitHub never started', () => {
    expect(refusedForBilling(refusedJob(1))).toBe(true);
    expect(refusedForBilling(failedTest(1))).toBe(false);
    expect(refusedForBilling({ ...refusedJob(1), status: 'queued', conclusion: null })).toBe(false);
    expect(refusedForBilling({ ...refusedJob(1), labels: [runnerLabel] })).toBe(false);
    expect(refusedForBilling({ ...refusedJob(1), completedAt: '2026-11-17T15:20:00Z' })).toBe(false);
  });
});

describe('RunnerFallback', () => {
  const now = new Date('2026-11-17T15:10:00Z');
  it('switches every private repository and re-runs the refused runs once', async () => {
    const a = new FakeRepo(1, 'o/a', true, () => now), b = new FakeRepo(2, 'o/b', true, () => now), pub = new FakeRepo(3, 'o/public', false, () => now);
    a.runList = [{ id: 11, status: 'completed', conclusion: 'failure', createdAt: now.toISOString() }, { id: 12, status: 'completed', conclusion: 'failure', createdAt: now.toISOString() }];
    a.jobList.set(11, [refusedJob(11)]); a.jobList.set(12, [failedTest(12)]);
    pub.runList = [{ id: 31, status: 'completed', conclusion: 'failure', createdAt: now.toISOString() }]; pub.jobList.set(31, [refusedJob(31)]);
    const alerts: string[] = [];
    const fallback = new RunnerFallback([a, b, pub], { ...quiet, now: () => now, alerts: { post: async t => { alerts.push(t); } } });
    expect(await fallback.pass()).toBe('switched');
    expect(a.variableValue?.value).toBe(runnerLabel); expect(b.variableValue?.value).toBe(runnerLabel); expect(pub.sets).toEqual([]);
    expect(a.reruns).toEqual([11]);
    expect(alerts).toHaveLength(1);
    expect(await fallback.pass()).toBe('unchanged');
    expect(a.reruns).toEqual([11]);
  });
  it('asks for visibility again and takes a repository that became public off the pool', async () => {
    let at = now.getTime();
    const a = new FakeRepo(1, 'o/a', true, () => new Date(at)); a.variableValue = { value: runnerLabel, updatedAt: now.toISOString() };
    const fallback = new RunnerFallback([a], { ...quiet, now: () => new Date(at), visibilityMaxAgeMs: 60000 });
    expect(await fallback.switched()).toEqual([a]);
    a.privateRepo = false;
    expect(await fallback.switched()).toEqual([a]);
    at += 61000;
    expect(await fallback.switched()).toEqual([]);
    expect(await fallback.pass()).toBe('unchanged');
    expect(a.sets).toEqual([null]);
  });
  it('treats a repository as public while its visibility cannot be read', async () => {
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: now.toISOString() };
    a.isPrivate = async () => { throw new Error('HTTP'); };
    expect(await new RunnerFallback([a], { ...quiet, now: () => now }).switched()).toEqual([]);
  });
  it('does nothing without refused jobs', async () => {
    const a = new FakeRepo(1, 'o/a'); a.runList = [{ id: 12, status: 'completed', conclusion: 'failure', createdAt: now.toISOString() }]; a.jobList.set(12, [failedTest(12)]);
    expect(await new RunnerFallback([a], { ...quiet, now: () => now }).pass()).toBe('unchanged');
    expect(a.sets).toEqual([]);
  });
  it('switches back in the next billing month', async () => {
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: '2026-11-17T15:10:00Z' };
    const fallback = new RunnerFallback([a], { ...quiet, now: () => new Date('2026-11-30T23:00:00Z') });
    expect(await fallback.pass()).toBe('unchanged');
    const next = new RunnerFallback([a], { ...quiet, now: () => new Date('2026-12-01T00:05:00Z') });
    expect(await next.pass()).toBe('restored');
    expect(a.variableValue).toBeNull();
  });
  it('keeps a variable a person set to another runner', async () => {
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: 'ubuntu-24.04', updatedAt: '2026-10-01T00:00:00Z' };
    expect(await new RunnerFallback([a], { ...quiet, now: () => now }).pass()).toBe('unchanged');
    expect(a.sets).toEqual([]);
  });
});

describe('RunnerDispenser', () => {
  it('hands a configuration to idle slots only while jobs wait', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    for (const slot of ['1', '2', '3']) await mkdir(join(dir, slot));
    await writeFile(join(dir, '3', 'busy'), '');
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() };
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    expect(await dispenser.pass()).toBe(0);
    a.queued = [{ id: 5, status: 'queued', conclusion: null, createdAt: new Date().toISOString() }];
    a.jobList.set(5, [{ ...refusedJob(5), status: 'queued', conclusion: null, labels: [runnerLabel] }]);
    // Queued runs are listed every other pass; this one lists runs in progress.
    expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(1);
    expect(await readFile(join(dir, '1', 'jitconfig'), 'utf8')).toMatch(/^jit:o\/a:sf-1-/);
    // Slot 1 still holds a configuration for the one waiting job: nothing more is handed out.
    expect(await dispenser.pass()).toBe(0);
    // A second waiting job goes to slot 2, never to the busy slot 3.
    a.queued.push({ id: 6, status: 'queued', conclusion: null, createdAt: new Date().toISOString() });
    a.jobList.set(6, [{ ...refusedJob(6), status: 'queued', conclusion: null, labels: [runnerLabel] }]);
    expect(await dispenser.pass()).toBe(1);
    expect(await readFile(join(dir, '2', 'jitconfig'), 'utf8')).toMatch(/^jit:o\/a:sf-2-/);
    expect(a.configs).toBe(2);
  });
  it('asks GitHub once per switched repository while no job waits, reusing the last pass for the switch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() };
    a.runList = [{ id: 9, status: 'completed', conclusion: 'success', createdAt: new Date().toISOString() }];
    const fallback = new RunnerFallback([a], quiet);
    expect(await fallback.pass()).toBe('unchanged');
    const before = { variable: a.variableCalls, runs: a.runsCalls };
    const dispenser = new RunnerDispenser(fallback, dir, () => {});
    expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(0);
    expect(a.variableCalls).toBe(before.variable);
    expect(a.runsCalls - before.runs).toBe(2);
  });
  const queuedJob = (id: number): RunnerJob => ({ ...refusedJob(id), status: 'queued', conclusion: null, labels: [runnerLabel] });
  it('serves a re-run whose creation time is older than 24 hours with one run list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() };
    a.queued = [{ id: 46183348181, status: 'queued', conclusion: null, createdAt: new Date(Date.now() - 48 * 3600000).toISOString() }];
    a.jobList.set(46183348181, [queuedJob(1)]);
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    expect(await dispenser.pass()).toBe(1);
    expect(a.runsCalls).toBe(1);
  });
  it('logs why nothing is served once per repository and reason per 10 minutes, and alerts once after 30 minutes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1')); await writeFile(join(dir, '1', 'busy'), '');
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() };
    a.queued = [{ id: 5, status: 'queued', conclusion: null, createdAt: new Date().toISOString() }];
    a.jobList.set(5, [queuedJob(5)]);
    let at = Date.parse('2026-11-30T10:00:00Z'); const now = () => new Date(at);
    const posts: string[] = [], lines: Record<string, unknown>[] = [];
    const fallback = new RunnerFallback([a], { ...quiet, now, alerts: { post: async t => { posts.push(t); } } });
    const dispenser = new RunnerDispenser(fallback, dir, l => lines.push(l), 600000, now);
    const notServed = () => lines.filter(l => l.event === 'runner-not-served');
    await dispenser.pass(); await dispenser.pass();
    expect(notServed()).toHaveLength(1);
    expect(notServed()[0]).toMatchObject({ repository: 'o/a', reason: 'no-idle-slot', runIds: [5] });
    at += 11 * 60000; await dispenser.pass();
    expect(notServed()).toHaveLength(2);
    expect(posts).toHaveLength(0);
    at += 20 * 60000; await dispenser.pass(); await dispenser.pass();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('o/a'); expect(posts[0]).toContain('5'); expect(posts[0]).toContain('no-idle-slot');
  });
  it('logs a refused JIT configuration as the reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() };
    a.queued = [{ id: 5, status: 'queued', conclusion: null, createdAt: new Date().toISOString() }];
    a.jobList.set(5, [queuedJob(5)]);
    a.jitConfig = async () => { throw Object.assign(new Error('x'), { status: 403 }); };
    const lines: Record<string, unknown>[] = [];
    expect(await new RunnerDispenser(new RunnerFallback([a], quiet), dir, l => lines.push(l)).pass()).toBe(0);
    expect(lines.find(l => l.event === 'runner-not-served')).toMatchObject({ reason: 'jit-configuration-refused (HTTP_403)' });
  });
  const switchedRepo = () => { const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() }; return a; };
  const run = (id: number, status = 'queued'): RunnerRun => ({ id, status, conclusion: null, createdAt: new Date().toISOString() });
  it('serves a pool job waiting in a run that is already in progress, one run list per pass', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = switchedRepo();
    a.inProgress = [run(7, 'in_progress')];
    a.jobList.set(7, [{ ...queuedJob(7), id: 71, status: 'in_progress' }, { ...queuedJob(7), id: 72 }]);
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(1);
    expect(a.statuses).toEqual(['queued', 'in_progress']);
    expect(await readFile(join(dir, '1', 'jitconfig'), 'utf8')).toMatch(/^jit:o\/a:sf-1-/);
  });
  it('serves a queued pool job in a pending run, with queued still listed every other pass', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = switchedRepo();
    a.pending = [run(7, 'pending')];
    a.jobList.set(7, [queuedJob(7)]);
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    for (let i = 0; i < 5; i++) expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(1);
    expect(a.statuses).toEqual(['queued', 'in_progress', 'queued', 'waiting', 'queued', 'pending']);
    expect(a.runsCalls).toBe(6);
    expect(await readFile(join(dir, '1', 'jitconfig'), 'utf8')).toMatch(/^jit:o\/a:sf-1-/);
  });
  it('gives no runner to a pending run without a waiting pool job', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = switchedRepo();
    a.pending = [run(7, 'pending'), run(8, 'pending')];
    a.jobList.set(7, [{ ...queuedJob(7), labels: ['ubuntu-latest'] }]);
    a.jobList.set(8, [{ ...queuedJob(8), status: 'completed', conclusion: 'success' }]);
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    for (let i = 0; i < 6; i++) expect(await dispenser.pass()).toBe(0);
    expect(a.statuses).toContain('pending');
    expect(a.configs).toBe(0);
  });
  it('keeps reading a run with pool jobs until it ends, whatever status the pass lists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1')); await mkdir(join(dir, '2'));
    const a = switchedRepo();
    a.queued = [run(8)];
    a.jobList.set(8, [{ ...queuedJob(8), id: 81 }]);
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    expect(await dispenser.pass()).toBe(1);
    // The run is in progress now and a follow-up pool job queues; this pass lists in_progress runs, which GitHub
    // may not return yet: the watched run is read anyway.
    a.queued = [];
    await rm(join(dir, '1', 'jitconfig')); await writeFile(join(dir, '1', 'busy'), '');
    a.jobList.set(8, [{ ...queuedJob(8), id: 81, status: 'in_progress' }, { ...queuedJob(8), id: 82 }]);
    expect(await dispenser.pass()).toBe(1);
    expect(a.runsCalls).toBe(2);
  });
  it('retries an alert whose delivery failed and alerts only once after delivery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1')); await writeFile(join(dir, '1', 'busy'), '');
    const a = switchedRepo(); a.queued = [run(5)]; a.jobList.set(5, [queuedJob(5)]);
    let at = Date.parse('2026-11-30T10:00:00Z'), failing = true; const now = () => new Date(at);
    const posts: string[] = [], lines: Record<string, unknown>[] = [];
    const fallback = new RunnerFallback([a], { log: l => lines.push(l), now, alerts: { post: async t => { if (failing) throw new Error('SLACK_DOWN'); posts.push(t); } } });
    const dispenser = new RunnerDispenser(fallback, dir, l => lines.push(l), 600000, now);
    await dispenser.pass();
    at += 31 * 60000; await dispenser.pass();
    expect(posts).toHaveLength(0);
    expect(lines.filter(l => l.event === 'runner-alert-failed')).toHaveLength(1);
    // Within the backoff no new attempt.
    at += 30000; await dispenser.pass();
    expect(lines.filter(l => l.event === 'runner-alert-failed')).toHaveLength(1);
    failing = false;
    at += 60000; await dispenser.pass();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('o/a'); expect(posts[0]).toContain('Run 5'); expect(posts[0]).toContain('no-idle-slot');
    at += 60000; await dispenser.pass();
    expect(posts).toHaveLength(1);
  });
  it('alerts once per run when matrix or follow-up jobs of the same run wait one after another', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1')); await writeFile(join(dir, '1', 'busy'), '');
    const a = switchedRepo(); a.queued = [run(9)]; a.jobList.set(9, [{ ...queuedJob(9), id: 91 }]);
    let at = Date.parse('2026-11-30T10:00:00Z'); const now = () => new Date(at);
    const posts: string[] = [];
    const fallback = new RunnerFallback([a], { ...quiet, now, alerts: { post: async t => { posts.push(t); } } });
    const dispenser = new RunnerDispenser(fallback, dir, () => {}, 600000, now);
    await dispenser.pass();
    at += 31 * 60000; await dispenser.pass();
    expect(posts).toHaveLength(1);
    // The first job runs now; a follow-up job of the same run queues and also waits longer than 30 minutes.
    a.queued = [];
    a.jobList.set(9, [{ ...queuedJob(9), id: 91, status: 'in_progress' }, { ...queuedJob(9), id: 92 }]);
    at += 60000; await dispenser.pass();
    for (let i = 0; i < 4; i++) { at += 10 * 60000; await dispenser.pass(); }
    // A matrix job of the same run queues later still.
    a.jobList.set(9, [{ ...queuedJob(9), id: 91, status: 'completed' }, { ...queuedJob(9), id: 92, status: 'in_progress' }, { ...queuedJob(9), id: 93 }]);
    for (let i = 0; i < 4; i++) { at += 10 * 60000; await dispenser.pass(); }
    expect(posts).toHaveLength(1);
    // For a while every job of the run has ended, yet the run goes on (its next matrix is not created yet).
    a.inProgress = [{ id: 9, status: 'in_progress', conclusion: null, createdAt: new Date(at).toISOString() }];
    a.jobList.set(9, [91, 92, 93].map(id => ({ ...queuedJob(9), id, status: 'completed' })));
    for (let i = 0; i < 2; i++) { at += 60000; await dispenser.pass(); }
    a.jobList.set(9, [...[91, 92, 93].map(id => ({ ...queuedJob(9), id, status: 'completed' })), { ...queuedJob(9), id: 94 }]);
    for (let i = 0; i < 8; i++) { at += 10 * 60000; await dispenser.pass(); }
    expect(posts).toHaveLength(1);
    // Once the run itself has ended its alert state goes.
    a.inProgress = []; a.jobList.set(9, [91, 92, 93, 94].map(id => ({ ...queuedJob(9), id, status: 'completed' })));
    at += 60000; await dispenser.pass();
    // Another run that waits gets its own alert.
    a.queued = [run(10)]; a.jobList.set(10, [{ ...queuedJob(10), id: 101 }]);
    for (let i = 0; i < 6; i++) { at += 10 * 60000; await dispenser.pass(); }
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain('Run 10');
  });
  it('keeps the wait and the alert state while the runs of a repository cannot be read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1')); await writeFile(join(dir, '1', 'busy'), '');
    const a = switchedRepo(); a.queued = [run(5)]; a.jobList.set(5, [queuedJob(5)]);
    let at = Date.parse('2026-11-30T10:00:00Z'); const now = () => new Date(at);
    const posts: string[] = [];
    const fallback = new RunnerFallback([a], { ...quiet, now, alerts: { post: async t => { posts.push(t); } } });
    const dispenser = new RunnerDispenser(fallback, dir, () => {}, 600000, now);
    await dispenser.pass();
    // A GitHub error shortly before 30 minutes does not restart the wait: the next successful read alerts.
    at += 29 * 60000; a.failRuns = true; await dispenser.pass();
    at += 2 * 60000; await dispenser.pass();
    expect(posts).toHaveLength(0);
    a.failRuns = false; await dispenser.pass();
    expect(posts).toHaveLength(1);
    // A GitHub error after the alert does not alert the same job again.
    at += 60000; a.failRuns = true; await dispenser.pass();
    a.failRuns = false; at += 60000; await dispenser.pass();
    expect(posts).toHaveLength(1);
  });
  it('logs a repository that is no longer switched as the reason its jobs are not served', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1')); await writeFile(join(dir, '1', 'busy'), '');
    const a = switchedRepo(); a.queued = [run(5)]; a.jobList.set(5, [queuedJob(5)]);
    const lines: Record<string, unknown>[] = [];
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, l => lines.push(l), 0);
    await dispenser.pass();
    a.variableValue = null; await dispenser.pass();
    expect(lines.filter(l => l.event === 'runner-not-served').map(l => l.reason)).toEqual(['no-idle-slot', 'repository-not-switched']);
  });
  it('serves an old re-run behind the first page of queued runs within a few passes, one run list per pass', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = switchedRepo();
    // More than one page of newer queued runs (no pool jobs) in front of a re-run created two days ago.
    a.queued = [...Array.from({ length: runPageSize + 10 }, (_, i) => run(1000 + i)),
      { id: 46183348181, status: 'queued', conclusion: null, createdAt: new Date(Date.now() - 48 * 3600000).toISOString() }];
    a.jobList.set(46183348181, [queuedJob(1)]);
    const dispenser = new RunnerDispenser(new RunnerFallback([a], quiet), dir, () => {});
    expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(1);
    expect(a.statuses).toEqual(['queued', 'in_progress', 'queued']);
    expect(a.pages).toEqual([1, 1, 2]);
    // The last page was not full: the next queued list starts at the first page again.
    await dispenser.pass(); await dispenser.pass();
    expect(a.statuses.slice(3)).toEqual(['waiting', 'queued']);
    expect(a.pages.slice(3)).toEqual([1, 1]);
    expect(a.runsCalls).toBe(5);
  });
  it('reports waiting jobs as not switched when the month change takes the last repository off the pool', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
      await mkdir(join(dir, '1')); await writeFile(join(dir, '1', 'busy'), '');
      let at = Date.parse('2026-11-30T23:58:00Z'); const now = () => new Date(at);
      const a = new FakeRepo(1, 'o/a', true, now); a.variableValue = { value: runnerLabel, updatedAt: '2026-11-15T00:00:00Z' };
      a.queued = [run(5)]; a.jobList.set(5, [queuedJob(5)]);
      const lines: Record<string, unknown>[] = [];
      const fallback = new RunnerFallback([a], { log: l => lines.push(l), now });
      const dispenser = new RunnerDispenser(fallback, dir, l => lines.push(l), 600000, now);
      await dispenser.pass();
      expect(dispenser.tracking()).toBe(true);
      at = Date.parse('2026-12-01T00:05:00Z');
      const stop = startRunnerFallback(fallback, dispenser, 3600000, 1000);
      try {
        await vi.advanceTimersByTimeAsync(5000);
        await vi.waitFor(() => expect(lines.filter(l => l.event === 'runner-not-served').map(l => l.reason)).toEqual(['no-idle-slot', 'repository-not-switched']),
          { interval: 20, timeout: 5000 });
        expect(lines.some(l => l.event === 'runner-fallback-restored')).toBe(true);
        expect(a.variableValue).toBeNull();
        expect(dispenser.tracking()).toBe(false);
      } finally { stop(); }
    } finally { vi.useRealTimers(); }
  });
});

const waiting = (repo: FakeRepo, runId: number) => {
  repo.queued.push({ id: runId, status: 'queued', conclusion: null, createdAt: new Date().toISOString() });
  repo.jobList.set(runId, [{ ...refusedJob(runId), status: 'queued', conclusion: null, labels: [runnerLabel] }]);
};
describe('RemoteRunnerPool (#359)', () => {
  const switched = () => { const a = new FakeRepo(1, 'o/a'); a.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() }; return a; };
  it('hands one configuration per waiting job and nothing while no job waits', async () => {
    let now = 1_000_000; const a = switched();
    const pool = new RemoteRunnerPool(new RunnerFallback([a], quiet), null, { ...quiet, now: () => now, demandMaxAgeMs: 0 });
    expect(await pool.claim('r1')).toBeNull();
    waiting(a, 5);
    // Queued runs are listed every other demand pass (in_progress and waiting in between, #325): the next pass lists
    // in-progress runs and does not see the new run yet.
    expect(await pool.claim('r0')).toBeNull();
    expect(await pool.claim('r1')).toMatch(/^jit:o\/a:sf-remote-r1-/);
    // The configuration covers the one waiting job during the pickup window: a second slot gets nothing.
    expect(await pool.claim('r2')).toBeNull();
    waiting(a, 6);
    expect(await pool.claim('r2')).toMatch(/^jit:o\/a:sf-remote-r2-/);
    expect(a.configs).toBe(2);
    // After the pickup window an unpicked configuration no longer counts.
    now += 121_000;
    expect(pool.pending().size).toBe(0);
  });
  it('rejects invalid slot names', async () => {
    const pool = new RemoteRunnerPool(new RunnerFallback([switched()], quiet), null, quiet);
    await expect(pool.claim('../x')).rejects.toThrow('INVALID_RUNNER_SLOT');
    expect(() => pool.release('A B')).toThrow('INVALID_RUNNER_SLOT');
  });
  it('asks GitHub once for several claims within the demand window', async () => {
    const a = switched(); waiting(a, 5);
    const pool = new RemoteRunnerPool(new RunnerFallback([a], quiet), null, quiet);
    await pool.claim('r1'); const runs = a.runsCalls;
    await pool.claim('r2'); await pool.claim('r3');
    expect(a.runsCalls).toBe(runs);
  });
  it('drains the local slots while the remote pool is live and takes over again when it goes quiet', async () => {
    let now = Date.now(); const log: Record<string, unknown>[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    for (const slot of ['1', '2']) await mkdir(join(dir, slot));
    await writeFile(join(dir, '2', 'busy'), '');
    const a = switched(); const fallback = new RunnerFallback([a], quiet);
    const dispenser = new RunnerDispenser(fallback, dir, line => log.push(line));
    const pool = new RemoteRunnerPool(fallback, dispenser, { ...quiet, now: () => now, demandMaxAgeMs: 0 });
    dispenser.attach(pool);
    waiting(a, 5);
    expect(await pool.claim('r1')).not.toBeNull();
    waiting(a, 6);
    // Live remote pool: the idle local slot 1 gets nothing, busy slot 2 keeps its job.
    expect(await dispenser.pass()).toBe(0);
    expect(log).toContainEqual({ event: 'runner-pool-mode', mode: 'draining', localBusySlots: 1 });
    // The remote pool stops claiming: the local slots serve again, minus what the pool still holds.
    now += 301_000;
    expect(await dispenser.pass()).toBe(1);
    expect(log.filter(l => l.event !== 'runner-pass-waiting').at(-2)).toEqual({ event: 'runner-pool-mode', mode: 'local', localBusySlots: 1 });
  });
  it('follows waiting jobs and alerts after 30 minutes while the remote pool is live', async () => {
    let now = Date.parse('2026-12-01T10:00:00Z'); const log: Record<string, unknown>[] = [], posts: string[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = switched();
    a.jitConfig = async () => { throw Object.assign(new Error('x'), { status: 422 }); };
    const fallback = new RunnerFallback([a], { ...quiet, alerts: { post: async t => { posts.push(t); } } });
    const dispenser = new RunnerDispenser(fallback, dir, line => log.push(line), 600000, () => new Date(now));
    const pool = new RemoteRunnerPool(fallback, dispenser, { ...quiet, now: () => now, demandMaxAgeMs: 0 });
    dispenser.attach(pool);
    waiting(a, 5);
    // The remote pool claims, but GitHub refuses the configuration for this repository every time.
    for (let i = 0; i < 5; i++) { expect(await pool.claim('r1')).toBeNull(); expect(await dispenser.pass()).toBe(0); now += 10 * 60000; }
    expect(log.filter(l => l.event === 'runner-dispensed')).toHaveLength(0);
    expect(log).toContainEqual(expect.objectContaining({ event: 'runner-not-served', repositoryId: 1, reason: 'jit-configuration-refused (HTTP_422)' }));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('Run 5'); expect(posts[0]).toContain('jit-configuration-refused (HTTP_422)');
  });
  it('counts configurations the local slots have not picked up yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-'));
    await mkdir(join(dir, '1'));
    const a = switched(); const fallback = new RunnerFallback([a], quiet);
    const dispenser = new RunnerDispenser(fallback, dir, () => {});
    waiting(a, 5);
    expect(await dispenser.pass()).toBe(1);
    const pool = new RemoteRunnerPool(fallback, dispenser, { ...quiet, demandMaxAgeMs: 0 });
    expect(await pool.claim('r1')).toBeNull();
  });
});

describe('pool dispensing after a restart, coding priority and wait log (#755)', () => {
  const switchedRepo = (id: number, name: string) => { const r = new FakeRepo(id, name); r.variableValue = { value: runnerLabel, updatedAt: new Date().toISOString() }; return r; };
  const queueRun = (repo: FakeRepo, runId: number, coding = false) => {
    repo.queued.push({ id: runId, status: 'queued', conclusion: null, createdAt: new Date().toISOString(), coding });
    repo.jobList.set(runId, [{ ...refusedJob(runId), status: 'queued', conclusion: null, labels: [runnerLabel] }]);
  };
  it('hands a slot to an already waiting job right after the start, not one dispense interval later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = await mkdtemp(join(tmpdir(), 'sf-runners-')); await mkdir(join(dir, '1'));
      const a = switchedRepo(1, 'o/a'); queueRun(a, 5);
      // A new broker: no state about the switch, a fresh fallback and dispenser.
      const fallback = new RunnerFallback([a], quiet), dispenser = new RunnerDispenser(fallback, dir, () => {});
      const stop = startRunnerFallback(fallback, dispenser, 3600000, 60000);
      try {
        await vi.advanceTimersByTimeAsync(6000);
        await vi.waitFor(async () => expect(await readFile(join(dir, '1', 'jitconfig'), 'utf8')).toContain('jit:o/a'), { interval: 20, timeout: 5000 });
      } finally { stop(); }
    } finally { vi.useRealTimers(); }
  });
  it('finds a run created after the first pass and logs the waiting jobs once per pass (#780)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-')); await mkdir(join(dir, '1'));
    const a = switchedRepo(1, 'o/a'), lines: Record<string, unknown>[] = [];
    const fallback = new RunnerFallback([a], quiet), dispenser = new RunnerDispenser(fallback, dir, line => lines.push(line));
    expect(await dispenser.pass()).toBe(0); // first pass after the start: nothing waits yet
    expect(lines.filter(l => l.event === 'runner-pass-waiting')).toEqual([]);
    queueRun(a, 5); // the run appears after the first pass
    // The second pass lists in_progress runs; the queued list comes again with the third (demandOrder).
    expect(await dispenser.pass()).toBe(0);
    expect(await dispenser.pass()).toBe(1);
    expect(lines.filter(l => l.event === 'runner-pass-waiting')).toEqual([{ event: 'runner-pass-waiting', repositoryId: 1, repository: 'o/a', jobs: 1, runs: 1 }]);
  });
  it('serves a repository with a waiting coding job before one with only CI jobs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-')); await mkdir(join(dir, '1'));
    const ci = switchedRepo(1, 'o/ci'), coding = switchedRepo(2, 'o/coding');
    queueRun(ci, 5); queueRun(coding, 6, true);
    const fallback = new RunnerFallback([ci, coding], quiet), log: Record<string, unknown>[] = [];
    const dispenser = new RunnerDispenser(fallback, dir, l => log.push(l));
    expect(await dispenser.pass()).toBe(1);
    expect(log.filter(l => l.event === 'runner-dispensed')).toEqual([{ event: 'runner-dispensed', slot: '1', repositoryId: 2 }]);
    expect(coding.configs).toBe(1); expect(ci.configs).toBe(0);
  });
  it('serves a waiting job right after a restart through the remote pool (production: no local slots)', async () => {
    const a = switchedRepo(1, 'o/a'); queueRun(a, 5);
    // A new broker: a fresh fallback and pool, no state about the switch; the first claim gets the configuration.
    const pool = new RemoteRunnerPool(new RunnerFallback([a], quiet), null, quiet);
    expect(await pool.claim('r1')).toContain('jit:o/a');
  });
  it('gives the next free remote slot to the repository with a waiting coding run before CI jobs', async () => {
    const ci = switchedRepo(1, 'o/ci'), coding = switchedRepo(2, 'o/coding');
    queueRun(ci, 5); queueRun(coding, 6, true);
    const pool = new RemoteRunnerPool(new RunnerFallback([ci, coding], quiet), null, { ...quiet, demandMaxAgeMs: 0 });
    expect(await pool.claim('r1')).toContain('jit:o/coding');
    expect(await pool.claim('r2')).toContain('jit:o/ci');
  });
  it('logs the wait of a job when a runner took it, also without local slots', async () => {
    let at = Date.parse('2026-12-14T19:16:00Z');
    const a = switchedRepo(1, 'o/a'); queueRun(a, 5, true);
    const log: Record<string, unknown>[] = [];
    const fallback = new RunnerFallback([a], { log: l => log.push(l), now: () => new Date(at) });
    const pool = new RemoteRunnerPool(fallback, null, { ...quiet, now: () => at, demandMaxAgeMs: 0 });
    await pool.claim('r1');
    a.queued = []; a.jobList.set(5, [{ ...refusedJob(5), status: 'in_progress', conclusion: null, labels: [runnerLabel], runnerId: 9 }]); at += 19 * 60000;
    await pool.claim('r2');
    expect(log.filter(l => l.event === 'runner-job-served')).toEqual([{ event: 'runner-job-served', jobId: 50, runId: 5, repositoryId: 1, repository: 'o/a', coding: true, waitMinutes: 19 }]);
  });
  it('counts the wait from the creation of the job and logs nothing for a cancelled job', async () => {
    const at = Date.parse('2026-12-14T19:35:00Z'), log: Record<string, unknown>[] = [];
    const a = switchedRepo(1, 'o/a'); queueRun(a, 5); queueRun(a, 6);
    a.jobList.set(5, [{ ...a.jobList.get(5)![0]!, createdAt: '2026-12-14T19:16:00Z' }]);
    const fallback = new RunnerFallback([a], { log: l => log.push(l), now: () => new Date(at) });
    await fallback.demand();
    a.queued = [];
    a.jobList.set(5, [{ ...refusedJob(5), status: 'in_progress', conclusion: null, labels: [runnerLabel], runnerId: 9 }]);
    a.jobList.set(6, [{ ...refusedJob(6), status: 'completed', conclusion: 'cancelled', labels: [runnerLabel] }]);
    a.inProgress = [{ id: 5, status: 'in_progress', conclusion: null, createdAt: new Date(at).toISOString() }, { id: 6, status: 'in_progress', conclusion: null, createdAt: new Date(at).toISOString() }];
    await fallback.demand(); await fallback.demand(); await fallback.demand();
    expect(log.filter(l => l.event === 'runner-job-served')).toEqual([expect.objectContaining({ jobId: 50, repository: 'o/a', waitMinutes: 19 })]);
  });
  it('keeps the pool log in a file across restarts and drops lines older than the retention', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-runners-')), file = join(dir, 'log', 'pool.log');
    let now = Date.parse('2026-12-14T10:00:00Z');
    const first = persistentPoolLog(file, { now: () => now, out: () => {} });
    first({ event: 'runner-dispensed', slot: '1' });
    await vi.waitFor(async () => expect(await readFile(file, 'utf8')).toContain('runner-dispensed'));
    now += 30 * 3600000; // a restart a day and a half later
    const second = persistentPoolLog(file, { now: () => now, out: () => {} });
    second({ event: 'runner-job-served', jobId: 1 });
    await vi.waitFor(async () => { const text = await readFile(file, 'utf8'); expect(text).toContain('runner-job-served'); expect(text).toContain('runner-dispensed'); });
    now += 30 * 3600000;
    const third = persistentPoolLog(file, { now: () => now, out: () => {} });
    third({ event: 'later' });
    await vi.waitFor(async () => { const text = await readFile(file, 'utf8'); expect(text).toContain('later'); expect(text).not.toContain('runner-dispensed'); });
  });
});

describe('runner version and pool contact warnings (#1151)', () => {
  const day = 86400000, published = Date.parse('2026-12-01T12:00:00Z');
  const release = { version: '2.339.1', publishedAt: new Date(published).toISOString() };
  const setup = async (stateFile?: string) => {
    const posts: string[] = [], log: Record<string, unknown>[] = [];
    const t = { now: published + 11 * day, slack: true, lookups: 0, lookupFails: false };
    const make = () => new RemoteRunnerPool(new RunnerFallback([], { ...quiet, alerts: { post: async text => { if (!t.slack) throw new Error('SLACK_DELIVERY_FAILED'); posts.push(text); } } }), null, {
      now: () => t.now, log: line => log.push(line), ...(stateFile ? { stateFile } : {}),
      latestRelease: async () => { t.lookups++; if (t.lookupFails) throw Object.assign(new Error('x'), { status: 403 }); return release; },
    });
    return { posts, log, t, make, pool: make() };
  };
  const stateFile = async () => join(await mkdtemp(join(tmpdir(), 'sf-watch-')), 'state.json');

  it('warns about an outdated slot with the date jobs stop, only after ten days', async () => {
    const { posts, t, pool } = await setup();
    t.now = published + 10 * day;
    await pool.claim('r1', '2.338.0'); await pool.claim('r2', '2.339.1');
    await pool.watch.check();
    expect(posts).toEqual([]);
    t.now += day;
    await pool.claim('r1', '2.338.0'); await pool.claim('r2', '2.339.1');
    await pool.watch.check();
    expect(posts).toHaveLength(1);
    for (const part of ['Slot r1', '2.338.0', '2.339.1', '31.12.2026']) expect(posts[0]).toContain(part);
  });
  it('repeats a finding after seven days at the earliest, also across a restart, and retries a failed delivery', async () => {
    const { posts, t, make, pool } = await setup(await stateFile());
    t.slack = false;
    await pool.claim('r1', '2.9.0'); await pool.watch.check();
    t.slack = true;
    await pool.watch.check(); await pool.watch.flush();
    expect(posts).toHaveLength(1);
    const restarted = make();
    t.now += 7 * day - 1;
    await restarted.claim('r1', '2.9.0'); await restarted.watch.check();
    expect(posts).toHaveLength(1);
    t.now += 1;
    await restarted.watch.check();
    expect(posts).toHaveLength(2);
  });
  it('reports a silent slot once, also across a restart, and again only after it was back', async () => {
    const { posts, t, make, pool } = await setup(await stateFile());
    t.now = published;
    await pool.claim('r1'); await pool.watch.flush();
    t.now += day;
    await pool.watch.check();
    expect(posts).toEqual([]);
    t.now += 1; t.slack = false;
    await pool.watch.check();
    t.slack = true;
    await pool.watch.check(); await pool.watch.check(); await pool.watch.flush();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('antwortet nicht'); expect(posts[0]).toContain('Slot r1');
    const restarted = make();
    await restarted.watch.check();
    expect(posts).toHaveLength(1);
    restarted.release('r1'); await restarted.watch.flush();
    t.now += day + 1;
    await make().watch.check();
    expect(posts).toHaveLength(2);
  });
  it('gives no version warning for an agent without the field', async () => {
    const { posts, pool } = await setup();
    await pool.claim('r1'); pool.release('r1');
    await pool.watch.check();
    expect(posts).toEqual([]);
  });
  it('logs a failed release lookup, keeps claims working, tries again and then reads at most every 12 hours', async () => {
    const { posts, log, t, pool } = await setup();
    t.lookupFails = true;
    await pool.claim('r1', '2.338.0'); await pool.watch.check();
    expect(log).toContainEqual({ event: 'runner-release-lookup-failed', reason: 'HTTP_403' });
    expect(await pool.claim('r1', '2.338.0')).toBeNull();
    t.lookupFails = false;
    await pool.watch.check();
    expect(posts).toHaveLength(1);
    t.now += day / 2 - 1;
    await pool.watch.check();
    expect(t.lookups).toBe(2);
    t.now += 1;
    await pool.watch.check();
    expect(t.lookups).toBe(3);
  });
  it('reads tag and publication time of the latest actions/runner release', async () => {
    const urls: string[] = [];
    const call = (async (url: string) => { urls.push(url); return Response.json({ tag_name: 'v2.339.1', published_at: release.publishedAt }); }) as typeof fetch;
    expect(await latestRunnerRelease(call)).toEqual(release);
    expect(urls).toEqual(['https://api.github.com/repos/actions/runner/releases/latest']);
    await expect(latestRunnerRelease((async () => new Response(null, { status: 403 })) as typeof fetch)).rejects.toThrow('RELEASE_LOOKUP_FAILED');
  });
});
