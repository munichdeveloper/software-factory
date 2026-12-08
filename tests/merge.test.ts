import { expect, it, vi } from 'vitest';
import { clock, MemoryGitHub, issue } from './helpers.js';
import { MergeManager, mergeGate } from '../src/merge/manager.js';
import { decodeEvent, encodeEvent } from '../src/state/events.js';
import { deliverNotifications } from '../src/notifications/slack.js';
import { fixture } from './merge-helpers.js';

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
