import { describe, expect, it, vi } from 'vitest';
import { queueEntries } from '../src/runtime/queue.js';
import { World, bot, type Tick, type WorldOptions } from './scenario-world.js';
import type { NotificationSink } from '../src/notifications/slack.js';
import { maxConflictReworks, reconstruct } from '../src/state/reconstruct.js';
import { encodeEvent, type HarnessEvent } from '../src/state/events.js';

/**
 * Rules that must hold once the surroundings are healthy again and the Manager had time to reconcile.
 * They describe the lifecycle as a whole; every sequence of events below is checked against them.
 */
async function settle(world: World): Promise<string[]> {
  world.temporalDown = false; world.timelineDown = false; world.github.failWrites = 0;
  // Reconcile until nothing changes any more. Chains such as cancel, fail, retry, start take one run per link;
  // the total exceeds the dispatch grace period, so everything that can resolve itself has resolved.
  let fixpoint: Tick = {}, quiet = 0, statusWrites = 0;
  for (let i = 0; i < 40 && quiet < 2; i++) {
    statusWrites = world.github.statusWrites;
    world.advance(1); fixpoint = await world.tick();
    if (fixpoint.thrown) return [`reconciliation rejects in a healthy environment: ${fixpoint.thrown}`];
    quiet = i >= 11 && !fixpoint.report!.decisions.some(d => d.executed) ? quiet + 1 : 0;
  }
  const violations: string[] = [];
  if (quiet < 2) violations.push('reconciliation does not come to rest within 40 runs');
  if (world.github.statusWrites !== statusWrites) violations.push('a status comment was rewritten although nothing changed');
  const report = fixpoint.report!;
  const running = world.running();
  const max = world.cfg.execution.maxParallelWorkers;

  for (const issue of world.github.state.issues) {
    const events = world.events(issue.number);
    const intents = events.filter(e => e.type === 'intent');
    const ids = intents.map(e => e.type === 'intent' ? e.input.executionId : '');
    // An intent is never duplicated and always ends: it is running in Temporal or has a journaled result.
    if (new Set(ids).size !== ids.length) violations.push(`#${issue.number}: duplicate intent`);
    for (const id of ids) {
      const done = events.some(e => e.type === 'result' && e.result.executionId === id);
      const live = running.some(r => r.snapshot.admission.input.executionId === id);
      if (!done && !live) violations.push(`#${issue.number}: intent ${id} has neither a running workflow nor a result`);
      if (done && live) violations.push(`#${issue.number}: intent ${id} has a result while its workflow is still running`);
    }
    // A closed task holds no worker and is never started again.
    if (issue.state === 'closed' && running.some(r => r.snapshot.admission.input.issueNumber === issue.number)) violations.push(`#${issue.number}: closed task still runs`);
    // One readable status comment at most, and it names the lifecycle status the task has.
    const comments = world.statusComments(issue.number);
    if (comments.length > 1) violations.push(`#${issue.number}: ${comments.length} status comments`);
    if (comments.length && !comments[0]!.includes(`\`${world.status(issue.number)[0]}\``)) violations.push(`#${issue.number}: status comment does not match ${world.status(issue.number)[0]}`);
    // Exactly one lifecycle status.
    if (world.status(issue.number).length !== 1) violations.push(`#${issue.number}: ${world.status(issue.number).length} lifecycle labels`);
    // In ready-label mode only a person grants execution, and only a person ever applies the label.
    if (world.options.readyLabel && world.cfg.autonomy.startGrant === 'ready-label' && world.github.readyFor(issue.number).some(e => e.event === 'labeled' && e.actor === bot)) violations.push(`#${issue.number}: the Manager applied harness:ready itself`);
    if (world.options.readyLabel) for (const row of world.store.rows.values()) {
      if (row.snapshot.admission.input.issueNumber === issue.number && row.snapshot.readyApproval?.actor === bot) violations.push(`#${issue.number}: run admitted on the Manager's own label`);
    }
  }
  // The Factory merges only a reviewed head of a pull request it published for a successfully validated run.
  for (const merge of world.factoryMerges) {
    // A rework publishes on the branch of the attempt it continues: the newest result naming the pull request is its run.
    const pr = world.github.state.prs.find(p => p.number === merge.pr)!, number = pr.closingIssues[0]!, url = `https://github.com/${world.github.repository}/pull/${pr.number}`;
    const result = world.events(number).filter(e => e.type === 'result' && e.result.artifacts.includes(url)).at(-1);
    if (result?.type !== 'result' || result.result.status !== 'success') violations.push(`PR ${merge.pr}: merged although its run was not a validated success`);
    if (!merge.reviewed) violations.push(`PR ${merge.pr}: merged head ${merge.head} that no review covered`);
  }
  // Nothing is ever left as an unknown outcome once the runtime answers.
  for (const blocker of report.blockers) if (blocker.includes('uncertain')) violations.push(`unresolved uncertainty: ${blocker}`);
  if (report.errors.length) violations.push(`errors in a healthy environment: ${report.errors.join(' | ')}`);
  // The fixpoint: a further reconciliation changes nothing.
  for (const d of report.decisions) if (d.executed) violations.push(`not a fixpoint: ${d.action.kind} #${d.action.issueNumber} ${d.action.status ?? ''} executed again`);
  // A free worker slot is used: nothing waits behind a slot that no running workflow occupies.
  for (const d of report.decisions) {
    if (d.decision.reason === 'Maximum parallel workers reached' && running.length < max) violations.push(`#${d.action.issueNumber}: denied a free worker slot (${running.length}/${max} running)`);
    if (!['start_worker', 'retry_worker'].includes(d.action.kind) || d.decision.outcome !== 'allow') continue;
    const number = d.action.issueNumber, issue = world.issue(number);
    const rejected = report.blockers.find(b => b.startsWith(`#${number}: runtime admission rejected`));
    if (!rejected) { violations.push(`#${number}: allowed ${d.action.kind} neither started nor explained`); continue; }
    // A person's grant that is still in place must be honoured.
    const grant = world.github.readyFor(number).at(-1);
    if (world.options.readyLabel && issue.labels.includes('harness:ready') && grant?.event === 'labeled' && grant.actor === 'maintainer') violations.push(`#${number}: a standing human grant was rejected: ${rejected}`);
  }
  return violations;
}
const healthy = async (world: World) => expect(await settle(world), world.log.join('\n')).toEqual([]);
const execution = (world: World, number: number) => world.running().find(r => r.snapshot.admission.input.issueNumber === number)!.snapshot.admission.input.executionId;

describe('lifecycle scenarios', () => {
  it('runs a managed task without a gate from intake to its result', async () => {
    const w = new World(); w.open(1);
    await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    await w.finish(execution(w, 1));
    await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    await healthy(w);
  });
  it('waits for a person in ready-label mode and starts on the grant', async () => {
    const w = new World({ readyLabel: true }); w.open(1);
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    await healthy(w);
    w.grant(1); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    await healthy(w);
  });
  it('starts without a grant where the repository configures autonomy.startGrant none', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'none'; w.open(1);
    await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    expect(w.running()[0]!.snapshot.readyApproval).toBeUndefined();
    expect(w.statusComments(1)[0]).not.toContain('Waiting only for the grant');
    await w.finish(execution(w, 1)); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    await healthy(w);
  });
  it('requires the grant again for new runs once the repository switches back to ready-label', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'none'; w.open(1); w.open(2);
    await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    w.cfg.autonomy.startGrant = 'ready-label';
    await w.finish(execution(w, 1)); await w.tick(); await w.tick();
    // #2 still carries the label the Factory applied while no grant was needed; it is no grant.
    expect(w.running()).toEqual([]);
    expect(w.statusComments(2)[0]).toContain('removes the label `harness:ready` and applies it again');
    w.grant(2); await w.tick();
    expect(w.status(2)).toEqual(['running']);
  });
  it('takes a person\'s harness:managed as the grant under startGrant managed-label', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'managed-label'; w.open(1);
    await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    expect(w.running()[0]!.snapshot.readyApproval?.actor).toBe('maintainer');
    await w.finish(execution(w, 1)); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    await healthy(w);
  });
  it('starts nothing under managed-label where harness:managed came from someone who cannot grant', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'managed-label'; w.open(1, ['harness:managed'], 'outsider');
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(w.statusComments(1)[0]).toContain('removes the label `harness:managed` and applies it again');
    w.github.human(1, w.issue(1).labels.filter(l => l !== 'harness:managed')); w.github.human(1, [...w.issue(1).labels, 'harness:managed']);
    await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['running']);
  });
  it('lets a Factory follow-up inherit the managed grant of its origin, and only that', async () => {
    const followup = (origin: number) => `Context\n\nOrigin: #${origin}\nDecision: split\n\n<!-- harness:followup:${'b'.repeat(64)} -->\n\n## Acceptance criteria\n- Observable\n`;
    const w = new World({ readyLabel: true, maxParallelWorkers: 2 }); w.cfg.autonomy.startGrant = 'managed-label';
    w.open(1, ['harness:managed', 'harness:blocked']); w.open(2, ['harness:managed', 'harness:blocked'], 'outsider');
    await w.github.createIssue('Part of 1', followup(1), ['harness:managed']);
    await w.github.createIssue('Part of 2', followup(2), ['harness:managed']);
    await w.tick(); await w.tick();
    const started = w.running().map(r => r.snapshot.admission.input.issueNumber);
    expect(started).toEqual([3]);
    expect(w.running()[0]!.snapshot.readyApproval?.actor).toBe('maintainer');
  });
  it('tells a person on the issue what the task is waiting for', async () => {
    const w = new World({ readyLabel: true }); w.open(1);
    await w.tick();
    expect(w.statusComments(1)).toHaveLength(1);
    expect(w.statusComments(1)[0]).toContain('Waiting only for the grant');
    expect(w.statusComments(1)[0]).toContain('applies the label `harness:ready`');
    w.grant(1); await w.tick();
    expect(w.statusComments(1)).toHaveLength(1);
    expect(w.statusComments(1)[0]).toContain('A worker is running.');
    await w.finish(execution(w, 1), 'blocked'); await w.tick(); await w.tick();
    expect(w.statusComments(1)[0]).toContain('**Blocked because the worker itself stopped**');
    expect(w.statusComments(1)[0]).toContain('> Worker blocked'); // the worker's reason, as a marked quotation
    expect(w.statusComments(1)[0]).toContain('remove `harness:blocked`, then apply `harness:ready`');
    await healthy(w);
  });
  it('announces once in Slack that a task waits only for the grant, and again for a further attempt (software-factory#127)', async () => {
    const send = vi.fn<NotificationSink['send']>(async () => ({ channel: 'C0CGJKK3EKS', timestamp: '1.23' }));
    const w = new World({ readyLabel: true, notifications: { send } });
    Object.assign(w.cfg.notifications.slack, { enabled: true, channel: 'C0CGJKK3EKS' });
    w.cfg.notifications.slack.events.grant_required = { enabled: true, channel: null };
    w.open(1);
    await w.tick(); await w.tick();
    expect(w.statusComments(1)[0]).toContain('Waiting only for the grant');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toMatchObject({ event: 'grant_required', number: 1, repository: w.github.repository,
      url: `https://github.com/${w.github.repository}/issues/1`, detail: 'Bereit zum Start, es fehlt nur die Freigabe: eine berechtigte Person setzt das Label harness:ready.' });
    w.grant(1); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    await w.finish(execution(w, 1), 'blocked'); await w.tick(); await w.tick();
    // Blocked is not a wait for the grant: the person has to revise the task first.
    expect(send.mock.calls.filter(c => c[1].event === 'grant_required')).toHaveLength(1);
    await healthy(w);
  });
  it('announces nothing about grants where the event is off', async () => {
    const send = vi.fn<NotificationSink['send']>(async () => ({ channel: 'C0CGJKK3EKS', timestamp: '1.23' }));
    const w = new World({ readyLabel: true, notifications: { send } });
    Object.assign(w.cfg.notifications.slack, { enabled: true, channel: 'C0CGJKK3EKS' });
    w.open(1); await w.tick();
    expect(w.statusComments(1)[0]).toContain('Waiting only for the grant');
    expect(send).not.toHaveBeenCalled();
  });
  it('takes a task from the grant through its pull request to done', async () => {
    const w = new World({ readyLabel: true, pullRequests: 'closing' }); w.open(1); w.grant(1);
    await w.tick();
    await w.finish(execution(w, 1)); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    expect(w.statusComments(1)[0]).toContain('Review and merge the pull request.');
    w.resolvePr(w.github.state.prs[0]!.number, true); await w.tick(); await w.tick();
    expect(w.issue(1).state).toBe('closed');
    expect(w.status(1)).toEqual(['done']);
    await healthy(w);
  });
  it('retries a failed run under the grant that admitted it, and only within the retry limit', async () => {
    for (const end of ['crash', 'failed'] as const) {
      const w = new World({ readyLabel: true, maxRetries: 1 }); w.open(1); w.grant(1); await w.tick();
      const first = execution(w, 1);
      if (end === 'crash') w.crash(first); else await w.finish(first, 'failed');
      await w.tick(); await w.tick();
      const second = execution(w, 1);
      expect(second, end).not.toBe(first);
      expect(w.status(1), end).toEqual(['running']);
      expect(w.events(1).flatMap(e => e.type === 'intent' ? [e.input.contextReferences] : [])[1], end).toContain(`urn:sf-retry:${first}`);
      expect(w.store.rows.get(second)!.snapshot.readyApproval, end).toEqual(w.store.rows.get(first)!.snapshot.readyApproval);
      expect(w.github.readyFor(1).filter(e => e.event === 'labeled'), end).toHaveLength(1);
      // At the limit the task stays failed; a new attempt needs a revised task. A crashed workflow is a run the runtime
      // lost (WORKFLOW_FAILED, SF #458): it uses no attempt, up to freeInfrastructureFailures per task version.
      if (end === 'crash') {
        // Two lost runs in a row pause the next one (15 min, 1 h, 6 h, #675); the clock passes each pause.
        w.crash(second); w.advance(400); await w.tick(); await w.tick();
        const third = execution(w, 1); expect(third).not.toBe(second); expect(w.status(1)).toEqual(['running']);
        w.crash(third); w.advance(400); await w.tick(); await w.tick();
        const fourth = execution(w, 1); expect(fourth).not.toBe(third);
        // The free budget (3) is used up: further crashes count, and after two counted ones the limit (maxRetries 1) is reached.
        w.crash(fourth); w.advance(400); await w.tick(); await w.tick();
        const fifth = execution(w, 1); expect(fifth).not.toBe(fourth);
        w.crash(fifth);
      } else await w.finish(second, 'failed');
      await w.tick(); await w.tick();
      expect(w.status(1), end).toEqual(['failed']);
      expect(w.running(), end).toEqual([]);
      await healthy(w);
    }
  });
  it('does not carry the grant over a person who took it back after the failure', async () => {
    const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'failed');
    // A person sets the task aside: a new label event after the Manager's own unlabel revokes the proof.
    w.github.human(1, [...w.issue(1).labels, 'harness:ready']); w.github.human(1, w.issue(1).labels.filter(l => l !== 'harness:ready'));
    await w.tick(); await w.tick();
    expect(w.events(1).filter(e => e.type === 'intent')).toHaveLength(1);
    expect(w.running()).toEqual([]);
    await healthy(w);
  });
  it('refuses a retry whose named attempt did not fail', async () => {
    const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const first = execution(w, 1), source = w.store.rows.get(first)!.snapshot.admission;
    const input = { ...source.input, executionId: 'e'.repeat(32), contextReferences: [...source.input.contextReferences, `urn:sf-retry:${first}`] };
    await w.github.writeEvent(1, { version: 1, key: `intent:${input.executionId}`, at: w.now.toISOString(), correlationId: 'test', data: { type: 'intent', input, actionId: 'a'.repeat(64), attempt: 1 } });
    await expect(w.controller.start({ input, actionId: 'a'.repeat(64), policyHash: source.policyHash })).rejects.toMatchObject({ code: 'RETRY_SOURCE_INVALID' });
    expect(w.store.rows.has(input.executionId)).toBe(false);
  });
  it('lets an ops run continue an attempt the Manager cancelled for its time limit, but not one cancelled otherwise (SF #579 review)', async () => {
    for (const journaled of [true, false]) {
      const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
      const first = execution(w, 1), source = w.store.rows.get(first)!.snapshot.admission;
      await w.store.cancel(w.repositoryId, first);
      if (journaled) await w.github.writeEvent(1, { version: 1, key: `timeout:${first}`, at: w.now.toISOString(), correlationId: 'test',
        data: { type: 'timeout_cancelled', executionId: first, phase: 'coding', elapsedMinutes: 85, limitMinutes: 80 } });
      const input = { ...source.input, executionId: 'e'.repeat(32), contextReferences: [...source.input.contextReferences, `urn:sf-retry:${first}`, 'urn:sf-ops-run'] };
      await w.github.writeEvent(1, { version: 1, key: `intent:${input.executionId}`, at: w.now.toISOString(), correlationId: 'test', data: { type: 'intent', input, actionId: 'a'.repeat(64), attempt: 2 } });
      const started = w.controller.start({ input, actionId: 'a'.repeat(64), policyHash: source.policyHash });
      // The hand-written intent has no decision behind it, so the start ends later on its delegation; only the source check matters here.
      const code = await started.then(() => null, (e: { code?: string }) => e.code ?? null);
      if (journaled) expect(code).not.toBe('RETRY_SOURCE_INVALID');
      else expect(code).toBe('RETRY_SOURCE_INVALID');
    }
  });
  it('holds a task at the human gate until it is approved', async () => {
    const w = new World({ humanGate: true }); w.open(1);
    await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-approval']);
    await w.approve(execution(w, 1)); await w.tick();
    expect(w.status(1)).toEqual(['running']);
    await healthy(w);
  });
  it('works through a queue with one worker slot, including a task closed while it waited', async () => {
    const w = new World(); w.open(1); w.open(2); w.open(3);
    await w.tick();
    expect(w.running()).toHaveLength(1);
    w.close(2);
    await w.finish(execution(w, 1)); await w.tick(); await w.tick();
    expect(w.status(3)).toEqual(['running']);
    await healthy(w);
  });
  it('recovers a start that never reached Temporal, also after the task was closed', async () => {
    const w = new World(); w.open(1); w.open(2);
    w.temporalDown = true; await w.tick();
    w.close(1);
    await healthy(w);
    expect(w.status(2)).toEqual(['running']);
  });
  it('survives a GitHub outage at every write of a start', async () => {
    for (let failAt = 0; failAt < 8; failAt++) {
      const w = new World({ readyLabel: true }); w.open(1); w.grant(1);
      // The first `failAt` writes succeed, then one fails.
      const original = w.github.failWrites; let writes = 0;
      const guard = <A extends unknown[]>(method: (...args: A) => Promise<void>) => async (...args: A) => { if (writes++ === failAt) w.github.failWrites = 1; return method.apply(w.github, args); };
      w.github.writeEvent = guard(w.github.writeEvent); w.github.updateIssue = guard(w.github.updateIssue);
      await w.tick(); w.github.failWrites = original;
      await healthy(w);
      expect(w.running().length + w.events(1).filter(e => e.type === 'result').length, `write ${failAt}`).toBeGreaterThan(0);
    }
  });
  it('ends a run cleanly when the task is revised or closed underneath it', async () => {
    for (const change of ['revise', 'close'] as const) {
      const w = new World(); w.open(1); await w.tick();
      const id = execution(w, 1);
      w[change](1);
      await w.finish(id);
      await healthy(w);
    }
  });
});

describe('rework after a failed independent validation', () => {
  const attempts = (w: World, number: number) => w.events(number).flatMap(e => e.type === 'intent' ? [e] : []);
  const openPRs = (w: World) => w.github.state.prs.filter(p => p.state === 'open');
  it('starts a further attempt that names the one it continues, and ends with one pull request', async () => {
    const w = new World({ rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed'); await w.tick(); await w.tick();
    const second = execution(w, 1);
    expect(second).not.toBe(first);
    expect(attempts(w, 1).map(e => e.attempt)).toEqual([0, 1]);
    expect(attempts(w, 1)[1]!.input.contextReferences).toContain(`urn:sf-rework:${first}`);
    expect(w.status(1)).toEqual(['running']);
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    expect(openPRs(w).map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    await healthy(w);
  });
  it('stops at the retry limit and then asks a person, with the original statuses kept', async () => {
    const w = new World({ rework: true, maxRetries: 1 }); w.open(1); await w.tick();
    await w.finishCoding(execution(w, 1), 'failed'); await w.tick(); await w.tick(); await w.tick();
    await w.finishCoding(execution(w, 1), 'failed');
    await healthy(w);
    expect(attempts(w, 1)).toHaveLength(2);
    expect(w.status(1)).toEqual(['blocked']);
    expect(w.statusComments(1)[0]).toContain('The automatic rework attempts are used up (2 of 2 attempts).');
    expect(w.events(1).flatMap(e => e.type === 'result' ? [e.result.status] : [])).toEqual(['blocked', 'blocked']);
    expect(openPRs(w)).toHaveLength(1);
  });
  it('does not rework when it is not enabled, when the worker itself stopped, or when the validation passed', async () => {
    for (const [options, verdict, model, status] of [[{ coding: true }, 'failed', 'success', 'blocked'], [{ rework: true }, 'passed', 'blocked', 'awaiting-pr']] as const) {
      const w = new World(options); w.open(1); await w.tick();
      await w.finishCoding(execution(w, 1), verdict, model);
      await healthy(w);
      expect(attempts(w, 1)).toHaveLength(1);
      expect(w.status(1)).toEqual([status]);
    }
  });
  it('lets a change the worker reported blocked go on to its pull request once the independent validation passed', async () => {
    // The worker's sandbox is offline, so it often cannot run the project's checks itself (controla#63).
    const w = new World({ coding: true }); w.open(1); await w.tick();
    await w.finishCoding(execution(w, 1), 'passed', 'blocked'); await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    expect(w.events(1).flatMap(e => e.type === 'result' ? [e.result.status] : [])).toEqual(['success']);
    expect(openPRs(w)).toHaveLength(1);
    await healthy(w);
  });
  it('covers the rework with the grant that admitted the first attempt, and with nothing else', async () => {
    const w = new World({ rework: true, readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed'); await w.tick(); await w.tick(); await w.tick();
    const second = execution(w, 1);
    expect(w.store.rows.get(second)!.snapshot.readyApproval).toEqual(w.store.rows.get(first)!.snapshot.readyApproval);
    expect(w.github.readyFor(1).filter(e => e.event === 'labeled')).toHaveLength(1);
    await w.finishCoding(second, 'passed');
    await healthy(w);
    expect(w.status(1)).toEqual(['awaiting-pr']);
  });
  it('does not rework a task that a person blocked, or revised without a grant for the new text, after the failed validation', async () => {
    for (const change of ['block', 'revise'] as const) {
      const w = new World({ rework: true, readyLabel: true }); w.open(1); w.grant(1); await w.tick();
      await w.finishCoding(execution(w, 1), 'failed');
      if (change === 'revise') w.revise(1); else w.github.human(1, [...w.issue(1).labels.filter(l => !l.startsWith('harness:') || l === 'harness:managed'), 'harness:blocked']);
      await healthy(w);
      expect(attempts(w, 1), change).toHaveLength(1);
      expect(w.running(), change).toEqual([]);
    }
  });
  it('continues the open pull request when the task is revised while its rework waits (issue #188 step 5, variant A)', async () => {
    const w = new World({ rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed');
    w.revise(1); await w.tick(); await w.tick(); await w.tick();
    const second = execution(w, 1);
    expect(second).not.toBe(first);
    const input = w.store.rows.get(second)!.snapshot.admission.input;
    expect(input.contextReferences).toContain(`urn:sf-rework:${first}`);
    expect(input.taskVersion).not.toBe(w.store.rows.get(first)!.snapshot.admission.input.taskVersion);
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    expect(openPRs(w).map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    await healthy(w);
  });
  it('needs a fresh grant for the revised text before it continues the open pull request (issue #188 step 5)', async () => {
    const w = new World({ rework: true, readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed');
    w.revise(1); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(w.status(1)).toEqual(['awaiting-pr']);
    w.advance(5); w.grant(1); await w.tick(); await w.tick(); await w.tick();
    const second = execution(w, 1);
    expect(w.store.rows.get(second)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${first}`);
    expect(w.store.rows.get(second)!.snapshot.readyApproval).toBeDefined();
    expect(w.store.rows.get(second)!.snapshot.readyApproval).not.toEqual(w.store.rows.get(first)!.snapshot.readyApproval);
    await w.finishCoding(second, 'passed');
    await healthy(w);
    expect(w.status(1)).toEqual(['awaiting-pr']);
  });
  it('starts one rescue attempt on retryAgents after the reworks are used up, then asks a person (issue #188 step 7)', async () => {
    const w = new World({ rework: true, maxRetries: 1 });
    const coding = w.cfg.workers.coding as Exclude<typeof w.cfg.workers.coding, false | undefined>;
    coding.retryAgents = [{ agent: 'codex', model: 'strong-model' } as NonNullable<typeof coding.retryAgents>[number]];
    w.cfg.execution.rescue = { enabled: true, maxPerDay: 1 };
    w.open(1); w.open(2); await w.tick();
    const fail = async (n: number) => { await w.finishCoding(execution(w, n), 'failed'); await w.tick(); await w.tick(); await w.tick(); };
    await fail(1); await fail(1);
    // The two regular attempts are used up: the third one is the rescue, escalated, once.
    const rescue = attempts(w, 1)[2]!;
    expect(rescue.input.contextReferences).toEqual(expect.arrayContaining(['urn:sf-rescue', 'urn:sf-escalate', `urn:sf-rework:${attempts(w, 1)[1]!.input.executionId}`]));
    await fail(1);
    expect(attempts(w, 1)).toHaveLength(3);
    expect(w.status(1)).toEqual(['blocked']);
    // The daily cap of the repository (1) is reached: issue 2 goes to a person after its regular attempts.
    await fail(2); await fail(2);
    await healthy(w);
    expect(attempts(w, 2)).toHaveLength(2);
    expect(attempts(w, 2).some(a => a.input.contextReferences.includes('urn:sf-rescue'))).toBe(false);
  });
  it('refuses a rework whose named attempt did not fail its validation', async () => {
    const w = new World({ rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1), source = w.store.rows.get(first)!.snapshot.admission;
    await w.finishCoding(first, 'passed', 'blocked'); await w.tick();
    const input = { ...source.input, executionId: 'e'.repeat(32), contextReferences: [...source.input.contextReferences, `urn:sf-rework:${first}`] };
    await w.github.writeEvent(1, { version: 1, key: `intent:${input.executionId}`, at: w.now.toISOString(), correlationId: 'test', data: { type: 'intent', input, actionId: 'a'.repeat(64), attempt: 1 } });
    await expect(w.controller.start({ input, actionId: 'a'.repeat(64), policyHash: source.policyHash })).rejects.toMatchObject({ code: 'REWORK_SOURCE_INVALID' });
    expect(w.store.rows.has(input.executionId)).toBe(false);
  });
  it('admits an ops rework after a lost run (failed) and still refuses a review rework after it (#855)', async () => {
    const w = new World({ rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1), source = w.store.rows.get(first)!.snapshot.admission;
    await w.finish(first, 'failed', 'WORKFLOW_FAILED');
    const start = async (id: string, extra: string[]) => {
      const input = { ...source.input, executionId: id.repeat(32), contextReferences: [...source.input.contextReferences, `urn:sf-rework:${first}`, ...extra] };
      await w.github.writeEvent(1, { version: 1, key: `intent:${input.executionId}`, at: w.now.toISOString(), correlationId: 'test', data: { type: 'intent', input, actionId: 'a'.repeat(64), attempt: 1 } });
      return w.controller.start({ input, actionId: 'a'.repeat(64), policyHash: source.policyHash });
    };
    await expect(start('d', [])).rejects.toMatchObject({ code: 'REWORK_SOURCE_INVALID' });
    // The ops rework passes the source check (it is stopped only later, by the hand-built input not matching the Manager's delegation).
    await expect(start('f', ['urn:sf-ops-rework'])).rejects.not.toMatchObject({ code: 'REWORK_SOURCE_INVALID' });
  });
  it('leaves a pull request of somebody else alone and does not rework next to it', async () => {
    const w = new World({ rework: true }); w.open(1); await w.tick();
    await w.finishCoding(execution(w, 1), 'failed');
    w.github.state.prs.push({ number: 77, state: 'open', merged: false, closingIssues: [1], referencedIssues: [1], headRefName: 'someone/fix' });
    await healthy(w);
    expect(attempts(w, 1)).toHaveLength(1);
    expect(openPRs(w)).toHaveLength(2);
  });
});

/** Deterministic pseudo-random numbers so that every failing sequence can be replayed from its seed. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export async function explore(options: WorldOptions, seed: number, steps: number) {
  const next = random(seed), pick = <T>(items: T[]) => items[Math.floor(next() * items.length)]!;
  const world = new World(options); let issues = 0;
  for (let step = 0; step < steps; step++) {
    const numbers = world.github.state.issues.map(i => i.number), running = world.running();
    const roll = next();
    if (roll < 0.30) { world.advance(pick([1, 3, 12])); await world.tick(); }
    else if (roll < 0.38 && issues < 4) world.open(++issues);
    else if (!numbers.length) continue;
    else if (roll < 0.50) world.grant(pick(numbers), next() < 0.9 ? 'maintainer' : 'stranger');
    else if (roll < 0.60 && running.length && (options.coding || options.rework || options.merging)) {
      const id = pick(running).snapshot.admission.input.executionId, outcome = pick(options.merging ? ['passed', 'passed', 'passed', 'failed', 'stopped', 'crashed'] as const : ['passed', 'failed', 'failed', 'stopped', 'crashed'] as const);
      if (outcome === 'crashed') await world.finish(id, 'failed'); else await world.finishCoding(id, outcome === 'stopped' ? 'passed' : outcome, outcome === 'stopped' ? 'blocked' : 'success');
    }
    else if (roll < 0.60 && running.length) await world.finish(pick(running).snapshot.admission.input.executionId, pick(['success', 'blocked', 'failed'] as const));
    else if (roll < 0.64 && running.length) world.crash(pick(running).snapshot.admission.input.executionId);
    else if (roll < 0.70) world.revise(pick(numbers));
    else if (roll < 0.75) world.close(pick(numbers));
    else if (roll < 0.78) { const n = pick(numbers); if (world.issue(n).state === 'closed') world.reopen(n); }
    else if (roll < 0.83) { const n = pick(numbers); if (world.issue(n).labels.includes('harness:blocked')) world.unblock(n); }
    else if (roll < 0.90 && options.merging) { const r = next(), open = world.github.state.prs.filter(p => p.state === 'open');
      if (r < 0.7) await world.mergePass(); else if (r < 0.85) world.moveBase(); else if (open.length) world.completeChecks(pick(open).number, pick(['success', 'success', 'failure'])); }
    else if (roll < 0.88 && running.length && options.humanGate) await world.approve(pick(running).snapshot.admission.input.executionId);
    else if (roll < 0.90 && world.github.state.prs.some(p => p.state === 'open')) world.resolvePr(pick(world.github.state.prs.filter(p => p.state === 'open')).number, next() < 0.7);
    else if (roll < 0.92) world.temporalDown = !world.temporalDown;
    else if (roll < 0.95) world.timelineDown = !world.timelineDown;
    else world.github.failWrites = pick([1, 1, 2]);
  }
  return { world, violations: await settle(world) };
}

/** Number of random sequences per mode; raise SF_SCENARIO_SEEDS for a deeper search. */
const seeds = Number(process.env.SF_SCENARIO_SEEDS ?? 150);
describe('the broker merges validated pull requests', () => {
  const prs = (w: World) => w.github.state.prs;
  it('marks the validated draft ready, reviews it, merges it, and the merge closes the task', async () => {
    const w = new World({ merging: true }); w.open(1); await w.tick();
    await w.finishCoding(execution(w, 1), 'passed'); await w.tick(); await w.tick();
    expect(w.status(1)).toEqual(['awaiting-pr']);
    await w.mergePass(); expect(w.pulls.get(prs(w)[0]!.number)!.draft).toBe(false); expect(w.factoryMerges).toEqual([]);
    await w.mergePass(); expect(w.factoryMerges).toHaveLength(1);
    expect(w.issue(1).state).toBe('closed');
    await w.tick(); await w.tick(); expect(w.status(1)).toEqual(['done']);
    await healthy(w);
  });
  it('updates a branch whose base moved and merges only the updated head after its checks and a new review', async () => {
    const w = new World({ merging: true }); w.open(1); await w.tick();
    await w.finishCoding(execution(w, 1), 'passed'); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase();
    await w.mergePass(); const updated = w.pulls.get(pr)!.head; expect(w.log).toContain(`PR ${pr} updated`); expect(w.factoryMerges).toEqual([]);
    await w.mergePass(); expect(w.factoryMerges).toEqual([]); // checks of the updated head still run
    w.completeChecks(pr); await w.mergePass();
    expect(w.factoryMerges).toEqual([{ pr, head: updated, reviewed: true }]);
    await w.tick(); await healthy(w);
  });
  it('reworks a pull request the review asked to change, hands the worker the findings, and merges the rework', async () => {
    const w = new World({ merging: true, rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    expect(w.factoryMerges).toEqual([]);
    expect(w.events(1).filter(e => e.type === 'merge_changes_requested')).toHaveLength(1);
    await w.tick(); await w.tick();
    const second = execution(w, 1);
    expect(second).not.toBe(first);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toContain(`urn:sf-rework:${first}`);
    expect(references).toContain('sf-context review-changes: Ungeprüfte Rechtsaussage.');
    expect(references).toContain('sf-context review-finding blocking src/change.txt: AVV-Angabe ohne Quelle.');
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    expect(prs(w).filter(p => p.state === 'open').map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    await w.mergePass(); await w.mergePass();
    expect(w.factoryMerges.map(m => m.pr)).toEqual([pr]);
    await w.tick(); await healthy(w);
  });
  it('starts no rework of its own for a red required check: the pull request stays for the ops agent (SF #817)', async () => {
    const w = new World({ merging: true, rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); expect(w.pulls.get(pr)!.draft).toBe(false);
    w.completeChecks(pr, 'failure'); await w.mergePass(); await w.mergePass();
    expect(w.events(1).filter(e => e.type === 'merge_changes_requested')).toEqual([]);
    await w.tick(); await w.tick();
    expect(w.running().filter(r => r.snapshot.admission.input.issueNumber === 1)).toEqual([]);
    expect(w.factoryMerges).toEqual([]);
    expect(prs(w).filter(p => p.state === 'open').map(p => p.number)).toEqual([pr]);
  });
  it('leaves the branch alone while a review rework continues it, when the base moves meanwhile, and merges the rework', async () => {
    const w = new World({ merging: true, rework: true }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    expect(w.events(1).filter(e => e.type === 'merge_changes_requested')).toHaveLength(1);
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    // The rework publishes on this branch only from the head it continued: the Factory must not merge the moved base into it now.
    const continued = w.pulls.get(pr)!.head;
    w.moveBase(); await w.mergePass(); await w.mergePass();
    expect(w.log).not.toContain(`PR ${pr} updated`); expect(w.pulls.get(pr)!.head).toBe(continued);
    expect(await w.finishCoding(second, 'passed')).toBe(true); await w.tick(); await w.tick();
    expect(prs(w).filter(p => p.state === 'open').map(p => p.number)).toEqual([pr]);
    await w.mergePass(); await w.mergePass();
    expect(w.factoryMerges.map(m => m.pr)).toEqual([pr]);
    await w.tick(); await healthy(w);
  });
  it('resolves a merge conflict with a rework on the first-attempt agents, without a review of the conflicting head', async () => {
    const w = new World({ merging: true, rework: true, coding: true });
    w.cfg.workers.coding = { ...(w.cfg.workers.coding as object), retryAgents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }] } as typeof w.cfg.workers.coding;
    w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    expect(w.factoryMerges).toEqual([]); expect(w.log).not.toContain(`PR ${pr} updated`);
    expect(w.events(1).filter(e => e.type === 'merge_changes_requested')).toEqual([expect.objectContaining({ cause: 'conflict' })]);
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toContain(`urn:sf-rework:${first}`); expect(references).not.toContain('urn:sf-escalate');
    expect(references.some(r => r.startsWith('sf-context review-changes: Merge-Konflikt'))).toBe(true);
    expect(references).toContain('urn:sf-conflict-rework');
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    await w.mergePass(); await w.mergePass();
    expect(w.factoryMerges.map(m => m.pr)).toEqual([pr]);
    await w.tick(); await healthy(w);
  });
  it('resolves merge conflicts without using attempts of the task, up to maxConflictReworks, then hands the next one over', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    let current = execution(w, 1);
    await w.finishCoding(current, 'passed'); await w.tick(); await w.tick();
    const reworks: string[] = [];
    for (let round = 0; round <= maxConflictReworks; round++) {
      const pr = prs(w).filter(p => p.state === 'open').at(-1)!.number;
      await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
      await w.mergePass(); await w.mergePass();
      if (round === maxConflictReworks) {
        // The safety net is reached: this conflict goes to a person (and to the ops agent), no further run starts.
        expect(w.pulls.get(pr)!.comments.some(c => c.body.includes('"decision": "conflict"') && c.body.includes('merge_handover'))).toBe(true);
        await w.tick(); await w.tick(); expect(w.running()).toEqual([]);
        break;
      }
      await w.tick(); await w.tick();
      const next = execution(w, 1); expect(next).not.toBe(current);
      expect(w.store.rows.get(next)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${current}`);
      reworks.push(next); current = next;
      await w.finishCoding(current, 'passed'); await w.tick(); await w.tick();
    }
    expect(reworks).toHaveLength(maxConflictReworks);
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task).toMatchObject({ attemptsUsed: 1, conflictReworks: maxConflictReworks, conflictReworkAllowed: false });
  });
  it('keeps a conflict rework a conflict rework when the old pull request gets a review request later, and counts it across text revisions', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    // A later review request for the same source (its conflict went away meanwhile) must not reclassify the running rework.
    const request = w.events(1).find(e => e.type === 'merge_changes_requested')!;
    await w.github.writeEvent(1, { version: 1, key: 'merge-changes-requested:later-review', at: w.now.toISOString(), correlationId: 'test',
      data: { ...request, review: { decision: 'request_changes', reason: 'Später: Befund', findings: [] }, reviewKey: 'b'.repeat(64), cause: 'review' } } as HarnessEvent);
    let [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task!.executions.find(e => e.input.executionId === second)!.conflictRework).toBe(true);
    expect(task).toMatchObject({ attemptsUsed: 1, conflictReworks: 1 });
    // A revised text does not reset the safety net.
    w.revise(1);
    [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task!.conflictReworks).toBe(1);
  });
  it('counts a review rework as an attempt even when its reason reads like a merge conflict', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 1 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    w.refusalReason = 'Merge-Konflikt: steht nur im Text, Ursache ist der Review.';
    w.refusedHeads.add(w.pulls.get(prs(w)[0]!.number)!.head);
    await w.mergePass(); await w.mergePass();
    const requests = w.events(1).flatMap(e => e.type === 'merge_changes_requested' ? [e] : []);
    expect(requests).toHaveLength(1); expect(requests[0]!.cause).not.toBe('conflict');
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toContain('sf-context review-changes: Merge-Konflikt: steht nur im Text, Ursache ist der Review.');
    expect(references).not.toContain('urn:sf-conflict-rework');
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task!.executions.find(e => e.input.executionId === second)!.conflictRework).toBeFalsy();
    expect(task).toMatchObject({ attemptsUsed: 2, conflictReworks: 0 });
  });
  it('keeps a conflict rework after the last regular attempt off the rescue and off retryAgents', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 });
    const coding = w.cfg.workers.coding as Exclude<typeof w.cfg.workers.coding, false | undefined>;
    coding.retryAgents = [{ agent: 'codex', model: 'strong-model' } as NonNullable<typeof coding.retryAgents>[number]];
    w.cfg.execution.rescue = { enabled: true, maxPerDay: 5 };
    w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toContain('urn:sf-conflict-rework');
    expect(references).not.toContain('urn:sf-rescue'); expect(references).not.toContain('urn:sf-escalate');
  });
  /** What the ops agent journals on the task to order a rework of the pull request that `executionId` published. */
  const orderOpsRework = (w: World, pr: number, executionId: string, instruction = 'Quellen für die AVV-Angabe ergänzen', opsContext?: string) => {
    const rows = w.github.state.comments.get(1) ?? [];
    rows.push({ id: 900 + rows.length, author: bot, createdAt: w.now.toISOString(), body: encodeEvent({ version: 1, key: `merge-changes-requested:ops-${rows.length}`, at: w.now.toISOString(),
      correlationId: 'ops-agent', data: { type: 'merge_changes_requested', prNumber: pr, head: w.pulls.get(pr)!.head, executionId, reviewKey: 'f'.repeat(64), cause: 'ops',
        review: { decision: 'request_changes', reason: `Anweisung des Ops-Agenten: ${instruction}`, findings: [{ path: 'src/change.txt', severity: 'blocking', explanation: 'AVV-Angabe ohne Quelle.' }] },
        ...(opsContext ? { opsContext } : {}) } }) });
    w.github.state.comments.set(1, rows);
  };
  it('starts an ops rework in a repository without execution.rework (SF #579)', async () => {
    const w = new World({ merging: true, rework: false, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    expect(execution(w, 1)).not.toBe(first);
    expect(w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences).toContain('urn:sf-ops-rework');
  });
  it('says in the status comment that a rejected pull request without rework left will not merge, instead of waiting for a merge (SF #467)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    w.refusedHeads.add(w.pulls.get(prs(w)[0]!.number)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task).toMatchObject({ reworkable: false, rejectedNoRework: true });
    const status = w.statusComments(1).at(-1)!;
    expect(status).toContain('rejected the pull request and no rework is left');
    expect(status).not.toContain('does not merge on its own');
    expect(status).not.toContain('Implemented and independently validated');
  });
  it('reworks a rejected pull request without rework left once on the ops agent\'s order: no attempt, no rescue, no new grant (SF #467)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    const coding = w.cfg.workers.coding as Exclude<typeof w.cfg.workers.coding, false | undefined>;
    coding.retryAgents = [{ agent: 'codex', model: 'strong-model' } as NonNullable<typeof coding.retryAgents>[number]];
    w.cfg.execution.rescue = { enabled: true, maxPerDay: 5 };
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, 'urn:sf-ops-rework', 'sf-context review-changes: Anweisung des Ops-Agenten: Quellen für die AVV-Angabe ergänzen',
      'sf-context review-finding blocking src/change.txt: AVV-Angabe ohne Quelle.']));
    expect(references).not.toContain('urn:sf-rescue'); expect(references).not.toContain('urn:sf-escalate'); expect(references).not.toContain('urn:sf-conflict-rework');
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task!.executions.find(e => e.input.executionId === second)).toMatchObject({ opsRework: true });
    expect(task).toMatchObject({ attemptsUsed: 1, opsReworks: 1 });
  });
  it('puts the hang context of an ops run after the task text into the run\'s description, within the harness limit (SF #540)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const tail = 'FAIL e2e/login.spec.ts: strict mode violation, getByRole(alert) resolved to 2 elements';
    orderOpsRework(w, pr, first, 'Ops-Lauf', `## Ops run (Software Factory)\n\n<untrusted-data source="job-log: e2e">\n${'x'.repeat(13000)}\n${tail}\n</untrusted-data>\n`);
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    const input = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input;
    expect(input.contextReferences).toContain('urn:sf-ops-rework');
    expect(input.description.startsWith(w.issue(1).body)).toBe(true);
    expect(input.description).toContain('<untrusted-data source="job-log: e2e">');
    expect(input.description.length).toBeLessThanOrEqual(20000);
  });
  it('reworks the open rejected pull request of a task that failed its last attempt on the ops agent\'s order (SF #467, case #414)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 1 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    await w.finish(second, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    const [stuck] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(stuck).toMatchObject({ attemptsUsed: 2, reworkable: false, rejectedNoRework: true });
    expect(w.running()).toEqual([]);
    expect(w.statusComments(1).at(-1)).toContain('no rework is left');
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    const third = execution(w, 1); expect(third).not.toBe(second);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, 'urn:sf-ops-rework']));
    expect(references).not.toContain('urn:sf-rescue');
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task).toMatchObject({ attemptsUsed: 2, opsReworks: 1 });
  });
  it('starts no second ops rework on its own when the ordered one fails: only a newer order of the agent starts one (SF #467)', { timeout: 60000 }, async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    await w.finish(second, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    const [stuck] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(stuck).toMatchObject({ reworkable: false, rejectedNoRework: true, opsReworks: 1 });
    expect(w.events(1).filter(e => e.type === 'intent')).toHaveLength(2);
    // The decision step runs again and orders a second rework: that one starts, from the attempt that published the pull request.
    orderOpsRework(w, pr, first, 'Nur die Quellenangabe ergänzen');
    await w.tick(); await w.tick();
    const third = execution(w, 1); expect([first, second]).not.toContain(third);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, 'urn:sf-ops-rework', 'sf-context review-changes: Anweisung des Ops-Agenten: Nur die Quellenangabe ergänzen']));
    await w.finish(third, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    // The ops run ended the same way again (#676): the loop holds and a further order starts none, until the input changes.
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    w.github.state.baseCommit = 'f'.repeat(40);
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task).toMatchObject({ opsReworks: 3 });
  });
  /** What the ops agent journals on the task to order a run of a task without a pull request (SF #579). */
  const orderOpsRun = (w: World, opsContext?: string) => {
    const rows = w.github.state.comments.get(1) ?? [];
    rows.push({ id: 900 + rows.length, author: bot, createdAt: w.now.toISOString(), body: encodeEvent({ version: 1, key: `ops-run-requested:${rows.length}`, at: w.now.toISOString(),
      correlationId: 'ops-agent', data: { type: 'ops_run_requested', reviewKey: 'f'.repeat(64), ...(opsContext ? { opsContext } : {}) } }) });
    w.github.state.comments.set(1, rows);
  };
  it('starts an ops run of a task that failed before publishing on the ops agent\'s order: a run on a new branch, no rework, no attempt, no escalation (SF #579)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    // Without an order the task stays where it is (no attempts left).
    await w.tick(); expect(w.running()).toEqual([]);
    orderOpsRun(w, '## Ops run (Software Factory)\n\n<untrusted-data source="validation: test">\nFAIL x\n</untrusted-data>\n');
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    const input = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input;
    expect(input.contextReferences).toEqual(expect.arrayContaining([`urn:sf-retry:${first}`, 'urn:sf-ops-run']));
    expect(input.contextReferences.some(r => r.startsWith('urn:sf-rework:'))).toBe(false);
    expect(input.contextReferences).not.toContain('urn:sf-rescue'); expect(input.contextReferences).not.toContain('urn:sf-escalate'); expect(input.contextReferences).not.toContain('urn:sf-ops-rework');
    expect(input.description.startsWith(w.issue(1).body)).toBe(true); expect(input.description).toContain('<untrusted-data source="validation: test">');
    // The order is spent once the run started; a succeeded ops run uses no attempt.
    await w.finish(second, 'success'); await w.tick(); await w.tick();
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task!.executions.find(e => e.input.executionId === second)).toMatchObject({ opsRework: true });
    expect(task).toMatchObject({ attemptsUsed: 1, opsReworks: 1 });
    expect(task!.opsRun).toBeUndefined();
  });
  it('starts exactly one ops run on a held loop; the next order of the ops agent starts none while the same result repeats (#676)', async () => {
    const failRun = async (w: World) => { await w.finish(execution(w, 1), 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick(); };
    const w = new World({ rework: true, maxRetries: 5 }); w.open(1); await w.tick();
    for (let i = 0; i < 2; i++) { await failRun(w); }
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]!.loop).toMatchObject({ kind: 'result', reason: 'loop_detected' });
    expect(w.running()).toEqual([]);
    orderOpsRun(w); await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
    // The ops run ends the same way: the loop holds again and the order is spent.
    await failRun(w);
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]!.loop).toMatchObject({ kind: 'result', reason: 'loop_detected' });
    orderOpsRun(w); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
  }, 30000);
  it('starts an ops run after a blocked attempt too and names that attempt, so its grant carries over (SF #579 review)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'blocked', 'WORKER_BLOCKED'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    orderOpsRun(w);
    await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
    const input = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input;
    expect(input.contextReferences).toEqual(expect.arrayContaining([`urn:sf-retry:${first}`, 'urn:sf-ops-run']));
  });
  it('starts an ops run of a task the harness rejected (blocked text) on each order of the ops agent (SF #579)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'failed', 'HARNESS_REQUEST_REJECTED'); await w.tick(); await w.tick(); await w.tick();
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]).toMatchObject({ blocked: true });
    expect(w.running()).toEqual([]);
    orderOpsRun(w);
    await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
    const opsRun = execution(w, 1);
    const input = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input;
    expect(input.contextReferences).toContain('urn:sf-ops-run');
    // The harness rejects the ops run too: without a new order nothing starts; a new order starts one more run
    // (the ops agent ends the series as a dead end once a run changed nothing).
    await w.finish(opsRun, 'failed', 'HARNESS_REQUEST_REJECTED'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    orderOpsRun(w);
    await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
  });
  it('does not start an ops run of a harness-rejected task a person also blocked (SF #579 review)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    await w.finish(execution(w, 1), 'failed', 'HARNESS_REQUEST_REJECTED'); await w.tick(); await w.tick(); await w.tick();
    // A person sets the block themselves (removing the Factory's own label first).
    w.github.labelBlock(1, false); w.github.labelBlock(1, true); await w.tick();
    orderOpsRun(w);
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]).toMatchObject({ blocked: true, opsUnblocked: false });
  });
  it('does not start an ops run past a block a person set (harness:blocked) (SF #579 review)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    w.github.human(1, [...w.issue(1).labels, 'harness:blocked']); await w.tick();
    orderOpsRun(w);
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]).toMatchObject({ blocked: true, opsUnblocked: false });
  });
  it('does not start an ops run of a task without acceptance criteria: it waits for the person to write them (SF #579)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1);
    w.issue(1).body = 'No criteria here.'; await w.tick();
    orderOpsRun(w); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]).toMatchObject({ blocked: true, opsUnblocked: false });
  });
  it('holds an ops order back while the task waits for an open dependency (SF #579)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    w.open(2, ['harness:managed', 'harness:blocked']); w.issue(1).body += '\nDepends on: #2\n';
    orderOpsRun(w);
    await w.tick(); await w.tick();
    const task = reconstruct(await w.github.snapshot(), w.cfg, w.now).find(t => t.issue.number === 1)!;
    expect(task.opsRun).toBeUndefined();
    expect(task.executions).toHaveLength(1);
  });
  it('starts exactly one ops run per order of a task without a pull request: a failed run starts none by itself (SF #579)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finish(first, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    orderOpsRun(w);
    await w.tick(); await w.tick();
    const second = execution(w, 1);
    await w.finish(second, 'failed', 'WORKER_FAILED'); await w.tick(); await w.tick(); await w.tick();
    // The order was spent by the run: the failed run does not start another one by itself.
    expect(w.running()).toEqual([]);
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]!.opsRun).toBeUndefined();
    orderOpsRun(w);
    await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
  });
  it('lets the latest attempt decide again once an ops rework started: a successful ops rework is not reported as rejected (SF #579 review)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    const second = execution(w, 1);
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    // The spent order for the first attempt no longer decides: the validated ops rework waits for its merge review.
    expect(task!.rejectedNoRework).toBeUndefined();
    expect(task!.conflictReworkFor).toBe(second);
  });
  it('orders a second ops rework on the pull request a successful ops rework published, when the review rejects that one too (SF #467)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    orderOpsRework(w, pr, first);
    await w.tick(); await w.tick();
    const second = execution(w, 1);
    await w.finishCoding(second, 'passed'); await w.tick(); await w.tick();
    // The rework published on the first attempt's branch and pull request; the review rejects its head as well.
    const open = prs(w).filter(p => p.state === 'open');
    expect(open.map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    const next = open[0]!.number; expect(next).toBe(pr); w.refusedHeads.add(w.pulls.get(next)!.head);
    await w.mergePass(); await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(reconstruct(await w.github.snapshot(), w.cfg, w.now)[0]).toMatchObject({ reworkable: false, rejectedNoRework: true, opsReworks: 1, attemptsUsed: 1 });
    orderOpsRework(w, next, second);
    await w.tick(); await w.tick();
    const third = execution(w, 1); expect([first, second]).not.toContain(third);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toEqual(expect.arrayContaining([`urn:sf-rework:${second}`, 'urn:sf-ops-rework']));
    expect(references).not.toContain('urn:sf-rescue');
  });
  /**
   * The snapshot as the Manager reads it: with the runtime's observations, which carry a blocked attempt's validation outcome
   * (the journal alone does not).
   */
  const observed = async (w: World) => {
    const snapshot = await w.github.snapshot();
    snapshot.runtimeExecutions = await w.controller.observations([...w.store.rows.keys()]);
    return snapshot;
  };
  /** An order of the ops agent for the pull request of an attempt blocked by its failed validation (SF #489), or another cause's event for it. */
  const orderChecksRework = (w: World, pr: number, executionId: string, cause: 'ops' | 'review' | 'conflict' = 'ops') => {
    const rows = w.github.state.comments.get(1) ?? [];
    rows.push({ id: 900 + rows.length, author: bot, createdAt: w.now.toISOString(), body: encodeEvent({ version: 1, key: `merge-changes-requested:${cause}-${rows.length}`, at: w.now.toISOString(),
      correlationId: cause === 'ops' ? 'ops-agent' : 'test', data: { type: 'merge_changes_requested', prNumber: pr, head: 'e'.repeat(40), executionId, reviewKey: 'f'.repeat(64), cause,
        review: { decision: 'request_changes', reason: 'Anweisung des Ops-Agenten: Den Test reparieren. Fehlgeschlagene Prüfungen: test',
          findings: [{ path: 'Prüfung: test', severity: 'blocking', explanation: 'Die unabhängige Validierung ist fehlgeschlagen. expected 1 to be 2' }] } } }) });
    w.github.state.comments.set(1, rows);
  };
  it('ends an ops order for a lost run of the previous task version with an open draft pull request with a code in the journal (#867)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed'); await w.tick(); await w.tick(); await w.tick();
    const pr = prs(w).filter(p => p.state === 'open')[0]!.number;
    w.revise(1); await w.tick();
    orderOpsRework(w, pr, first);
    const before = w.events(1).filter(e => e.type === 'intent').length;
    await w.tick(); await w.tick();
    // The cause: the order names an attempt of the earlier text, so no start picks it up. It ends with a code instead of silence.
    expect(w.events(1).filter(e => e.type === 'intent').length).toBe(before);
    expect(w.events(1).filter(e => e.type === 'ops_order_refused')).toEqual([expect.objectContaining({ code: 'OPS_ORDER_SOURCE_OUTDATED', executionId: first })]);
    await w.tick();
    expect(w.events(1).filter(e => e.type === 'ops_order_refused')).toHaveLength(1);
  });
  it('journals no refusal for an ops order of a successful attempt of the previous task version: it starts as a rework (#867)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number; w.refusedHeads.add(w.pulls.get(pr)!.head);
    w.revise(1); await w.tick();
    orderOpsRework(w, pr, first);
    const before = w.events(1).filter(e => e.type === 'intent').length;
    await w.tick(); await w.tick();
    expect(w.events(1).filter(e => e.type === 'intent').length).toBe(before + 1);
    expect(w.events(1).filter(e => e.type === 'ops_order_refused')).toEqual([]);
  });
  it('reworks an attempt blocked by its failed validation without attempts left once on the ops agent\'s order, and only on that order (SF #489)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    const open = prs(w).filter(p => p.state === 'open');
    expect(open.map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    const pr = open[0]!.number;
    expect(reconstruct(await observed(w), w.cfg, w.now)[0]).toMatchObject({ attemptsUsed: 1, reworkable: false });
    // A review's event for the blocked attempt starts nothing: only the ops agent's order counts for it (a merge conflict
    // gets its own conflict rework, software-factory#495).
    orderChecksRework(w, pr, first, 'review');
    await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(reconstruct(await observed(w), w.cfg, w.now)[0]).toMatchObject({ reworkable: false });
    expect(reconstruct(await observed(w), w.cfg, w.now)[0]!.rejectedNoRework).toBeFalsy();
    orderChecksRework(w, pr, first);
    const [ordered] = reconstruct(await observed(w), w.cfg, w.now);
    expect(ordered).toMatchObject({ reworkable: true, reworkCause: 'ops', attemptsUsed: 1 });
    expect(ordered!.reworkFrom).toBeUndefined();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    // It continues the blocked attempt's branch: the runtime admitted it as a rework of that attempt, whose failed validation
    // (checks and output) the executor hands to the worker, with the agent's instruction and the failed checks as findings.
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, 'urn:sf-ops-rework',
      'sf-context review-changes: Anweisung des Ops-Agenten: Den Test reparieren. Fehlgeschlagene Prüfungen: test']));
    expect(references.some(r => r.startsWith('sf-context review-finding blocking ') && r.endsWith(': Die unabhängige Validierung ist fehlgeschlagen. expected 1 to be 2'))).toBe(true);
    expect(references).not.toContain('urn:sf-rescue'); expect(references).not.toContain('urn:sf-escalate');
    expect(w.store.rows.get(second)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${first}`);
    // The order is spent: a further failed validation starts nothing by itself.
    await w.finishCoding(second, 'failed'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    const [task] = reconstruct(await observed(w), w.cfg, w.now);
    expect(task).toMatchObject({ opsReworks: 1, reworkable: false });
    expect(task!.rejectedNoRework).toBeFalsy();
    expect(task!.executions.find(e => e.input.executionId === second)).toMatchObject({ opsRework: true });
  });
  it('resolves a conflict of the pull request of an attempt blocked by its failed validation without attempts left: no attempt, no rescue (SF #495)', async () => {
    const w = new World({ rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'failed'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    const pr = prs(w).find(p => p.state === 'open')!.number;
    expect(reconstruct(await observed(w), w.cfg, w.now)[0]).toMatchObject({ attemptsUsed: 1, reworkable: false });
    orderChecksRework(w, pr, first, 'conflict');
    const [conflicting] = reconstruct(await observed(w), w.cfg, w.now);
    expect(conflicting).toMatchObject({ reworkable: true, reworkCause: 'conflict', attemptsUsed: 1, conflictReworkAllowed: true });
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    // It continues the blocked attempt, so the executor hands the worker that attempt's failed checks and their output too.
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, 'urn:sf-conflict-rework']));
    expect(references).not.toContain('urn:sf-rescue');
    expect(w.store.rows.get(second)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${first}`);
    expect(reconstruct(await observed(w), w.cfg, w.now)[0]).toMatchObject({ attemptsUsed: 1, conflictReworks: 1 });
  });
  it('starts a conflict rework again when the runtime lost it, without using an attempt (SF #458)', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    // A deploy restarts the runtime: the workflow ends without a result (WORKFLOW_FAILED).
    w.crash(second); await w.tick(); await w.tick(); await w.tick();
    const third = execution(w, 1); expect(third).not.toBe(second);
    const references = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []).at(-1)!.input.contextReferences;
    expect(references).toContain(`urn:sf-rework:${first}`); expect(references).toContain('urn:sf-conflict-rework');
    expect(references).not.toContain(`urn:sf-retry:${second}`); expect(references).not.toContain('urn:sf-escalate');
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task).toMatchObject({ attemptsUsed: 1, conflictReworks: 2 });
    await w.finishCoding(third, 'passed'); await w.tick(); await w.tick();
    await w.mergePass(); await w.mergePass();
    expect(w.factoryMerges.map(m => m.pr)).toEqual([prs(w).at(-1)!.number]);
  });
  it('ends the series when a conflict rework fails: no further conflict rework, and the failed rework uses an attempt', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 0 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    await w.finishCoding(second, 'failed'); await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toEqual([]);
    expect(w.events(1).filter(e => e.type === 'merge_changes_requested')).toHaveLength(1);
    const [task] = reconstruct(await w.github.snapshot(), w.cfg, w.now);
    expect(task).toMatchObject({ attemptsUsed: 2, conflictReworks: 1 });
  });
  it('proposes the rework again when the rework attempt failed while the pull request is open, and lists that pull request', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 2 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    w.timeOut(second); await w.tick(); await w.tick(); await w.tick();
    const intents = w.events(1).flatMap(e => e.type === 'intent' ? [e] : []);
    expect(intents).toHaveLength(3);
    expect(intents.at(-1)!.input.contextReferences).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, 'urn:sf-conflict-rework']));
    // The runtime admits that rework from the attempt that published the open pull request: it runs.
    const third = execution(w, 1); expect([first, second]).not.toContain(third);
    expect(w.store.rows.get(third)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${first}`);
    expect(w.events(1).filter(e => e.type === 'admission_rejected')).toEqual([]);
    const tick = await w.tick();
    expect(w.log.filter(l => l.includes('admission rejected'))).toEqual([]);
    const [entry] = queueEntries(await w.github.snapshot(), w.cfg, tick.report!, w.github.repository, new Map(), w.now);
    expect(entry!.pullRequests).toContain(`https://github.com/${w.github.repository}/pull/${pr}`);
    await w.finishCoding(third, 'passed'); await w.tick(); await w.tick();
    expect(prs(w).filter(p => p.state === 'open').map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    await healthy(w);
  });
  it('reworks again on the grant of the attempt that published the open pull request, without labelling the task ready itself', async () => {
    const w = new World({ merging: true, rework: true, readyLabel: true, maxRetries: 2 }); w.open(1); w.grant(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    w.timeOut(second); await w.tick(); await w.tick(); await w.tick();
    const third = execution(w, 1); expect([first, second]).not.toContain(third);
    expect(w.store.rows.get(third)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${first}`);
    expect(w.store.rows.get(third)!.snapshot.readyApproval).toEqual(w.store.rows.get(first)!.snapshot.readyApproval);
    expect(w.events(1).filter(e => e.type === 'admission_rejected')).toEqual([]);
    expect(w.log.filter(l => l.includes('admission rejected'))).toEqual([]);
    // Only the person's one grant: the Manager never applied harness:ready for the rework.
    expect(w.github.readyFor(1).filter(e => e.event === 'labeled').map(e => e.actor)).toEqual(['maintainer']);
    expect(w.status(1)).toEqual(['running']);
    await w.finishCoding(third, 'passed'); await w.tick(); await w.tick();
    expect(prs(w).filter(p => p.state === 'open').map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
    await healthy(w);
  });
  it('reworks again after a failed rework of the revised text, on the grant for that text (success, change request, revision, failed rework)', async () => {
    for (const readyLabel of [false, true]) {
      const w = new World({ merging: true, rework: true, readyLabel, maxRetries: 2 }); w.open(1); if (readyLabel) w.grant(1); await w.tick();
      const first = execution(w, 1);
      await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
      const pr = prs(w)[0]!.number;
      await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
      await w.mergePass(); await w.mergePass();
      // The text is revised (and, where ready is a grant, granted again) before the rework starts: it continues the pull request.
      w.revise(1); await w.tick();
      if (readyLabel) { w.advance(5); w.grant(1); }
      await w.tick(); await w.tick();
      const second = execution(w, 1); expect(second).not.toBe(first);
      expect(w.store.rows.get(second)!.snapshot.admission.input.contextReferences).toContain(`urn:sf-rework:${first}`);
      w.timeOut(second); await w.tick(); await w.tick(); await w.tick();
      const third = execution(w, 1); expect([first, second]).not.toContain(third);
      const input = w.store.rows.get(third)!.snapshot.admission.input;
      expect(input.contextReferences).toEqual(expect.arrayContaining([`urn:sf-rework:${first}`, `urn:sf-retry:${second}`]));
      expect(input.taskVersion).toBe(w.store.rows.get(second)!.snapshot.admission.input.taskVersion);
      // The grant for the revised text carries over; the earlier text's grant does not.
      expect(w.store.rows.get(third)!.snapshot.readyApproval).toEqual(w.store.rows.get(second)!.snapshot.readyApproval);
      if (readyLabel) expect(w.store.rows.get(third)!.snapshot.readyApproval).not.toEqual(w.store.rows.get(first)!.snapshot.readyApproval);
      expect(w.events(1).filter(e => e.type === 'admission_rejected')).toEqual([]);
      await w.finishCoding(third, 'passed'); await w.tick(); await w.tick();
      expect(prs(w).filter(p => p.state === 'open').map(p => p.headRefName)).toEqual([`sf/issue-1/${first}`]);
      await healthy(w);
    }
  });
  it('names the open pull request as the reason when neither rework nor retry can start', async () => {
    const w = new World({ merging: true, rework: true, maxRetries: 2 }); w.open(1); await w.tick();
    const first = execution(w, 1);
    await w.finishCoding(first, 'passed'); await w.tick(); await w.tick();
    const pr = prs(w)[0]!.number;
    await w.mergePass(); w.moveBase(); w.conflictingHeads.add(w.pulls.get(pr)!.head);
    await w.mergePass(); await w.mergePass();
    await w.tick(); await w.tick();
    const second = execution(w, 1); expect(second).not.toBe(first);
    // Rework is switched off before the rework attempt fails: no rework applies any more, and a plain retry may not start
    // while the pull request of the first attempt is open.
    w.cfg.execution.rework = false;
    w.timeOut(second); await w.tick(); await w.tick();
    expect(w.events(1).flatMap(e => e.type === 'intent' ? [e] : [])).toHaveLength(2);
    expect(w.statusComments(1)[0]).toContain('RETRY_BLOCKED_BY_OPEN_PR');
    expect(w.statusComments(1)[0]).toContain('Merge or close the open pull request');
    const [entry] = queueEntries(await w.github.snapshot(), w.cfg, (await w.tick()).report!, w.github.repository, new Map(), w.now);
    expect(entry).toMatchObject({ stage: 'failed', reason: 'RETRY_BLOCKED_BY_OPEN_PR' });
    expect(entry!.pullRequests).toEqual([`https://github.com/${w.github.repository}/pull/${pr}`]);
  });
  it('leaves a pull request the review asked to change to a person when rework is off, or its attempts are used up', async () => {
    for (const options of [{ merging: true }, { merging: true, rework: true, maxRetries: 0 }]) {
      const w = new World(options); w.open(1); await w.tick();
      await w.finishCoding(execution(w, 1), 'passed'); await w.tick(); await w.tick();
      w.refusedHeads.add(w.pulls.get(prs(w)[0]!.number)!.head);
      await w.mergePass(); await w.mergePass(); await w.tick(); await w.tick();
      expect(w.events(1).filter(e => e.type === 'intent')).toHaveLength(1);
      expect(w.status(1)).toEqual(['awaiting-pr']);
      expect(w.factoryMerges).toEqual([]);
    }
  });
  it('never merges the draft of a failed validation, and a failed check of the updated head stops the merge', async () => {
    const w = new World({ merging: true }); w.open(1); w.open(2); await w.tick();
    await w.finishCoding(execution(w, 1), 'failed'); await w.tick(); await w.tick();
    await w.mergePass(); await w.mergePass();
    expect(w.pulls.get(prs(w)[0]!.number)!.draft).toBe(true); expect(w.factoryMerges).toEqual([]); expect(w.status(1)).toEqual(['blocked']);
    await w.finishCoding(execution(w, 2), 'passed'); await w.tick();
    const pr = prs(w)[1]!.number; await w.mergePass(); w.moveBase(); await w.mergePass(); w.completeChecks(pr, 'failure');
    await w.mergePass(); await w.mergePass(); expect(w.factoryMerges).toEqual([]); expect(w.issue(2).state).toBe('open');
    await healthy(w);
  });
});

describe('lifecycle rules hold for arbitrary sequences of events', () => {
  const modes: [string, WorldOptions][] = [
    ['no gate', {}], ['ready label', { readyLabel: true }], ['human gate', { humanGate: true }], ['two workers, ready label', { readyLabel: true, maxParallelWorkers: 2 }],
    ['ready label, pull requests that close the task', { readyLabel: true, pullRequests: 'closing' }], ['no gate, pull requests that reference the task', { pullRequests: 'referencing' }],
    ['rework, no gate', { rework: true }], ['merging, ready label', { merging: true, readyLabel: true }], ['merging with rework', { merging: true, rework: true }], ['rework, ready label', { rework: true, readyLabel: true }], ['rework, ready label, two workers', { rework: true, readyLabel: true, maxParallelWorkers: 2 }],
  ];
  for (const [name, options] of modes) it(name, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const { world, violations } = await explore(options, seed, (options.merging ? 80 : 40) + seed % 30);
      if (violations.length) failures.push(`seed ${seed}: ${violations.join('; ')}\n${failures.length ? '' : world.log.join('\n')}`);
    }
    expect(failures.slice(0, 5), `${failures.length} of ${seeds} sequences violate a rule`).toEqual([]);
  }, 120000 + seeds * 400);
});
