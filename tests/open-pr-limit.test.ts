import { describe, expect, it, vi } from 'vitest';
import { Manager } from '../src/manager/index.js';
import { evaluate, openFactoryPullRequests } from '../src/policies/engine.js';
import { proposal, StaticPlanner, type PlanLoad } from '../src/llm/provider.js';
import { JevPlanner } from '../src/llm/jev-planner.js';
import { RiskSplitPlanner } from '../src/llm/risk-split.js';
import { SizeSplitPlanner } from '../src/llm/size-split.js';
import { queueEntries } from '../src/runtime/queue.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { configSchema } from '../src/config/index.js';
import { policyVersion } from '../src/policies/engine.js';
import { clock, config, finishedAttempt, issue, MemoryGitHub } from './helpers.js';
import type { PullRequest } from '../src/types.js';

const pr = (n: number, issueNumber: number, extra: Partial<PullRequest> = {}): PullRequest =>
  ({ number: n, state: 'open', merged: false, closingIssues: [], referencedIssues: [], headRefName: `sf/issue-${issueNumber}/exec-${n}`, ...extra } as PullRequest);
const ctxFor = (open: number, limit: number | undefined, kind: 'start_worker' | 'retry_worker' = 'start_worker', patch = {}) => {
  const cfg = config(); if (limit !== undefined) cfg.execution.maxOpenPullRequests = limit;
  const api = new MemoryGitHub(); api.state.issues.push(issue());
  const task = { ...reconstruct(api.state, cfg, clock)[0]!, ...patch };
  return { action: proposal(task, kind, 'go'), ctx: { config: cfg, task, source: 'planner' as const, approved: true, budget: { actions: 0, newIssues: 0, activeWorkers: 0, openPullRequests: open } } };
};

describe('execution.maxOpenPullRequests', () => {
  it('denies a start at the limit and allows it below', () => {
    const at = ctxFor(4, 4); expect(evaluate(at.action, at.ctx)).toMatchObject({ outcome: 'deny', reason: 'Maximum open pull requests reached' });
    const below = ctxFor(3, 4); expect(evaluate(below.action, below.ctx).outcome).toBe('allow');
  });
  it('does not change anything without the key', () => {
    const f = ctxFor(50, undefined); expect(evaluate(f.action, f.ctx).outcome).toBe('allow');
    const cfg = configSchema.parse(JSON.parse(JSON.stringify(config())));
    expect('maxOpenPullRequests' in cfg.execution).toBe(false);
    const withKey = JSON.parse(JSON.stringify(config())); withKey.execution.maxOpenPullRequests = 3;
    expect(policyVersion(configSchema.parse(withKey))).not.toBe(policyVersion(cfg));
    expect(configSchema.safeParse({ ...JSON.parse(JSON.stringify(config())), execution: { maxOpenPullRequests: 21 } }).success).toBe(false);
  });
  it('never denies the rework of a task that has its own open pull request', () => {
    const f = ctxFor(4, 4, 'retry_worker', { hasOpenPR: true, reworkable: true });
    expect(evaluate(f.action, f.ctx).reason).not.toBe('Maximum open pull requests reached');
  });
  it('counts draft pull requests, stack parts and executions without a pull request once', () => {
    const cfg = config(); const api = new MemoryGitHub(); api.state.issues.push(issue(1), issue(2));
    const tasks = reconstruct(api.state, cfg, clock);
    const prs = [pr(10, 1, { draft: true } as Partial<PullRequest>), pr(11, 1), pr(12, 7, { foreignHead: true }), pr(13, 8, { state: 'closed' }), { ...pr(14, 9), headRefName: 'feature/x' }];
    expect(openFactoryPullRequests(tasks, prs)).toBe(2);
    const active = tasks.map(t => t.issue.number === 2 ? { ...t, executions: [{ active: true } as never] } : t);
    expect(openFactoryPullRequests(active, prs)).toBe(3);
    expect(openFactoryPullRequests(active, [pr(15, 2)])).toBe(1);
    // The stack pull request waits for review and merge like any other Factory pull request.
    expect(openFactoryPullRequests(tasks, [...prs, { ...pr(16, 0), headRefName: 'sf/stack-5' }, { ...pr(17, 0), headRefName: 'sf/stack-5-old' }])).toBe(3);
  });
});

describe('a start held by the open pull request limit', () => {
  it('shows the reason in the status comment and the queue and is no hang; starts after a merge', async () => {
    const github = new MemoryGitHub(), cfg = config(); cfg.execution.maxOpenPullRequests = 1;
    github.state.issues.push({ ...issue(), readyAt: clock.toISOString() });
    github.state.prs.push(pr(20, 99));
    const manager = new Manager(github, cfg, new StaticPlanner(), { correlationId: 'pr-limit', now: () => clock });
    const report = await manager.run();
    expect(report.decisions.find(d => d.action.kind === 'start_worker')?.decision.reason).toBe('Maximum open pull requests reached');
    expect(manager.lastHolds.size).toBe(0);
    const status = (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status).toContain('wartet: 1 offene Factory-PRs, Grenze 1');
    const [entry] = queueEntries(manager.settledSnapshot!, cfg, report, github.repository, manager.lastRejections, clock, new Map(), manager.lastHolds);
    expect(entry).toMatchObject({ stage: 'queued', reason: 'wartet: 1 offene Factory-PRs, Grenze 1' });
    github.state.prs[0]!.state = 'closed';
    const next = await new Manager(github, cfg, new StaticPlanner(), { correlationId: 'pr-limit-2', now: () => clock }).run();
    expect(next.decisions.find(d => d.action.kind === 'start_worker')?.decision.reason).not.toBe('Maximum open pull requests reached');
  });
});

describe('a retry held by the open pull request limit', () => {
  it('shows the wait in the status comment and the queue instead of the last error', async () => {
    const github = new MemoryGitHub(), cfg = config(); cfg.execution.maxOpenPullRequests = 1;
    github.state.issues.push(issue()); await finishedAttempt(github, 1, 'failed');
    github.state.prs.push(pr(20, 99));
    const manager = new Manager(github, cfg, new StaticPlanner(), { correlationId: 'pr-limit-retry', now: () => clock });
    const report = await manager.run();
    expect(report.decisions.find(d => d.action.kind === 'retry_worker')?.decision.reason).toBe('Maximum open pull requests reached');
    expect(manager.lastHolds.size).toBe(0);
    const status = (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status).toContain('The next attempt waits: wartet: 1 offene Factory-PRs, Grenze 1');
    expect(status).not.toContain('Nothing; the Factory retries on its own.');
    const [entry] = queueEntries(manager.settledSnapshot!, cfg, report, github.repository, manager.lastRejections, clock, new Map(), manager.lastHolds);
    expect(entry).toMatchObject({ stage: 'retry', reason: 'wartet: 1 offene Factory-PRs, Grenze 1' });
  });
});

describe('Jev planner slots', () => {
  it('asks nothing when the open pull request limit leaves no slot', async () => {
    const cfg = config(); cfg.execution.maxOpenPullRequests = 2; cfg.execution.maxParallelWorkers = 5;
    const api = new MemoryGitHub(); api.state.issues.push(issue(1), issue(2));
    const tasks = reconstruct(api.state, cfg, clock);
    const routing = { choose: vi.fn() } as never;
    const planner = new JevPlanner(routing, 'o/r', new StaticPlanner());
    const load: PlanLoad = { activeWorkers: 0, openPullRequests: 2 };
    const plan = await planner.plan(tasks, { ...cfg, router: { ...(cfg.router ?? {}), enabled: true } as never }, load);
    expect(plan.actions.filter(a => a.kind === 'start_worker').length).toBe(2);
    expect((routing as unknown as { choose: ReturnType<typeof vi.fn> }).choose).not.toHaveBeenCalled();
  });
  it('receives the load through the broker\'s planner wrappers (size split around risk split around Jev)', async () => {
    const cfg = config(); cfg.execution.maxOpenPullRequests = 2; cfg.execution.maxParallelWorkers = 5;
    const api = new MemoryGitHub(); api.state.issues.push(issue(1), issue(2));
    const tasks = reconstruct(api.state, cfg, clock);
    const routing = { choose: vi.fn() } as never;
    // The same composition as src/runtime/main.ts builds for llm.provider "jev".
    const planner = new SizeSplitPlanner(new RiskSplitPlanner(new JevPlanner(routing, 'o/r', new StaticPlanner()), undefined), undefined);
    const plan = await planner.plan(tasks, { ...cfg, router: { ...(cfg.router ?? {}), enabled: true } as never }, { activeWorkers: 0, openPullRequests: 2 });
    expect(plan.actions.filter(a => a.kind === 'start_worker').length).toBe(2);
    expect((routing as unknown as { choose: ReturnType<typeof vi.fn> }).choose).not.toHaveBeenCalled();
  });
});
