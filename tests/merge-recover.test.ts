import { expect, it } from 'vitest';
import { recoveredMergeStep } from '../src/merge/recover.js';
import { RuntimeMerge } from '../src/runtime/merge.js';
import { githubOpsRepository } from '../src/runtime/ops-agent-github.js';
import { detectStuck, StateTracker } from '../src/runtime/ops-agent.js';
import { encodeEvent, type HarnessEvent } from '../src/state/events.js';
import { hash } from '../src/state/identity.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40), trusted = ['factory[bot]'];
let nextId = 1;
const comment = (key: string, data: HarnessEvent['data']) => ({ id: nextId++, author: 'factory[bot]', createdAt: '2026-12-18T05:21:00Z',
  body: encodeEvent({ version: 1, key, at: '2026-12-18T05:21:00Z', correlationId: 'x', data }) });
const checksKey = hash({ protocol: 'sf-merge-checks-rework-v1', head });
const checksHandover = () => comment(`merge-handover:${checksKey}`, { type: 'merge_handover', prNumber: 307, head, base, reviewKey: checksKey, decision: 'request_changes' });
const status = () => comment('merge-status:1', { type: 'merge_status', head, base, reason: 'Pflichtprüfung test-frontend ist rot. Der Ops-Agent übernimmt den PR.' });

it('rebuilds the ops step of a hand-over from the journal, only for the current head', () => {
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [status(), checksHandover()] }, trusted)).toMatchObject({ step: 'ops', detail: expect.stringContaining('test-frontend') });
  expect(recoveredMergeStep({ head: 'c'.repeat(40), mergeState: 'CLEAN', comments: [status(), checksHandover()] }, trusted)).toBeNull();
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [status()] }, trusted)).toBeNull();
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [checksHandover()] }, ['someone-else'])).toBeNull();
});
it('rebuilds the other hand-over steps, and a conflict hand-over only while the conflict lasts', () => {
  const wait = comment('merge-handover:merge-checks-wait:1', { type: 'merge_handover', prNumber: 307, head, base, reviewKey: 'k'.repeat(64), decision: 'defer' });
  const conflictOps = comment(`merge-handover:${'k'.repeat(64)}`, { type: 'merge_handover', prNumber: 307, head, base, reviewKey: 'k'.repeat(64), decision: 'conflict' });
  expect(recoveredMergeStep({ head, mergeState: 'DIRTY', comments: [conflictOps] }, trusted)?.step).toBe('ops');
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [conflictOps] }, trusted)).toBeNull();
  // A wait of the merge pass (missing check, dependency) journals under another key than its review key: a hand-over to a person.
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [wait] }, trusted)?.step).toBe('handover');
  const risk = comment('merge-risk-handover:1', { type: 'merge_risk_handover', prNumber: 307, head, base, riskKey: 'r'.repeat(64), riskClass: 'high', autoMergeUpTo: 'low' } as never);
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [risk] }, trusted)?.step).toBe('handover');
  // A person overruled the deferral: no hang.
  const overruled = comment('o', { type: 'merge_defer_overridden', prNumber: 307, head, base, approvalId: 'f'.repeat(64), approver: 'person' });
  const defer = comment(`merge-handover:${'d'.repeat(64)}`, { type: 'merge_handover', prNumber: 307, head, base, reviewKey: 'd'.repeat(64), decision: 'defer' });
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [defer] }, trusted)?.step).toBe('ops');
  expect(recoveredMergeStep({ head, mergeState: 'CLEAN', comments: [defer, overruled] }, trusted)).toBeNull();
});
it('orders the ops run at once after a broker restart between the merge pass and the ops pass', async () => {
  // The merge pass journaled the hand-over and noted step "ops" in the old broker; the new broker's merge pass has not run yet.
  const restarted = new RuntimeMerge(1, async () => ({ reviewed: 0, updated: 0, merged: 0, errors: [] }));
  expect(restarted.progress().size).toBe(0);
  const facts = async (number: number) => ({ number, title: 'PR', headBranch: 'sf/issue-303/abc', head, base, baseBranch: 'main', draft: false, sameRepository: true, labels: [], mergeState: 'CLEAN',
    nativeRequiredChecks: [], checks: [{ name: 'test-frontend', state: 'failure' }], comments: [status(), checksHandover()] });
  const port = githubOpsRepository({ repositoryId: 1, repository: 'o/r', api: { paginate: async () => [{ number: 307, head: { ref: 'sf/issue-303/abc', repo: { full_name: 'o/r' } }, labels: [] }], pulls: { list: () => undefined } } as never,
    store: { findings: async () => [] } as never, queue: { view: () => ({ repositories: [] }) } as never, mergePort: () => ({ facts }) as never, merge: restarted,
    config: async () => ({ execution: { engine: 'temporal' }, manager: { trustedActors: trusted }, merge: { adoptLabel: 'sf:automerge', requiredChecks: ['test-frontend'] }, workers: { coding: null } }) as never });
  const obs = await port.observe();
  expect(obs.pulls[0]).toMatchObject({ number: 307, mergeStep: 'ops' });
  // A fresh tracker (restarted too): the item exists at once, without the 30 minutes of the stall detection.
  const found = detectStuck(obs, new StateTracker(), new Date('2026-12-18T05:22:00Z'));
  expect(found).toMatchObject([{ key: 'o/r#pr307', kinds: ['review-rejected'] }]);
});
