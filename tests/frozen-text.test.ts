import { describe, expect, it } from 'vitest';
import { World, bot } from './scenario-world.js';
import { config, issue } from './helpers.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { frozenIssue } from '../src/state/frozen-text.js';
import { decodeEvent, encodeEvent, type HarnessEvent } from '../src/state/events.js';
import { hash, taskVersion } from '../src/state/identity.js';
import { opsRunDescription, opsRunMarker } from '../src/runtime/coding-context.js';
import { textRevisedLine } from '../src/manager/status.js';
import { subscriptionApprovalCode, subscriptionApprovalSummary } from '../src/state/subscription-approval.js';
import { githubOpsRepository } from '../src/runtime/ops-agent-github.js';

/** software-factory#1166: a task keeps the text it was started with. */
const running = (w: World) => w.running()[0]!.snapshot.admission.input;
const task = async (w: World) => reconstruct({ ...await w.github.snapshot(), runtimeExecutions: await w.controller.observations([...w.store.rows.keys()]) }, w.cfg, w.now)[0]!;
/** A person rewrites title and description, drops the criteria and declares a new dependency. */
const rewrite = (w: World) => Object.assign(w.issue(1), { title: 'Something else', body: 'Another order.\nDepends on: #99\n' });
const ticks = async (w: World, n = 3) => { for (let i = 0; i < n; i++) await w.tick(); };
const append = (w: World, data: HarnessEvent['data']) => {
  const rows = w.github.state.comments.get(1) ?? [];
  rows.push({ id: 900 + rows.length, author: bot, createdAt: w.now.toISOString(), body: encodeEvent({ version: 1, key: `test:${rows.length}`, at: w.now.toISOString(), correlationId: 'ops-agent', data }) });
  w.github.state.comments.set(1, rows);
};
const grants = (w: World) => w.github.readyFor(1).filter(e => e.event === 'labeled').map(e => e.actor);

describe('the text of a task that has run', () => {
  it('keeps version, criteria, dependencies, grant and the running worker; the status comment says so until the text matches again', async () => {
    const w = new World({ rework: true, readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const first = running(w), { title, body } = w.issue(1), before = await task(w);
    rewrite(w); await ticks(w);
    const after = await task(w);
    expect(running(w).executionId).toBe(first.executionId);
    expect(after).toMatchObject({ version: before.version, criteria: before.criteria, dependsOn: [], blocked: false });
    expect(after.issue).toMatchObject({ title, body, textRevised: true });
    expect(w.statusComments(1)).toHaveLength(1);
    expect(w.statusComments(1)[0]).toContain(textRevisedLine);
    Object.assign(w.issue(1), { title, body }); await ticks(w);
    expect(w.statusComments(1)[0]).not.toContain(textRevisedLine);
    rewrite(w);
    // The grant still covers the publication of the run.
    expect(await w.finishCoding(first.executionId, 'passed')).toBe(true);
    await ticks(w);
    expect(w.status(1)).toEqual(['awaiting-pr']);
    expect(w.github.state.prs.filter(p => p.state === 'open')).toHaveLength(1);
    expect(grants(w)).toEqual(['maintainer']);
  });

  it('#1151: edited after a successful run, a review asking for changes starts the rework with the started text', async () => {
    const w = new World({ merging: true, rework: true, readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const first = running(w), { title, body } = w.issue(1);
    await w.finishCoding(first.executionId, 'passed'); await ticks(w, 2);
    rewrite(w); await ticks(w, 2);
    w.refusedHeads.add(w.pulls.get(w.github.state.prs[0]!.number)!.head);
    for (let i = 0; i < 3; i++) await w.mergePass();
    expect(w.reviewedTasks.at(-1)).toMatchObject({ title, body });
    await ticks(w, 2);
    expect(running(w)).toMatchObject({ taskVersion: first.taskVersion, description: body });
    expect(running(w).contextReferences).toContain(`urn:sf-rework:${first.executionId}`);
    expect(w.events(1).filter(e => e.type === 'ops_order_refused')).toEqual([]);
    expect(grants(w)).toEqual(['maintainer']);
  });

  it('starts an ops run without a new grant, with the started text', async () => {
    const w = new World({ rework: true, readyLabel: true, maxRetries: 0 }); w.open(1); w.grant(1); await w.tick();
    const first = running(w), { body } = w.issue(1);
    await w.finish(first.executionId, 'failed', 'WORKER_FAILED'); await ticks(w);
    rewrite(w); await w.tick();
    append(w, { type: 'ops_run_requested', reviewKey: 'f'.repeat(64), opsContext: 'The run failed.' });
    await ticks(w, 2);
    expect(running(w)).toMatchObject({ taskVersion: first.taskVersion, description: opsRunDescription(body, 'The run failed.') });
    expect(grants(w)).toEqual(['maintainer']);
    // The ops run's description is not taken for the task text.
    expect((await task(w)).issue.body).toBe(body);
  });

  it('closing the issue still stops the running worker', async () => {
    const w = new World(); w.open(1); await w.tick();
    expect(w.running()).toHaveLength(1);
    w.close(1); await ticks(w, 2);
    expect(w.running()).toEqual([]);
  });
});

describe('before the first run the text stays editable', () => {
  const started = async (w: World) => { await ticks(w); expect(running(w)).toMatchObject({ description: w.issue(1).body, taskVersion: taskVersion(w.issue(1)) }); };

  it('solves missing criteria, a text over the request limits and an open dependency by editing', async () => {
    for (const broken of ['No criteria.', `${'x'.repeat(30000)}\n## Acceptance criteria\n- Observable\n`, '## Acceptance criteria\n- Observable\nDepends on: #99\n']) {
      const w = new World(); w.open(1); const fine = w.issue(1).body;
      w.issue(1).body = broken; await ticks(w, 2);
      expect(w.running()).toEqual([]);
      w.issue(1).body = `${fine}\nSolved.\n`; await started(w);
    }
  });

  it('takes an edit after a request the harness rejected', async () => {
    const w = new World(); w.open(1); await w.tick();
    await w.finish(running(w).executionId, 'failed', 'HARNESS_REQUEST_REJECTED', 'Coding request rejected'); await ticks(w);
    expect(w.running()).toEqual([]);
    w.revise(1); await started(w);
  });

  it('takes an edit while the only start is held for the subscription approval', async () => {
    const w = new World(); w.open(1); await w.tick();
    await w.finish(running(w).executionId, 'failed', subscriptionApprovalCode, subscriptionApprovalSummary(12, 12)); await ticks(w);
    w.revise(1);
    const seen = (await task(w)).issue;
    expect(seen.taskVersion).toBeUndefined();
    expect(seen.textRevised).toBeUndefined();
    await started(w);
  });

  it('takes an edit after a dispatch the runtime refused', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'none'; w.open(1); await w.tick();
    w.refuseDispatch(running(w).executionId, 'EXECUTOR_WRAPPER_RELEASE_MISMATCH'); await w.tick();
    expect(w.events(1).filter(e => e.type === 'dispatch_refused')).toHaveLength(1);
    w.revise(1); await started(w);
    expect((await task(w)).issue.textRevised).toBeUndefined();
  });
});

describe('frozen text from older journals', () => {
  const trusted = [bot];
  const text = (body: string) => ({ ...issue(1), body });
  const intent = (id: string, of: ReturnType<typeof text>, description = of.body, references: string[] = [], author = bot) => decodeEvent({ id: 1, author, createdAt: '2026-11-10T08:00:00.000Z',
    body: encodeEvent({ version: 1, key: `intent:${id}`, at: '2026-11-10T08:00:00.000Z', correlationId: 'test', data: { type: 'intent', attempt: 0, actionId: hash(id),
      input: { contractVersion: '1.0', repository: 'acme/app', issueNumber: 1, title: of.title, taskVersion: taskVersion(of), acceptanceCriteria: ['Observable'], description,
        contextReferences: references, executionId: id.repeat(32), allowedActions: ['publish_result'], limits: { timeoutMinutes: 30, maxOutputBytes: 16000 }, operation: config().workers.test.operation, worker: 'codex' } } }) }, trusted);

  it('keeps one version for a task whose only run is an ops run', () => {
    const ordered = text('Order.\n\n---\n\nWith a rule of its own.');
    const run = intent('a', ordered, opsRunDescription(ordered.body, 'Hang context\n\n---\n\nmore'), [opsRunMarker])!;
    const seen = frozenIssue(text('Edited.'), [run]);
    expect(seen).toMatchObject({ body: ordered.body, textRevised: true });
    expect(taskVersion(seen)).toBe(taskVersion(ordered));
    expect(frozenIssue(seen, [run])).toBe(seen);
  });

  it('continues a task with attempts at two texts with the text of the latest one', () => {
    const first = text('First.'), second = text('Second.');
    const seen = frozenIssue(text('Third.'), [intent('a', first)!, intent('b', second)!]);
    expect(seen.body).toBe('Second.');
    expect(taskVersion(seen)).toBe(taskVersion(second));
  });

  it('counts only trusted journal events', () => {
    expect(intent('a', text('Forged.'), 'Forged.', [], 'outsider')).toBeUndefined();
  });
});

describe('the ops agent', () => {
  it('reads the text the task was started with', async () => {
    const w = new World(); w.open(1); await w.tick();
    const { body } = w.issue(1); rewrite(w);
    const comments = (w.github.state.comments.get(1) ?? []).map(c => ({ id: c.id, body: c.body, user: { login: c.author }, created_at: c.createdAt }));
    const api = { paginate: async () => comments, issues: { get: async () => ({ data: { title: w.issue(1).title, body: w.issue(1).body } }) } } as never;
    const port = githubOpsRepository({ repositoryId: 1, repository: 'o/r', api, store: {} as never, queue: { view: () => ({ repositories: [] }) } as never, mergePort: () => ({}) as never,
      config: async () => w.cfg });
    expect(await port.context!({ task: 1, pullRequest: null })).toMatchObject({ taskText: body, taskVersion: running(w).taskVersion });
  });
});
