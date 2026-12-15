import { describe, expect, it, vi } from 'vitest';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { RuntimeHttpClient } from '../src/runtime/client.js';
import { RuntimeAdmissionRejected, type RuntimeObservation, type WorkerRuntimePort } from '../src/runtime/contract.js';
import { clock, config, issue, MemoryGitHub } from './helpers.js';
import { decodeEvent } from '../src/state/events.js';

function fixture() {
  const github = new MemoryGitHub(), cfg = config(); cfg.execution.engine = 'temporal'; github.state.issues.push(issue());
  const observations: RuntimeObservation[] = [];
  const start = vi.fn<WorkerRuntimePort['start']>(async admission => {
    const observation: RuntimeObservation = { issueNumber: 1, executionId: admission.input.executionId, workflowId: `sf-42-${admission.input.executionId}`,
      runId: '00000000-0000-4000-8000-000000000001', status: 'running', phase: 'awaiting-approval', binding: 'a'.repeat(64), createdAt: clock.toISOString(), result: null };
    observations.push(observation); return observation;
  });
  const runtime: WorkerRuntimePort = { start, observations: async ids => observations.filter(r => ids.includes(r.executionId)), cancel: vi.fn(async () => {}) };
  const run = (now = clock) => new Manager(github, cfg, new StaticPlanner(), { correlationId: 'runtime-test', workerRuntime: runtime, now: () => now }).run();
  return { github, cfg, runtime, start, observations, run };
}
const at = (minutes: number) => new Date(clock.getTime() + minutes * 60000);
const events = (f: ReturnType<typeof fixture>, type: string) => (f.github.state.comments.get(1) ?? [])
  .map(c => decodeEvent(c, f.cfg.manager.trustedActors)?.data).filter(d => d?.type === type);
describe('regular Factory manager on Temporal', () => {
  it('persists an intent and actual Temporal receipt; never dispatches GitHub Actions', async () => {
    const f = fixture(); expect((await f.run()).errors).toEqual([]);
    expect(f.start).toHaveBeenCalledOnce(); expect(f.github.dispatches).toBe(0);
    expect(f.github.state.issues[0]!.labels).toContain('harness:awaiting-approval');
    const events = (f.github.state.comments.get(1) ?? []).map(c => decodeEvent(c, f.cfg.manager.trustedActors));
    expect(events.map(e => e?.data.type)).toContain('temporal_receipt');
    expect(events.find(e => e?.data.type === 'temporal_receipt')?.data).toMatchObject({ runId: f.observations[0]!.runId });
  });
  it.each(['READY_APPROVAL_REQUIRED', 'EXECUTOR_WRAPPER_RELEASE_MISMATCH'])('closes an allowed start the runtime refuses before the intent with %s, once', async code => {
    const f = fixture(); f.runtime.preflight = vi.fn(async () => { throw new RuntimeAdmissionRejected(code); });
    await f.run(); await f.run(new Date(clock.getTime() + 60000));
    expect(f.start).not.toHaveBeenCalled();
    const decisions = (f.github.state.comments.get(1) ?? []).map(c => decodeEvent(c, f.cfg.manager.trustedActors)?.data)
      .filter(d => d?.type === 'decision' && JSON.parse(d.action).kind === 'start_worker');
    expect(decisions.map(d => d?.type === 'decision' && [d.outcome, d.reason])).toEqual([['allow', expect.any(String)], ['refused', code]]);
  });
  it('keeps an open human gate across long pauses without worker timeout or redispatch', async () => {
    const f = fixture(); await f.run(); const report = await f.run(new Date(clock.getTime() + 7 * 86400000));
    expect(report.errors).toEqual([]); expect(f.start).toHaveBeenCalledOnce(); expect(f.runtime.cancel).not.toHaveBeenCalled();
    const task = reconstruct({ ...f.github.state, runtimeExecutions: f.observations }, f.cfg, new Date(clock.getTime() + 7 * 86400000))[0]!;
    expect(task.desiredStatus).toBe('awaiting-approval'); expect(task.latest).toMatchObject({ active: true, timedOut: false, ambiguous: false });
  });
  it('fails closed when a Temporal repository has no runtime client', async () => {
    const f = fixture(); await expect(new Manager(f.github, f.cfg, new StaticPlanner(), { correlationId: 'missing' }).run()).rejects.toThrow('Temporal runtime is required');
    expect(f.github.dispatches).toBe(0); expect(f.github.mutations).toEqual([]);
  });
  it('fails closed on an unavailable observer before starting additional work', async () => {
    const f = fixture(); f.runtime.observations = async () => { throw new Error('unavailable'); };
    await expect(f.run()).rejects.toThrow('unavailable'); expect(f.start).not.toHaveBeenCalled(); expect(f.github.dispatches).toBe(0);
  });
  it('reconciles a completed runtime result through the original lifecycle and journal', async () => {
    const f = fixture(); await f.run(); const r = f.observations[0]!;
    r.status = 'completed'; r.phase = 'completed'; r.result = { contractVersion: '1.0', executionId: r.executionId, issueNumber: 1, status: 'success', summary: 'Completed by pinned runtime', artifacts: [], error: null, proposedActions: [] };
    await f.run(); expect(f.start).toHaveBeenCalledOnce(); expect(f.github.state.issues[0]!.labels).toContain('harness:awaiting-pr');
    expect((f.github.state.comments.get(1) ?? []).some(c => decodeEvent(c, f.cfg.manager.trustedActors)?.data.type === 'result')).toBe(true);
  });
  it('does not cancel a run in validation past its coding limit before the overall limit, then cancels it and reports the phase', async () => {
    const f = fixture(); await f.run(); const r = f.observations[0]!; r.phase = 'running'; r.validated = true;
    f.runtime.stage = vi.fn(async () => 'validation' as const);
    const coding = f.cfg.execution.workerTimeoutMinutes, overall = coding + 40 + f.cfg.execution.dispatchGraceMinutes;
    await f.run(at(coding + 1)); await f.run(at(overall - 1)); expect(f.runtime.cancel).not.toHaveBeenCalled();
    await f.run(at(overall + 1));
    expect(f.runtime.cancel).toHaveBeenCalledWith(r.executionId); expect(f.github.mutations.some(m => m.startsWith('cancel:'))).toBe(false);
    expect(events(f, 'timeout_cancelled')).toEqual([{ type: 'timeout_cancelled', executionId: r.executionId, phase: 'validation', elapsedMinutes: overall + 1, limitMinutes: overall }]);
    // Asking to cancel is not the end of the run: no result is written while it still runs.
    expect(events(f, 'result')).toEqual([]);
    expect(reconstruct({ ...f.github.state, runtimeExecutions: f.observations }, f.cfg, at(overall + 1))[0]!.executions[0]!.result).toBeUndefined();
    // Ended without a committed result (the runtime reports the stopped run): the result names the phase at cancel time.
    Object.assign(r, { status: 'failed', phase: 'running', result: { contractVersion: '1.0', executionId: r.executionId, issueNumber: 1, status: 'failed',
      summary: 'The run stopped before a result was committed (UNKNOWN_OR_CANCELLED_RUN).', artifacts: [], error: 'UNKNOWN_OR_CANCELLED_RUN', proposedActions: [] } });
    expect(reconstruct({ ...f.github.state, runtimeExecutions: f.observations }, f.cfg, at(overall + 2))[0]!.executions[0]!.result).toMatchObject({
      status: 'cancelled', error: 'EXECUTION_TIMEOUT', summary: `Cancelled: exceeded the overall execution limit of ${overall} min after ${overall + 1} min; phase at cancel time: validation` });
  });
  it.each([
    ['running', 'coding', 'coding'], ['running', null, 'unknown'], ['running', undefined, 'unknown'],
    ['starting', 'coding', 'dispatch wait'], ['authorizing', null, 'dispatch wait'],
  ] as const)('reports the phase at cancel time from the runtime phase %s and the executor stage %s as %s', async (phase, stage, expected) => {
    const f = fixture(); await f.run(); f.observations[0]!.phase = phase;
    const value = stage; if (value !== undefined) f.runtime.stage = vi.fn(async () => value);
    await f.run(at(81));
    expect(f.runtime.cancel).toHaveBeenCalledOnce(); expect(events(f, 'timeout_cancelled')).toMatchObject([{ phase: expected }]);
  });
  it.each([['publishing', 'validation'], ['running', 'collect']] as const)(
    'does not cancel a run past the overall limit whose work is done (runtime phase %s, executor stage %s): it is collected', async (phase, stage) => {
    // Actions completed while Temporal still runs (reads the result): cancelling would lose finished work (software-factory#356).
    const f = fixture(); await f.run(); f.observations[0]!.phase = phase;
    f.runtime.stage = vi.fn(async () => stage);
    await f.run(at(81));
    expect(f.runtime.cancel).not.toHaveBeenCalled(); expect(events(f, 'timeout_cancelled')).toEqual([]);
  });
  it('does not cancel a timed out run that completed between the snapshot and the cancellation, and collects its result', async () => {
    const f = fixture(); await f.run(); const r = f.observations[0]!; r.phase = 'running';
    const success = { contractVersion: '1.0' as const, executionId: r.executionId, issueNumber: 1, status: 'success' as const, summary: 'Validated change', artifacts: [], error: null, proposedActions: [] };
    // The run delivers its result exactly after the Manager decided to cancel it: only the check right before cancel sees that.
    const decided = () => (f.github.state.comments.get(1) ?? []).some(c => { const d = decodeEvent(c, f.cfg.manager.trustedActors)?.data;
      return d?.type === 'decision' && d.outcome === 'allow' && JSON.parse(d.action).kind === 'cancel_worker'; });
    const real = f.runtime.observations;
    f.runtime.observations = async ids => { if (decided()) Object.assign(r, { status: 'completed', phase: 'completed', result: success }); return real(ids); };
    await f.run(at(81));
    expect(decided()).toBe(true); expect(f.runtime.cancel).not.toHaveBeenCalled(); expect(events(f, 'timeout_cancelled')).toEqual([]);
    expect(reconstruct({ ...f.github.state, runtimeExecutions: f.observations }, f.cfg, at(82))[0]!.executions[0]!.result).toEqual(success);
  });
});
describe('runtime transport boundary', () => {
  it('rejects plaintext remote endpoints, URL credentials and missing identity', () => {
    for (const url of ['http://example.com','https://user:password@example.com','https://example.com/?token=x']) expect(() => new RuntimeHttpClient(url, 'x'.repeat(32), 42)).toThrow();
    expect(() => new RuntimeHttpClient('http://localhost:8095', '', 42)).toThrow();
    expect(() => new RuntimeHttpClient('http://localhost:8095', 'x'.repeat(32), NaN)).toThrow();
  });
  it('uses the fixed numeric repository identity and rejects malformed runtime facts', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('[]'));
    const client = new RuntimeHttpClient('https://runtime.example', 'x'.repeat(32), 42, fetcher);
    expect(await client.observations(['a'.repeat(32)])).toEqual([]);
    expect(String(fetcher.mock.calls[0]![0])).toBe('https://runtime.example/v1/repositories/42/observations');
    expect(fetcher.mock.calls[0]![1]?.redirect).toBe('error');
    fetcher.mockResolvedValueOnce(new Response('[{"executionId":"forged"}]'));
    await expect(client.observations([])).rejects.toThrow();
  });
  it('does not expose an upstream secret-bearing error body', async () => {
    const client = new RuntimeHttpClient('https://runtime.example','x'.repeat(32),42,async () => new Response('secret connection string', { status: 500 }));
    await expect(client.cancel('a'.repeat(32))).rejects.toThrow('Factory runtime request rejected or unavailable');
  });
});
