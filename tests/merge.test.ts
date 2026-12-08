import { describe, expect, it, vi } from 'vitest';
import { heldBackBodyMarker, heldBackComment, heldBackId } from '../src/merge/held-back.js';
import { config, clock, MemoryGitHub, issue } from './helpers.js';
import { MergeManager, mergeGate } from '../src/merge/manager.js';
import type { MergeFacts, MergeIntervention, MergePort, MergeReview, ReviewInput } from '../src/merge/contract.js';
import { decodeEvent, encodeEvent } from '../src/state/events.js';
import { taskVersion } from '../src/state/identity.js';
import { maxConflictReworks, reconstruct } from '../src/state/reconstruct.js';
import { conflictReworkMarker, reworkMarker } from '../src/runtime/coding-context.js';
import { OpenAIMergeReviewer } from '../src/merge/reviewer.js';
import type { ConflictRegenerator } from '../src/merge/regenerate-conflict.js';
import { deliverNotifications } from '../src/notifications/slack.js';
import { ModelRouter, routedCall, Routing } from '../src/llm/router.js';
import { ProvidersExhausted } from '../src/llm/exhaustion.js';
import { ProviderHolds } from '../src/runtime/provider-hold.js';

function fixture(decision: MergeReview['decision'] = 'merge') {
  const cfg = config(); cfg.merge.enabled = true; cfg.autonomy.overrides.merge_pr = 'allow'; cfg.llm.provider = 'openai';
  const f: MergeFacts = { number: 52, title: 'Feature', body: '', head: 'a'.repeat(40), base: 'b'.repeat(40), headBranch: 'feature', baseBranch: 'main',
    state: 'open', draft: false, sameRepository: true, labels: ['sf:automerge'], mergeState: 'CLEAN', reviewDecision: null,
    unresolvedThreads: [], checks: ['test-backend', 'test-frontend', 'test-docker'].map(name => ({ name, state: 'success' })),
    strictChecks: true, nativeRequiredChecks: ['test-backend'], comments: [], mergeSha: null, mergeActorType: null };
  const snapshot = new MemoryGitHub().state; const own = { patch: '-old\n+new' };
  const review: MergeReview = { decision, reason: 'Code und Tests geprüft.', findings: [] };
  const reviewer = { review: vi.fn(async (_input: ReviewInput) => { void _input; return structuredClone(review); }) };
  const api: MergePort = { repository: 'owner/target',
    candidates: vi.fn(async () => [52]), facts: vi.fn(async () => structuredClone(f)),
    context: vi.fn(async facts => ({ facts, trustedScope: 'Community', trustedInstructions: 'Keep API compatible', changes: [
      { path: 'file.txt', status: 'modified', patch: own.patch, content: 'new' }] })),
    comment: vi.fn(async (_number, body) => { f.comments.push({ id: f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() }); }),
    update: vi.fn(async () => { f.head = 'c'.repeat(40); f.mergeState = 'CLEAN'; f.checks = []; return f.head; }),
    merge: vi.fn(async () => { f.state = 'closed'; f.mergeSha = 'd'.repeat(40); f.mergeActorType = 'Bot'; return f.mergeSha; }),
    dispatch: vi.fn(async () => {}), workflowAvailable: vi.fn(async () => true), canApprove: vi.fn(async login => login === 'maintainer') };
  const run = (options: ConstructorParameters<typeof MergeManager>[5] = {}) => new MergeManager(api, cfg, reviewer, 'test', undefined, options).run(structuredClone(snapshot));
  return { cfg, f, api, reviewer, review, snapshot, own, run };
}
it.each(['merge', 'defer'] as const)('explains native workflow approval and never auto-approves or merges despite green dispatch CI and verdict %s', async decision => {
  const x = fixture(decision); x.f.mergeState = 'BLOCKED';
  x.f.checks.push({ name: 'Workflow-Freigabe erforderlich: Test', state: 'action_required' });
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.api.update).not.toHaveBeenCalled();
  expect(x.api.dispatch).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Approve workflows to run');
  expect(x.f.comments.at(-1)!.body).toContain('workflow_dispatch');
});
it('requires a real AI verdict, rechecks facts, persists intent before merging exactly the reviewed head, and recovers idempotently', async () => {
  const x = fixture(); x.cfg.merge.postMergeWorkflows = ['publish.yml'];
  expect((await x.run()).merged).toBe(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'a'.repeat(40), 'squash');
  const events = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)!);
  expect(events.findIndex(e => e.data.type === 'merge_intent')).toBeLessThan(events.findIndex(e => e.data.type === 'merge_completed'));
  await x.run(); expect(x.api.merge).toHaveBeenCalledTimes(1); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(x.api.dispatch).toHaveBeenCalledTimes(1); expect(x.api.dispatch).toHaveBeenCalledWith('publish.yml', 'main');
});
it('defers optional publication hooks until their workflow is installed, then recovers them without another merge', async () => {
  const x = fixture(); x.cfg.merge.postMergeWorkflows = ['publish.yml']; vi.mocked(x.api.workflowAvailable).mockResolvedValue(false);
  expect((await x.run()).merged).toBe(1); expect(x.api.dispatch).not.toHaveBeenCalled();
  vi.mocked(x.api.workflowAvailable).mockResolvedValue(true); await x.run(); expect(x.api.dispatch).toHaveBeenCalledTimes(1);
  expect(x.api.merge).toHaveBeenCalledTimes(1);
});
it('does not falsely report an unmerged PR when only a post-merge workflow failed', async () => {
  const x = fixture(); x.cfg.merge.postMergeWorkflows = ['publish.yml']; vi.mocked(x.api.dispatch).mockRejectedValue(new Error('Unavailable'));
  const report = await x.run(); expect(report.merged).toBe(1); expect(report.errors).toHaveLength(1);
  expect(x.f.comments.at(-1)!.body).toContain('Merge bestätigt – Nacharbeit offen');
});
it.each(['request_changes', 'defer'] as const)('publishes the AI reason and never merges on %s, even with green CI', async decision => {
  const x = fixture(decision); x.review.reason = 'Konkreter fachlicher oder technischer Einwand.';
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.comments.some(c => c.body.includes(x.review.reason))).toBe(true);
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
});
it('blocking findings cannot be overridden by an inconsistent positive model decision', async () => {
  const x = fixture(); x.review.findings = [{ path: 'security.ts', severity: 'blocking', explanation: 'Authorization missing' }];
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
});
it('cached negative decisions do not consume the next run review budget or starve another enrolled PR', async () => {
  const x = fixture('defer'); x.cfg.merge.maxReviewsPerRun = 1; await x.run();
  vi.mocked(x.api.candidates).mockResolvedValue([52, 53]);
  vi.mocked(x.api.facts).mockImplementation(async n => ({ ...structuredClone(x.f), number: n, comments: n === 52 ? structuredClone(x.f.comments) : [] }));
  const report = await x.run(); expect(report.reviewed).toBe(1); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
  expect(x.reviewer.review.mock.calls[1]![0].facts.number).toBe(53);
});
it.each(['head', 'base', 'enrollment', 'draft', 'description'])('discards approval when %s changes during model review', async change => {
  const x = fixture(); x.reviewer.review.mockImplementation(async () => {
    if (change === 'head') x.f.head = 'e'.repeat(40); if (change === 'base') x.f.base = 'e'.repeat(40);
    if (change === 'enrollment') x.f.labels = []; if (change === 'draft') x.f.draft = true;
    if (change === 'description') x.f.body = 'Changed requirements';
    return x.review;
  });
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.comments.some(c => c.body.includes('erneute Prüfung'))).toBe(true);
});
it.each(['closed', 'blocked', 'changed', 'edited by a stranger'])('revalidates the source task after AI review: %s', async change => {
  const x = fixture(); const task = issue(44); const execution = 'f'.repeat(32);
  x.snapshot.issues = [task]; x.f.headBranch = `sf/issue-44/${execution}`; x.f.labels = [];
  x.snapshot.comments.set(44, [{ id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(),
    body: encodeEvent({ version: 1, key: 'result', at: clock.toISOString(), correlationId: 'test', data: { type: 'result', result: {
      contractVersion: '1.0', executionId: execution, issueNumber: 44, status: 'success', summary: 'Created PR',
      artifacts: ['https://github.com/owner/target/pull/52'], error: null, proposedActions: [] } } }) }]);
  const tasks = { getIssue: vi.fn(async () => ({ ...task, state: change === 'closed' ? 'closed' as const : 'open' as const,
    labels: change === 'blocked' ? [...task.labels, 'harness:blocked'] : task.labels, body: change === 'changed' ? task.body + 'New requirement' : task.body,
    contentEdits: change === 'edited by a stranger' ? [{ actor: 'stranger', at: clock.toISOString(), trusted: false }] : [] })) };
  await new MergeManager(x.api, x.cfg, x.reviewer, 'test', tasks).run(x.snapshot);
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.reviewer.review.mock.calls[0]![0].sourceTask?.number).toBe(44);
  expect(x.f.comments.some(c => c.body.includes('Aufgabe wurde während'))).toBe(true);
});
it.each(['disabled', 'advisory', 'dry-run', 'deny'])('never reviews or mutates in %s mode', async mode => {
  const x = fixture(); if (mode === 'disabled') x.cfg.merge.enabled = false;
  if (mode === 'advisory') x.cfg.autonomy.profile = 'advisory'; if (mode === 'dry-run') x.cfg.execution.dryRun = true;
  if (mode === 'deny') x.cfg.autonomy.overrides.merge_pr = 'deny';
  await x.run(); expect(x.api.comment).not.toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled();
});
it.each(['unrelated', 'fork', 'blocked', 'draft'])('does not adopt or run AI on %s PRs', async mode => {
  const x = fixture(); if (mode === 'unrelated') x.f.labels = []; if (mode === 'fork') x.f.sameRepository = false;
  if (mode === 'blocked') x.f.labels.push('sf:blocked'); if (mode === 'draft') x.f.draft = true;
  await x.run(); expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
});
it.each(['BEHIND', 'BLOCKED', 'UNKNOWN', 'DIRTY', 'pending', 'failure', 'missing', 'threads', 'changes_requested', 'rules'])('hard gates survive a positive AI verdict: %s', async gate => {
  const x = fixture();
  if (['BEHIND', 'BLOCKED', 'UNKNOWN', 'DIRTY'].includes(gate)) x.f.mergeState = gate;
  if (gate === 'pending' || gate === 'failure') x.f.checks[0]!.state = gate;
  if (gate === 'missing') x.f.checks = []; if (gate === 'threads') x.f.unresolvedThreads = ['Unresolved concern'];
  if (gate === 'changes_requested') x.f.reviewDecision = 'CHANGES_REQUESTED'; if (gate === 'rules') x.f.strictChecks = false;
  expect(mergeGate(x.f, x.cfg)).toBeTruthy(); await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
});
it('a required check its workflow skipped passes; a missing, pending or neutral one does not (path-based CI)', () => {
  const x = fixture(); x.f.checks[0]!.state = 'skipped';
  expect(mergeGate(x.f, x.cfg)).toBeNull();
  for (const state of ['neutral', 'queued', 'cancelled']) { x.f.checks[0]!.state = state; expect(mergeGate(x.f, x.cfg)).toContain('test-backend'); }
});
it('requires exact current human approval in supervised mode and accepts only authorized approvers', async () => {
  const x = fixture(); x.cfg.autonomy.overrides.merge_pr = 'approval';
  await x.run(); const body = x.f.comments.find(c => c.body.includes('/harness approve'))!.body;
  const approval = body.match(/\/harness approve ([a-f0-9]{64})/)![0];
  x.f.comments.push({ id: 99, author: 'attacker', body: approval, createdAt: clock.toISOString() });
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  x.f.comments.push({ id: 100, author: 'maintainer', body: approval, createdAt: clock.toISOString() });
  await x.run(); expect(x.api.merge).toHaveBeenCalledTimes(1);
});
it('updates a branch behind its base before any review, dispatches CI for the new head, and reviews only the new head', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND';
  expect((await x.run()).updated).toBe(1); expect(x.api.update).toHaveBeenCalledWith(52, 'a'.repeat(40));
  expect(x.reviewer.review).not.toHaveBeenCalled();
  expect(x.api.dispatch).toHaveBeenCalledWith('test.yml', 'feature'); expect(x.api.merge).not.toHaveBeenCalled();
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
});
it('skips the validation dispatch for a workflow without workflow_dispatch after a branch update; review and merge go on (issue #195)', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND'; vi.mocked(x.api.workflowAvailable).mockResolvedValue(false);
  expect((await x.run()).updated).toBe(1); expect(x.api.workflowAvailable).toHaveBeenCalledWith('test.yml', 'feature');
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  const report = await x.run(); expect(report.errors).toEqual([]);
  expect(x.api.dispatch).not.toHaveBeenCalled(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
});
it('names the provider error code when a review error carries no HTTP status (issue #415)', async () => {
  const x = fixture(); x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  vi.mocked(x.reviewer.review).mockRejectedValue(Object.assign(new Error('Claude CLAUDE_CODE_FAILED'), { code: 'CLAUDE_CODE_FAILED', status: undefined }));
  const report = await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(report.errors).toEqual(['PR #52: review/update/merge not confirmed (CLAUDE_CODE_FAILED); no unreviewed merge performed']);
});
it('names the dispatch phase when the validation dispatch after a branch update fails anyway (issue #195)', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND';
  vi.mocked(x.api.dispatch).mockRejectedValue(Object.assign(new Error('Unprocessable'), { status: 422 }));
  await x.run(); x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  const report = await x.run(); expect(report.errors).toHaveLength(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Validierung nach Branch-Aktualisierung starten konnte nicht bestätigt werden (422)');
  expect(x.f.comments.at(-1)!.body).not.toContain('GitHub-Zustand lesen');
});
it('leaves a stale branch alone when merge.updateBranch is off', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND'; x.cfg.merge.updateBranch = false;
  await x.run(); expect(x.api.update).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
});
it.each(['DIRTY', 'update'] as const)('hands an adopted pull request with a merge conflict (%s) over to a person, without review and without waiting for checks', async how => {
  const x = fixture(); const needsHuman = vi.fn(async () => {}); Object.assign(x.api, { needsHuman });
  if (how === 'DIRTY') { x.f.mergeState = 'DIRTY'; x.f.checks = []; }
  else { x.f.mergeState = 'BEHIND'; vi.mocked(x.api.update).mockRejectedValue(new Error('MERGE_CONFLICT')); }
  const report = await x.run(); expect(report.errors).toEqual([]);
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  const handovers = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).filter(d => d?.type === 'merge_handover');
  expect(handovers).toEqual([expect.objectContaining({ decision: 'conflict', head: 'a'.repeat(40) })]);
  expect(needsHuman).toHaveBeenCalledWith(52, true);
  expect(x.f.comments.at(-1)!.body).toContain('Merge-Konflikte');
});
it('fails closed when context is incomplete or the review provider is unavailable', async () => {
  for (const stage of ['context', 'review'] as const) {
    const x = fixture(); if (stage === 'context') vi.mocked(x.api.context).mockRejectedValue(new Error('Too large'));
    else x.reviewer.review.mockRejectedValue(new Error('private secret'));
    expect((await x.run()).errors).toHaveLength(1); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.f.comments.some(c => c.body.includes('private secret'))).toBe(false);
  }
});
it('hands a binary change over to a person instead of retrying the same head (geschaeftsideen-web#57)', async () => {
  const x = fixture(); const needsHuman = vi.fn(async () => {});
  Object.assign(x.api, { needsHuman });
  vi.mocked(x.api.context).mockRejectedValue(Object.assign(new Error('Diff is incomplete or contains binary changes'), { path: 'public/downloads/x.zip' }));
  expect((await x.run()).errors).toHaveLength(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(needsHuman).toHaveBeenCalledWith(52, true);
  const last = x.f.comments.at(-1)!.body;
  expect(last).toContain('Betroffene Datei: `public/downloads/x.zip`'); expect(last).toContain('prüft diesen Head nicht erneut');
  // A transient failure still promises another try and leaves the label alone.
  const y = fixture(); const other = vi.fn(async () => {}); Object.assign(y.api, { needsHuman: other });
  vi.mocked(y.api.context).mockRejectedValue(Object.assign(new Error('Server Error'), { status: 502 }));
  await y.run(); expect(other).not.toHaveBeenCalled(); expect(y.f.comments.at(-1)!.body).toContain('(502)');
});
/** A validated Factory pull request (task #7) whose comparison with its base is empty (software-factory#384). */
function onBase(tasks?: ConstructorParameters<typeof MergeManager>[4]) {
  const x = temporal(); x.f.draft = false;
  const closePullRequest = vi.fn(async () => { x.f.state = 'closed'; }), closeIssue = vi.fn(async () => { x.snapshot.issues[0]!.state = 'closed'; });
  const needsHuman = vi.fn(async () => {});
  Object.assign(x.api, { closePullRequest, closeIssue, needsHuman });
  vi.mocked(x.api.context).mockRejectedValue(new Error('Change set is empty'));
  const pass = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', tasks, { ownedOnly: true }).run(structuredClone(x.snapshot));
  return { ...x, closePullRequest, closeIssue, needsHuman, pass };
}
it('closes a pull request whose change is already on the base, and its task, instead of a file-limit handover', async () => {
  const x = onBase(); const report = await x.pass();
  expect(x.closePullRequest).toHaveBeenCalledWith(52);
  const record = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)).find(e => e?.data.type === 'merge_already_on_base')!;
  expect(record.data).toEqual({ type: 'merge_already_on_base', prNumber: 52, head: x.f.head, base: x.f.base, task: 7, taskVersion: taskVersion(x.snapshot.issues[0]!) });
  const comment = x.f.comments.find(c => c.body.includes('merge_already_on_base'))!.body;
  expect(comment).toContain('bereits auf der Basis'); expect(comment).toContain(`\`${x.f.base}\``);
  expect(x.closeIssue).toHaveBeenCalledWith(7, expect.stringContaining('bereits auf der Basis'));
  expect(x.needsHuman).not.toHaveBeenCalledWith(52, true); expect(report.errors).toHaveLength(0); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('Dateilimit'))).toBe(false);
  // The next pass sees the closed pull request and the closed task: nothing more happens.
  await x.pass(); expect(x.closePullRequest).toHaveBeenCalledTimes(1); expect(x.closeIssue).toHaveBeenCalledTimes(1);
});
it('closes an adopted pull request whose change is already on the base', async () => {
  const x = fixture(); const closePullRequest = vi.fn(async () => { x.f.state = 'closed'; }), closeIssue = vi.fn(async () => {});
  Object.assign(x.api, { closePullRequest, closeIssue });
  vi.mocked(x.api.context).mockRejectedValue(new Error('Change set is empty'));
  const report = await x.run();
  expect(closePullRequest).toHaveBeenCalledWith(52); expect(closeIssue).not.toHaveBeenCalled(); expect(report.errors).toHaveLength(0);
  expect(x.f.comments.some(c => c.body.includes(`Commit \`${x.f.base}\``))).toBe(true);
});
it.each(['head', 'base', 'adoption', 'blocked'])('closes nothing when the %s changes while the comparison is read', async change => {
  const x = onBase();
  vi.mocked(x.api.context).mockImplementation(async () => {
    if (change === 'head') x.f.head = 'e'.repeat(40); if (change === 'base') x.f.base = 'e'.repeat(40);
    if (change === 'adoption') x.f.headBranch = 'sf/issue-7/' + 'f'.repeat(32); if (change === 'blocked') x.f.labels.push('harness:blocked');
    throw new Error('Change set is empty');
  });
  const report = await x.pass();
  expect(x.closePullRequest).not.toHaveBeenCalled(); expect(x.closeIssue).not.toHaveBeenCalled(); expect(report.errors).toHaveLength(0);
  expect(x.f.comments.some(c => c.body.includes('merge_already_on_base'))).toBe(false);
  expect(x.f.comments.at(-1)!.body).toContain('erneute Prüfung');
});
it.each(['revised', 'blocked', 'unmanaged', 'closed'])('closes nothing when the task is %s while the comparison is read', async change => {
  const task = issue(7);
  if (change === 'revised') task.body += '- One more requirement\n'; if (change === 'blocked') task.labels.push('harness:blocked');
  if (change === 'unmanaged') task.labels = ['harness:ready']; if (change === 'closed') task.state = 'closed';
  const x = onBase({ getIssue: vi.fn(async () => structuredClone(task)) });
  const report = await x.pass();
  expect(x.closePullRequest).not.toHaveBeenCalled(); expect(x.closeIssue).not.toHaveBeenCalled(); expect(report.errors).toHaveLength(0);
  expect(x.f.comments.at(-1)!.body).toContain('Aufgabe wurde während der Prüfung');
});
it('completes a failed task closure of a pull request closed because its change was already on the base', async () => {
  const x = onBase(); x.closeIssue.mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 502 }));
  const first = await x.pass();
  expect(x.closePullRequest).toHaveBeenCalledTimes(1); expect(x.f.state).toBe('closed'); expect(first.errors).toHaveLength(1);
  const second = await x.pass();
  expect(second.errors).toHaveLength(0); expect(x.closePullRequest).toHaveBeenCalledTimes(1);
  expect(x.closeIssue).toHaveBeenCalledTimes(2); expect(x.closeIssue).toHaveBeenLastCalledWith(7, expect.stringContaining('bereits auf der Basis'));
  // A task revised after the decision is not closed by the old record.
  const y = onBase(); y.closeIssue.mockRejectedValueOnce(new Error('unavailable')); await y.pass();
  y.snapshot.issues[0]!.body += '- One more requirement\n'; await y.pass();
  expect(y.closeIssue).toHaveBeenCalledTimes(1);
});
it('still reports the file limit when more files than merge.review.maxFiles changed', async () => {
  const x = fixture(); const closePullRequest = vi.fn(async () => {}); Object.assign(x.api, { closePullRequest, needsHuman: vi.fn(async () => {}) });
  vi.mocked(x.api.context).mockRejectedValue(new Error('Change set exceeds review file limit'));
  await x.run();
  expect(closePullRequest).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('Dateilimit');
  expect(x.f.comments.some(c => c.body.includes('bereits auf der Basis'))).toBe(false);
});
it('merges when GitHub reads UNSTABLE only because of the Factory\'s own check run (geschaeftsideen-web#57)', async () => {
  const x = fixture(); x.f.mergeState = 'UNSTABLE'; x.f.checks.push({ name: 'Software Factory / Merge', state: 'in_progress' });
  await x.run(); expect(x.api.merge).toHaveBeenCalled();
  // Another check still running keeps the gate closed.
  const y = fixture(); y.f.mergeState = 'UNSTABLE'; y.f.checks.push({ name: 'Software Factory / Merge', state: 'in_progress' }, { name: 'lint', state: 'in_progress' });
  await y.run(); expect(y.api.merge).not.toHaveBeenCalled();
  // Without the own check run UNSTABLE stays what GitHub says.
  const z = fixture(); z.f.mergeState = 'UNSTABLE'; await z.run(); expect(z.api.merge).not.toHaveBeenCalled();
});
it('reads UNSTABLE as CLEAN when the Factory set its own check run that a token without checks:read cannot list (#248)', async () => {
  const checkRuns = { show: vi.fn(), has: vi.fn(() => true) };
  const x = fixture(); x.f.mergeState = 'UNSTABLE';
  await x.run({ checkRuns }); expect(x.api.merge).toHaveBeenCalled();
  expect(x.reviewer.review.mock.calls[0]![0].facts.mergeState).toBe('CLEAN');
  // A red Actions job keeps UNSTABLE.
  const y = fixture(); y.f.mergeState = 'UNSTABLE'; y.f.checks.push({ name: 'lint', state: 'failure' });
  await y.run({ checkRuns }); expect(y.api.merge).not.toHaveBeenCalled();
  expect(y.reviewer.review.mock.calls.every(c => c[0].facts.mergeState === 'UNSTABLE')).toBe(true);
});
it('publishes Slack merge notification for an adopted PR only with a matching trusted intent and native bot merge', async () => {
  const x = fixture(); await x.run();
  const gh = new MemoryGitHub(); gh.state.comments.set(52, x.f.comments);
  gh.state.prs.push({ number: 52, state: 'closed', merged: true, mergedAt: clock.toISOString(), headSha: x.f.head,
    title: 'Adopted', closingIssues: [], referencedIssues: [], mergedBy: { login: 'github-actions[bot]', type: 'Bot' } });
  x.cfg.notifications.slack.enabled = true; x.cfg.notifications.slack.channel = 'C0CGJKK3EKS'; x.cfg.notifications.slack.events.pr_merged.enabled = true;
  const send = vi.fn(async () => ({ channel: 'C0CGJKK3EKS', timestamp: '1.2' }));
  await deliverNotifications(gh, x.cfg, gh.state, { send }, 'test', clock);
  await deliverNotifications(gh, x.cfg, gh.state, { send }, 'test', clock); expect(send).toHaveBeenCalledTimes(1);
});
it('uses real structured Responses review with no tools, keeps untrusted code in data, rejects incomplete output and mock merge approval', async () => {
  const x = fixture(); const input: ReviewInput = await x.api.context(x.f, 60, 250000);
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init!.body)); expect(body.tools).toBeUndefined(); expect(body.store).toBe(false);
    expect(body.text.format.strict).toBe(true); expect(body.instructions).toContain('not just green CI');
    expect(body.instructions).toContain('check the WHOLE diff against the task\'s acceptance criteria');
    expect(body.instructions).toContain('list EVERY blocking finding in this one review');
    expect(body.instructions).toContain('item by item');
    expect(JSON.parse(body.input).untrustedChanges[0].path).toBe('file.txt');
    return new Response(JSON.stringify({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify(x.review) }] }] }));
  });
  expect(await new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).toEqual(x.review);
  x.cfg.llm.provider = 'static'; await expect(new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).rejects.toThrow('real OpenAI');
  // An explicit OpenAI reviewer with deterministic planning; still never without a key.
  x.cfg.merge.review.provider = 'openai'; expect(await new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).toEqual(x.review);
  await expect(new OpenAIMergeReviewer('', x.cfg, fetcher).review(input)).rejects.toThrow('real OpenAI');
  x.cfg.llm.provider = 'openai'; fetcher.mockResolvedValue(new Response(JSON.stringify({ status: 'incomplete' })));
  await expect(new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).rejects.toThrow('incomplete');
});
it('does not give the review the risk or hand-over labels, and tells it not to defer for them', async () => {
  const x = fixture(); const input: ReviewInput = await x.api.context(x.f, 60, 250000);
  input.facts = { ...input.facts, labels: ['sf:risk-critical', 'sf:risk-low', 'sf:needs-human', 'harness:managed'] };
  let sent: { instructions: string; input: string } | undefined;
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    sent = JSON.parse(String(init!.body));
    return new Response(JSON.stringify({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify(x.review) }] }] }));
  });
  await new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input);
  expect(JSON.parse(sent!.input).untrustedFacts.labels).toEqual(['harness:managed']);
  expect(sent!.instructions).toContain('risk gate');
});
it('decodes durable journals with a readable explanation after the JSON fence', () => {
  const event = { version: 1 as const, key: 'review', at: clock.toISOString(), correlationId: 'test',
    data: { type: 'merge_status' as const, head: 'a'.repeat(40), base: 'b'.repeat(40), reason: 'Needs work' } };
  expect(decodeEvent({ id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent(event) + '\n\nReadable explanation' }, ['github-actions[bot]'])).toEqual(event);
});

/** A pull request the Temporal broker published for task #7, as its journal and publication record show it. */
function temporal(status: 'success' | 'blocked' = 'success') {
  const x = fixture(); const exec = 'e'.repeat(32), url = 'https://github.com/owner/target/pull/52';
  x.f.labels = []; x.f.draft = true; x.f.headBranch = `sf/issue-7/${exec}`;
  x.cfg.merge.protection = 'factory'; x.f.strictChecks = false; x.f.nativeRequiredChecks = []; x.f.behindBy = 0;
  x.snapshot.issues.push(issue(7));
  x.snapshot.comments.set(7, [
    { id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: `result:${exec}`, at: clock.toISOString(), correlationId: 'c',
      data: { type: 'result', result: { contractVersion: '1.0', executionId: exec, issueNumber: 7, status, summary: 'Done', error: null, artifacts: [url], proposedActions: [] } } }) },
    { id: 2, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: `Draft PR: ${url}\nHead: ${x.f.head}\n<!-- sf-publication -->` }]);
  const ready = vi.fn(async () => { x.f.draft = false; }), rerunFailed = vi.fn(async () => 0);
  Object.assign(x.api, { ready, rerunFailed });
  const owned = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true }).run(structuredClone(x.snapshot));
  return { ...x, ready, rerunFailed, owned };
}
it('marks a validated Temporal draft ready, then reviews and merges exactly the published head without branch rules', async () => {
  const x = temporal();
  expect((await x.owned()).merged).toBe(0); expect(x.ready).toHaveBeenCalledWith(52, 'a'.repeat(40)); expect(x.reviewer.review).not.toHaveBeenCalled();
  expect((await x.owned()).merged).toBe(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'a'.repeat(40), 'squash');
});
it('never marks ready or merges a draft that was published with a blocked status', async () => {
  const x = temporal('blocked'); await x.owned(); x.f.draft = false; await x.owned();
  expect(x.ready).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Status blocked');
});
it('validates and reviews a blocked run again once people with write access repaired its branch (issue #188 step 6)', async () => {
  const x = temporal('blocked'); x.f.head = 'f'.repeat(40);
  const pushedSince = vi.fn(async () => ['maintainer']); Object.assign(x.api, { pushedSince });
  expect((await x.owned()).merged).toBe(0); expect(x.ready).toHaveBeenCalledWith(52, 'f'.repeat(40));
  expect(x.api.dispatch).toHaveBeenCalledWith('test.yml', x.f.headBranch);
  x.f.draft = false;
  expect((await x.owned()).merged).toBe(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'f'.repeat(40), 'squash');
  expect(x.reviewer.review.mock.calls[0]![0].validationNote).toContain(`blocked by its independent validation at commit ${'a'.repeat(40)}`);
  const y = temporal('blocked'); y.f.head = 'f'.repeat(40); Object.assign(y.api, { pushedSince: vi.fn(async () => ['stranger']) });
  await y.owned(); y.f.draft = false; await y.owned();
  expect(y.api.merge).not.toHaveBeenCalled(); expect(y.reviewer.review).not.toHaveBeenCalled();
});
it('adopts later commits by an author without write access when the pusher has write access', async () => {
  const x = temporal(); x.f.draft = false; x.f.head = 'f'.repeat(40);
  const pusherOf = vi.fn(async () => 'maintainer'); Object.assign(x.api, { pushedSince: vi.fn(async () => ['claude']), pusherOf });
  expect((await x.owned()).merged).toBe(1);
  expect(pusherOf).toHaveBeenCalledTimes(1); expect(pusherOf).toHaveBeenCalledWith(x.f.headBranch, 'f'.repeat(40));
  expect(x.api.dispatch).toHaveBeenCalledWith('test.yml', x.f.headBranch);
  expect(x.api.merge).toHaveBeenCalledWith(52, 'f'.repeat(40), 'squash');
});
it('refuses later commits when neither authors nor pusher have write access and names both', async () => {
  const x = temporal(); x.f.draft = false; x.f.head = 'f'.repeat(40);
  Object.assign(x.api, { pushedSince: vi.fn(async () => ['claude']), pusherOf: vi.fn(async () => 'stranger') });
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled();
  const body = x.f.comments.at(-1)!.body; expect(body).toContain('claude'); expect(body).toContain('gepusht von stranger');
});
it('does not merge a Factory pull request whose head was changed by someone else', async () => {
  const x = temporal(); x.f.draft = false; x.f.head = 'f'.repeat(40);
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('fremden Änderungen');
});
it('checks later commits despite a branch update of an earlier head, and skips the check only after an update of the published head', async () => {
  // All attempts publish on one pull request: its journal keeps branch updates of an earlier attempt's head.
  const branchUpdate = (head: string) => ({ id: 90, author: 'github-actions[bot]', createdAt: clock.toISOString(),
    body: encodeEvent({ version: 1, key: `branch-update:${head}`, at: clock.toISOString(), correlationId: 'c', data: { type: 'branch_update', head, base: 'b'.repeat(40) } }) });
  const x = temporal(); x.f.draft = false; x.f.head = 'f'.repeat(40); x.f.comments.push(branchUpdate('c'.repeat(40)));
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('fremden Änderungen');
  const y = temporal(); y.f.draft = false; y.f.head = 'f'.repeat(40); y.f.comments.push(branchUpdate('a'.repeat(40)));
  const pushedSince = vi.fn(async () => ['stranger']); Object.assign(y.api, { pushedSince });
  expect((await y.owned()).merged).toBe(1); expect(pushedSince).not.toHaveBeenCalled();
});
it('adopts commits a person with write access pushed onto a Factory pull request after review findings (controla#124)', async () => {
  const x = temporal(); x.f.draft = false; x.f.head = 'f'.repeat(40);
  const pushedSince = vi.fn(async () => ['maintainer', 'maintainer']); Object.assign(x.api, { pushedSince });
  expect((await x.owned()).merged).toBe(1);
  expect(pushedSince).toHaveBeenCalledWith('a'.repeat(40), 'f'.repeat(40));
  expect(x.api.dispatch).toHaveBeenCalledWith('test.yml', x.f.headBranch);
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'f'.repeat(40), 'squash');
  expect(x.f.comments.some(c => c.body.includes('Nachträgliche Commits von maintainer (Schreibrecht im Repository) werden übernommen'))).toBe(true);
});
it.each([
  ['an account without write access', ['maintainer', 'stranger'], 'ohne Schreibrecht im Repository: stranger'],
  ['a commit without any GitHub account', [''], 'ohne Schreibrecht im Repository: unbekannt'],
  ['rewritten history', null, 'umgeschriebene Historie']
] as const)('refuses later commits from %s', async (_case, authors, reason) => {
  const x = temporal(); x.f.draft = false; x.f.head = 'f'.repeat(40);
  Object.assign(x.api, { pushedSince: vi.fn(async () => authors && [...authors]) });
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('fremden Änderungen'); expect(x.f.comments.at(-1)!.body).toContain(reason);
});
it.each([
  ['request_changes without rework', 'request_changes', false, true],
  ['request_changes with rework', 'request_changes', true, false],
  ['defer, even with rework', 'defer', true, true]
] as const)('hands a Factory pull request over to a person on %s', async (_case, decision, rework, handOver) => {
  const x = temporal(); x.f.draft = false; x.review.decision = decision; x.cfg.execution.rework = rework;
  const needsHuman = vi.fn(async (_n: number, on: boolean) => { x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human'); });
  Object.assign(x.api, { needsHuman });
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled();
  const handovers = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).filter(d => d?.type === 'merge_handover');
  expect(handovers).toHaveLength(handOver ? 1 : 0);
  if (handOver) expect(handovers[0]).toMatchObject({ prNumber: 52, head: 'a'.repeat(40), decision });
  expect(needsHuman.mock.calls).toEqual(handOver ? [[52, true]] : []);
  // The label is display only: it does not invalidate the cached review, and a later approving review removes it.
  await x.owned(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  if (handOver) {
    x.f.head = 'f'.repeat(40); x.own.patch = '-old\n+fixed'; Object.assign(x.api, { pushedSince: vi.fn(async () => ['maintainer']) }); x.review.decision = 'merge';
    expect((await x.owned()).merged).toBe(1); expect(needsHuman).toHaveBeenLastCalledWith(52, false);
  }
});
it('with Factory protection requires the head to contain the current base and updates a stale branch through a new review', async () => {
  const x = temporal(); x.f.draft = false; x.f.behindBy = 2; x.review.decision = 'update_branch';
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.api.update).toHaveBeenCalledWith(52, 'a'.repeat(40));
  // The updated head is accepted as the Factory's own base update; it needs green checks and a new review.
  x.f.behindBy = 0; x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' })); x.review.decision = 'merge';
  expect((await x.owned()).merged).toBe(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
  expect(mergeGate({ ...x.f, state: 'open', behindBy: null }, x.cfg)).toContain('unbekannt');
  expect(mergeGate({ ...x.f, state: 'open', behindBy: 0 }, config())).toContain('Serverseitige PR-Regeln');
});
function blockedRuntime(exec: string, validation: { status: 'failed' | 'passed' } = { status: 'failed' }) {
  return [{ issueNumber: 7, executionId: exec, workflowId: `sf-1-${exec}`, runId: '00000000-0000-4000-8000-000000000000', status: 'completed' as const,
    phase: 'completed' as const, binding: 'a'.repeat(64), createdAt: clock.toISOString(), result: { contractVersion: '1.0' as const, executionId: exec, issueNumber: 7, status: 'blocked' as const,
      summary: 'Done', error: null, artifacts: ['https://github.com/owner/target/pull/52'], proposedActions: [] },
    validation: validation.status === 'failed' ? { status: 'failed' as const, reason: 'CHECK_FAILED', failed: [{ name: 'test', exitCode: 1 }], runId: 1 } : { status: 'passed' as const, reason: 'PASSED', failed: [], runId: 1 } }];
}
function addIntent(x: ReturnType<typeof temporal>, exec: string, contextReferences: string[], at = clock.toISOString(), title?: string) {
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  x.snapshot.comments.get(7)!.unshift({ id: 100 + x.snapshot.comments.get(7)!.length, author: 'github-actions[bot]', createdAt: at, body: encodeEvent({ version: 1, key: `intent:${exec}`,
    at, correlationId: 'c', data: { type: 'intent', actionId: 'a'.repeat(64), attempt: 0, input: { contractVersion: '1.0', repository: 'owner/target',
      issueNumber: 7, ...(title ? { title } : {}), taskVersion: taskVersion(task), description: task.body, acceptanceCriteria: ['Done'], contextReferences, executionId: exec,
      allowedActions: ['publish_result'], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'test' } } }) });
}
/** The journaled result of an attempt on task #7 (the Manager writes it after the run). */
function addResult(x: ReturnType<typeof temporal>, exec: string, status: 'success' | 'blocked' | 'failed', artifacts: string[]) {
  x.snapshot.comments.get(7)!.push({ id: 200 + x.snapshot.comments.get(7)!.length, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: `result:${exec}`,
    at: clock.toISOString(), correlationId: 'c', data: { type: 'result', result: { contractVersion: '1.0', executionId: exec, issueNumber: 7, status, summary: 'Done', error: null, artifacts, proposedActions: [] } } }) });
}
it('waits while a rework publication on the ready pull request has no journaled result, then takes status and head from that attempt', async () => {
  // A rework published its commit on the ready pull request; the Manager has not journaled its result yet.
  const url = 'https://github.com/owner/target/pull/52', rework = 'd'.repeat(32), head = 'f'.repeat(40);
  const setup = () => {
    const x = temporal(); x.f.draft = false; x.f.head = head;
    const pushedSince = vi.fn(async () => ['github-actions[bot]']); Object.assign(x.api, { pushedSince });
    x.snapshot.comments.get(7)!.push({ id: 3, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: `Draft PR: ${url}\nHead: ${head}\n<!-- sf-publication:1:${rework}:h:f -->` });
    return { x, pushedSince };
  };
  const a = setup();
  expect((await a.x.owned()).merged).toBe(0);
  expect(a.x.api.merge).not.toHaveBeenCalled(); expect(a.x.reviewer.review).not.toHaveBeenCalled(); expect(a.pushedSince).not.toHaveBeenCalled();
  expect(a.x.f.comments.at(-1)!.body).toContain('Nacharbeit');
  // Its validation failed: the pull request stops with the rework's status, not the earlier attempt's success.
  const b = setup(); addResult(b.x, rework, 'blocked', [url]);
  await b.x.owned(); expect(b.x.api.merge).not.toHaveBeenCalled(); expect(b.x.reviewer.review).not.toHaveBeenCalled();
  expect(b.x.f.comments.at(-1)!.body).toContain('Status blocked');
  // Validated: its published head is merged as the Factory's own commit, without adopting it as a later commit.
  const c = setup(); addResult(c.x, rework, 'success', [url]);
  expect((await c.x.owned()).merged).toBe(1); expect(c.pushedSince).not.toHaveBeenCalled();
  expect(c.x.api.merge).toHaveBeenCalledWith(52, head, 'squash');
});
it('never adopts a Factory commit on the branch while a rework of the pull request has no publication record or result', async () => {
  const rework = 'd'.repeat(32), head = 'f'.repeat(40), later = new Date(clock.getTime() + 60000).toISOString();
  const setup = () => {
    const x = temporal(); x.f.draft = false; x.f.head = head;
    const pushedSince = vi.fn(async () => ['github-actions[bot]']); Object.assign(x.api, { pushedSince });
    addIntent(x, rework, [reworkMarker('e'.repeat(32))], later, 'Task title');
    return { x, pushedSince };
  };
  // The rework moved the branch but its publication record and result are not there yet.
  const a = setup();
  expect((await a.x.owned()).merged).toBe(0); expect(a.pushedSince).not.toHaveBeenCalled();
  expect(a.x.api.merge).not.toHaveBeenCalled(); expect(a.x.reviewer.review).not.toHaveBeenCalled();
  expect(a.x.f.comments.at(-1)!.body).toContain('Nacharbeit');
  // The rework ended without a result that names the pull request: the head could be its unvalidated commit.
  const b = setup(); addResult(b.x, rework, 'failed', []);
  await b.x.owned(); expect(b.pushedSince).not.toHaveBeenCalled();
  expect(b.x.api.merge).not.toHaveBeenCalled(); expect(b.x.reviewer.review).not.toHaveBeenCalled();
  expect(b.x.f.comments.at(-1)!.body).toContain('spätere Nacharbeit');
});
it.each([
  ['a ready pull request', {}], ['a draft pull request', { draft: true }], ['a task without attempts left', { maxRetries: 0 }],
  ['a task blocked by its failed validation', { blocked: true, draft: true }], ['a task labelled harness:failed', { taskLabel: 'harness:failed' }],
] as const)('sends a conflicting Factory pull request back to the coding worker as a conflict rework: %s (execution.rework)', async (_name, variant: { draft?: boolean; maxRetries?: number; taskLabel?: string; blocked?: boolean }) => {
  const x = temporal(variant.blocked ? 'blocked' : 'success'); x.f.draft = variant.draft ?? false;
  if (variant.maxRetries !== undefined) x.cfg.execution.maxRetries = variant.maxRetries;
  if (variant.taskLabel) { const t = x.snapshot.issues.find(i => i.number === 7)!; t.labels = [...t.labels.filter(l => !l.startsWith('harness:') || l === 'harness:managed'), variant.taskLabel]; }
 x.f.mergeState = 'DIRTY'; x.f.checks = []; x.cfg.execution.rework = true;
  const task = x.snapshot.issues.find(i => i.number === 7)!, exec = 'e'.repeat(32);
  x.snapshot.comments.get(7)!.unshift({ id: 0, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: `intent:${exec}`,
    at: clock.toISOString(), correlationId: 'c', data: { type: 'intent', actionId: 'a'.repeat(64), attempt: 0, input: { contractVersion: '1.0', repository: 'owner/target',
      issueNumber: 7, taskVersion: taskVersion(task), description: task.body, acceptanceCriteria: ['Done'], contextReferences: [], executionId: exec,
      allowedActions: ['publish_result'], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'test' } } }) });
  // The open pull request and the runtime's record of the attempt, as the Manager's snapshot has them.
  x.snapshot.prs.push({ number: 52, state: 'open', merged: false, closingIssues: [7], referencedIssues: [], headRefName: `sf/issue-7/${exec}`, headSha: x.f.head });
  if (variant.blocked) x.snapshot.runtimeExecutions = blockedRuntime(exec);
  const tasks: { number: number; body: string }[] = [];
  vi.mocked(x.api.comment).mockImplementation(async (number, body) => {
    if (number === 7) tasks.push({ number, body }); else x.f.comments.push({ id: x.f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() });
  });
  await x.owned(); expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  const journaled = tasks.map(t => decodeEvent({ id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: t.body }, x.cfg.manager.trustedActors)?.data);
  expect(journaled).toEqual([expect.objectContaining({ type: 'merge_changes_requested', cause: 'conflict', prNumber: 52, executionId: 'e'.repeat(32) })]);
  expect(tasks[0]!.body).toContain('Merge-Konflikt');
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_handover')).toBe(false);
  // Once per head: the next pass journals nothing new on the task.
  x.snapshot.comments.get(7)!.push({ id: 9, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: tasks[0]!.body });
  await x.owned(); expect(tasks).toHaveLength(1);
  const state = reconstruct(x.snapshot, x.cfg).find(t => t.issue.number === 7)!;
  expect(state).toMatchObject({ reworkable: true, reworkCause: 'conflict' }); expect(state.reworkReview!.reason).toContain('Konfliktmarker');
});
it.each([
  ['a person locked the pull request (sf:blocked)', 'locked'], ['the attempt was blocked by the worker, not by a failed validation', 'worker'],
  ['the pull request belongs to an older attempt', 'older'], ['a person blocked the task (harness:blocked by hand)', 'person'],
] as const)('starts no conflict rework when %s', async (_name, variant) => {
  const x = temporal(variant === 'worker' ? 'blocked' : 'success'); x.f.mergeState = 'DIRTY'; x.f.checks = []; x.cfg.execution.rework = true;
  const exec = 'e'.repeat(32);
  addIntent(x, exec, []);
  x.snapshot.prs.push({ number: 52, state: 'open', merged: false, closingIssues: [7], referencedIssues: [], headRefName: `sf/issue-7/${exec}`, headSha: x.f.head });
  if (variant === 'locked') x.f.labels = ['sf:blocked'];
  if (variant === 'person') { const t = x.snapshot.issues.find(i => i.number === 7)!; t.labels = [...t.labels.filter(l => !l.startsWith('harness:') || l === 'harness:managed'), 'harness:blocked']; }
  if (variant === 'worker') x.snapshot.runtimeExecutions = blockedRuntime(exec, { status: 'passed' });
  if (variant === 'older') {
    // A later attempt succeeded with a pull request of its own: the conflict rework would continue that one, not #52.
    const later = 'f'.repeat(32), at = new Date(clock.getTime() + 60000).toISOString();
    addIntent(x, later, [], at);
    const journal = x.snapshot.comments.get(7)!; journal.push(journal.shift()!);
    x.snapshot.comments.get(7)!.push({ id: 50, author: 'github-actions[bot]', createdAt: at, body: encodeEvent({ version: 1, key: `result:${later}`, at, correlationId: 'c',
      data: { type: 'result', result: { contractVersion: '1.0', executionId: later, issueNumber: 7, status: 'success', summary: 'Done', error: null, artifacts: ['https://github.com/owner/target/pull/53'], proposedActions: [] } } }) });
    x.snapshot.prs.push({ number: 53, state: 'open', merged: false, closingIssues: [7], referencedIssues: [], headRefName: `sf/issue-7/${later}`, headSha: 'b'.repeat(40) });
  }
  const journaled = vi.fn(); vi.mocked(x.api.comment).mockImplementation(async (number, body) => {
    if (number === 7) journaled(body); else x.f.comments.push({ id: x.f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() });
  });
  await x.owned();
  // Nothing promises a rework that would never start: a person gets the conflict, or the lock holds it.
  expect(journaled).not.toHaveBeenCalled();
  const handedOver = x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_handover');
  expect(handedOver).toBe(variant === 'worker' || variant === 'older');
  if (variant === 'worker' || variant === 'older') expect(x.f.comments.at(-1)!.body).toContain('fortsetzen kann');
  if (variant === 'person') expect(x.f.comments.at(-1)!.body).toContain('ausdrücklich blockiert');
});
it('hands a conflicting Factory pull request over to a person at the safety net of conflict reworks per task, whatever its state', async () => {
  const x = temporal(); x.f.draft = true; x.f.mergeState = 'DIRTY'; x.cfg.execution.rework = true;
  for (let i = 0; i < maxConflictReworks; i++) addIntent(x, `${i}`.repeat(32), [reworkMarker('e'.repeat(32)), conflictReworkMarker]);
  const journaled = vi.fn(); vi.mocked(x.api.comment).mockImplementation(async (number, body) => {
    if (number === 7) journaled(body); else x.f.comments.push({ id: x.f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() });
  });
  await x.owned();
  expect(journaled).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_handover')).toBe(true);
  expect(x.f.comments.at(-1)!.body).toContain('Sicherheitsgrenze');
});
it('hands a conflicting Factory pull request over to a person without execution.rework', async () => {
  const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY'; x.cfg.execution.rework = false;
  await x.owned();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_handover')).toBe(true);
  expect(x.f.comments.at(-1)!.body).toContain('execution.rework');
});
it('reports a conflict hand-over to the intervention log as an escalation of the merge conflict (#437)', async () => {
  const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY'; x.cfg.execution.rework = false;
  const needsHuman = vi.fn(async () => {}); Object.assign(x.api, { needsHuman });
  const seen: MergeIntervention[] = [];
  await new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, intervention: i => { seen.push(i); } }).run(structuredClone(x.snapshot));
  expect(needsHuman).toHaveBeenCalledWith(52, true);
  expect(seen.filter(i => i.kind === 'escalation')).toEqual([expect.objectContaining({ kind: 'escalation', pullRequest: 52, step: 'conflict' })]);
});
it('re-runs a failed required check once before review, and lets the failure stand after that', async () => {
  const x = temporal(); x.f.draft = false; x.f.checks[0]!.state = 'failure';
  x.rerunFailed.mockResolvedValueOnce(1);
  await x.owned(); expect(x.rerunFailed).toHaveBeenCalledWith(52, 'a'.repeat(40), x.cfg.merge.requiredChecks);
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('einmal wiederholt');
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('test-backend');
});
describe('a changed base is re-evaluated before a red check counts as a defect (#376)', () => {
  const kinds = (x: { f: MergeFacts; cfg: ReturnType<typeof config> }) => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type);
  function red() {
    const x = temporal(); x.f.draft = false; x.f.checks[0]!.state = 'failure'; x.f.behindBy = 2;
    x.api.update = vi.fn(async () => { x.f.head = 'c'.repeat(40); x.f.behindBy = 0; return x.f.head; });
    const needsHuman = vi.fn(async (n: number, on: boolean) => { if (n === 52) x.f.labels = on ? [...new Set([...x.f.labels, 'sf:needs-human'])] : x.f.labels.filter(l => l !== 'sf:needs-human'); });
    Object.assign(x.api, { needsHuman });
    return x;
  }
  it('updates a red branch behind its base first: no re-run, no rework', async () => {
    const x = red();
    expect((await x.owned()).updated).toBe(1);
    expect(x.api.update).toHaveBeenCalledTimes(1); expect(x.rerunFailed).not.toHaveBeenCalled();
    expect(kinds(x)).not.toContain('merge_changes_requested'); expect(kinds(x)).not.toContain('merge_handover');
    expect(x.f.comments.at(-1)!.body).toContain('Basis hat sich geändert; Branch wird aktualisiert und neu geprüft');
  });
  it('updates a branch with a missing required check first', async () => {
    const x = red(); x.f.checks = [];
    expect((await x.owned()).updated).toBe(1); expect(x.api.update).toHaveBeenCalledTimes(1);
  });
  it('does not update while unresolved threads block it', async () => {
    const x = red(); x.f.unresolvedThreads = ['bitte ändern'];
    await x.owned(); expect(x.api.update).not.toHaveBeenCalled();
  });
  it('treats the updated head as the change\'s own defect when it is red again, and updates once per base', async () => {
    const x = red();
    x.api.update = vi.fn(async () => { x.f.head = 'c'.repeat(40); x.f.behindBy = 0; x.f.checks[0]!.state = 'failure'; return x.f.head; });
    await x.owned(); expect(x.api.update).toHaveBeenCalledTimes(1);
    x.cfg.execution.rework = false;
    await x.owned();
    expect(x.api.update).toHaveBeenCalledTimes(1); expect(x.rerunFailed).toHaveBeenCalled();
    expect(kinds(x)).toContain('merge_handover');
  });
  it('waits without rework while the base is red in the same check, and updates once the base changed', async () => {
    const x = red(); x.f.behindBy = 0;
    const baseChecks = vi.fn(async () => [{ name: 'test-backend', state: 'failure' }]);
    Object.assign(x.api, { baseChecks });
    await x.owned(); await x.owned();
    expect(baseChecks).toHaveBeenCalledTimes(1); expect(x.api.update).not.toHaveBeenCalled();
    expect(kinds(x)).not.toContain('merge_changes_requested'); expect(kinds(x)).not.toContain('merge_handover'); expect(x.rerunFailed).not.toHaveBeenCalled();
    expect(x.f.comments.at(-1)!.body).toContain('Basis ist ebenfalls rot (Prüfung test-backend); wartet auf Korrektur der Basis');
    x.f.base = 'e'.repeat(40); x.f.behindBy = 1; baseChecks.mockResolvedValue([{ name: 'test-backend', state: 'success' }]);
    await x.owned(); expect(x.api.update).toHaveBeenCalledTimes(1);
  });
  it('picks a hand-over for red checks up again when the base moved, but leaves other hand-overs alone', async () => {
    const x = red(); x.f.behindBy = 0; x.cfg.execution.rework = false;
    await x.owned(); expect(x.f.labels).toContain('sf:needs-human'); expect(kinds(x)).toContain('merge_handover');
    x.f.base = 'e'.repeat(40); x.f.behindBy = 1;
    await x.owned(); expect(x.api.update).toHaveBeenCalledTimes(1); expect(x.f.labels).not.toContain('sf:needs-human');
    const y = red(); y.f.labels = [...y.f.labels, 'sf:needs-human'];
    await y.owned(); expect(y.api.update).toHaveBeenCalledTimes(1); expect(y.f.labels).toContain('sf:needs-human');
  });
  it('hands a conflict during the update to the conflict handling', async () => {
    const x = red(); x.cfg.execution.rework = false; x.api.update = vi.fn(async () => { throw new Error('MERGE_CONFLICT'); });
    await x.owned(); expect(kinds(x)).toContain('merge_handover');
    expect(x.f.comments.at(-1)!.body).toContain('Merge-Konflikte');
  });
});
it('an issue-scoped broker adopts no pull request by label', async () => {
  const x = temporal(); x.snapshot.comments.set(7, []); x.f.labels = ['sf:automerge']; x.f.draft = false;
  await x.owned(); expect(x.api.facts).toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
});
it('dispatches no validation workflow after a branch update where the pull request checks run on every push', async () => {
  const x = fixture('update_branch'); x.f.mergeState = 'BEHIND'; x.cfg.merge.validationWorkflow = null;
  expect((await x.run()).updated).toBe(1); expect(x.api.dispatch).not.toHaveBeenCalled();
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' })); x.review.decision = 'merge';
  await x.run(); expect(x.api.dispatch).not.toHaveBeenCalled(); expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
});
it('names a missing review key on the pull request instead of an unexplained failure', async () => {
  const x = fixture(); x.reviewer.review.mockRejectedValue(new Error('A real OpenAI merge reviewer is required'));
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('OPENAI_API_KEY');
});
it('names the model the router picked in the review comment, without journaling it', async () => {
  const x = fixture();
  const routing = new Routing(new ModelRouter('key', async () => Response.json({ answers: { route: { choice: 'opus-high', confidence: 0.75 } } })));
  const candidates = [{ id: 'sonnet-medium', description: 'Small', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' },
    { id: 'opus-high', description: 'Large', model: 'claude-opus-5-5', reasoningEffort: 'high' }];
  const reviewer = { review: (input: ReviewInput) => routedCall({ routing, repository: 'owner/target', purpose: 'review', state: () => 'pr', candidates,
    router: { enabled: true, model: 'typesafe/jev-1.14', minConfidence: 0.5, timeoutSeconds: 5 }, configured: () => x.reviewer.review(input), run: () => () => x.reviewer.review(input) }) };
  await new MergeManager(x.api, x.cfg, reviewer, 'test').run(structuredClone(x.snapshot));
  const comment = x.f.comments.find(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_review')!;
  expect(comment.body).toContain('Modellwahl: Der Model Router (Jev) wählte `opus-high` (claude-opus-5-5, high) mit 88 % Wahrscheinlichkeit.');
  expect(decodeEvent(comment, x.cfg.manager.trustedActors)!.data).toEqual(expect.objectContaining({ review: x.review }));
});
it.each(['request_changes', 'defer'] as const)('does not review an unchanged head again when only the base moves after %s (controla#123)', async decision => {
  const x = fixture(decision);
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  for (const base of ['e', 'f', '1']) { x.f.base = base.repeat(40); await x.run(); }
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  // One explanation per head, not one per base.
  expect(x.f.comments.filter(c => c.body.includes('bereits abgelehnt'))).toHaveLength(1);
  x.f.head = '2'.repeat(40); x.own.patch = '-old\n+changed'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it('does not review a head again that only brings base updates after request_changes, but reviews a head with another own change', async () => {
  const x = fixture('request_changes');
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  x.f.head = '3'.repeat(40); x.f.base = 'e'.repeat(40); await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('bereits abgelehnt'))).toBe(true);
  x.f.head = '4'.repeat(40); x.own.patch = '-old\n+reworked'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it.each([
  ['defer', true, 'handover'], ['request_changes', false, 'handover'], ['request_changes', true, 'review-rejected']
] as const)('shows the same step on the repeat pass for a head rejected with %s (rework %s) as on the first pass', async (decision, rework, step) => {
  const x = temporal(); x.f.draft = false; x.review.decision = decision; x.cfg.execution.rework = rework;
  const steps: string[] = []; const details: (string | null | undefined)[] = [];
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, observe: (_n, s, d) => { steps.push(s); details.push(d); } }).run(structuredClone(x.snapshot));
  await run(); x.f.base = 'e'.repeat(40); await run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(steps.at(-1)).toBe(step); expect(details.at(-1)).toContain(`(${decision})`); expect(details.at(-1)).toContain('neuen Commit');
});
it('reviews an unchanged head again after a rejection when the configuration changes', async () => {
  const x = fixture('request_changes'); await x.run();
  x.f.base = 'e'.repeat(40); x.cfg.merge.review.maxFiles += 1; await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it('reviews a new base again after an approval that could not merge yet', async () => {
  const x = fixture(); x.f.mergeState = 'BLOCKED'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  x.f.base = 'e'.repeat(40); await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it('marks a Factory pull request and its task when the risk needs a person to approve, once, and clears both on merge (issue #204)', async () => {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Schreibt in ein externes System.', factors: [] })) };
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  const needsHuman = vi.fn(async (n: number, on: boolean) => {
    if (n === 52) x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human');
    if (n === 7) task.labels = on ? [...task.labels, 'sf:needs-human'] : task.labels.filter(l => l !== 'sf:needs-human');
  });
  // Comments on the task land in the snapshot the next pass reads, as they would on GitHub.
  const prComment = x.api.comment;
  const comment = vi.fn(async (n: number, body: string) => {
    if (n !== 7) return prComment(n, body);
    x.snapshot.comments.set(7, [...x.snapshot.comments.get(7) ?? [], { id: 500 + (x.snapshot.comments.get(7)?.length ?? 0), body, author: 'github-actions[bot]', createdAt: clock.toISOString() }]);
  });
  Object.assign(x.api, { needsHuman, comment });
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(structuredClone(x.snapshot));

  await run(); await run();
  expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.labels).toContain('sf:needs-human'); expect(task.labels).toContain('sf:needs-human');
  expect(needsHuman.mock.calls).toEqual([[52, true], [7, true]]);
  const onTask = (x.snapshot.comments.get(7) ?? []).filter(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_approval_required');
  expect(onTask).toHaveLength(1);
  const id = [...x.f.comments].reverse().find(c => c.body.includes('/harness approve'))!.body.match(/\/harness approve ([a-f0-9]{64})/)![1];
  expect(onTask[0]!.body).toContain('Risiko high liegt über der Schwelle medium');
  expect(onTask[0]!.body).toContain(`/harness approve ${id}`);
  expect(onTask[0]!.body).toContain('PR #52');

  x.f.comments.push({ id: 900, author: 'maintainer', body: `/harness approve ${id}`, createdAt: clock.toISOString() });
  expect((await run()).merged).toBe(1);
  expect(x.f.labels).not.toContain('sf:needs-human'); expect(task.labels).not.toContain('sf:needs-human');
  expect(needsHuman.mock.calls.slice(2)).toEqual([[52, false], [7, false]]);
});
it('clears sf:needs-human on the pull request and its task when a person merged it without /harness approve', async () => {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Schreibt in ein externes System.', factors: [] })) };
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  const needsHuman = vi.fn(async (n: number, on: boolean) => {
    if (n === 52) x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human');
    if (n === 7) task.labels = on ? [...task.labels, 'sf:needs-human'] : task.labels.filter(l => l !== 'sf:needs-human');
  });
  Object.assign(x.api, { needsHuman });
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(x.snapshot);
  await run();
  expect(x.f.labels).toContain('sf:needs-human'); expect(task.labels).toContain('sf:needs-human');

  x.f.state = 'closed'; x.f.mergeSha = 'd'.repeat(40); x.f.mergeActorType = 'User';
  await run(); await run();
  expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.labels).not.toContain('sf:needs-human'); expect(task.labels).not.toContain('sf:needs-human');
  expect(needsHuman.mock.calls).toEqual([[52, true], [7, true], [52, false], [7, false]]);
});
it('tells the intervention log about approvals and its own label removals, and counts an approval request as no escalation (#437)', async () => {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Schreibt in ein externes System.', factors: [] })) };
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  const needsHuman = vi.fn(async (n: number, on: boolean) => {
    if (n === 52) x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human');
    if (n === 7) task.labels = on ? [...task.labels, 'sf:needs-human'] : task.labels.filter(l => l !== 'sf:needs-human');
  });
  Object.assign(x.api, { needsHuman });
  const seen: MergeIntervention[] = [];
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, intervention: i => { seen.push(i); } }).run(x.snapshot);
  await run();
  expect(x.f.labels).toContain('sf:needs-human'); expect(task.labels).toContain('sf:needs-human');
  expect(seen).toEqual([]);
  const id = [...x.f.comments].reverse().find(c => c.body.includes('/harness approve'))!.body.match(/\/harness approve ([a-f0-9]{64})/)![1]!;
  x.f.comments.push({ id: 900, author: 'maintainer', body: `/harness approve ${id}`, createdAt: clock.toISOString() });
  // The label is gone from the pull request already: the Factory's removal on the task alone still counts as its own.
  x.f.labels = x.f.labels.filter(l => l !== 'sf:needs-human');
  expect((await run()).merged).toBe(1);
  expect(task.labels).not.toContain('sf:needs-human');
  expect(seen.filter(i => i.kind === 'escalation')).toEqual([]);
  expect(seen).toContainEqual(expect.objectContaining({ kind: 'approval', approval: 'merge-approval', pullRequest: 52 }));
  expect(seen).toContainEqual(expect.objectContaining({ kind: 'needs-human-cleared', pullRequest: 52, issueNumber: 7 }));
});
it('leaves sf:needs-human alone when nothing waits for a person', async () => {
  const x = temporal(); x.f.draft = false;
  const needsHuman = vi.fn(async () => {}); Object.assign(x.api, { needsHuman });
  expect((await x.owned()).merged).toBe(1); expect(needsHuman).not.toHaveBeenCalled();
});

// Issue #251: pending checks wait, red checks and open review threads go back to rework; action_required and thin evidence stay a defer.
function reworking() {
  const x = temporal(); x.f.draft = false; x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' })); x.cfg.execution.rework = true;
  const task = x.snapshot.issues.find(i => i.number === 7)!, exec = 'e'.repeat(32);
  x.snapshot.comments.get(7)!.unshift({ id: 0, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: `intent:${exec}`,
    at: clock.toISOString(), correlationId: 'c', data: { type: 'intent', actionId: 'a'.repeat(64), attempt: 0, input: { contractVersion: '1.0', repository: 'owner/target',
      issueNumber: 7, taskVersion: taskVersion(task), description: task.body, acceptanceCriteria: ['Done'], contextReferences: [], executionId: exec,
      allowedActions: ['publish_result'], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'test' } } }) });
  const tasks: { number: number; body: string }[] = [];
  vi.mocked(x.api.comment).mockImplementation(async (number, body) => {
    if (number === 7) tasks.push({ number, body }); else x.f.comments.push({ id: x.f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() });
  });
  const needsHuman = vi.fn(async (_n: number, on: boolean) => { x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human'); });
  Object.assign(x.api, { needsHuman });
  const journaled = () => tasks.map(t => decodeEvent({ id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: t.body }, x.cfg.manager.trustedActors)?.data);
  const handovers = () => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).filter(d => d?.type === 'merge_handover');
  return { ...x, tasks, needsHuman, journaled, handovers };
}
it('waits for a pending check without a review or handover, then reviews the head once when it is green', async () => {
  const x = reworking(); x.f.checks.push({ name: 'lint', state: 'in_progress' });
  await x.owned(); await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([]); expect(x.needsHuman).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_review')).toBe(false);
  x.f.checks.find(c => c.name === 'lint')!.state = 'success';
  expect((await x.owned()).merged).toBe(1); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
});
it('hands a Factory pull request over when a check stays pending past the limit', async () => {
  const x = reworking(); x.f.checks.push({ name: 'lint', state: 'queued' });
  await x.owned();
  const wait = x.f.comments.find(c => decodeEvent(c, x.cfg.manager.trustedActors)?.key.startsWith('merge-checks-wait:'))!;
  const event = decodeEvent(wait, x.cfg.manager.trustedActors)!;
  x.f.comments = [{ ...wait, body: wait.body.replace(event.at, new Date(Date.now() - 7 * 3600000).toISOString()) }];
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([expect.objectContaining({ decision: 'defer' })]);
  expect(x.needsHuman).toHaveBeenCalledWith(52, true); expect(x.f.comments.at(-1)!.body).toContain('lint');
});
it('sends a red check back to rework with its name and summary, without a review', async () => {
  const x = reworking(); x.f.checks.push({ name: 'lint', state: 'failure', summary: 'eslint: 3 errors' });
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([]);
  expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', cause: 'checks', prNumber: 52 })]);
  expect(x.tasks[0]!.body).toContain('lint');
  const journal = x.journaled()[0] as { review: MergeReview };
  expect(JSON.stringify(journal.review)).toContain('eslint: 3 errors');
});
it('asks for an obvious placeholder on a secret-scanner alert and never dismisses it', async () => {
  const x = reworking(); x.f.checks.push({ name: 'GitGuardian Security Checks', state: 'failure', summary: '1 secret uncovered' });
  await x.owned();
  const journal = x.journaled()[0] as { review: MergeReview; cause: string };
  expect(journal.cause).toBe('checks'); expect(journal.review.reason).toContain('Platzhalter'); expect(journal.review.reason).toContain('nicht selbst');
  expect(Object.keys(x.api).join()).not.toMatch(/dismiss|resolve/i); expect(x.api.merge).not.toHaveBeenCalled();
});
it('hands a red check over, naming it, when no rework is possible', async () => {
  const x = reworking(); x.cfg.execution.rework = false; x.f.checks.push({ name: 'lint', state: 'failure' });
  await x.owned();
  expect(x.tasks).toEqual([]); expect(x.handovers()).toEqual([expect.objectContaining({ decision: 'request_changes' })]);
  expect(x.needsHuman).toHaveBeenCalledWith(52, true); expect(x.f.comments.at(-1)!.body).toContain('lint');
});
it('sends open review threads back to rework with their texts, then reviews the new head again', async () => {
  const x = reworking(); x.f.unresolvedThreads = ['Bitte den Null-Fall behandeln'];
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([]);
  expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', cause: 'threads' })]);
  expect(JSON.stringify(x.journaled()[0])).toContain('Null-Fall');
  // The rework pushed a new head and the thread is resolved: a normal review follows.
  x.f.unresolvedThreads = []; x.f.head = 'f'.repeat(40); Object.assign(x.api, { pushedSince: vi.fn(async () => ['maintainer']) });
  expect((await x.owned()).merged).toBe(1); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
});
it('still defers on a workflow waiting in action_required and on a deferring review', async () => {
  const x = reworking(); x.f.checks.push({ name: 'Workflow-Freigabe erforderlich: CI', state: 'action_required' }); x.review.decision = 'defer';
  await x.owned();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Workflow-Freigabe'); expect(x.tasks).toEqual([]);
  // A deferring review of a Factory pull request is still handed over.
  const y = reworking(); y.review.decision = 'defer'; await y.owned();
  expect(y.handovers()).toEqual([expect.objectContaining({ decision: 'defer' })]); expect(y.tasks).toEqual([]);
});

type Pre = { kind: 'pr' | 'issue'; state: 'open' | 'closed'; merged: boolean; body: string };
const withPredecessors = (preds: Record<number, Pre>, body = 'Depends on: #12') => {
  const x = fixture(); x.f.body = body;
  x.api.predecessor = vi.fn(async n => preds[n] ?? null);
  x.api.needsHuman = vi.fn(async () => {});
  return x;
};
const pre = (over: Partial<Pre> = {}): Pre => ({ kind: 'pr', state: 'open', merged: false, body: '', ...over });
it('waits for an open predecessor PR without review, risk assessment or merge', async () => {
  const x = withPredecessors({ 12: pre() });
  const note = vi.fn(); await x.run({ observe: note });
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.api.update).not.toHaveBeenCalled();
  expect(note).toHaveBeenCalledWith(52, 'waiting', 'Wartet auf Vorgänger #12', undefined);
  expect(x.f.comments.at(-1)!.body).toContain('Wartet auf Vorgänger #12');
});
it('runs the normal flow once the predecessor PR is merged', async () => {
  const x = withPredecessors({ 12: pre({ state: 'closed', merged: true }) });
  expect((await x.run()).merged).toBe(1); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
});
it('keeps blocking on a predecessor PR closed without merge and hands over to a person', async () => {
  const x = withPredecessors({ 12: pre({ state: 'closed' }) });
  const note = vi.fn(); await x.run({ observe: note });
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(note).toHaveBeenCalledWith(52, 'handover', expect.stringContaining('Vorgänger #12 ohne Merge geschlossen'), undefined);
  expect(x.f.comments.at(-1)!.body).toContain('Vorgänger #12 ohne Merge geschlossen');
  expect(x.api.needsHuman).toHaveBeenCalledWith(52, true);
});
it('treats an issue as predecessor: open waits, closed releases', async () => {
  const preds = { 12: pre({ kind: 'issue' }) };
  const x = withPredecessors(preds); await x.run();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.f.comments.at(-1)!.body).toContain('Wartet auf Vorgänger #12');
  preds[12] = pre({ kind: 'issue', state: 'closed' });
  expect((await x.run()).merged).toBe(1);
});
it('detects a dependency cycle and reports it as a block', async () => {
  const x = withPredecessors({ 12: pre({ body: 'Depends on: #13' }), 13: pre({ body: 'Depends on: #52' }) });
  await x.run(); expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Zyklus');
  expect(x.api.needsHuman).toHaveBeenCalledWith(52, true);
});
it('publishes a fresh AI review once as a GitHub review with inline findings; a failed publication never holds the merge back', async () => {
  const x = fixture('merge');
  x.reviewer.review.mockImplementation(async () => ({ decision: 'merge', reason: 'Gut.', findings: [
    { path: 'file.txt', severity: 'warning', explanation: 'Bitte umbenennen', line: 1, excerpt: 'new' }] }) as never);
  vi.mocked(x.api.context).mockImplementation(async facts => ({ facts, trustedScope: 'Community', trustedInstructions: '', changes: [
    { path: 'file.txt', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new', content: 'new' }] }));
  x.api.review = vi.fn(async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await x.run()).merged).toBe(1);
  expect(x.api.review).toHaveBeenCalledTimes(1);
  const [number, head, , comments] = vi.mocked(x.api.review).mock.calls[0]!;
  expect([number, head]).toEqual([52, 'a'.repeat(40)]);
  expect(comments).toEqual([{ path: 'file.txt', line: 1, body: expect.stringContaining('Bitte umbenennen') }]);
  // The journal keeps the review without locations.
  const journaled = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)).find(e => e?.data.type === 'merge_review');
  expect(journaled?.data.type === 'merge_review' && journaled.data.review.findings[0]).toEqual({ path: 'file.txt', severity: 'warning', explanation: 'Bitte umbenennen' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge-review-publish-failed')); warn.mockRestore();
});
it('does not publish a GitHub review again for a cached review', async () => {
  const x = fixture('defer'); x.api.review = vi.fn(async () => {});
  await x.run(); await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.review).toHaveBeenCalledTimes(1);
});

// Stacks (state/stack.ts, Johannes 2026-11-29): parts of a split task merge into their stack branch only, without a
// person's approval; the stack's one pull request to main carries the risk gate.
function stacked() {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true; x.cfg.merge.postMergeWorkflows = ['publish.yml'];
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  task.body += '\nStack: #60 (1/2)\n';
  x.f.baseBranch = 'sf/stack-60';
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Migration.', factors: [] })) };
  const closeIssue = vi.fn(async (n: number) => { const i = x.snapshot.issues.find(t => t.number === n)!; i.state = 'closed'; });
  const stackPullRequest = vi.fn(async () => 90);
  Object.assign(x.api, { closeIssue, stackPullRequest });
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(structuredClone(x.snapshot));
  return { ...x, task, closeIssue, stackPullRequest, run };
}
it('merges a stack part into its stack branch without approval despite high risk, closes its task and deploys nothing', async () => {
  const x = stacked();
  expect((await x.run()).merged).toBe(1);
  expect(x.api.merge).toHaveBeenCalledWith(52, 'a'.repeat(40), 'squash');
  expect(x.f.comments.some(c => c.body.includes('/harness approve'))).toBe(false);
  expect(x.closeIssue).toHaveBeenCalledWith(7, expect.stringContaining('Stack-Branch `sf/stack-60`'));
  expect(x.api.dispatch).not.toHaveBeenCalledWith('publish.yml', expect.anything());
});
it('never merges a stack part into main, and nothing that is no part into a stack branch', async () => {
  const x = stacked(); x.f.baseBranch = 'main';
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Teil des Stacks von #60');
  const y = stacked(); y.task.body = y.task.body.replace('Stack: #60 (1/2)', '');
  await y.run(); expect(y.api.merge).not.toHaveBeenCalled();
  expect(y.f.comments.at(-1)!.body).toContain('gehört aber zu keinem Teil dieses Stacks');
  const z = stacked(); z.task.body = z.task.body.replace('#60', '#61');
  await z.run(); expect(z.api.merge).not.toHaveBeenCalled();
});
it('closes the task of a part a person merged into its stack branch', async () => {
  const x = stacked(); x.f.state = 'closed'; x.f.mergeSha = 'd'.repeat(40); x.f.mergeActorType = 'User';
  await x.run(); expect(x.closeIssue).toHaveBeenCalledWith(7, expect.any(String)); expect(x.api.merge).not.toHaveBeenCalled();
});
it('opens the stack pull request to main only when every announced part is done', async () => {
  const x = stacked(); const second = issue(8); second.body += '\nStack: #60 (2/2)\n'; x.snapshot.issues.push(second);
  const origin = issue(60, []); origin.title = 'Test und Echt trennen'; x.snapshot.issues.push(origin);
  vi.mocked(x.api.candidates).mockResolvedValue([]);
  await x.run(); expect(x.stackPullRequest).not.toHaveBeenCalled();
  x.task.state = 'closed'; await x.run(); expect(x.stackPullRequest).not.toHaveBeenCalled();
  second.state = 'closed'; await x.run();
  expect(x.stackPullRequest).toHaveBeenCalledWith(60, 'Stack #60: Test und Echt trennen', expect.stringContaining('- #7 Task 7\n- #8 Task 8'));
});
describe('held-back GitHub folder files (software-factory#320)', () => {
  const file = { path: '.github/workflows/test.yml', mode: '100644' as const, content: Buffer.from('on: push\n').toString('base64') };
  function held() {
    const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
    const data = { version: 1 as const, id: heldBackId([file]), head: x.f.head, files: [file] };
    x.f.body = `Closes #7\n${heldBackBodyMarker(data.id)}`;
    x.f.comments.push({ id: 800, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: heldBackComment(data, new Map()) });
    const assessor = { assess: vi.fn(async () => ({ class: 'low' as const, reason: 'Kleine Änderung.', factors: [] })) };
    const pushHeldBack = vi.fn(async () => { x.f.head = '9'.repeat(40); return x.f.head; });
    const pushedSince = vi.fn(async () => ['github-actions[bot]']);
    const needsHuman = vi.fn(async (n: number, on: boolean) => { if (n === 52) x.f.labels = on ? [...new Set([...x.f.labels, 'sf:needs-human'])] : x.f.labels.filter(l => l !== 'sf:needs-human'); });
    Object.assign(x.api, { pushHeldBack, pushedSince, needsHuman });
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(structuredClone(x.snapshot));
    const approve = (author = 'maintainer', id = data.id) => x.f.comments.push({ id: 900 + x.f.comments.length, author, body: `/harness approve ${id}`, createdAt: clock.toISOString() });
    return { ...x, data, assessor, pushHeldBack, run, approve };
  }
  it('neither reviews nor merges before approval, then pushes exactly the approved files and merges that head without a second approval', async () => {
    const x = held();
    await x.run(); await x.run();
    expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.pushHeldBack).not.toHaveBeenCalled();
    expect(x.f.labels).toContain('sf:needs-human');
    expect(x.f.comments.some(c => c.body.includes(`Freigeben: /harness approve ${x.data.id}`))).toBe(true);
    x.approve('stranger'); await x.run(); expect(x.pushHeldBack).not.toHaveBeenCalled();
    x.approve(); await x.run();
    expect(x.pushHeldBack).toHaveBeenCalledWith(expect.objectContaining({ number: 52 }), x.data, 'maintainer');
    expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'held_back_pushed')).toBe(true);
    expect(x.f.labels).not.toContain('sf:needs-human');
    expect((await x.run()).merged).toBe(1);
    expect(x.api.merge).toHaveBeenCalledWith(52, '9'.repeat(40), 'squash'); expect(x.pushHeldBack).toHaveBeenCalledTimes(1);
    expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_risk' && c.body.includes('critical'))).toBe(true);
  });
  it('asks again with a new id for any commit after the push', async () => {
    const x = held(); x.approve(); await x.run();
    x.f.head = '8'.repeat(40); await x.run();
    expect(x.api.merge).not.toHaveBeenCalled();
    const asked = [...x.f.comments].reverse().find(c => c.body.includes('Menschliche Freigabe erforderlich'))!.body;
    expect(asked).not.toContain(x.data.id);
  });
  it('hands over when the push is refused for missing workflow permission or a changed file, and never merges', async () => {
    for (const [error, text] of [[Object.assign(new Error('Resource not accessible by integration'), { status: 403 }), 'Workflows: Read and write'],
      [new Error('HELD_BACK_STALE'), 'überschreibt nichts']] as const) {
      const x = held(); x.pushHeldBack.mockRejectedValue(error); x.approve(); await x.run();
      expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.labels).toContain('sf:needs-human');
      expect(x.f.comments.at(-1)!.body).toContain(text);
    }
  });
  it('does nothing with an id whose data no trusted comment carries', async () => {
    const x = held(); x.f.comments = x.f.comments.filter(c => c.id !== 800); x.approve(); await x.run();
    expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.f.comments.at(-1)!.body).toContain('kein Kommentar der Factory');
  });
});
describe('merge pass budget (#381)', () => {
  function several(numbers: number[]) {
    const x = fixture(); x.cfg.merge.updateBranch = true;
    const prs = new Map(numbers.map(n => [n, { ...structuredClone(x.f), number: n, head: String(n % 10).repeat(40), comments: [] as MergeFacts['comments'] }]));
    vi.mocked(x.api.candidates).mockResolvedValue(numbers);
    vi.mocked(x.api.facts).mockImplementation(async n => structuredClone(prs.get(n)!));
    vi.mocked(x.api.comment).mockImplementation(async (n, body) => { prs.get(n)!.comments.push({ id: prs.get(n)!.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() }); });
    vi.mocked(x.api.update).mockImplementation(async n => { const p = prs.get(n)!; p.head = 'e'.repeat(40); p.behindBy = 0; p.mergeState = 'CLEAN'; p.checks = []; return p.head; });
    vi.mocked(x.api.merge).mockImplementation(async n => { const p = prs.get(n)!; p.state = 'closed'; p.mergeSha = 'd'.repeat(40); p.mergeActorType = 'Bot'; return p.mergeSha; });
    return { ...x, prs };
  }
  it('updates every branch behind its base in one pass and still reaches a green pull request after them', async () => {
    const x = several([351, 364, 379]); x.cfg.merge.maxActionsPerRun = 1;
    for (const n of [351, 364]) Object.assign(x.prs.get(n)!, { behindBy: 3, mergeState: 'BEHIND' });
    const report = await x.run();
    expect(x.api.update).toHaveBeenCalledTimes(2); expect(report.updated).toBe(2);
    expect(x.api.merge).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenCalledWith(379, '9'.repeat(40), 'squash');
  });
  it('merges once per pass, keeps going for the others and merges the waiting one first in the next pass', async () => {
    const x = several([10, 11, 12]); x.cfg.merge.maxActionsPerRun = 1; x.cfg.merge.maxReviewsPerRun = 5;
    const observed: [number, string, string | null | undefined][] = [];
    await x.run({ observe: (n, step, detail) => observed.push([n, step, detail]) });
    expect(x.api.merge).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenLastCalledWith(10, '0'.repeat(40), 'squash');
    expect(observed.filter(([, step]) => step === 'waiting').map(([n]) => n)).toEqual([11, 12]);
    const manager = new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, {});
    await manager.run(structuredClone(x.snapshot));
    await manager.run(structuredClone(x.snapshot));
    expect(vi.mocked(x.api.merge).mock.calls.map(c => c[0])).toEqual([10, 11, 12]);
  });
  it('reviews within the budget and reviews a pull request that waited first in the next pass', async () => {
    const x = several([20, 21, 22]); x.cfg.merge.maxReviewsPerRun = 1; x.cfg.merge.maxActionsPerRun = 3;
    x.review.decision = 'defer';
    const manager = new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, {});
    await manager.run(structuredClone(x.snapshot));
    expect(x.reviewer.review.mock.calls.map(c => c[0].facts.number)).toEqual([20]);
    await manager.run(structuredClone(x.snapshot));
    await manager.run(structuredClone(x.snapshot));
    expect(x.reviewer.review.mock.calls.map(c => c[0].facts.number)).toEqual([20, 21, 22]);
  });
  it('goes on after a pull request whose review fails and handles that one last in the next pass (#391)', async () => {
    const x = several([30, 31, 32]); x.cfg.merge.maxActionsPerRun = 5; x.cfg.merge.maxReviewsPerRun = 5;
    const ok = x.reviewer.review.getMockImplementation()!;
    x.reviewer.review.mockImplementation(async input => {
      if (input.facts.number === 30) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return ok(input);
    });
    const manager = new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, {});
    const report = await manager.run(structuredClone(x.snapshot));
    expect(vi.mocked(x.api.merge).mock.calls.map(c => c[0])).toEqual([31, 32]);
    expect(report.errors).toHaveLength(1);
    expect(x.prs.get(30)!.comments.at(-1)!.body).toContain('Fehlerart: TimeoutError.');
    x.reviewer.review.mockClear();
    vi.mocked(x.api.candidates).mockResolvedValue([30, 33]);
    x.prs.set(33, { ...structuredClone(x.prs.get(31)!), number: 33, state: 'open', mergeSha: null, head: '3'.repeat(40), comments: [] });
    await manager.run(structuredClone(x.snapshot));
    expect(x.reviewer.review.mock.calls.map(c => c[0].facts.number)).toEqual([33, 30]);
  });
  it('makes no further review call in the pass when every review account is used up, and keeps the order (#393)', async () => {
    const x = several([50, 51, 52]); x.cfg.merge.maxReviewsPerRun = 5; x.cfg.merge.maxActionsPerRun = 5;
    x.reviewer.review.mockRejectedValue(new ProvidersExhausted([{ account: 'anthropic', resetAt: null }, { account: 'openai', resetAt: null }]));
    const target = { repositoryId: 42, repository: 'owner/target' }, holds = new ProviderHolds();
    const reviewHold = { held: () => holds.reviewHeld(target), exhausted: (a: ConstructorParameters<typeof ProvidersExhausted>[0]) => holds.reviewExhausted(target, a),
      succeeded: () => holds.reviewSucceeded(target) };
    const observed: [number, string, string | null | undefined][] = [];
    const report = await x.run({ reviewHold, observe: (n, step, detail) => observed.push([n, step, detail]) });
    expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(report.errors).toEqual([]);
    expect(observed.filter(([, step]) => step === 'waiting' || step === 'error')).toEqual([50, 51, 52].map(n => [n, 'waiting', 'KI-Review pausiert: alle Review-Konten erschöpft.']));
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(holds.view(42)).toEqual([expect.objectContaining({ purpose: 'review', accounts: ['Anthropic API', 'OpenAI'] })]);
    // While the hold lasts, the next pass makes no review call either.
    await x.run({ reviewHold }); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  });
  it('ends the pass on a rate limit (#391)', async () => {
    const x = several([40, 41]); x.cfg.merge.maxReviewsPerRun = 5;
    x.reviewer.review.mockRejectedValue(Object.assign(new Error('Merge review provider unavailable'), { status: 429 }));
    const report = await x.run();
    expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(report.errors).toHaveLength(1);
  });
});

// Issue #352: a rework review sees the earlier findings and the diff since the earlier reviewed head.
function afterEarlierReview(events: { id: number; head: string; cause?: 'checks' | 'threads' | 'conflict'; finding?: string }[] = [{ id: 9, head: 'f'.repeat(40) }]) {
  const x = reworking(); const exec = 'e'.repeat(32), earlierHead = events.filter(e => !e.cause).at(-1)?.head ?? '';
  for (const ev of events) {
  const earlier: MergeReview = { decision: 'request_changes', reason: 'Fehler.', findings: [{ path: 'file.txt', severity: 'blocking', explanation: ev.finding ?? 'Alter Befund' }] };
  x.snapshot.comments.get(7)!.push({ id: ev.id, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: 'merge-changes-requested:old',
    at: clock.toISOString(), correlationId: 'c', data: { type: 'merge_changes_requested', prNumber: 52, head: ev.head, executionId: exec, reviewKey: 'd'.repeat(64), review: earlier, ...(ev.cause ? { cause: ev.cause } : {}) } }) });
  }
  const changesSince = vi.fn(async () => ({ files: [{ path: 'file.txt', status: 'modified', patch: '-old\n+new' }], incomplete: [] as string[] }));
  Object.assign(x.api, { changesSince });
  return { ...x, changesSince, earlierHead };
}
it('a rework review gets the earlier findings and the diff since the earlier head; a new problem in untouched code is a follow-up warning and merges', async () => {
  const x = afterEarlierReview();
  x.review.findings = [{ path: 'other.ts', severity: 'warning', explanation: 'Folgeaufgabe: Alte Race Condition' }];
  expect((await x.owned()).merged).toBe(1);
  expect(x.changesSince).toHaveBeenCalledWith(x.earlierHead, 'a'.repeat(40));
  const input = vi.mocked(x.reviewer.review).mock.calls[0]![0];
  expect(input.rework).toEqual({ reviewedHead: x.earlierHead, findings: [{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund' }],
    changesSince: { files: [{ path: 'file.txt', status: 'modified', patch: '-old\n+new' }], incomplete: [] } });
  expect(x.f.comments.some(c => c.body.includes('Folgeaufgaben') && c.body.includes('Alte Race Condition'))).toBe(true);
});
it('a rework review where the earlier blocking finding is still present requests changes', async () => {
  const x = afterEarlierReview();
  x.review.decision = 'request_changes'; x.review.findings = [{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund besteht fort' }];
  expect((await x.owned()).merged).toBe(0); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40) })]);
});
it('a first review has no rework input and no follow-up section', async () => {
  const x = reworking(); x.review.findings = [{ path: 'other.ts', severity: 'warning', explanation: 'Folgeaufgabe: Etwas' }];
  Object.assign(x.api, { changesSince: vi.fn() });
  expect((await x.owned()).merged).toBe(1);
  expect(vi.mocked(x.reviewer.review).mock.calls[0]![0].rework).toBeUndefined(); expect(x.api.changesSince).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('Folgeaufgaben'))).toBe(false);
});
it.each(['checks', 'threads'] as const)('a %s rework without an earlier AI review leaves the next review a first review', async cause => {
  const x = afterEarlierReview([{ id: 9, head: 'c'.repeat(40), cause }]);
  expect((await x.owned()).merged).toBe(1);
  expect(vi.mocked(x.reviewer.review).mock.calls[0]![0].rework).toBeUndefined(); expect(x.changesSince).not.toHaveBeenCalled();
});
it('an AI rejection followed by a checks rework keeps the AI findings and diffs from the AI-reviewed head', async () => {
  const ai = 'f'.repeat(40);
  const x = afterEarlierReview([{ id: 9, head: ai }, { id: 10, head: 'c'.repeat(40), cause: 'checks', finding: 'Rote Prüfung' }]);
  x.review.decision = 'request_changes'; x.review.findings = [{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund besteht fort' }];
  expect((await x.owned()).merged).toBe(0);
  expect(x.changesSince).toHaveBeenCalledWith(ai, 'a'.repeat(40));
  const rework = vi.mocked(x.reviewer.review).mock.calls[0]![0].rework!;
  expect(rework.reviewedHead).toBe(ai); expect(rework.findings).toEqual([{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund' }]);
});
it('the review cache key depends on the earlier findings', async () => {
  const a = afterEarlierReview(); await a.owned();
  const b = afterEarlierReview(); const e = b.snapshot.comments.get(7)!.find(c => c.id === 9)!;
  e.body = e.body.replace('Alter Befund', 'Anderer Befund'); await b.owned();
  const key = (x: { f: MergeFacts; cfg: ReturnType<typeof config> }) => x.f.comments.flatMap(c => { const d = decodeEvent(c, x.cfg.manager.trustedActors)?.data; return d?.type === 'merge_review' ? [d.reviewKey] : []; })[0];
  expect(key(a)).toBeDefined(); expect(key(a)).not.toEqual(key(b));
});

describe('objection check (issue #466)', () => {
  const reason = { change: 'src/auth.ts Zeile 4', mechanism: 'Die Rollenprüfung entfällt serverseitig.', impact: 'Jeder Nutzer kann Daten anderer Mandanten lesen.', evidence: 'Der Diff entfernt den Aufruf von assertTenant.' };
  function setup(riskClass: 'high' | 'critical' = 'high', from: 'high' | 'critical' | null = 'high', decision: MergeReview['decision'] = 'merge') {
    const x = fixture(decision); x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.autoMergeUpTo = 'medium';
    if (from) x.cfg.merge.risk.objectionCheckFrom = from;
    const assessor = { assess: vi.fn(async () => ({ class: riskClass, reason: 'Ändert die Autorisierung.', factors: [] })) };
    const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: false, reasons: [] }; });
    const objection = { model: 'test-model', check: answer as never };
    const run = () => x.run({ assessor, objection });
    const types = () => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type);
    return { ...x, assessor, answer, run, types };
  }
  it('merges without approval when the check finds no objection, journals it and explains it', async () => {
    const x = setup();
    expect((await x.run()).merged).toBe(1);
    expect(x.api.merge).toHaveBeenCalled(); expect(x.answer).toHaveBeenCalledTimes(1);
    const e = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).find(d => d?.type === 'merge_objection_check');
    expect(e).toMatchObject({ type: 'merge_objection_check', head: 'a'.repeat(40), base: 'b'.repeat(40), riskClass: 'high', model: 'test-model', result: 'no_objection' });
    expect(x.f.comments.some(c => c.body.includes('Einwandprüfung: kein Einwand') && c.body.includes('ohne menschliche Freigabe'))).toBe(true);
    expect(x.types()).not.toContain('merge_approval_required');
    const input = JSON.parse(JSON.stringify(x.answer.mock.calls[0]![0]));
    expect(input.risk.class).toBe('high'); expect(input.mergeReview.decision).toBe('merge');
  });
  it('checks only critical pull requests with objectionCheckFrom critical', async () => {
    const high = setup('high', 'critical'); await high.run();
    expect(high.answer).not.toHaveBeenCalled(); expect(high.api.merge).not.toHaveBeenCalled();
    expect(high.f.comments.at(-1)!.body).toMatch(/\/harness approve [a-f0-9]{64}/);
    const critical = setup('critical', 'critical'); expect((await critical.run()).merged).toBe(1); expect(critical.answer).toHaveBeenCalledTimes(1);
  });
  it('does not check without the key', async () => {
    const x = setup('high', null); await x.run(); expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('never checks aboveThreshold block, request_changes or defer', async () => {
    const block = setup(); block.cfg.merge.risk.aboveThreshold = 'block'; await block.run();
    expect(block.answer).not.toHaveBeenCalled(); expect(block.api.merge).not.toHaveBeenCalled();
    for (const decision of ['request_changes', 'defer'] as const) {
      const x = setup('high', 'high', decision); await x.run(); expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    }
  });
  it('never checks a failed risk assessment', async () => {
    const x = setup('critical', 'critical'); x.assessor.assess.mockRejectedValue(new Error('down')); await x.run();
    expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('checks once per head and base across passes', async () => {
    const x = setup(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run(); await x.run(); await x.run(); expect(x.answer).toHaveBeenCalledTimes(1);
    // A base update alone does not check again: the objection stays (#595).
    x.f.base = 'e'.repeat(40); await x.run(); expect(x.answer).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('never checks held-back workflow files before a person approves them', async () => {
    const file = { path: '.github/workflows/test.yml', mode: '100644' as const, content: Buffer.from('on: push\n').toString('base64') };
    const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.objectionCheckFrom = 'critical';
    const data = { version: 1 as const, id: heldBackId([file]), head: x.f.head, files: [file] };
    x.f.body = `Closes #7\n${heldBackBodyMarker(data.id)}`;
    x.f.comments.push({ id: 800, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: heldBackComment(data, new Map()) });
    Object.assign(x.api, { needsHuman: vi.fn(async () => {}) });
    const check = vi.fn(async () => ({ objection: false, reasons: [] }));
    const assessor = { assess: vi.fn(async () => ({ class: 'low' as const, reason: 'Klein.', factors: [] })) };
    await new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, objection: { model: 'm', check } }).run(structuredClone(x.snapshot));
    expect(check).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  });
});

// Issue #593: an objection is one more review finding: rework, then review_rejected for the ops agent; a person only when a run is blocked.
describe('objection as a review finding (issue #593)', () => {
  const reason = { change: 'src/auth.ts Zeile 4', mechanism: 'Die Rollenprüfung entfällt serverseitig.', impact: 'Jeder Nutzer kann Daten anderer Mandanten lesen.', evidence: 'Der Diff entfernt den Aufruf von assertTenant.' };
  function objecting(earlier = false) {
    const x = earlier ? afterEarlierReview() : reworking();
    x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.autoMergeUpTo = 'medium'; x.cfg.merge.risk.objectionCheckFrom = 'high';
    const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Ändert die Autorisierung.', factors: [] })) };
    const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: false, reasons: [] }; });
    const observed: [number, string, string | null | undefined][] = [];
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, objection: { model: 'test-model', check: answer as never },
      observe: (n, step, detail) => observed.push([n, step, detail]) }).run(structuredClone(x.snapshot));
    const types = () => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type);
    const noApproval = () => { expect(types()).not.toContain('merge_approval_required'); expect(x.f.comments.some(c => /\/harness approve/.test(c.body))).toBe(false); };
    return { ...x, assessor, answer, run, types, observed, noApproval };
  }
  it('an objection requests a rework with the reasons as findings, and asks no person', async () => {
    const x = objecting(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    expect((await x.run()).merged).toBe(0);
    expect(x.api.merge).not.toHaveBeenCalled(); x.noApproval(); expect(x.handovers()).toEqual([]);
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40),
      review: expect.objectContaining({ decision: 'request_changes', findings: [expect.objectContaining({ severity: 'blocking', path: 'src/auth.ts Zeile 4',
        explanation: expect.stringContaining('Die Rollenprüfung entfällt serverseitig') })] }) })]);
    expect(x.observed.at(-1)).toEqual([52, 'review-rejected', 'Einwandprüfung: Einwand, Nacharbeit läuft']);
    expect(x.f.comments.at(-1)!.body).toContain('Einwandprüfung: Einwand, Nacharbeit läuft');
    await x.run(); expect(x.answer).toHaveBeenCalledTimes(1); x.noApproval();
  });
  it('an objection with no rework left is a rejected review: hand-over event, no approval', async () => {
    const x = objecting(); x.cfg.execution.rework = false; x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run();
    expect(x.api.merge).not.toHaveBeenCalled(); x.noApproval();
    expect(x.handovers()).toEqual([expect.objectContaining({ type: 'merge_handover', decision: 'request_changes', head: 'a'.repeat(40) })]);
    expect(x.observed.at(-1)![1]).toBe('handover');
  });
  it('an objection with the attempts used up is a rejected review without rework: the status says so and the task journals it for the ops agent', async () => {
    const x = objecting(); x.cfg.execution.maxRetries = 0; x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run();
    expect(x.api.merge).not.toHaveBeenCalled(); x.noApproval(); expect(x.handovers()).toEqual([]);
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40) })]);
    expect(x.journaled()[0]).not.toHaveProperty('cause');
    expect(x.observed.at(-1)![1]).toBe('review-rejected'); expect(x.observed.at(-1)![2]).not.toContain('Nacharbeit läuft');
    expect(x.f.comments.at(-1)!.body).not.toContain('Nacharbeit läuft');
  });
  it('an objection journaled under the old key with an approval request is reworked in the next pass, without a model call', async () => {
    const x = objecting(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run();
    const issued = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)).find(e => e?.data.type === 'merge_objection_check')!;
    x.f.comments = x.f.comments.filter(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type !== 'merge_objection_check');
    const key = issued.key.replace(/:objection$/, '');
    x.f.comments.push({ id: 700, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ ...issued, key }) });
    x.f.labels = [...x.f.labels, 'sf:needs-human']; x.answer.mockRejectedValue(new Error('not called')); x.tasks.length = 0;
    await x.run();
    expect(x.answer).toHaveBeenCalledTimes(1);
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40) })]);
    expect(x.f.labels).not.toContain('sf:needs-human'); x.noApproval();
  });
  it('an objection journaled before this change is reworked on the next pass, without another check', async () => {
    const x = objecting(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run(); x.answer.mockRejectedValue(new Error('not called'));
    await x.run(); expect(x.answer).toHaveBeenCalledTimes(1);
    expect(x.journaled().filter(d => d?.type === 'merge_changes_requested')).toHaveLength(2); x.noApproval();
  });
  it.each([
    ['a model error', () => Promise.reject(new Error('boom'))],
    ['a timeout', () => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))],
    ['an unparsable answer', () => Promise.reject(new SyntaxError('Unexpected token'))]
  ])('%s is no objection: no approval, no rework, checked again in the next pass', async (_name, failure) => {
    const x = objecting(); x.answer.mockImplementation(failure);
    await x.run(); await x.run();
    expect(x.answer).toHaveBeenCalledTimes(2); expect(x.api.merge).not.toHaveBeenCalled();
    x.noApproval(); expect(x.journaled()).toEqual([]); expect(x.handovers()).toEqual([]); expect(x.types()).not.toContain('merge_handover');
    x.answer.mockImplementation(async () => ({ objection: false, reasons: [] }));
    expect((await x.run()).merged).toBe(1); expect(x.answer).toHaveBeenCalledTimes(3);
  });
  it('no objection merges as before', async () => {
    const x = objecting(); expect((await x.run()).merged).toBe(1); x.noApproval(); expect(x.journaled()).toEqual([]);
  });
  it('a rework head gets the earlier findings and the diff since; a new non-fatal concern merges with a follow-up warning', async () => {
    const x = objecting(true);
    x.answer.mockResolvedValue({ objection: false, reasons: [], warnings: ['Folgeaufgabe: Alte Race Condition in other.ts', 'kein Präfix'] });
    expect((await x.run()).merged).toBe(1);
    const input = JSON.parse(JSON.stringify(x.answer.mock.calls[0]![0]));
    expect(input.review.rework).toMatchObject({ reviewedHead: 'f'.repeat(40), findings: [{ explanation: 'Alter Befund' }], changesSince: { files: [{ path: 'file.txt' }] } });
    expect(x.f.comments.some(c => c.body.includes('Folgeaufgaben') && c.body.includes('Alte Race Condition in other.ts'))).toBe(true);
    expect(x.f.comments.some(c => c.body.includes('kein Präfix'))).toBe(false);
  });
  it('a rework head with a new fatal objection is reworked again, journaled like a review finding', async () => {
    const x = objecting(true); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    expect((await x.run()).merged).toBe(0); x.noApproval();
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', review: expect.objectContaining({ findings: [expect.objectContaining({ path: 'src/auth.ts Zeile 4' })] }) })]);
    // No cause: the next head's review takes it among the earlier findings, like a review's own request.
    expect(x.journaled()[0]).not.toHaveProperty('cause');
  });
});

// Issue #595: an objection stays until a change of the pull request's own content fixes it and a check states that.
describe('objection stays until fixed (issue #595)', () => {
  const reason = { change: 'src/migrate.ts Zeile 9', mechanism: 'Nach falschem Schlüssel wird Müll gespeichert.', impact: 'Dauerhafter Datenverlust.', evidence: 'Der Diff schreibt das Ergebnis ohne Prüfung.' };
  const A = 'a'.repeat(40);
  function held() {
    const x = reworking(); x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.autoMergeUpTo = 'medium'; x.cfg.merge.risk.objectionCheckFrom = 'high';
    const riskClass = { value: 'high' as 'high' | 'low' };
    const assessor = { assess: vi.fn(async () => ({ class: riskClass.value, reason: 'Migration.', factors: [] })) };
    const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: true, reasons: [reason] }; });
    const changesSince = vi.fn(async (...range: string[]) => { void range; return { files: [{ path: 'file.txt', status: 'modified', patch: '-old\n+fixed' }], incomplete: [] as string[] }; });
    Object.assign(x.api, { pushedSince: vi.fn(async () => ['maintainer']), changesSince });
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, objection: { model: 'test-model', check: answer as never } }).run(structuredClone(x.snapshot));
    const checks = () => x.f.comments.flatMap(c => { const d = decodeEvent(c, x.cfg.manager.trustedActors)?.data; return d?.type === 'merge_objection_check' ? [d] : []; });
    // What the task journal holds after a pass is what the next pass reads (the rework context of #593 comes from it).
    let replayed = 0;
    const replay = () => { for (const t of x.tasks.slice(replayed)) x.snapshot.comments.get(7)!.push({ id: 100 + replayed++, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: t.body }); };
    const input = (n: number) => JSON.parse(JSON.stringify((answer.mock.calls[n]![0] as { review: ReviewInput }).review)) as ReviewInput;
    return { ...x, assessor, riskClass, answer, changesSince, run, checks, replay, input };
  }
  it('a base-only update gets no new check, also when its risk is rated low: the objection stays and is reworked', async () => {
    const x = held(); await x.run(); expect(x.answer).toHaveBeenCalledTimes(1);
    x.f.head = '3'.repeat(40); x.f.base = 'e'.repeat(40); x.riskClass.value = 'low'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(0); expect(x.answer).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true, head: '3'.repeat(40), reasons: [reason] });
    expect(x.journaled().filter(d => d?.type === 'merge_changes_requested')).toHaveLength(2);
  });
  it('a rework head the check confirms as fixed merges; the check got the objection and the diff since the objected head', async () => {
    const x = held(); await x.run(); x.replay();
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+fixed'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(1); expect(x.answer).toHaveBeenCalledTimes(2);
    expect(x.changesSince).toHaveBeenCalledWith(A, '3'.repeat(40));
    expect(x.input(1).rework).toMatchObject({ reviewedHead: A, findings: [expect.objectContaining({ severity: 'blocking', path: reason.change })],
      changesSince: { files: [{ path: 'file.txt' }] } });
    expect(x.checks().at(-1)).toMatchObject({ result: 'no_objection', fixed: true });
  });
  it('a rework head the check is silent about keeps the objection, also on the next base update and at a low risk', async () => {
    const x = held(); await x.run(); x.replay();
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+other'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: false });
    expect((await x.run()).merged).toBe(0); expect(x.answer).toHaveBeenCalledTimes(2);
    expect(x.input(1).rework).toMatchObject({ reviewedHead: A, findings: [expect.objectContaining({ path: reason.change })] });
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true, reasons: [reason] });
    x.f.head = '4'.repeat(40); x.riskClass.value = 'low'; await x.run(); expect(x.answer).toHaveBeenCalledTimes(2); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('a check that is silent without the rework context never clears the objection', async () => {
    const x = held(); await x.run(); x.answer.mockResolvedValue({ objection: false, reasons: [] });
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+other'; expect((await x.run()).merged).toBe(0);
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true });
  });
  it('the objection stays in view when a later review asked for other changes: rework A, review B (other reason), rework C', async () => {
    const x = held(); await x.run(); x.replay();
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+b'; x.review.decision = 'request_changes'; x.review.findings = [{ path: 'file.txt', severity: 'blocking', explanation: 'Anderer Grund' }];
    await x.run(); x.replay(); expect(x.answer).toHaveBeenCalledTimes(1);
    x.f.head = '4'.repeat(40); x.own.patch = '-old\n+c'; x.review.decision = 'merge'; x.review.findings = [];
    x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(1);
    expect(x.changesSince).toHaveBeenLastCalledWith(A, '4'.repeat(40));
    expect(x.input(1).rework).toMatchObject({ reviewedHead: A, findings: expect.arrayContaining([expect.objectContaining({ explanation: 'Anderer Grund' }), expect.objectContaining({ path: reason.change })]) });
  });
  it('is not cleared by a person-less pull request without a task journal: the check still gets the objection as the earlier finding', async () => {
    const x = held(); await x.run(); // the journal of the task is never replayed
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+fixed'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(1); expect(x.input(1).rework?.findings).toEqual([expect.objectContaining({ path: reason.change })]);
  });
  it('with several parts only the part that holds the objected file can confirm the fix', async () => {
    const x = held(); x.cfg.merge.review.maxContextBytes = 9000; x.cfg.merge.review.maxParts = 4;
    const body = (n: string) => `${n}\n`.repeat(2000);
    const changes = [{ path: 'src/migrate.ts', status: 'modified' as const, patch: '-a\n+b', content: body('m') }, { path: 'src/other.ts', status: 'modified' as const, patch: '-c\n+d', content: body('o') }];
    vi.mocked(x.api.context).mockImplementation(async facts => ({ facts, trustedScope: 'Community', trustedInstructions: 'Keep API compatible', changes: structuredClone(changes) }));
    await x.run(); x.replay(); const first = x.answer.mock.calls.length; expect(first).toBeGreaterThan(0);
    x.f.head = '3'.repeat(40); changes[0]!.patch = '-a\n+fixed';
    x.answer.mockImplementation(async input => ({ objection: false, reasons: [], earlierFixed: !(input as { review: ReviewInput }).review.changes.some(c => c.path === 'src/migrate.ts') }));
    expect((await x.run()).merged).toBe(0); expect(x.answer.mock.calls.length).toBe(first + 2);
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true });
    x.f.head = '4'.repeat(40); changes[0]!.patch = '-a\n+fixed2';
    x.answer.mockImplementation(async input => ({ objection: false, reasons: [], earlierFixed: (input as { review: ReviewInput }).review.changes.some(c => c.path === 'src/migrate.ts') }));
    expect((await x.run()).merged).toBe(1);
  });
});

describe('conflict resolved by regenerating generated files (#515) for Factory pull requests', () => {
  const rework = 'd'.repeat(32), later = () => new Date(clock.getTime() + 60000).toISOString();
  const resolved = (head: string) => ({ outcome: 'resolved' as const, head, files: ['schemas/event.schema.json'], commands: ['npm run schemas'] });
  const run = (x: ReturnType<typeof temporal>, regenerateConflict: ConflictRegenerator) =>
    new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, regenerateConflict }).run(structuredClone(x.snapshot));
  it('does not move the branch while a rework of the pull request runs', async () => {
    const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY'; x.f.head = 'f'.repeat(40);
    addIntent(x, rework, [reworkMarker('e'.repeat(32))], later(), 'Task title');
    const regenerate = vi.fn(async () => resolved('c'.repeat(40)));
    await run(x, regenerate);
    expect(regenerate).not.toHaveBeenCalled();
  });
  it.each([
    ['a conflict that is not only in generated files', { outcome: 'unresolved' as const, reason: 'handgeschriebene Dateien in Konflikt: src/a.ts' }],
    ['a regeneration that fails or times out', { outcome: 'unresolved' as const, reason: '`npm run schemas` endete mit Exit-Code 2' }],
  ])('starts the conflict rework as before after %s, once per head and base, and the attempt counter is untouched', async (_name, result) => {
    const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY'; x.f.checks = []; x.cfg.execution.rework = true;
    const task = x.snapshot.issues.find(i => i.number === 7)!, exec = 'e'.repeat(32);
    x.snapshot.comments.get(7)!.unshift({ id: 0, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: `intent:${exec}`,
      at: clock.toISOString(), correlationId: 'c', data: { type: 'intent', actionId: 'a'.repeat(64), attempt: 0, input: { contractVersion: '1.0', repository: 'owner/target',
        issueNumber: 7, taskVersion: taskVersion(task), description: task.body, acceptanceCriteria: ['Done'], contextReferences: [], executionId: exec,
        allowedActions: ['publish_result'], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'test' } } }) });
    x.snapshot.prs.push({ number: 52, state: 'open', merged: false, closingIssues: [7], referencedIssues: [], headRefName: `sf/issue-7/${exec}`, headSha: x.f.head });
    const tasks: string[] = [];
    vi.mocked(x.api.comment).mockImplementation(async (number, body) => {
      if (number === 7) tasks.push(body); else x.f.comments.push({ id: x.f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() });
    });
    const regenerate = vi.fn(async () => result);
    await run(x, regenerate);
    const data = tasks.map(t => decodeEvent({ id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: t }, x.cfg.manager.trustedActors)?.data);
    expect(data).toEqual([expect.objectContaining({ type: 'merge_changes_requested', cause: 'conflict', prNumber: 52, executionId: exec })]);
    expect(regenerate).toHaveBeenCalledTimes(1);
    // The next pass (with the rework event on the task) neither repeats the regeneration nor journals a second rework.
    x.snapshot.comments.get(7)!.push({ id: 9, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: tasks[0]! });
    await run(x, regenerate);
    expect(regenerate).toHaveBeenCalledTimes(1); expect(tasks).toHaveLength(1);
  });
  it('journals the new head like a branch update: validated again and taken as the Factory\'s own commit, although GitHub still reports the old head', async () => {
    const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY';
    const pushedSince = vi.fn(async () => ['stranger']); Object.assign(x.api, { pushedSince });
    const regenerate = vi.fn(async () => resolved('c'.repeat(40)));
    const first = await run(x, regenerate);
    expect(first.errors).toEqual([]); expect(regenerate).toHaveBeenCalledTimes(1);
    expect(x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).filter(Boolean)).toContainEqual(expect.objectContaining({ type: 'branch_update', head: 'a'.repeat(40), base: x.f.base }));
    expect(x.f.comments.some(c => c.body.includes('schemas/event.schema.json') && c.body.includes('Regenerieren'))).toBe(true);
    // The branch is updated at GitHub meanwhile (here: still the old head, the dispatch is the next pass's job; then the new one).
    vi.mocked(x.api.dispatch).mockClear();
    x.f.head = 'c'.repeat(40); x.f.mergeState = 'CLEAN';
    await run(x, regenerate);
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(x.api.dispatch).toHaveBeenCalledWith('test.yml', x.f.headBranch);
    expect(pushedSince).not.toHaveBeenCalled();
  });
});
