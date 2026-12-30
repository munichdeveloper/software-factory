import { describe, expect, it } from 'vitest';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { QueueBoard } from '../src/runtime/queue.js';
import { SubscriptionCap } from '../src/runtime/subscription.js';
import { taskVersion } from '../src/state/identity.js';
import { infrastructureFailureCode, infrastructureFailureSummary, reconstruct } from '../src/state/reconstruct.js';
import { subscriptionApprovalCode, subscriptionApprovalId, subscriptionApprovalLine, subscriptionApprovalOf, subscriptionApprovalSummary } from '../src/state/subscription-approval.js';
import { World } from './scenario-world.js';

const hold = async (w: World, runs = 12, max = 12) => {
  const id = w.running()[0]!.snapshot.admission.input.executionId;
  await w.finish(id, 'failed', subscriptionApprovalCode, subscriptionApprovalSummary(runs, max));
  return id;
};
const approvalOf = (w: World, heldId: string, number = 1) => subscriptionApprovalId(w.github.repository, number, taskVersion(w.issue(number)), heldId);
const started = (w: World) => w.running().map(r => r.snapshot.admission.input);
async function held() {
  const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
  const heldId = await hold(w); await w.tick();
  return { w, heldId, approvalId: approvalOf(w, heldId) };
}

describe('a coding run beyond the Claude subscription cap', () => {
  it('holds the task without spending an attempt and starts nothing on its own', async () => {
    const { w, heldId, approvalId } = await held();
    expect(started(w)).toEqual([]);
    await w.tick(); await w.tick();
    expect(started(w)).toEqual([]);
    const task = reconstruct(structuredClone(w.github.state), w.cfg, w.now)[0]!;
    expect(task.attemptsUsed).toBe(0);
    expect(task.subscriptionApproval).toEqual({ executionId: heldId, runs: 12, max: 12, approved: false });
    expect(approvalId).toMatch(/^[a-f0-9]{64}$/);
    const comment = w.statusComments(1).at(-1)!;
    expect(comment).toContain('Wartet auf Freigabe für einen Lauf über das Claude-Abo-Tageslimit');
    expect(comment).toContain(subscriptionApprovalLine(approvalId));
  });

  it('lists the task in the queue with what the monitor needs for its approve button', async () => {
    const { w, approvalId } = await held(), board = new QueueBoard(() => w.now);
    const manager = new Manager(w.github, w.cfg, new StaticPlanner(), { correlationId: 'temporal:42', now: () => w.now, workerRuntime: w.controller });
    const report = await manager.run();
    board.observed(w.repo, w.cfg, manager.settledSnapshot, report, manager.lastRejections);
    const entry = board.view([w.repo]).repositories[0]!.entries[0]!;
    expect(entry.stage).toBe('awaiting-subscription-approval');
    expect(entry.attempts.used).toBe(0);
    expect(entry.subscriptionApproval).toEqual({ repository: 'owner/target', issueNumber: 1, taskVersion: taskVersion(w.issue(1)), approvalId,
      line: `/harness approve ${approvalId}`, runs: 12, max: 12 });
  });

  it('releases exactly one execution when a person with write access approves, and records the approver', async () => {
    const { w, heldId, approvalId } = await held();
    w.github.approve(1, approvalId, 'maintainer');
    await w.tick();
    const [next, ...rest] = started(w);
    expect(rest).toEqual([]);
    expect(subscriptionApprovalOf(next!)).toBe(approvalId);
    expect(w.events(1)).toContainEqual({ type: 'subscription_approved', executionId: heldId, approvalId, approver: 'maintainer' });
    // The approval is used up: the released run ends held again and needs an approval of its own.
    const again = await hold(w); await w.tick(); await w.tick();
    expect(started(w)).toEqual([]);
    expect(approvalOf(w, again)).not.toBe(approvalId);
  });

  it('ignores a bot account\'s approval and one from a person without write access', async () => {
    const { w, approvalId } = await held();
    w.github.canApprove = async () => true;
    w.github.approve(1, approvalId, 'dependabot[bot]');
    await w.tick();
    expect(started(w)).toEqual([]);
    expect(w.events(1).some(e => e.type === 'subscription_approved')).toBe(false);
    w.github.canApprove = async login => login === 'maintainer';
    w.github.approve(1, approvalId, 'stranger');
    await w.tick();
    expect(started(w)).toEqual([]);
  });

  it('keeps an approval for the held task although its text was edited, and binds it to version and task', async () => {
    const { w, approvalId } = await held();
    w.github.approve(1, approvalId, 'maintainer');
    w.revise(1); w.grant(1);
    await w.tick();
    // The held run was started: the edited text is no new task version (software-factory#1166).
    expect(started(w)).toHaveLength(1);
    expect(subscriptionApprovalOf(started(w)[0]!)).toBe(approvalId);
    expect(subscriptionApprovalId('owner/target', 1, 'a'.repeat(64), 'a'.repeat(32))).not.toBe(subscriptionApprovalId('owner/target', 2, 'a'.repeat(64), 'a'.repeat(32)));
    expect(subscriptionApprovalId('owner/target', 1, 'a'.repeat(64), 'a'.repeat(32))).not.toBe(subscriptionApprovalId('owner/target', 1, 'b'.repeat(64), 'a'.repeat(32)));
    expect(subscriptionApprovalId('owner/target', 1, 'a'.repeat(64), 'a'.repeat(32))).not.toBe(subscriptionApprovalId('owner/other', 1, 'a'.repeat(64), 'a'.repeat(32)));
  });

  it('keeps retrying a run that only failed before the agent started', async () => {
    const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    await w.finish(w.running()[0]!.snapshot.admission.input.executionId, 'failed', infrastructureFailureCode, infrastructureFailureSummary);
    await w.tick(); await w.tick();
    expect(started(w)).toHaveLength(1);
    expect(started(w)[0]!.contextReferences.some(r => r.startsWith('urn:sf-subscription-approval:'))).toBe(false);
  });
});

describe('the Slack message of an approval request', () => {
  it('is sent once per request, in German, with the count, the issue link and the approve line', async () => {
    const claims = new Set<string>(), posts: { channel: string; text: string }[] = [];
    const store = { subscriptionRunsSince: async () => 12, claimUsageAlert: async (key: string, kind: string) => !claims.has(`${key}:${kind}`) && !!claims.add(`${key}:${kind}`) };
    const cap = new SubscriptionCap(store, 12, { post: async (channel, text) => { posts.push({ channel, text }); } }, 'C-credit', undefined, 'C-todo');
    const request = { repository: 'owner/target', issueNumber: 7, approvalId: 'a'.repeat(64), runs: 12, max: 12 };
    await cap.approvalRequested(request); await cap.approvalRequested(request);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.channel).toBe('C-todo');
    expect(posts[0]!.text).toContain('12 von 12 Läufen in 24 Stunden');
    expect(posts[0]!.text).toContain('https://github.com/owner/target/issues/7');
    expect(posts[0]!.text).toContain(`/harness approve ${'a'.repeat(64)}`);
    await cap.approvalRequested({ ...request, approvalId: 'b'.repeat(64) });
    expect(posts).toHaveLength(2);
    const silent = new SubscriptionCap(store, 12, { post: async () => { throw new Error('no channel'); } }, 'C-credit');
    await silent.approvalRequested({ ...request, approvalId: 'c'.repeat(64) });
  });
});
