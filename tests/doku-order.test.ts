import { describe, expect, it, vi } from 'vitest';
import { authorizeManagedLabel, readyApprovalOf } from '../src/runtime/ready-approval.js';
import { dokuOrder, hasReadyGrant } from '../src/state/lifecycle.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { dokuMergeText, statusView } from '../src/manager/status.js';
import { queueStages } from '../src/manager/status.js';
import { MergeManager } from '../src/merge/manager.js';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { protectedPathBlockPrefix } from '../src/state/protected-paths.js';
import { validateChanges, type CodingArtifact } from '../src/workers/coding.js';
import { clock, config, issue, MemoryGitHub } from './helpers.js';
import { reconciliationPlan } from '../src/manager/plan.js';
import { addIntent, addResult, temporal } from './merge-helpers.js';
import { evaluate } from '../src/policies/engine.js';
import { proposal } from '../src/llm/provider.js';
import { detectStuck, StateTracker, type OpsObservation } from '../src/runtime/ops-agent.js';
import type { Issue } from '../src/types.js';

const app = 'factory-app[bot]', trusted = [app];
const doku = (over: Partial<Issue> = {}): Issue => ({ ...issue(7, ['harness:managed', 'harness:backlog', 'sf:doku']), createdAt: clock.toISOString(), authorType: 'Bot', authorLogin: app,
  dokuLabelActors: [app], ...over });
const source = (i: Issue) => ({ getIssue: async () => i, readyEvents: async () => [], canApprove: async () => false });

describe('documentation order start grant (#805)', () => {
  it('counts as released without harness:ready when the Factory App created it, in the ready-label and the managed-label mode', async () => {
    const task = doku();
    expect(dokuOrder(task, trusted)).toBe(true); expect(hasReadyGrant(task, trusted)).toBe(true);
    const proof = await readyApprovalOf(7, source(task), trusted);
    expect(proof).toMatchObject({ eventId: 7, actor: 'factory-app' });
    // The proof is stable, so the runtime's repeated checks agree.
    expect(await readyApprovalOf(7, source(task), trusted, proof)).toEqual(proof);
    expect(await authorizeManagedLabel(task, [], async () => false, trusted)).toEqual(proof);
  });
  it.each([
    ['a person', { authorType: 'User', authorLogin: 'maintainer' }],
    ['another account', { authorType: 'Bot', authorLogin: 'other-app[bot]' }],
    ['a label set by a person afterwards', { dokuLabelActors: ['maintainer'] }],
    ['no evidence of who set the label', { dokuLabelActors: undefined }],
    ['no labeled event', { dokuLabelActors: [] }],
    ['no managed label', { labels: ['sf:doku', 'harness:backlog'] }],
  ])('changes nothing when sf:doku comes from %s', async (_name, over) => {
    const task = doku(over as Partial<Issue>);
    expect(dokuOrder(task, trusted)).toBe(false); expect(hasReadyGrant(task, trusted)).toBe(false);
    await expect(readyApprovalOf(7, source(task), trusted)).rejects.toThrow();
    await expect(authorizeManagedLabel(task, [], async () => false, trusted)).rejects.toThrow('MANAGED_GRANT_REQUIRED');
  });
  it('refuses a text a person without write access changed', async () => {
    const task = doku({ contentEdits: [{ actor: 'stranger', at: clock.toISOString(), trusted: false }] });
    await expect(readyApprovalOf(7, source(task), trusted)).rejects.toThrow('READY_CONTENT_CHANGED');
  });
});

describe('documentation order lifecycle (#805)', () => {
  const cfg = () => { const c = config(); c.manager.trustedActors = ['github-actions[bot]', app]; return c; };
  const withPr = (pr: object) => {
    const x = new MemoryGitHub(), exec = 'a'.repeat(32);
    x.state.issues = [doku()]; x.state.readyIsGrant = true;
    x.state.prs = [{ number: 9, state: 'open', merged: false, closingIssues: [7], referencedIssues: [], headRefName: `sf/issue-7/${exec}`, ...pr } as never];
    return x.state;
  };
  it('has a stage of its own that waits for a person', () => {
    expect(queueStages).toContain('awaiting-person');
    const snapshot = withPr({}), task = reconstruct(snapshot, cfg(), clock)[0]!;
    expect(statusView({ ...task, hasOpenPR: true }, cfg(), { repository: 'o/r', readyIsGrant: true })).toMatchObject({ stage: 'awaiting-person' });
    expect(statusView({ ...task, hasOpenPR: true }, cfg(), { repository: 'o/r', readyIsGrant: true }).body).toContain('person to merge');
  });
});

describe('documentation order end (#805)', () => {
  const cfg = () => { const c = config(); c.manager.trustedActors = ['github-actions[bot]', app]; return c; };
  const pr = (over: object) => ({ number: 9, state: 'closed', merged: false, closingIssues: [7], referencedIssues: [], headRefName: `sf/issue-7/${'a'.repeat(32)}`, ...over }) as never;
  const setup = (over: object) => {
    const x = temporal(), exec = 'a'.repeat(32);
    x.snapshot.issues = [doku({ number: 7 })]; x.snapshot.readyIsGrant = true; x.snapshot.prs = [pr(over)];
    x.snapshot.comments.get(7)!.length = 0;
    addIntent(x, exec, []); addResult(x, exec, 'success', ['https://github.com/owner/target/pull/9']);
    return x.snapshot;
  };
  it('ends without a restart when a person closes the pull request', () => {
    const task = reconstruct(setup({}), cfg(), clock)[0]!;
    expect(task.dokuAbandoned).toBe(true); expect(task.desiredStatus).toBe('done');
    expect(reconciliationPlan([task]).map(a => a.kind)).toContain('close_issue');
    expect(reconciliationPlan([task]).map(a => a.kind)).not.toContain('start_worker');
  });
  it('ends as done when a person merges it', () => {
    const task = reconstruct(setup({ merged: true, mergedAt: clock.toISOString() }), cfg(), clock)[0]!;
    expect(task.hasClosingMerge).toBe(true); expect(task.dokuAbandoned).toBeUndefined(); expect(task.desiredStatus).toBe('done');
  });
});

describe('the merge pass never merges a documentation pull request (#805)', () => {
  const run = async (labels: string[], owner = doku()) => {
    const x = temporal(); x.f.draft = false; x.f.labels = labels; x.snapshot.issues = [owner];
    x.cfg.manager.trustedActors = ['github-actions[bot]', app]; x.cfg.merge.risk.enabled = false;
    x.cfg.execution.rework = true; const addLabel = vi.fn(async () => {}); Object.assign(x.api, { addLabel });
    const report = await new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true }).run(structuredClone(x.snapshot));
    return { x, report, addLabel };
  };
  it('labels the pull request, reviews it and leaves the merge to a person', async () => {
    const { x, report, addLabel } = await run([]);
    expect(report.errors).toHaveLength(0);
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(addLabel).toHaveBeenCalledWith(52, 'sf:doku');
    expect(x.reviewer.review).toHaveBeenCalled();
    expect(x.f.comments.at(-1)!.body).toContain('Eine Person mergt diesen PR');
  });
  it('says that only documentation pull requests above low wait for a person', () => {
    expect(dokuMergeText).toContain('low'); expect(dokuMergeText).toContain('Eine Person mergt');
  });
  it('merges a documentation pull request of risk class low, waits for medium', async () => {
    for (const [cls, merged] of [['low', true], ['medium', false]] as const) {
      const x = temporal(); x.f.draft = false; x.f.labels = []; x.snapshot.issues = [doku()];
      x.cfg.manager.trustedActors = ['github-actions[bot]', app]; x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.mode = 'enforce'; x.cfg.merge.risk.autoMergeUpTo = 'medium';
      Object.assign(x.api, { addLabel: vi.fn(async () => {}), riskLabel: vi.fn(async () => {}) });
      const assessor = { assess: async () => ({ class: cls, reason: 'doku', factors: [] }) };
      await new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor: assessor as never }).run(structuredClone(x.snapshot));
      if (merged) expect(x.api.merge).toHaveBeenCalled(); else { expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('Eine Person mergt diesen PR'); }
    }
  });
  it('neither updates nor reviews a held documentation pull request again while the base moves, but does after its own change changes (#735)', async () => {
    const { x } = await run([]);
    expect(x.reviewer.review).toHaveBeenCalledTimes(1);
    const update = vi.fn(async () => 'd'.repeat(40)); Object.assign(x.api, { update, addLabel: vi.fn(async () => {}) });
    x.f.labels = [...x.f.labels, 'sf:doku']; // what the real addLabel did
    x.cfg.merge.updateBranch = true; const comments = x.f.comments.length;
    const again = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true }).run(structuredClone(x.snapshot));
    for (const base of ['e', 'f', '1']) { x.f.base = base.repeat(40); x.f.mergeState = 'BEHIND'; x.f.behindBy = 3; await again(); }
    expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(update).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.f.comments.length).toBe(comments);
    x.f.mergeState = 'CLEAN'; x.f.behindBy = 0; x.own.patch = '-old\n+changed'; await again();
    expect(x.reviewer.review).toHaveBeenCalledTimes(2);
  });
  it('merges an ordinary pull request in the same setup (control)', async () => {
    const { x } = await run([], issue(7));
    expect(x.api.merge).toHaveBeenCalled();
  });
  it('does not merge a pull request labelled sf:doku either', async () => {
    const { x, addLabel } = await run(['sf:doku', 'sf:automerge'], issue(7));
    expect(x.api.merge).not.toHaveBeenCalled(); expect(addLabel).not.toHaveBeenCalled();
  });
});

describe('the start policy accepts a documentation order without harness:ready (#805)', () => {
  const ctxOf = (task: Issue) => {
    const cfg = config(); cfg.manager.trustedActors = ['github-actions[bot]', app];
    const github = new MemoryGitHub(); github.state.issues.push(task); github.state.readyIsGrant = true;
    return { config: cfg, task: reconstruct(github.state, cfg, clock)[0]!, budget: { actions: 0, newIssues: 0, activeWorkers: 0 }, source: 'reconcile' as const, readyIsGrant: true };
  };
  it('lets a start and the transition to ready pass in the ready-label mode', () => {
    const ctx = ctxOf(doku());
    expect(evaluate(proposal(ctx.task, 'start_worker', 'go'), ctx).reason).not.toContain('grant');
    expect(evaluate({ kind: 'transition', issueNumber: 7, status: 'ready', reason: 'grant' } as never, ctx).reason).not.toContain('grant');
  });
  it('still refuses the same start for sf:doku a person set', () => {
    const ctx = ctxOf(doku({ dokuLabelActors: ['maintainer'] }));
    expect(evaluate(proposal(ctx.task, 'start_worker', 'go'), ctx)).toMatchObject({ outcome: 'deny', reason: expect.stringContaining('grant') });
  });
});

describe('the ops agent and a documentation pull request (#805)', () => {
  const at = new Date(clock.getTime() - 3 * 3600_000).toISOString();
  const obsOf = (pr: object): OpsObservation => ({ repository: 'o/r', repositoryId: 1, findings: [], failure: null, maxCostUsd: 5,
    tasks: [{ number: 7, title: 'Doku', stage: 'awaiting-person', status: 'in-review', labels: ['harness:managed', 'sf:doku'], since: at, reason: null, pullRequests: [9] }],
    pulls: [{ number: 9, title: 'PR', headBranch: 'sf/issue-7/' + 'a'.repeat(32), head: 'a'.repeat(40), base: 'b'.repeat(40), baseBranch: 'main', draft: false, sameRepository: true,
      labels: ['sf:doku'], mergeState: 'CLEAN', checks: [{ name: 'ci', state: 'success' }], mergeStep: 'waiting', mergeDetail: dokuMergeText, adopted: false, ...pr } as never] });
  const found = (pr: object) => { const tracker = new StateTracker(); detectStuck(obsOf(pr), tracker, clock, true);
    return detectStuck(obsOf(pr), tracker, new Date(clock.getTime() + 31 * 60_000), true).map(s => [s.key, s.kinds]); };
  it('is no hang while the pull request is green', () => expect(found({})).toEqual([]));
  it('is a hang when the merge pass did not hold the pull request (low risk goes the normal way)', () => {
    expect(found({ mergeStep: 'waiting', mergeDetail: dokuMergeText })).toEqual([]);
    expect(found({ mergeStep: 'approval-required', mergeDetail: 'x' }).length).toBeGreaterThan(0);
  });
  it('is a hang as usual for an awaiting-person task without a known pull request', () => {
    const run = (pullRequests: number[]) => { const o = obsOf({}); o.tasks[0].pullRequests = pullRequests; o.tasks[0].labels.push('harness:failed'); const tracker = new StateTracker(); detectStuck(o, tracker, clock, true);
      return detectStuck(o, tracker, new Date(clock.getTime() + 31 * 60_000), true).map(s => s.task); };
    expect(run([9])).toEqual([]);
    expect(run([])).toEqual([7]);
    expect(run([99])).toEqual([7]);
  });
  it('is a hang as usual when the pull request is red or conflicting', () => {
    expect(found({ checks: [{ name: 'ci', state: 'failure' }] })).toEqual([['o/r#pr9', ['stalled']]]);
    expect(found({ mergeState: 'DIRTY' })).toEqual([['o/r#pr9', ['conflict', 'stalled']]]);
  });
});

describe('the ops agent and a pull request only a person merges (#754)', () => {
  const at = new Date(clock.getTime() - 3 * 3600_000).toISOString();
  const obsOf = (pr: object): OpsObservation => ({ repository: 'o/r', repositoryId: 1, findings: [], failure: null, maxCostUsd: 5,
    tasks: [{ number: 7, title: 'Task', stage: 'awaiting-pr', status: 'in-review', labels: ['harness:managed'], since: at, reason: null, pullRequests: [9] }],
    pulls: [{ number: 9, title: 'PR', headBranch: 'sf/issue-7/' + 'a'.repeat(32), head: 'a'.repeat(40), base: 'b'.repeat(40), baseBranch: 'main', draft: false, sameRepository: true,
      labels: [], mergeState: 'CLEAN', checks: [{ name: 'ci', state: 'success', required: true }], mergeStep: null, mergeDetail: null, adopted: false, humanMerge: true, ...pr } as never] });
  const found = (pr: object) => { const tracker = new StateTracker(); detectStuck(obsOf(pr), tracker, clock, true);
    return detectStuck(obsOf(pr), tracker, new Date(clock.getTime() + 31 * 60_000), true).map(s => [s.key, s.kinds]); };
  it('orders no run for a green clean pull request without Factory merge', () => expect(found({})).toEqual([]));
  it('still orders one when the Factory merges itself', () => expect(found({ humanMerge: false }).length).toBeGreaterThan(0));
  it('still orders runs for a red required check, a conflict or a failed validation', () => {
    expect(found({ checks: [{ name: 'ci', state: 'failure', required: true }] })).toEqual([['o/r#pr9', ['stalled']]]);
    expect(found({ mergeState: 'DIRTY' })).toEqual([['o/r#pr9', ['conflict', 'stalled']]]);
    expect(found({ labels: ['harness:failed'] }).length).toBeGreaterThan(0);
  });
  it('still orders a run for a rejected or handed-over pull request', () => {
    for (const mergeStep of ['ops', 'review-rejected', 'handover']) expect(found({ mergeStep, mergeDetail: 'x' }).length, mergeStep).toBeGreaterThan(0);
  });
});

describe('documentation orders that only mention protected files (#1049)', () => {
  const cfg = () => { const c = config(); c.manager.trustedActors = ['github-actions[bot]', app]; return c; };
  const criteria = '\n\n## Acceptance criteria\n- The documentation matches the code\n';
  // In the manner of #1046 and #1050: protected files are named as an observation, no change to them is asked for.
  const texts = [
    ['#1046', `The documentation names a check command that differs from the one AGENTS.md lists. Update docs/.${criteria}`],
    ['#1050', `docs/configuration.md does not mention the checks that \`.github/software-factory.validation.json\` runs.${criteria}`],
  ] as const;
  const taskOf = (over: Partial<Issue>) => {
    const x = new MemoryGitHub(); x.state.issues = [doku(over)]; x.state.readyIsGrant = true;
    return reconstruct(x.state, cfg(), clock)[0]!;
  };
  it.each(texts)('does not block the order with a text like %s', (_name, body) => {
    const task = taskOf({ body });
    expect(task.blockReason).toBeUndefined(); expect(task.desiredStatus).toBe('ready');
  });
  it.each(texts)('still blocks any other task with a text like %s, also with sf:doku set by a person', (_name, body) => {
    for (const over of [{ labels: ['harness:managed', 'harness:ready'] }, { dokuLabelActors: ['maintainer'] }, { authorType: 'User' as const, authorLogin: 'maintainer' }]) {
      const task = taskOf({ body, ...over });
      expect(task.blockReason).toContain(protectedPathBlockPrefix); expect(task.desiredStatus).toBe('blocked');
    }
  });
  it.each(texts)('lifts the block of an order with a text like %s and merges its open pull request', async (_name, body) => {
    const x = temporal(), exec = 'e'.repeat(32), github = new MemoryGitHub();
    x.cfg.manager.trustedActors = ['github-actions[bot]', app]; x.f.draft = false;
    // Blocked and journaled by the Manager the way any task is: without evidence of the App's label the text check applies.
    x.snapshot.issues = [doku({ body, dokuLabelActors: undefined })]; x.snapshot.readyIsGrant = true;
    addIntent(x, exec, []); addResult(x, exec, 'success', ['https://github.com/owner/target/pull/52']);
    x.snapshot.prs = [{ number: 52, state: 'open', merged: false, closingIssues: [7], referencedIssues: [], headRefName: x.f.headBranch } as never];
    github.state = x.snapshot;
    const reconcile = () => new Manager(github, x.cfg, new StaticPlanner(), { correlationId: 'doku', now: () => clock }).run();
    const assessor = { assess: async () => ({ class: 'low', reason: 'doku', factors: [] }) };
    x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.mode = 'enforce';
    Object.assign(x.api, { addLabel: vi.fn(async () => {}), riskLabel: vi.fn(async () => {}) });
    const merge = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor: assessor as never }).run(structuredClone(github.state));
    await reconcile();
    expect(github.state.issues[0]!.labels).toContain('harness:blocked');
    await merge();
    expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    github.state.issues[0]!.dokuLabelActors = [app];
    await reconcile();
    expect(github.state.issues[0]!.labels).not.toContain('harness:blocked');
    expect(github.state.issues[0]!.labels).toContain('harness:awaiting-pr');
    await merge();
    expect(x.reviewer.review).toHaveBeenCalled(); expect(x.api.merge).toHaveBeenCalled();
  });
  it('still refuses a result that changes a protected file', () => {
    for (const path of ['AGENTS.md', '.github/software-factory.validation.json']) {
      const artifact = { changes: [{ path, content: Buffer.from('changed').toString('base64') }] } as unknown as CodingArtifact;
      expect(() => validateChanges(artifact)).toThrow('Protected or invalid artifact path');
    }
  });
});
