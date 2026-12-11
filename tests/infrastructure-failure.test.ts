import { describe, expect, it, vi } from 'vitest';
import { dependenciesStep, failedBeforeAgent, failedDependencies } from '../src/runtime/coding-executor.js';
import { statusComment } from '../src/manager/status.js';
import { dependenciesFailureCode, freeInfrastructureFailures, infrastructureFailureCode, infrastructureFailureSummary, reconstruct } from '../src/state/reconstruct.js';
import { World } from './scenario-world.js';

const step = (name: string, conclusion: string | null) => ({ name, conclusion });
const ok = (name: string) => ({ name, conclusion: 'success', runner_id: 1, steps: [step('Set up job', 'success')] });
const code = (...steps: { name: string; conclusion: string | null }[]) => ({ name: 'code / code', conclusion: 'failure', runner_id: 2, steps });
const harness = (conclusion: string) => step('Run ./.runtime/harness', conclusion);
const setupFailed = [
  '##[end-action id=agent.prepare;outcome=success;conclusion=success;duration_ms=70]',
  "chmod: cannot access '/home/runner/work': No such file or directory",
  '##[end-action id=agent.account;outcome=failure;conclusion=failure;duration_ms=76]',
  '##[end-action id=agent.__openai_codex-action;outcome=skipped;conclusion=skipped;duration_ms=0]',
  '##[end-action id=agent.__run_6;outcome=skipped;conclusion=skipped;duration_ms=0]',
].join('\n');
const agentFailed = [
  '##[end-action id=agent.account;outcome=success;conclusion=success;duration_ms=76]',
  '##[end-action id=agent.__openai_codex-action;outcome=failure;conclusion=failure;duration_ms=90000]',
].join('\n');

describe('a coding run that failed before the agent started', () => {
  it('is recognized from a job GitHub never ran, a setup step before the harness, or a failed harness setup step', async () => {
    const never = async () => { throw new Error('log not needed'); };
    expect(await failedBeforeAgent([{ name: 'code / validate', conclusion: 'failure', runner_id: null, steps: [] }], never)).toBe(true);
    expect(await failedBeforeAgent([ok('code / validate'), code(step('Set up job', 'success'), step('Prepare locked npm dependencies', 'failure'), harness('skipped'))], never)).toBe(true);
    expect(await failedBeforeAgent([ok('code / validate'), code(step('Set up job', 'success'), harness('failure'))], async () => setupFailed)).toBe(true);
  });
  it('counts as an attempt whenever the agent ran or the evidence is missing', async () => {
    const run = [ok('code / validate'), code(step('Set up job', 'success'), harness('failure'))];
    expect(await failedBeforeAgent(run, async () => agentFailed)).toBe(false);
    expect(await failedBeforeAgent(run, async () => null)).toBe(false);
    expect(await failedBeforeAgent(run, async () => 'no markers at all')).toBe(false);
    expect(await failedBeforeAgent([ok('code / validate'), code(step('Set up job', 'success'), harness('success'), step('Run actions/upload-artifact', 'failure'))], async () => setupFailed)).toBe(false);
    expect(await failedBeforeAgent([{ ...ok('code / validate'), conclusion: 'failure', steps: [step('Validate immutable runtime references', 'failure')] }], async () => setupFailed)).toBe(false);
    expect(await failedBeforeAgent([ok('code / validate'), ok('code / code')], async () => setupFailed)).toBe(false);
  });
});

async function failures(count: number, error: string, changes = true) {
  // A failed run is retried under the grant that admitted it, as long as the budget allows. Between the runs the base
  // moves on and the pause after runs without a result passes, so the loop check (#675) holds none of them back.
  const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
  for (let i = 0; i < count; i++) {
    const id = w.running()[0]!.snapshot.admission.input.executionId;
    // The runtime stamps the result with the wall clock; it must agree with the world's clock for the pause to be measured.
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(w.now);
    try { await w.finish(id, 'failed', error, infrastructureFailureSummary); } finally { vi.useRealTimers(); }
    if (changes) { w.github.state.baseCommit = `${i}`.repeat(40).slice(0, 40); w.advance(400); }
    await w.tick(); await w.tick();
  }
  const observations = await w.controller.observations([...w.store.rows.keys()]);
  return { w, task: reconstruct({ ...structuredClone(w.github.state), runtimeExecutions: observations, readyIsGrant: true }, w.cfg, w.now)[0]!, cfg: w.cfg };
}

describe('a coding run whose locked npm dependencies could not be installed', () => {
  it('is recognized from the failed dependency step of the code job', () => {
    expect(failedDependencies([ok('code / validate'), code(step('Set up job', 'success'), step(dependenciesStep, 'failure'), harness('skipped'))])).toBe(true);
    expect(failedDependencies([ok('code / validate'), code(step('Set up job', 'success'), step('Prepare locked npm dependencies', 'failure'))])).toBe(false);
    expect(failedDependencies([ok('code / validate'), code(step('Set up job', 'success'), harness('failure'))])).toBe(false);
    expect(failedDependencies([{ ...ok('code / validate'), conclusion: 'failure' }, code(step(dependenciesStep, 'failure'))])).toBe(false);
    expect(failedDependencies([ok('code / validate'), ok('code / code')])).toBe(false);
  });
  it('spends an attempt, unlike a runner failure', async () => {
    const { task } = await failures(2, dependenciesFailureCode);
    const ended = task.executions.filter(e => e.result);
    expect(ended.some(e => e.infrastructure)).toBe(false);
    expect(task.attemptsUsed).toBe(3);
  });
});

describe('the retry budget', () => {
  it('spends no attempt on runs that failed before the agent started, up to the free allowance', async () => {
    const { task, cfg } = await failures(2, infrastructureFailureCode);
    const ended = task.executions.filter(e => e.result);
    expect(ended).toHaveLength(2);
    expect(ended.every(e => e.infrastructure)).toBe(true);
    // Only the third run, which is running now, is an attempt.
    expect(task.attemptsUsed).toBe(1);
    const text = statusComment({ ...task, executions: ended, latest: ended[1], attemptsUsed: 0 }, cfg, { repository: 'owner/target', readyIsGrant: true });
    expect(text).toContain(`The last run failed before the agent started (\`${infrastructureFailureCode}\`)`);
    expect(text).toContain('costs no attempt (0 of 3 used)');
  });
  it('starts again after each one, and counts them once the allowance is used up, so a setup step that always fails still ends', async () => {
    const { task, w } = await failures(freeInfrastructureFailures + 1, infrastructureFailureCode);
    expect(task.executions.filter(e => e.result)).toHaveLength(freeInfrastructureFailures + 1);
    expect(task.executions.filter(e => e.infrastructure)).toHaveLength(freeInfrastructureFailures);
    // The failure beyond the allowance and the run now started are attempts.
    expect(task.attemptsUsed).toBe(2);
    expect(w.status(1)).toEqual(['running']);
  });
  it('holds a third run after two equal failures on an unchanged input, and runs it once the base moves on (#675)', async () => {
    const { task, w } = await failures(2, dependenciesFailureCode, false);
    expect(task.loop).toMatchObject({ kind: 'result', reason: 'loop_detected', waiting: true });
    expect(w.running()).toEqual([]);
    w.github.state.baseCommit = 'f'.repeat(40); await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
  });
  it('pauses after two runs in a row without a result, then starts again (#675)', async () => {
    const { task, w } = await failures(2, infrastructureFailureCode, false);
    expect(task.loop).toMatchObject({ kind: 'pause', runs: 2, waiting: true });
    expect(w.running()).toEqual([]);
    w.advance(16); await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(1);
  });
  it('still counts every other failure', async () => {
    const { task } = await failures(3, 'Inspect the scoped executor run');
    expect(task.attemptsUsed).toBe(3);
    expect(task.desiredStatus).toBe('failed');
  });
});

describe('escalation to workers.coding.retryAgents', () => {
  const intents = (w: World) => w.events(1).flatMap(e => e.type === 'intent' ? [e.input.contextReferences] : []);
  const world = async () => {
    const w = new World({ readyLabel: true, coding: true });
    w.cfg.workers.coding = { ...(w.cfg.workers.coding as object), retryAgents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }] } as typeof w.cfg.workers.coding;
    w.open(1); w.grant(1); await w.tick(); return w;
  };
  const fail = async (w: World, error: string) => {
    const id = w.running()[0]!.snapshot.admission.input.executionId;
    await w.finish(id, 'failed', error, error === infrastructureFailureCode ? infrastructureFailureSummary : 'Isolated coding executor failed'); await w.tick(); await w.tick();
  };
  it('keeps the regular agents after a runner failure and escalates once the agent itself failed', async () => {
    const w = await world();
    await fail(w, infrastructureFailureCode);
    expect(intents(w)[1]).not.toContain('urn:sf-escalate');
    await fail(w, 'Inspect the scoped executor run');
    expect(intents(w)[2]).toContain('urn:sf-escalate');
    // A later runner failure does not undo the escalation: the agent already failed once on this task version.
    await fail(w, infrastructureFailureCode);
    expect(intents(w)[3]).toContain('urn:sf-escalate');
  });
  it('adds no marker without retryAgents', async () => {
    const w = new World({ readyLabel: true, coding: true }); w.open(1); w.grant(1); await w.tick();
    await fail(w, 'Inspect the scoped executor run');
    expect(intents(w)[1]).not.toContain('urn:sf-escalate');
  });
});
