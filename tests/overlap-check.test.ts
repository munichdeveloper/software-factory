import { describe, expect, it } from 'vitest';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { claimedPaths, clearChangedFilesCache, generatedMatcher, overlapReason, ownsPullRequest } from '../src/policies/overlap.js';
import { queueEntries } from '../src/runtime/queue.js';
import { configSchema } from '../src/config/index.js';
import { evaluate, policyVersion } from '../src/policies/engine.js';
import { proposal } from '../src/llm/provider.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { clock, config, finishedAttempt, issue, MemoryGitHub } from './helpers.js';
import type { Issue, PullRequest } from '../src/types.js';

const pr = (n: number, branch: string, extra: Partial<PullRequest> = {}): PullRequest =>
  ({ number: n, state: 'open', merged: false, closingIssues: [], referencedIssues: [], headRefName: branch, headSha: `sha${n}`, ...extra } as PullRequest);
const task = (n: number, text: string, labels?: string[]): Issue => ({ ...issue(n, labels), readyAt: clock.toISOString(), body: `${text}\n\n## Acceptance criteria\n- Deterministic observable result\n` });
const setup = (on: boolean | null = true) => {
  clearChangedFilesCache();
  // Parsed afresh: config() shares its nested default objects between calls.
  const github = new MemoryGitHub(), cfg = configSchema.parse(JSON.parse(JSON.stringify(config()))); cfg.execution.maxParallelWorkers = 5;
  if (on !== null) cfg.execution.overlapCheck = on;
  return { github, cfg };
};
const run = (github: MemoryGitHub, cfg: ReturnType<typeof config>, id = 'overlap') => new Manager(github, cfg, new StaticPlanner(), { correlationId: id, now: () => clock }).run();
const startOf = (report: Awaited<ReturnType<typeof run>>, n: number) => report.decisions.find(d => d.action.kind === 'start_worker' && d.action.issueNumber === n);

describe('claimedPaths', () => {
  it('reads inline code paths and Touches lines, directories included, and ignores prose', () => {
    const body = 'Change `src/merge/manager.ts` and `docs/`, see `execution.overlapCheck`, `sf:meta`, and/or src/other.ts in prose.\nTouches: tests/merge.test.ts, src/runtime\n`package.json` `Depends on:` `a b/c.ts` `src/*.ts`';
    expect(claimedPaths(body).sort()).toEqual(['docs', 'package.json', 'src/merge/manager.ts', 'src/runtime', 'tests/merge.test.ts']);
  });
});

describe('execution.overlapCheck', () => {
  it('holds a task behind a Factory pull request and names it, the shared files, and the queue reason; no hang', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Edit `src/merge/manager.ts` and `docs/merging.md`.'));
    github.state.prs.push(pr(412, 'sf/issue-9/exec-1')); github.prFiles.set(412, ['src/merge/manager.ts', 'docs/merging.md', 'x.ts']);
    const manager = new Manager(github, cfg, new StaticPlanner(), { correlationId: 'o1', now: () => clock });
    const report = await manager.run();
    const reason = 'wartet auf #412 (gleiche Dateien: src/merge/manager.ts, docs/merging.md)';
    expect(startOf(report, 1)?.decision).toMatchObject({ outcome: 'deny', reason });
    expect(manager.lastHolds.size).toBe(0);
    const status = (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status).toContain(reason);
    const [entry] = queueEntries(manager.settledSnapshot!, cfg, report, github.repository, manager.lastRejections, clock, new Map(), manager.lastHolds);
    expect(entry).toMatchObject({ stage: 'queued', reason });
    github.state.prs[0]!.state = 'closed';
    expect(startOf(await run(github, cfg, 'o1b'), 1)?.decision.outcome).toBe('allow');
  });
  it('holds behind a pull request that is not the Factory\'s and limits the shared paths to three', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: a.ts, b.ts, c.ts, d.ts'));
    github.state.prs.push(pr(7, 'claude/thread', { closingIssues: [] })); github.prFiles.set(7, ['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.reason).toBe('wartet auf #7 (gleiche Dateien: a.ts, b.ts, c.ts)');
  });
  it('holds behind a running task and starts two non-overlapping tasks in parallel', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/a.ts'));
    expect(startOf(await run(github, cfg, 'a'), 1)?.decision.outcome).toBe('allow');
    github.state.issues.push(task(2, 'Edit `src/a.ts`.'), task(3, 'Edit `src/c.ts`.'));
    const report = await run(github, cfg, 'b');
    expect(startOf(report, 2)?.decision.reason).toBe('wartet auf #1 (gleiche Dateien: src/a.ts)');
    expect(startOf(report, 3)?.decision.outcome).toBe('allow');
  });
  it('lets a directory claim cover the files below it', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/merge/'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/merge/manager.ts', 'src/merge-other/y.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.reason).toBe('wartet auf #5 (gleiche Dateien: src/merge/manager.ts)');
    github.prFiles.set(5, ['src/merge-other/y.ts']); github.state.prs[0]!.headSha = 'sha-new';
    expect(startOf(await run(github, cfg, 'dir2'), 1)?.decision.outcome).toBe('allow');
  });
  it('ignores generated output', async () => {
    const { github, cfg } = setup();
    github.generated = ['bundle'];
    github.state.issues.push(task(1, 'Touches: bundle/factory.cjs, src/a.ts'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['bundle/factory.cjs']);
    expect(startOf(await run(github, cfg), 1)?.decision.outcome).toBe('allow');
  });
  it('does not hold a task with an empty claim', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Implement the feature in prose only.'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/a.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.outcome).toBe('allow');
  });
  it('lets the earlier attempts\' files claim and never blocks a task by its own pull request', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Implement the feature in prose only.'));
    await finishedAttempt(github, 1, 'failed');
    github.state.prs.push(pr(10, 'sf/issue-1/exec-old', { state: 'closed' }), pr(11, 'feature/y')); github.prFiles.set(10, ['src/a.ts']); github.prFiles.set(11, ['src/a.ts']);
    const report = await run(github, cfg);
    // The plain retry is no start_worker; the claim itself comes from the closed own pull request.
    expect(report.decisions.find(d => d.action.kind === 'retry_worker')?.decision.reason).not.toMatch(/^wartet auf/);
    const { github: g2, cfg: c2 } = setup();
    g2.state.issues.push(task(1, 'Touches: src/a.ts'));
    g2.state.prs.push(pr(10, 'sf/issue-1/exec-1')); g2.prFiles.set(10, ['src/a.ts']);
    expect(startOf(await run(g2, c2), 1)?.decision.reason ?? '').not.toMatch(/^wartet auf/);
  });
  it('starts only the higher-priority one of two overlapping candidates in a pass', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/a.ts'), task(2, 'Touches: src/a.ts', ['harness:managed', 'harness:ready', 'harness:priority-high']));
    const report = await run(github, cfg);
    expect(startOf(report, 2)?.decision.outcome).toBe('allow');
    expect(startOf(report, 1)?.decision.reason).toBe('wartet auf #2 (gleiche Dateien: src/a.ts)');
  });
  it('reads the files of an unchanged pull request once per head SHA', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/a.ts'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/a.ts']);
    await run(github, cfg, 'c1'); await run(github, cfg, 'c2');
    expect(github.fileRequests).toEqual([5]);
    github.state.prs[0]!.headSha = 'newsha'; await run(github, cfg, 'c3');
    expect(github.fileRequests).toEqual([5, 5]);
  });
  it('changes nothing without the key', async () => {
    const { github, cfg } = setup(null);
    github.state.issues.push(task(1, 'Touches: src/a.ts'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/a.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.outcome).toBe('allow');
    expect(github.fileRequests).toEqual([]);
    const plain = configSchema.parse(JSON.parse(JSON.stringify(config())));
    expect('overlapCheck' in plain.execution).toBe(false);
    const on = JSON.parse(JSON.stringify(config())); on.execution.overlapCheck = true;
    expect(policyVersion(configSchema.parse(on))).not.toBe(policyVersion(plain));
    const off = setup(false); off.github.state.issues.push(task(1, 'Touches: src/a.ts'));
    off.github.state.prs.push(pr(5, 'feature/x')); off.github.prFiles.set(5, ['src/a.ts']);
    expect(startOf(await run(off.github, off.cfg), 1)?.decision.outcome).toBe('allow');
  });
});

describe('overlap hold details', () => {
  it('never holds a rework or conflict rework of a task\'s own pull request, but holds a plain start', () => {
    const cfg = config(); const api = new MemoryGitHub(); api.state.issues.push(task(1, 'Touches: src/a.ts'));
    const base = reconstruct(api.state, cfg, clock)[0]!;
    const overlapHold = 'wartet auf #9 (gleiche Dateien: src/a.ts)';
    const ctx = (t: typeof base) => ({ config: cfg, task: t, source: 'planner' as const, approved: true, overlapHold, budget: { actions: 0, newIssues: 0, activeWorkers: 0 } });
    expect(evaluate(proposal(base, 'start_worker', 'go'), ctx(base))).toMatchObject({ outcome: 'deny', reason: overlapHold });
    for (const reworkCause of ['review', 'conflict'] as const) {
      const own = { ...base, hasOpenPR: true, reworkable: true, reworkCause };
      expect(evaluate(proposal(own, 'retry_worker', 'go'), ctx(own)).reason).not.toBe(overlapHold);
    }
  });
  it('does not treat a pull request from a fork as the task\'s own, however it links the task', () => {
    const fork = pr(3, 'feature/z', { closingIssues: [1], foreignHead: true });
    expect(ownsPullRequest(fork, 1)).toBe(false);
    expect(ownsPullRequest({ ...fork, foreignHead: undefined }, 1)).toBe(true);
    expect(ownsPullRequest(pr(4, 'sf/issue-1/exec-1', { foreignHead: true }), 1)).toBe(false);
  });
  it('names only plain paths in the reason, never file names that mention, link or mark up', () => {
    const odd = ['src/@octocat/x.ts', 'a b.ts', 'src/<img>.ts', 'docs/`x`.md', '#12.md', `src/${'long'.repeat(40)}.ts`, 'src/ok.ts'];
    expect(overlapReason({ number: 5, kind: 'pr', shared: odd })).toBe('wartet auf #5 (gleiche Dateien: src/ok.ts)');
    expect(overlapReason({ number: 5, kind: 'pr', shared: odd.slice(0, 3) })).toBe('wartet auf #5 (gleiche Dateien: Dateinamen nicht darstellbar)');
  });
  it('keeps unsafe file names of a foreign pull request out of the status comment and the queue', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/@octocat #1 <b>x</b>.ts', 'src/real.ts']);
    const manager = new Manager(github, cfg, new StaticPlanner(), { correlationId: 'u', now: () => clock });
    const report = await manager.run();
    expect(startOf(report, 1)?.decision.reason).toBe('wartet auf #5 (gleiche Dateien: src/real.ts)');
    const status = (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status).not.toMatch(/octocat|<b>/);
  });
  it('matches generated entries written as directory, directory with slash, or glob', () => {
    const generated = generatedMatcher(['bundle/', 'schemas/**', 'src/*.gen.ts', 'package-lock.json']);
    expect(['bundle/a.cjs', 'schemas/x/y.json', 'src/a.gen.ts', 'package-lock.json'].every(generated)).toBe(true);
    expect(['bundles/a.cjs', 'src/a.ts', 'src/x/a.gen.ts', 'package.json'].some(generated)).toBe(false);
  });
  it('reads the files of an unchanged pull request once even when every pass uses a new client, and the plan once per pass', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/a.ts'), task(2, 'Touches: src/b.ts'), task(3, 'Touches: src/c.ts'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/a.ts']);
    await run(github, cfg, 'n1');
    const second = new MemoryGitHub(); second.state = structuredClone(github.state); second.prFiles = github.prFiles;
    let plans = 0; second.generatedPaths = async () => { plans++; return []; };
    await run(second, cfg, 'n2');
    expect(github.fileRequests).toEqual([5]);
    expect(second.fileRequests).toEqual([]);
    expect(plans).toBe(1);
  });
  it('keeps the policy hash for overlapCheck false and absent alike', () => {
    const plain = configSchema.parse(JSON.parse(JSON.stringify(config())));
    const off = JSON.parse(JSON.stringify(config())); off.execution.overlapCheck = false;
    expect(policyVersion(configSchema.parse(off))).toBe(policyVersion(plain));
  });
});
