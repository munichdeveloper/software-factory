/** Shared by the scenario test files; not a test file itself. */
import { describe, expect, it } from 'vitest';
import { World, bot, type Tick, type WorldOptions } from './scenario-world.js';

/**
 * Rules that must hold once the surroundings are healthy again and the Manager had time to reconcile.
 * They describe the lifecycle as a whole; every sequence of events below is checked against them.
 */
export async function settle(world: World): Promise<string[]> {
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

/** The random search, spread over several test files (`scenarios-sequences-*.test.ts`) so that they run in parallel. */
export function describeSequences(modes: [string, WorldOptions][]) {
  describe('lifecycle rules hold for arbitrary sequences of events', () => {
    for (const [name, options] of modes) it(name, async () => {
      const failures: string[] = [];
      for (let seed = 1; seed <= seeds; seed++) {
        const { world, violations } = await explore(options, seed, (options.merging ? 80 : 40) + seed % 30);
        if (violations.length) failures.push(`seed ${seed}: ${violations.join('; ')}\n${failures.length ? '' : world.log.join('\n')}`);
      }
      expect(failures.slice(0, 5), `${failures.length} of ${seeds} sequences violate a rule`).toEqual([]);
    }, 120000 + seeds * 400);
  });
}
