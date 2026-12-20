import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunSnapshot } from '../src/runtime/contract.js';
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  gateApproved: vi.fn(), authorize: vi.fn(), execute: vi.fn(), publish: vi.fn(),
  condition: vi.fn(), sleep: vi.fn(), options: [] as Record<string, unknown>[],
}));
vi.mock('@temporalio/workflow', () => {
  class ApplicationFailure extends Error { constructor(message: string, public type: string, public details: unknown[]) { super(message); } }
  class ActivityFailure extends Error { constructor(public cause: Error) { super('Activity task failed'); } }
  return {
  ApplicationFailure, ActivityFailure, sleep: (ms: number) => fake.sleep(ms),
  defineQuery: (name: string) => name, defineSignal: (name: string) => name,
  setHandler: (name: string, fn: (...args: unknown[]) => unknown) => fake.handlers.set(name, fn),
  proxyActivities: (options: Record<string, unknown>) => { fake.options.push(options); return fake; }, condition: (fn: () => boolean, ms?: unknown) => fake.condition(fn, ms),
}; });
import { ActivityFailure, ApplicationFailure } from '@temporalio/workflow';
import { factoryExecution } from '../src/runtime/workflow.js';
const limited = (reset: number | null) => new ActivityFailure(new ApplicationFailure('GITHUB_RATE_LIMITED', 'GITHUB_RATE_LIMITED', [reset]) as never);
const snapshot = { requireHumanGate: true, admission: { input: { limits: { timeoutMinutes: 1 } } } } as RunSnapshot;
beforeEach(() => {
  fake.options.length = 0; fake.handlers.clear(); fake.gateApproved.mockReset().mockResolvedValue(true); fake.authorize.mockReset().mockResolvedValue(undefined);
  fake.execute.mockReset().mockResolvedValue({ status: 'success' }); fake.publish.mockReset().mockImplementation(async (_s, _b, result) => result);
  fake.condition.mockReset().mockResolvedValue(undefined); fake.sleep.mockReset().mockResolvedValue(undefined);
});
describe('execute activity configuration', () => {
  const executeOptions = async (worker: string) => {
    await factoryExecution({ ...snapshot, admission: { input: { worker, limits: { timeoutMinutes: 30 } } } } as unknown as RunSnapshot, 'binding');
    return fake.options.find(o => 'heartbeatTimeout' in o)!;
  };
  it('heartbeats every worker so a worker restarted by a deploy is noticed within minutes', async () => {
    for (const worker of ['claude', 'codex']) expect((await executeOptions(worker)).heartbeatTimeout).toBe('45 seconds');
  });
  it('does not retry a Claude run (an interrupted run is no attempt, the planner starts it again)', async () => {
    expect((await executeOptions('claude')).retry).toMatchObject({ maximumAttempts: 1 });
    fake.options.length = 0;
    expect((await executeOptions('codex')).retry).toMatchObject({ maximumAttempts: 5 });
  });
});
describe('durable workflow control rules', () => {
  it('checks broker approval and authorization before work and again before publication', async () => {
    const result = await factoryExecution(snapshot, 'binding'); expect(result).toEqual({ status: 'success' });
    expect(fake.authorize).toHaveBeenCalledTimes(2); expect(fake.handlers.get('factoryState')!()).toMatchObject({ phase: 'completed', binding: 'binding' });
  });
  it('does not treat a wake-up signal or forged actor payload as permission', async () => {
    fake.gateApproved.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    fake.condition.mockImplementation(async () => { expect(fake.execute).not.toHaveBeenCalled(); fake.handlers.get('approvalChanged')!({ actor: 'forged' }); });
    await factoryExecution(snapshot, 'binding'); expect(fake.gateApproved).toHaveBeenCalledTimes(2);
  });
  it('cancels a waiting gate without invoking the Harness or publisher', async () => {
    fake.gateApproved.mockResolvedValue(false); fake.condition.mockImplementation(async () => { fake.handlers.get('cancelRequested')!(); });
    expect(await factoryExecution(snapshot, 'binding')).toBeNull(); expect(fake.execute).not.toHaveBeenCalled(); expect(fake.publish).not.toHaveBeenCalled();
    expect(fake.handlers.get('factoryState')!()).toMatchObject({ phase: 'cancelled' });
  });
  it('blocks publication if approval was revoked while the worker ran', async () => {
    fake.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'));
    await expect(factoryExecution(snapshot, 'binding')).rejects.toThrow('revoked'); expect(fake.publish).not.toHaveBeenCalled();
  });
  it('stops after work if a cancellation arrived and supports gates disabled by reviewed policy', async () => {
    fake.execute.mockImplementation(async () => { fake.handlers.get('cancelRequested')!(); return { status: 'success' }; });
    expect(await factoryExecution({ ...snapshot, requireHumanGate: false }, 'binding')).toBeNull();
    expect(fake.gateApproved).not.toHaveBeenCalled(); expect(fake.publish).not.toHaveBeenCalled();
  });
  it('waits for the reset time after a rate-limit failure at publication and publishes the finished run without executing again', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fake.publish.mockRejectedValueOnce(limited(1_000_000 + 600000));
    const result = await factoryExecution(snapshot, 'binding');
    expect(result).toEqual({ status: 'success' });
    expect(fake.execute).toHaveBeenCalledTimes(1); expect(fake.publish).toHaveBeenCalledTimes(2);
    expect(fake.condition).toHaveBeenCalledTimes(1); expect(fake.condition.mock.calls[0]![1]).toBe(605000);
    vi.restoreAllMocks();
  });
  it('ends a rate-limit wait on cancellation and neither authorizes nor publishes afterwards', async () => {
    fake.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(limited(null));
    fake.condition.mockImplementation(async () => { fake.handlers.get('cancelRequested')!(); });
    expect(await factoryExecution({ ...snapshot, requireHumanGate: false }, 'binding')).toBeNull();
    expect(fake.authorize).toHaveBeenCalledTimes(2); expect(fake.publish).not.toHaveBeenCalled();
    expect(fake.handlers.get('factoryState')!()).toMatchObject({ phase: 'cancelled' });
  });
  it('waits at most four times per run in total, across authorization and publication', async () => {
    fake.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(limited(null)).mockRejectedValueOnce(limited(null)).mockResolvedValue(undefined);
    fake.publish.mockRejectedValue(limited(null));
    await expect(factoryExecution({ ...snapshot, requireHumanGate: false }, 'binding')).rejects.toThrow('Activity task failed');
    expect(fake.condition).toHaveBeenCalledTimes(4); expect(fake.publish).toHaveBeenCalledTimes(3);
  });
  it('fails publication as before for any other failure, a 403 that is not a rate limit included', async () => {
    fake.publish.mockRejectedValueOnce(new ActivityFailure(new Error('GITHUB_HTTP_403') as never));
    await expect(factoryExecution(snapshot, 'binding')).rejects.toThrow('Activity task failed');
    expect(fake.condition).not.toHaveBeenCalled(); expect(fake.publish).toHaveBeenCalledTimes(1);
  });
});
