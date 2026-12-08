import { vi } from 'vitest';
import { config, clock, MemoryGitHub, issue } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import type { MergeFacts, MergePort, MergeReview, ReviewInput } from '../src/merge/contract.js';
import { decodeEvent, encodeEvent } from '../src/state/events.js';
import { taskVersion } from '../src/state/identity.js';

export function fixture(decision: MergeReview['decision'] = 'merge') {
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
/** A validated Factory pull request (task #7) whose comparison with its base is empty (software-factory#384). */
export function onBase(tasks?: ConstructorParameters<typeof MergeManager>[4]) {
  const x = temporal(); x.f.draft = false;
  const closePullRequest = vi.fn(async () => { x.f.state = 'closed'; }), closeIssue = vi.fn(async () => { x.snapshot.issues[0]!.state = 'closed'; });
  const needsHuman = vi.fn(async () => {});
  Object.assign(x.api, { closePullRequest, closeIssue, needsHuman });
  vi.mocked(x.api.context).mockRejectedValue(new Error('Change set is empty'));
  const pass = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', tasks, { ownedOnly: true }).run(structuredClone(x.snapshot));
  return { ...x, closePullRequest, closeIssue, needsHuman, pass };
}
/** A pull request the Temporal broker published for task #7, as its journal and publication record show it. */
export function temporal(status: 'success' | 'blocked' = 'success') {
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
export function blockedRuntime(exec: string, validation: { status: 'failed' | 'passed'; failed?: string[] } = { status: 'failed' }) {
  return [{ issueNumber: 7, executionId: exec, workflowId: `sf-1-${exec}`, runId: '00000000-0000-4000-8000-000000000000', status: 'completed' as const,
    phase: 'completed' as const, binding: 'a'.repeat(64), createdAt: clock.toISOString(), result: { contractVersion: '1.0' as const, executionId: exec, issueNumber: 7, status: 'blocked' as const,
      summary: 'Done', error: null, artifacts: ['https://github.com/owner/target/pull/52'], proposedActions: [] },
    validation: validation.status === 'failed' ? { status: 'failed' as const, reason: 'CHECK_FAILED', failed: (validation.failed ?? ['test']).map(name => ({ name, exitCode: 1 })), runId: 1 } : { status: 'passed' as const, reason: 'PASSED', failed: [], runId: 1 } }];
}
export function addIntent(x: ReturnType<typeof temporal>, exec: string, contextReferences: string[], at = clock.toISOString(), title?: string) {
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  x.snapshot.comments.get(7)!.unshift({ id: 100 + x.snapshot.comments.get(7)!.length, author: 'github-actions[bot]', createdAt: at, body: encodeEvent({ version: 1, key: `intent:${exec}`,
    at, correlationId: 'c', data: { type: 'intent', actionId: 'a'.repeat(64), attempt: 0, input: { contractVersion: '1.0', repository: 'owner/target',
      issueNumber: 7, ...(title ? { title } : {}), taskVersion: taskVersion(task), description: task.body, acceptanceCriteria: ['Done'], contextReferences, executionId: exec,
      allowedActions: ['publish_result'], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'test' } } }) });
}
/** The journaled result of an attempt on task #7 (the Manager writes it after the run). */
export function addResult(x: ReturnType<typeof temporal>, exec: string, status: 'success' | 'blocked' | 'failed', artifacts: string[]) {
  x.snapshot.comments.get(7)!.push({ id: 200 + x.snapshot.comments.get(7)!.length, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ version: 1, key: `result:${exec}`,
    at: clock.toISOString(), correlationId: 'c', data: { type: 'result', result: { contractVersion: '1.0', executionId: exec, issueNumber: 7, status, summary: 'Done', error: null, artifacts, proposedActions: [] } } }) });
}
// Issue #251: pending checks wait, red checks and open review threads go back to rework; action_required and thin evidence stay a defer.
export function reworking() {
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
export type Pre = { kind: 'pr' | 'issue'; state: 'open' | 'closed'; merged: boolean; body: string };
export const withPredecessors = (preds: Record<number, Pre>, body = 'Depends on: #12') => {
  const x = fixture(); x.f.body = body;
  x.api.predecessor = vi.fn(async n => preds[n] ?? null);
  x.api.needsHuman = vi.fn(async () => {});
  return x;
};
export const pre = (over: Partial<Pre> = {}): Pre => ({ kind: 'pr', state: 'open', merged: false, body: '', ...over });
// Stacks (state/stack.ts, Johannes 2026-11-29): parts of a split task merge into their stack branch only, without a
// person's approval; the stack's one pull request to main carries the risk gate.
export function stacked() {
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
// Issue #352: a rework review sees the earlier findings and the diff since the earlier reviewed head.
export function afterEarlierReview(events: { id: number; head: string; cause?: 'checks' | 'threads' | 'conflict'; finding?: string }[] = [{ id: 9, head: 'f'.repeat(40) }]) {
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
