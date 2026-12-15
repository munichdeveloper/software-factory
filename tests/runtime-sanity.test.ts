import { afterEach, expect, it, vi } from 'vitest';
import { dependencyCycles, errorCodes, inspect, SanityMonitor, type Finding, type FindingKind, type SanityStore } from '../src/runtime/sanity.js';
import { configSchema, monitoringSettings } from '../src/config/index.js';
import type { Execution, Task } from '../src/state/reconstruct.js';
import type { RunReport } from '../src/manager/report.js';
import { clock, config, issue } from './helpers.js';

afterEach(() => { vi.restoreAllMocks(); });
const version = 'a'.repeat(64);
const execution = (attempt: number, over: Partial<Execution> = {}, status: 'running' | 'completed' = 'completed', createdAt = clock.toISOString()): Execution => ({
  input: { executionId: `${attempt}`.padStart(32, '0'), taskVersion: version, limits: { timeoutMinutes: 30, maxOutputBytes: 16000 } } as Execution['input'],
  attempt, actionId: 'b'.repeat(64), at: createdAt, active: status === 'running', ambiguous: false, timedOut: false, orphaned: false,
  runtime: { status, phase: status === 'running' ? 'running' : 'completed', createdAt } as Execution['runtime'], ...over });
const failed = (attempt: number, error: string | null) => execution(attempt, { result: { contractVersion: '1.0', executionId: `${attempt}`.padStart(32, '0'),
  issueNumber: 1, status: 'failed', summary: 'secret worker text', artifacts: [], error, proposedActions: [] } });
const task = (number: number, over: Partial<Task> = {}, body?: string): Task => {
  const executions = over.executions ?? [];
  return { issue: { ...issue(number), ...(body ? { body } : {}) }, version, status: 'running', desiredStatus: 'running', events: [], executions,
    latest: [...executions].sort((a, b) => a.attempt - b.attempt).at(-1), attemptsUsed: executions.filter(e => !e.rejected).length,
    nextAttempt: executions.length ? Math.max(...executions.map(e => e.attempt)) + 1 : 0, blocked: false, hasOpenPR: false, hasClosingMerge: false, criteria: ['x'], reworkable: false, attemptLimit: 3, ...over };
};
const settings = monitoringSettings(config());
const kinds = (found: Finding[]) => found.map(f => `${f.kind}#${f.issueNumber}`);
const repo = { repositoryId: 1, repository: 'owner/target' };
const later = (minutes: number) => new Date(clock.getTime() + minutes * 60000);
/** A clock that moves on by one 3-minute step per pass, like the schedule the thresholds were written for. */
const ticking = () => { let at = clock.getTime(); return () => new Date(at += 180000); };

it('reports a long approval wait, and no run as stuck however long it is active (the Manager cancels at the overall limit)', () => {
  const running = task(1, { executions: [execution(0, {}, 'running')] });
  expect(inspect([running], config(), settings, later(24 * 60))).toEqual([]);
  const waiting = task(2, { executions: [execution(0, { runtime: { status: 'running', phase: 'awaiting-approval', createdAt: clock.toISOString() } as Execution['runtime'] }, 'running')] });
  expect(inspect([waiting], config(), settings, later(47 * 60))).toEqual([]);
  expect(kinds(inspect([waiting], config(), settings, later(49 * 60)))).toEqual(['approval_waiting#2']);
});

it('reports exhausted retries and the same error code ending several attempts in a row, without worker text', () => {
  const cfg = config(); cfg.execution.maxRetries = 5;
  const stale = task(1, { status: 'failed', desiredStatus: 'failed', attemptLimit: 6, executions: [failed(0, 'STALE_SNAPSHOT'), failed(1, 'STALE_SNAPSHOT'), failed(2, 'STALE_SNAPSHOT')] });
  const found = inspect([stale], cfg, settings, clock);
  expect(found).toEqual([{ key: 'repeated_failure:1:STALE_SNAPSHOT', kind: 'repeated_failure', issueNumber: 1, detail: '3 attempts in a row ended with STALE_SNAPSHOT' }]);
  expect(kinds(inspect([task(1, { attemptLimit: 6, executions: [failed(0, 'BASE_MOVED'), failed(1, 'STALE_SNAPSHOT'), failed(2, 'STALE_SNAPSHOT')] })], cfg, settings, clock))).toEqual([]);
  cfg.execution.maxRetries = 2;
  const exhausted = inspect([task(1, { executions: [failed(0, null), failed(1, null), failed(2, 'free text from upstream')] })], cfg, settings, clock);
  expect(exhausted.map(f => f.detail)).toEqual(['Retry budget used up after 3 attempts (failed); the task cannot progress without a person']);
});

it('reports a Factory block without a pull request, but not a dependency wait, a person\'s block or a pending review', () => {
  const blocked = (over: Partial<Task>) => task(1, { status: 'blocked', desiredStatus: 'blocked', ...over });
  expect(kinds(inspect([blocked({ automaticBlockCause: 'worker' })], config(), settings, clock))).toEqual(['blocked_without_pr#1']);
  expect(inspect([blocked({ automaticBlockCause: 'worker', hasOpenPR: true })], config(), settings, clock)).toEqual([]);
  // A dependency just closed: the label still says blocked, and this reconciliation moves it on (controla#103).
  expect(inspect([blocked({ desiredStatus: 'backlog' })], config(), settings, clock)).toEqual([]);
  expect(inspect([blocked({ blockReason: 'Unresolved dependencies: #2' })], config(), settings, clock)).toEqual([]);
  expect(inspect([blocked({ blockReason: 'Issue explicitly marked blocked; clear the blocked label to resume' })], config(), settings, clock)).toEqual([]);
  expect(inspect([blocked({ blockReason: 'Missing Acceptance criteria section' })], config(), settings, clock)[0]?.detail).toBe('Blocked without a pull request (cause: specification)');
});

it('finds each dependency cycle once among open tasks', () => {
  const body = (deps: string) => `Do it.\n\n## Acceptance criteria\n- x\n\nDepends on: ${deps}\n`;
  const tasks = [task(3, {}, body('#5')), task(5, {}, body('#4')), task(4, {}, body('#3')), task(7, {}, body('#3')), task(8, {}, body('#8'))];
  expect(dependencyCycles(tasks)).toEqual([[3, 5, 4], [8]]);
  expect(inspect(tasks, config(), settings, clock).map(f => f.detail)).toEqual(['Dependency cycle #3 -> #5 -> #4 -> #3', 'Dependency cycle #8 -> #8']);
});

class MemoryFindings implements SanityStore {
  open = new Map<string, Finding>();
  async syncFindings(_repositoryId: number, findings: Finding[], scope: readonly FindingKind[]) {
    const opened = findings.filter(f => !this.open.has(f.key));
    const resolved = [...this.open.values()].filter(f => scope.includes(f.kind) && !findings.some(x => x.key === f.key));
    for (const f of resolved) this.open.delete(f.key);
    for (const f of findings) this.open.set(f.key, f);
    return { opened, resolved };
  }
}
const report = (errors: string[] = []): RunReport => ({ correlationId: 'c', startedAt: clock.toISOString(), durationMs: 0, outcome: errors.length ? 'partial' : 'success', tasks: 0, decisions: [], errors, blockers: [], nextSteps: [] });
const snapshot = (labels: string[]) => ({ issues: [{ ...issue(1, labels), createdAt: clock.toISOString() }], comments: new Map(), prs: [], runs: [], defaultBranch: 'main', dependencyStates: new Map(), readyIsGrant: true });

it('counts a status that never settles and failing reconciliations over passes, and resolves them when they recover', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const store = new MemoryFindings(), monitor = new SanityMonitor(store, ticking()), cfg = config();
  // awaiting-pr without any pull request: the derived status differs, every pass.
  for (let i = 0; i < 9; i++) await monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:awaiting-pr']), report());
  expect([...store.open.keys()]).toEqual([]);
  await monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:awaiting-pr']), report());
  expect([...store.open.keys()]).toEqual(['status_stalled:1']);
  await monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:backlog']), report());
  expect([...store.open.keys()]).toEqual([]);

  for (let i = 0; i < 10; i++) await monitor.failed(repo, 'OPERATION_FAILED');
  expect([...store.open.values()].map(f => f.detail)).toEqual(['Reconciliations have failed for 27 minutes (10 in a row: OPERATION_FAILED)']);
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:backlog']), report());
  expect(store.open.size).toBe(0);
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:backlog']), report(['LLM planning failed (LLM_HTTP_429); deterministic reconciliation remains available']));
  expect([...store.open.values()].map(f => f.detail)).toEqual(['Reconciliations have reported errors for 27 minutes (10 in a row: LLM_HTTP_429)']);
});

it('measures streaks in time, so a burst of webhook reconciliations opens nothing (#197)', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let at = clock.getTime();
  const store = new MemoryFindings(), monitor = new SanityMonitor(store, () => new Date(at)), cfg = config();
  const stuck = snapshot(['harness:managed', 'harness:awaiting-pr']);
  // Ten reconciliations within two minutes: below the 27 minutes that 10 passes of the 3-minute schedule meant.
  for (let i = 0; i < 10; i++) { at += 12000; await monitor.observed(repo, cfg, stuck, report()); }
  expect(store.open.size).toBe(0);
  // Two safety-net passes 15 minutes apart: the streak lasted long enough.
  at += 1800000; await monitor.observed(repo, cfg, stuck, report());
  expect([...store.open.values()].map(f => f.detail)).toEqual(['Status awaiting-pr should be backlog but has not changed for 32 minutes (11 reconciliations)']);
});

it('neither flaps on a single clean pass nor reports a failing reconciliation as solved after a broker restart', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const alerts = { post: vi.fn(async () => {}) }, store = new MemoryFindings(), cfg = config();
  cfg.monitoring = { channel: 'C0123456789' };
  const fine = snapshot(['harness:managed', 'harness:backlog']), failing = report(['LLM planning failed (LLM_HTTP_429); deterministic reconciliation remains available']);
  let monitor = new SanityMonitor(store, ticking(), alerts);
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, fine, failing);
  // One pass that did not need the planner, then errors again: still the same open finding, no further message.
  await monitor.observed(repo, cfg, fine, report());
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, fine, failing);
  expect([...store.open.keys()]).toEqual(['reconcile_failing:-']);
  expect(alerts.post).toHaveBeenCalledTimes(1);
  // A restart forgets the streak: neither a clean pass nor a failed one decides until a full streak was seen.
  monitor = new SanityMonitor(store, ticking(), alerts);
  await monitor.observed(repo, cfg, fine, report());
  await monitor.failed(repo, 'OPERATION_FAILED');
  for (let i = 0; i < 9; i++) await monitor.observed(repo, cfg, fine, report());
  expect([...store.open.keys()]).toEqual(['reconcile_failing:-']);
  await monitor.observed(repo, cfg, fine, report());
  expect(store.open.size).toBe(0);
  expect(alerts.post).toHaveBeenCalledTimes(2);
});

it('names the fixed codes behind reconciliation errors, never their text', () => {
  expect(errorCodes(['LLM planning failed (LLM_HTTP_429); deterministic reconciliation remains available', 'Merge: PR #4: review/update/merge not confirmed (403); no unreviewed merge performed',
    'Action start_worker on #3 failed (HTTP 403, READY_NOT_GRANTED); durable intents preserved for recovery', 'something with secret text'])).toEqual(['ACTION_START_WORKER_HTTP_403', 'LLM_HTTP_429', 'MERGE_403']);
  expect(errorCodes(['Slack notification reconciliation failed; repository actions remain committed', 'LLM planning failed; old broker'])).toEqual(['LLM_FAILED', 'SLACK_FAILED']);
});

it('stays silent where a repository turns it off and never lets a store failure reach the reconciliation', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const store = { syncFindings: vi.fn(async () => { throw new Error('pool exhausted: postgres://secret'); }) };
  const monitor = new SanityMonitor(store, () => clock), cfg = config();
  await expect(monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:backlog']), report())).resolves.toBeUndefined();
  expect(warn.mock.calls.map(c => c[0])).toEqual([JSON.stringify({ event: 'factory-sanity-failed', repositoryId: 1 })]);
  cfg.monitoring = { enabled: false }; store.syncFindings.mockClear();
  await monitor.observed(repo, cfg, snapshot(['harness:managed', 'harness:awaiting-pr']), report());
  await monitor.failed(repo, 'OPERATION_FAILED');
  expect(store.syncFindings).not.toHaveBeenCalled();
});

it('posts new and resolved findings once to the configured or the notifications channel, and survives a Slack failure', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const alerts = { post: vi.fn(async () => {}) }, store = new MemoryFindings(), monitor = new SanityMonitor(store, ticking(), alerts), cfg = config();
  const stuck = snapshot(['harness:managed', 'harness:awaiting-pr']), fine = snapshot(['harness:managed', 'harness:backlog']);
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, stuck, report());
  expect(alerts.post).not.toHaveBeenCalled(); // no channel anywhere
  await monitor.observed(repo, cfg, fine, report());
  cfg.notifications.slack.enabled = true; cfg.notifications.slack.channel = '#factory';
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, stuck, report());
  await monitor.observed(repo, cfg, fine, report());
  expect(alerts.post.mock.calls).toEqual([
    ['#factory', 'SF Sanity-Check: owner/target\nNeue Probleme:\n• Status stellt sich nicht ein – https://github.com/owner/target/issues/1\n  Status awaiting-pr should be backlog but has not changed for 27 minutes (10 reconciliations)'],
    ['#factory', 'SF Sanity-Check: owner/target\nBehoben:\n• Status stellt sich nicht ein – https://github.com/owner/target/issues/1'],
  ]);
  cfg.monitoring = { channel: 'C0123456789' }; alerts.post.mockRejectedValueOnce(new Error('xoxb-secret'));
  for (let i = 0; i < 10; i++) await monitor.observed(repo, cfg, stuck, report());
  expect(alerts.post).toHaveBeenLastCalledWith('C0123456789', expect.any(String));
  expect(warn.mock.calls.map(c => c[0])).toEqual([JSON.stringify({ event: 'factory-sanity-alert-failed', repositoryId: 1 })]);
  cfg.monitoring = { slack: false }; alerts.post.mockClear();
  await monitor.observed(repo, cfg, fine, report());
  expect(alerts.post).not.toHaveBeenCalled();
});

it('still loads a configuration that sets the removed stuckRunMinutes and stalledPasses and ignores both', () => {
  const parsed = configSchema.parse({ ...config(), monitoring: { stuckRunMinutes: 60, stalledPasses: 10, repeatedFailures: 4 } });
  expect(monitoringSettings(parsed)).toEqual({ enabled: true, approvalWaitHours: 48, repeatedFailures: 4, slack: true, channel: null });
});
