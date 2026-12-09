import { expect, it, vi } from 'vitest';
import { clock } from './helpers.js';
import { decodeEvent, encodeEvent } from '../src/state/events.js';
import { taskVersion } from '../src/state/identity.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { reworkMarker } from '../src/runtime/coding-context.js';
import { temporal, blockedRuntime, addIntent, addResult } from './merge-helpers.js';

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
