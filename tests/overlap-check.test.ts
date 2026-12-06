import { beforeEach, describe, expect, it } from 'vitest';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { claimedPaths, findBlocker, generatedMatcher, overlapReasonMarkdown, resetChangedFiles, safeOverlapReason } from '../src/policies/overlap.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { queueEntries } from '../src/runtime/queue.js';
import { configSchema } from '../src/config/index.js';
import { policyVersion } from '../src/policies/engine.js';
import { clock, config, finishedAttempt, issue, MemoryGitHub } from './helpers.js';
import type { Issue, PullRequest } from '../src/types.js';

const pr = (n: number, branch: string, extra: Partial<PullRequest> = {}): PullRequest =>
  ({ number: n, state: 'open', merged: false, closingIssues: [], referencedIssues: [], headRefName: branch, headSha: `sha${n}`, ...extra } as PullRequest);
const task = (n: number, text: string, labels?: string[]): Issue => ({ ...issue(n, labels), readyAt: clock.toISOString(), body: `${text}\n\n## Acceptance criteria\n- Deterministic observable result\n` });
const setup = (on: boolean | null = true) => {
  // Parsed afresh: config() shares its nested default objects between calls.
  const github = new MemoryGitHub(), cfg = configSchema.parse(JSON.parse(JSON.stringify(config()))); cfg.execution.maxParallelWorkers = 5;
  if (on !== null) cfg.execution.overlapCheck = on;
  return { github, cfg };
};
const run = (github: MemoryGitHub, cfg: ReturnType<typeof config>, id = 'overlap') => new Manager(github, cfg, new StaticPlanner(), { correlationId: id, now: () => clock }).run();
const startOf = (report: Awaited<ReturnType<typeof run>>, n: number) => report.decisions.find(d => d.action.kind === 'start_worker' && d.action.issueNumber === n);

// The file cache lives per repository for the whole process; every test starts without it.
beforeEach(() => resetChangedFiles());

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
    expect(status).toContain('wartet auf #412 (gleiche Dateien: `src/merge/manager.ts`, `docs/merging.md`)');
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
  it('ignores generated output, by file, directory or glob, and reads the plan once per pass', async () => {
    const { github, cfg } = setup();
    github.generated = ['bundle/', './schemas/*.json', 'dist/**'];
    github.state.issues.push(task(1, 'Touches: bundle/factory.cjs, schemas/config.schema.json, dist/a/b.js, src/a.ts'), task(2, 'Touches: docs/b.md'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['bundle/factory.cjs', 'schemas/config.schema.json', 'dist/a/b.js']);
    const report = await run(github, cfg);
    expect(startOf(report, 1)?.decision.outcome).toBe('allow');
    expect(startOf(report, 2)?.decision.outcome).toBe('allow');
    expect(github.generatedRequests).toBe(1);
  });
  it('matches generated entries with trailing slashes and globs', () => {
    expect(generatedMatcher(['bundle/'])('bundle/factory.cjs')).toBe(true);
    expect(generatedMatcher(['schemas/*.json'])('schemas/config.schema.json')).toBe(true);
    expect(generatedMatcher(['schemas/*.json'])('schemas/sub/x.json')).toBe(false);
    expect(generatedMatcher(['**/*.snap'])('tests/__snapshots__/a.snap')).toBe(true);
    expect(generatedMatcher(['src/a.ts'])('src/a.tsx')).toBe(false);
    expect(generatedMatcher(['', '/'])('src/a.ts')).toBe(false);
  });
  it('names only paths of safe characters, as inline code in the status comment', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/'));
    github.state.prs.push(pr(5, 'fork/x', { foreignHead: true })); github.prFiles.set(5, ['src/@octocat <b>#1</b>.ts', 'src/ok.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.reason).toBe('wartet auf #5 (gleiche Dateien: src/ok.ts)');
    const status = () => (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status()).toContain('wartet auf #5 (gleiche Dateien: `src/ok.ts`)');
    expect(status()).not.toContain('octocat');
    github.prFiles.set(5, ['src/@octocat <b>#1</b>.ts']); github.state.prs[0]!.headSha = 'sha-new';
    expect(startOf(await run(github, cfg, 'unsafe2'), 1)?.decision.reason).toBe('wartet auf #5 (gleiche Dateien)');
    expect(status()).toContain('wartet auf #5 (gleiche Dateien)');
    expect(status()).not.toContain('octocat');
    // Queue and status comment show nothing but the shape the Factory writes.
    expect(safeOverlapReason('wartet auf #5 (gleiche Dateien: src/a.ts, docs/b.md)')).toBe('wartet auf #5 (gleiche Dateien: src/a.ts, docs/b.md)');
    expect(safeOverlapReason('wartet auf #5 (gleiche Dateien: @x <b>)')).toBeUndefined();
    expect(overlapReasonMarkdown('wartet auf #5 (gleiche Dateien: @x <b>)')).toBe('wartet auf andere Arbeit an denselben Dateien');
  });
  it('does not hold a task with an empty claim', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Implement the feature in prose only.'));
    github.state.prs.push(pr(5, 'feature/x')); github.prFiles.set(5, ['src/a.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.outcome).toBe('allow');
  });
  it('claims the files of earlier attempts of the task', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Implement the feature in prose only.'));
    await finishedAttempt(github, 1, 'failed');
    // The task was revised after its failed attempt, whose pull request was closed: the new version starts afresh.
    github.state.issues[0]!.body = task(1, 'Implement the revised feature in prose only.').body;
    github.state.prs.push(pr(10, 'sf/issue-1/exec-old', { state: 'closed' }), pr(11, 'feature/y'));
    github.prFiles.set(10, ['src/a.ts']); github.prFiles.set(11, ['src/a.ts']);
    expect(startOf(await run(github, cfg), 1)?.decision.reason).toBe('wartet auf #11 (gleiche Dateien: src/a.ts)');
    // Without the earlier attempt's files the claim is empty and nothing holds the start.
    resetChangedFiles(); github.prFiles.set(10, []);
    expect(startOf(await run(github, cfg, 'earlier2'), 1)?.decision.outcome).toBe('allow');
  });
  it('never blocks a task by its own pull requests, only by others', async () => {
    const { github, cfg } = setup();
    github.state.issues.push(task(1, 'Touches: src/a.ts'));
    github.state.prs.push(pr(10, 'sf/issue-1/exec-1'), pr(12, 'person/x', { closingIssues: [1] }), pr(13, 'person/y', { metaTask: 1 }));
    for (const n of [10, 12, 13, 14, 15]) github.prFiles.set(n, ['src/a.ts']);
    const own = () => { const tasks = reconstruct(github.state, cfg, clock); return findBlocker(github, tasks.find(t => t.issue.number === 1)!, tasks, github.state, new Map(), []); };
    expect(await own()).toBeUndefined();
    // A fork's branch that only looks like the task's own is somebody else's work.
    github.state.prs.push(pr(15, 'sf/issue-1/fake', { foreignHead: true }), pr(14, 'feature/z'));
    expect(await own()).toEqual({ number: 14, kind: 'pr', shared: ['src/a.ts'] });
  });
  it.each(['review', 'conflict'] as const)('never holds a %s rework of the task\'s own pull request', async cause => {
    const { github, cfg } = setup(); cfg.execution.rework = true; cfg.execution.maxRetries = 2;
    github.state.issues.push(task(1, 'Touches: src/a.ts'));
    await finishedAttempt(github, 1, 'success');
    const executionId = '00010000'.padEnd(32, 'a');
    await github.writeEvent(1, { version: 1, key: 'review:0', at: clock.toISOString(), correlationId: 'test', data: { type: 'merge_changes_requested', prNumber: 5,
      head: 'b'.repeat(40), executionId, reviewKey: 'c'.repeat(64), review: { decision: 'request_changes', reason: 'Changes needed',
        findings: [{ path: 'src/a.ts', severity: 'blocking', explanation: 'Problem' }] }, cause } });
    github.state.prs.push(pr(5, `sf/issue-1/${executionId}`, { closingIssues: [1] }), pr(7, 'claude/thread'));
    github.prFiles.set(5, ['src/a.ts']); github.prFiles.set(7, ['src/a.ts']);
    expect(reconstruct(github.state, cfg, clock)[0]).toMatchObject({ reworkable: true });
    const report = await run(github, cfg);
    const rework = report.decisions.find(d => d.action.kind === 'retry_worker' && d.action.issueNumber === 1);
    expect(rework).toBeDefined();
    expect(rework!.decision.reason).not.toMatch(/^wartet auf/);
    // The check does not even look at the files: a rework continues the task's own pull request.
    expect(github.fileRequests).toEqual([]);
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
    // A new client for the same repository (the broker may build one per pass) costs no request either.
    const next = new MemoryGitHub(); next.state = github.state; next.prFiles = github.prFiles;
    await run(next, cfg, 'c4');
    expect(next.fileRequests).toEqual([]);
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
