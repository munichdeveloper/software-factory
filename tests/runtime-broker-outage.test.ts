import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunSnapshot } from '../src/runtime/contract.js';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  gateApproved: vi.fn(), authorize: vi.fn(), execute: vi.fn(), publish: vi.fn(), condition: vi.fn(), heartbeat: vi.fn(),
}));
vi.mock('@temporalio/workflow', () => {
  class ApplicationFailure extends Error { constructor(message: string, public type: string, public details: unknown[] = []) { super(message); } }
  class ActivityFailure extends Error { constructor(public cause: Error) { super('Activity task failed'); } }
  return {
    ApplicationFailure, ActivityFailure,
    defineQuery: (name: string) => name, defineSignal: (name: string) => name,
    setHandler: (name: string, fn: (...args: unknown[]) => unknown) => fake.handlers.set(name, fn),
    proxyActivities: () => fake, condition: (fn: () => boolean, ms?: number) => fake.condition(fn, ms),
  };
});
vi.mock('@temporalio/activity', async original => ({ ...await original<typeof import('@temporalio/activity')>(), Context: { current: () => ({ heartbeat: fake.heartbeat }) } }));
import { ApplicationFailure as ActivityError } from '@temporalio/activity';
import { ActivityFailure, ApplicationFailure } from '@temporalio/workflow';
import { factoryExecution } from '../src/runtime/workflow.js';
import { brokerClient, brokerUnreachableType, createActivities } from '../src/runtime/worker.js';
import { hash } from '../src/state/identity.js';
import { snapshotSchema } from '../src/runtime/contract.js';

const down = () => new ActivityFailure(new (ApplicationFailure as unknown as new (m: string, t: string) => Error)('fetch failed', brokerUnreachableType) as never);
const refused = () => new ActivityFailure(new Error('STALE_SNAPSHOT') as never);
const snapshot = { requireHumanGate: false, admission: { input: { limits: { timeoutMinutes: 30 } } } } as RunSnapshot;
const result = { status: 'success' };
let clock: number, waits: number[];
/** The broker is away for `ms` from the first call of `activity` (its `skip` earlier calls succeed). */
const outage = (activity: typeof fake.authorize, ms: number, skip = 0) => {
  let calls = 0, back: number | undefined;
  activity.mockImplementation(async (_s, _b, value) => {
    if (calls++ >= skip) { back ??= clock + ms; if (clock < back) throw down(); }
    return value;
  });
};
beforeEach(() => {
  clock = 1_000_000; waits = [];
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  fake.handlers.clear(); fake.gateApproved.mockReset().mockResolvedValue(true); fake.authorize.mockReset().mockResolvedValue(undefined);
  fake.execute.mockReset().mockResolvedValue(result); fake.publish.mockReset().mockImplementation(async (_s, _b, value) => value);
  fake.condition.mockReset().mockImplementation(async (_fn, ms: number) => { waits.push(ms); clock += ms; });
  fake.heartbeat.mockReset();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the workflow waits for an unreachable broker (software-factory#1007)', () => {
  it.each([
    ['authorize before the run', () => outage(fake.authorize, 60000)],
    ['authorize after the run', () => outage(fake.authorize, 60000, 1)],
    ['publish', () => outage(fake.publish, 60000)],
    ['gateApproved', () => { fake.gateApproved.mockReset(); outage(fake.gateApproved, 60000); fake.gateApproved.mockImplementation(async () => { if (clock < 1_060_000) throw down(); return true; }); }],
  ])('survives a minute without a broker at %s and publishes the one result', async (name, arrange) => {
    arrange();
    expect(await factoryExecution({ ...snapshot, requireHumanGate: name === 'gateApproved' }, 'binding')).toEqual(result);
    expect(fake.execute).toHaveBeenCalledTimes(1);
    expect(fake.publish.mock.results.length).toBeGreaterThan(0);
    expect(clock - 1_000_000).toBeGreaterThanOrEqual(60000);
    expect(Math.max(...waits)).toBe(15000);
  });
  it('does not wait for a refusal with a reason code', async () => {
    fake.publish.mockRejectedValue(refused());
    await expect(factoryExecution(snapshot, 'binding')).rejects.toThrow('Activity task failed');
    expect(fake.publish).toHaveBeenCalledTimes(1); expect(fake.condition).not.toHaveBeenCalled();
  });
  it('ends the wait on cancellation without publishing', async () => {
    outage(fake.authorize, 60000, 1);
    fake.condition.mockImplementation(async () => { fake.handlers.get('cancelRequested')!(); });
    expect(await factoryExecution(snapshot, 'binding')).toBeNull();
    expect(fake.publish).not.toHaveBeenCalled(); expect(fake.condition).toHaveBeenCalledTimes(1);
  });
  it('fails as before when the broker stays away for more than ten minutes', async () => {
    fake.publish.mockRejectedValue(down());
    await expect(factoryExecution(snapshot, 'binding')).rejects.toThrow('Activity task failed');
    expect(clock - 1_000_000).toBe(600000); expect(fake.execute).toHaveBeenCalledTimes(1);
  });
});

describe('execute waits for an unreachable broker', () => {
  const release = { factorySha: 'a'.repeat(40) };
  const run = async (broker: (operation: string) => Promise<unknown>) => {
    vi.restoreAllMocks(); vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    const value = { release, admission: { input: { worker: 'codex', limits: { timeoutMinutes: 30 } } } } as unknown as RunSnapshot;
    vi.spyOn(snapshotSchema, 'parse').mockReturnValue(value);
    const activities = createActivities({ release: release as never, bundlePath: '/unused', harnessEntrypoint: '/unused', harnessEntrypointHash: hash('') }, broker);
    const outcome = activities.execute(value, 'binding').then(v => ({ v }), (e: Error) => ({ e }));
    await vi.advanceTimersByTimeAsync(700000);
    return outcome;
  };
  const gone = () => ActivityError.nonRetryable('fetch failed', brokerUnreachableType);
  const finished = { contractVersion: '1.0', executionId: 'a'.repeat(32), issueNumber: 1, status: 'success', summary: 'done', artifacts: [], error: null, proposedActions: [] };
  it.each(['authorize', 'coding-execution'])('waits a minute at %s, heartbeating', async operation => {
    const broker = vi.fn(async (called: string) => {
      if (called === operation && Date.now() < 1_060_000) throw gone();
      return called === 'coding-execution' ? finished : { ok: true };
    });
    expect(await run(broker)).toEqual({ v: finished });
    expect(fake.heartbeat.mock.calls.length).toBeGreaterThan(5);
  });
  it('gives up after ten minutes and passes a refusal through at once', async () => {
    const broker = vi.fn(async (): Promise<unknown> => { throw gone(); });
    expect(await run(broker)).toMatchObject({ e: { type: brokerUnreachableType } });
    const tries = broker.mock.calls.length;
    expect(tries).toBeGreaterThan(40); expect(tries).toBeLessThan(50);
    const rejecting = vi.fn(async (): Promise<unknown> => { throw new Error('STALE_SNAPSHOT'); });
    expect(await run(rejecting)).toMatchObject({ e: { message: 'STALE_SNAPSHOT' } });
    expect(rejecting).toHaveBeenCalledTimes(1);
  });
});

describe('which broker answers count as unreachable', () => {
  const call = (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer));
    return brokerClient(new URL('http://127.0.0.1:8095'), 'test-token')('authorize', {} as RunSnapshot, 'binding').catch((error: unknown) => error);
  };
  const reply = (status: number, body: string) => async () => new Response(body, { status });
  const fails = (error: Error) => async (): Promise<Response> => { throw error; };
  afterEach(() => { vi.unstubAllGlobals(); });
  it('a refused or broken connection, a timeout and a gateway status without a reason code', async () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET']) {
      expect(await call(fails(new TypeError('fetch failed', { cause: { code } })))).toMatchObject({ type: brokerUnreachableType, message: 'fetch failed' });
    }
    expect(await call(fails(new DOMException('timed out', 'TimeoutError')))).toMatchObject({ type: brokerUnreachableType });
    for (const status of [502, 503, 504]) expect(await call(reply(status, 'proxy error'))).toMatchObject({ type: brokerUnreachableType, message: 'BROKER_REJECTED_OR_UNAVAILABLE' });
  });
  it('not a refusal with a reason code, any other status or a failure without a connection code', async () => {
    for (const [status, body, message] of [[503, '{"reason":"STALE_SNAPSHOT"}', 'STALE_SNAPSHOT'], [500, 'error', 'BROKER_REJECTED_OR_UNAVAILABLE']] as const) {
      const error = await call(reply(status, body));
      expect(error).toMatchObject({ message }); expect(error).not.toBeInstanceOf(ActivityError);
    }
    expect(await call(fails(new TypeError('fetch failed', { cause: new Error('unexpected redirect') })))).not.toBeInstanceOf(ActivityError);
  });
});
