import { expect, it, vi } from 'vitest';
import { issue } from './helpers.js';
import { decodeEvent } from '../src/state/events.js';
import { taskVersion } from '../src/state/identity.js';
import { fixture, onBase } from './merge-helpers.js';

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
