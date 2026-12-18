import { describe, expect, it } from 'vitest';
import { reconstruct } from '../src/state/reconstruct.js';
import { World } from './scenario-world.js';

const code = 'EXECUTOR_WRAPPER_RELEASE_MISMATCH';
async function task(w: World) {
  const observations = await w.controller.observations([...w.store.rows.keys()]);
  return reconstruct({ ...structuredClone(w.github.state), runtimeExecutions: observations, readyIsGrant: false }, w.cfg, w.now)[0]!;
}

describe('a dispatch the runtime refused before an executor run existed', () => {
  it('uses no attempt, waits for the backoff and then starts again without the ready label as grant', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'none'; w.open(1); await w.tick();
    const first = w.running()[0]!.snapshot.admission.input.executionId;
    w.refuseDispatch(first, code); await w.tick();
    const refused = await task(w);
    expect(refused.attemptsUsed).toBe(0);
    expect(refused.executions.find(e => e.input.executionId === first)?.rejected).toBe(code);
    expect(refused.refusal).toMatchObject({ code, refusals: 1, waiting: true });
    expect(w.running()).toHaveLength(0);
    w.advance(16); await w.tick();
    expect(w.running()).toHaveLength(1);
    expect(w.running()[0]!.snapshot.admission.input.executionId).not.toBe(first);
    expect((await task(w)).attemptsUsed).toBe(1);
  });
  it('is an attempt once a dispatch was claimed, or for a code that only arises once executor runs exist', async () => {
    for (const [failure, claimed] of [[code, true], ['EXECUTOR_RUN_CONFLICT', false], ['MULTIPLE_EXECUTOR_RUNS', false]] as const) {
      const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'none'; w.open(1); await w.tick();
      const first = w.running()[0]!.snapshot.admission.input.executionId;
      if (claimed) w.store.dispatched.add(first);
      w.refuseDispatch(first, failure); await w.tick();
      const ran = await task(w);
      expect(ran.executions.find(e => e.input.executionId === first)?.rejected).toBeUndefined();
      // The failed attempt counts, and its retry may already have started in the same tick: every execution is an attempt.
      expect(ran.executions.some(e => e.rejected)).toBe(false);
      expect(ran.attemptsUsed).toBe(ran.executions.length);
      expect(ran.attemptsUsed).toBeGreaterThanOrEqual(1);
      expect(ran.refusal).toBeUndefined();
    }
  }, 30_000);
  it('is an attempt when a worker result only claims it', async () => {
    const w = new World({ readyLabel: true }); w.cfg.autonomy.startGrant = 'none'; w.open(1); await w.tick();
    const first = w.running()[0]!.snapshot.admission.input.executionId;
    await w.finish(first, 'failed', code, `dispatch_failed: the executor run was not dispatched (${code}).`); await w.tick();
    const claimed = await task(w);
    expect(claimed.executions.find(e => e.input.executionId === first)?.rejected).toBeUndefined();
    expect(claimed.attemptsUsed).toBeGreaterThanOrEqual(1);
    expect(claimed.refusal).toBeUndefined();
  });
});
