import { describe, expect, it, vi } from 'vitest';
import { authorizeManagedLabel, readyApprovalOf } from '../src/runtime/ready-approval.js';
import { dokuOrder, hasReadyGrant } from '../src/state/lifecycle.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { statusView } from '../src/manager/status.js';
import { queueStages } from '../src/manager/status.js';
import { MergeManager } from '../src/merge/manager.js';
import { clock, config, issue, MemoryGitHub } from './helpers.js';
import { reconciliationPlan } from '../src/manager/plan.js';
import { addIntent, addResult, temporal } from './merge-helpers.js';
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
  it('merges an ordinary pull request in the same setup (control)', async () => {
    const { x } = await run([], issue(7));
    expect(x.api.merge).toHaveBeenCalled();
  });
  it('does not merge a pull request labelled sf:doku either', async () => {
    const { x, addLabel } = await run(['sf:doku', 'sf:automerge'], issue(7));
    expect(x.api.merge).not.toHaveBeenCalled(); expect(addLabel).not.toHaveBeenCalled();
  });
});
