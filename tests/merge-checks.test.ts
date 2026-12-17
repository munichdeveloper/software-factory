import { expect, it, vi } from 'vitest';
import { clock } from './helpers.js';
import type { MergeReview } from '../src/merge/contract.js';
import { decodeEvent } from '../src/state/events.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { temporal, blockedRuntime, addIntent, reworking } from './merge-helpers.js';

it('starts no restart of a red required check in the merge pass (#837): the ops agent decides', async () => {
  const x = temporal(); x.f.draft = false; x.f.checks[0]!.state = 'failure';
  x.rerunFailed.mockResolvedValue(1);
  await x.owned(); await x.owned();
  expect(x.rerunFailed).not.toHaveBeenCalled();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('test-backend'); expect(x.f.comments.at(-1)!.body).toContain('Ops-Agent');
});
it('waits for a pending check without a review or handover, then reviews the head once when it is green', async () => {
  const x = reworking(); x.f.checks.push({ name: 'lint', state: 'in_progress' });
  await x.owned(); await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([]); expect(x.needsHuman).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_review')).toBe(false);
  x.f.checks.find(c => c.name === 'lint')!.state = 'success';
  expect((await x.owned()).merged).toBe(1); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
});
it('never hands a pull request over only because a check keeps running', async () => {
  const x = reworking(); x.f.checks.push({ name: 'lint', state: 'queued' });
  await x.owned();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.key.startsWith('merge-checks-wait:'))).toBe(false);
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([]); expect(x.needsHuman).not.toHaveBeenCalled();
});
it('hands a Factory pull request over when a required check is missing after the grace and no check runs', async () => {
  const x = reworking(); x.cfg.merge.requiredChecks = [...x.cfg.merge.requiredChecks, 'e2e'];
  await x.owned();
  expect(x.handovers()).toEqual([]); expect(x.needsHuman).not.toHaveBeenCalled();
  const wait = x.f.comments.find(c => decodeEvent(c, x.cfg.manager.trustedActors)?.key.startsWith('merge-checks-missing:'))!;
  const event = decodeEvent(wait, x.cfg.manager.trustedActors)!;
  x.f.comments = x.f.comments.map(c => c === wait ? { ...wait, body: wait.body.replace(event.at, new Date(Date.now() - 10 * 60000).toISOString()) } : c);
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.handovers()).toEqual([expect.objectContaining({ decision: 'defer' })]);
  expect(x.needsHuman).toHaveBeenCalledWith(52, true); expect(x.f.comments.at(-1)!.body).toContain('e2e');
});
it('does not hand over a missing required check while another check still runs', async () => {
  const x = reworking(); x.cfg.merge.requiredChecks = [...x.cfg.merge.requiredChecks, 'e2e']; x.f.checks.push({ name: 'lint', state: 'in_progress' });
  await x.owned();
  expect(x.handovers()).toEqual([]); expect(x.needsHuman).not.toHaveBeenCalled();
});
it('starts no rework for a red required check: the pull request stays for the ops agent (#817)', async () => {
  const x = reworking(); x.f.checks.find(c => c.name === 'test-backend')!.state = 'failure';
  await x.owned(); await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.tasks).toEqual([]); expect(x.journaled()).toEqual([]); expect(x.handovers()).toEqual([]);
  expect(x.needsHuman).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('test-backend'); expect(x.f.comments.at(-1)!.body).toContain('Ops-Agent');
  // Not limited by execution.maxRetries any more: the key stays readable, it changes nothing here.
  x.cfg.execution.maxRetries = 0; await x.owned(); expect(x.journaled()).toEqual([]);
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
it('hands a red check to the ops agent without sf:needs-human, naming it, when no rework is possible', async () => {
  const x = reworking(); x.cfg.execution.rework = false; x.f.checks.push({ name: 'lint', state: 'failure' });
  await x.owned();
  expect(x.tasks).toEqual([]); expect(x.handovers()).toEqual([expect.objectContaining({ decision: 'request_changes' })]);
  expect(x.needsHuman).not.toHaveBeenCalledWith(52, true); expect(x.f.comments.at(-1)!.body).toContain('lint');
  expect(x.f.comments.at(-1)!.body).not.toContain('Bitte selbst beheben');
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
it('reworks a red independent validation of an ops run on its draft pull request without harness:blocked, and blocks only when the attempts are used up (controla #210 / PR #243)', () => {
  const ops = (maxRetries?: number) => {
    const x = temporal('blocked'); x.snapshot.runtimeExecutions = blockedRuntime('e'.repeat(32));
    addIntent(x, 'e'.repeat(32), ['urn:sf-ops-run'], clock.toISOString(), 'Task title');
    if (maxRetries !== undefined) x.cfg.execution.maxRetries = maxRetries;
    x.cfg.execution.rework = true;
    return reconstruct(x.snapshot, x.cfg).find(t => t.issue.number === 7)!;
  };
  expect(ops()).toMatchObject({ reworkable: true, desiredStatus: 'failed' });
  expect(ops(0)).toMatchObject({ reworkable: false, desiredStatus: 'blocked' });
});
