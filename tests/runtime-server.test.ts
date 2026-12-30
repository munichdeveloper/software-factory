import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { blockedReason, runtimeServer, type RuntimeBinding } from '../src/runtime/server.js';
import { brokerReason } from '../src/runtime/worker.js';
import type { RuntimeStore } from '../src/runtime/store.js';
import type { RemoteRunnerPool } from '../src/runtime/runners.js';
import { config, MemoryGitHub } from './helpers.js';
import { StaticPlanner } from '../src/llm/provider.js';

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))); });
async function fixture(merge?: { start: ReturnType<typeof vi.fn>; errors?: string[] }, nudge?: (repositoryId: number) => boolean) {
  const cfg = config(), github = new MemoryGitHub(); cfg.execution.engine = 'temporal';
  const controller = { observations: vi.fn(async () => []), gateApproved: vi.fn(async () => false), authorize: vi.fn(async () => ({})),
    publish: vi.fn(), gate: vi.fn(async () => {}), cancel: vi.fn(async () => {}), start: vi.fn(), deployment: vi.fn(async () => ({ workerReady: true })) };
  const repository = { repositoryId: 42, github, config: async () => cfg };
  const store = { list: vi.fn(async () => []), events: vi.fn(async () => [{ key: 'run_failed:x', type: 'run_failed', issueNumber: 7 }]), findings: vi.fn(async () => [{ key: 'run_stuck:7:x', kind: 'run_stuck', issueNumber: 7 }]), locked: vi.fn(async (_r: number, _id: string, work: () => Promise<unknown>) => work()),
    tryLocked: vi.fn(async (_r: number, _id: string, work: () => Promise<unknown>) => work()) };
  const managerToken = 'm'.repeat(32), workerToken = 'w'.repeat(32);
  const server = runtimeServer({ managerToken, workerToken, bindings: [{ repository, controller, planner: new StaticPlanner(), merge } as unknown as RuntimeBinding], store: store as unknown as RuntimeStore, ...(nudge ? { nudge } : {}) });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
  const call = (path: string, body?: unknown, token = managerToken, method?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { call, controller, managerToken, workerToken, cfg, store };
}
describe('private runtime HTTP boundaries', () => {
  it('nudges the repository right after a booked result with a pull request, and not without one (#919)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const nudge = vi.fn((id: number) => id === 42), f = await fixture(undefined, nudge);
    const snapshot = { version: 1, repositoryId: 42, repository: 'owner/target',
      release: { factorySha: 'a'.repeat(40), harnessSha: 'b'.repeat(40), workflowHash: 'c'.repeat(64), deploymentName: 'sf-coding', buildId: 'v1', taskQueue: 'sf-coding', schemaVersion: 1 },
      admission: { actionId: 'd'.repeat(64), policyHash: 'e'.repeat(64), input: { contractVersion: '1.0', repository: 'owner/target', issueNumber: 2, taskVersion: 'f'.repeat(64),
        description: 'Implement a safe change', acceptanceCriteria: ['Tests pass'], contextReferences: [], executionId: '1'.repeat(32), allowedActions: ['publish_result'],
        limits: { timeoutMinutes: 5, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'codex' } },
      baseSha: '2'.repeat(40), specHash: 'f'.repeat(64), configHash: '3'.repeat(64), requireHumanGate: true };
    const result = (artifacts: string[]) => ({ contractVersion: '1.0', executionId: '1'.repeat(32), issueNumber: 2, status: 'success', summary: 'Done', artifacts, error: null, proposedActions: [] });
    const publish = async (artifacts: string[]) => {
      f.controller.publish.mockResolvedValueOnce(result(artifacts));
      return f.call('/v1/worker/publish', { snapshot, binding: '9'.repeat(64), result: result(artifacts) }, f.workerToken);
    };
    expect((await publish([])).status).toBe(200);
    expect(nudge).not.toHaveBeenCalled();
    expect((await publish(['https://github.com/owner/target/pull/916'])).status).toBe(200);
    expect(nudge).toHaveBeenCalledExactlyOnceWith(42);
    expect(log.mock.calls.map(c => c[0])).toContain(JSON.stringify({ event: 'factory-nudge', repositoryId: 42, trigger: 'result.published', accepted: true }));
  });
  it('accepts webhook nudges from the manager only, without an actor or a GitHub request (#197)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const nudge = vi.fn((id: number) => id === 42), f = await fixture(undefined, nudge);
    const accepted = await f.call('/v1/repositories/42/nudge', { event: 'issues.labeled' });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ repositoryId: 42, accepted: true });
    expect(nudge).toHaveBeenCalledWith(42);
    expect(log.mock.calls.map(c => c[0])).toContain(JSON.stringify({ event: 'factory-nudge', repositoryId: 42, trigger: 'issues.labeled' }));
    expect((await f.call('/v1/repositories/42/nudge', {}, f.workerToken)).status).toBe(401);
    expect((await f.call('/v1/repositories/43/nudge', {})).status).toBe(409);
    expect((await f.call('/v1/repositories/42/nudge', { event: 'Issues; rm -rf' })).status).toBe(400);
    expect((await f.call('/v1/repositories/42/nudge', { actor: 'maintainer' })).status).toBe(400);
    expect((await f.call('/v1/repositories/42/nudge')).status).toBe(409);
    expect(nudge).toHaveBeenCalledTimes(2);
    expect((await (await fixture()).call('/v1/repositories/42/nudge', {})).status).toBe(404);
    log.mockRestore();
  });
  it('exposes deployment readiness only to the manager and fails closed on probe errors', async () => {
    const f = await fixture();
    expect((await f.call('/v1/repositories/42/deployment', undefined, f.workerToken)).status).toBe(401);
    expect(await (await f.call('/v1/repositories/42/deployment')).json()).toEqual({ workerReady: true });
    f.controller.deployment.mockRejectedValueOnce(new Error('private Temporal connection error'));
    const blocked = await f.call('/v1/repositories/42/deployment'); expect(blocked.status).toBe(409);
    expect(await blocked.text()).not.toContain('private');
  });
  it('separates manager and worker capabilities; requires nontrivial distinct credentials', async () => {
    const f = await fixture();
    expect((await f.call('/v1/repositories/42/runs', undefined, '')).status).toBe(401);
    expect((await f.call('/v1/repositories/42/runs', undefined, f.workerToken)).status).toBe(401);
    expect((await f.call('/v1/worker/gate', {}, f.managerToken)).status).toBe(401);
    expect(() => runtimeServer({ managerToken: 'a'.repeat(32), workerToken: 'a'.repeat(32), bindings: [], store: f.store as unknown as RuntimeStore })).toThrow('SEPARATE_RUNTIME_TOKENS');
  });
  it('serves the sanity findings of a repository to the manager only', async () => {
    const f = await fixture();
    expect((await f.call('/v1/repositories/42/findings', undefined, f.workerToken)).status).toBe(401);
    expect(await (await f.call('/v1/repositories/42/findings')).json()).toEqual({ findings: [{ key: 'run_stuck:7:x', kind: 'run_stuck', issueNumber: 7 }] });
    expect(f.store.findings).toHaveBeenCalledWith(42);
  });
  it('serves runtime events per repository and for all repositories, bounded in time', async () => {
    const f = await fixture();
    expect((await f.call('/v1/repositories/42/events', undefined, f.workerToken)).status).toBe(401);
    expect(await (await f.call('/v1/repositories/42/events?since=2026-11-19T10:00:00Z')).json()).toEqual({ events: [{ key: 'run_failed:x', type: 'run_failed', issueNumber: 7 }] });
    const since = f.store.events.mock.calls[0] as unknown as [number, Date];
    expect(since[0]).toBe(42); expect(since[1].getTime()).toBeGreaterThanOrEqual(Date.now() - 30 * 86400000 - 1000);
    expect((await f.call('/v1/events')).status).toBe(200);
    expect((f.store.events.mock.calls[1] as unknown as [number | null])[0]).toBeNull();
    expect((await f.call('/v1/events?since=yesterday')).status).toBe(400);
    expect((await f.call('/v1/events', undefined, f.workerToken)).status).toBe(401);
  });
  it('rejects unknown repositories, invalid commands and extra actor fields', async () => {
    const f = await fixture(); expect((await f.call('/v1/repositories/43/runs')).status).toBe(409);
    expect((await f.call('/not-a-route')).status).toBe(404);
    expect((await f.call('/v1/repositories/42/reconcile', { actor: 'attacker' })).status).toBe(409);
    expect((await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer', shell: 'id' })).status).toBe(400);
  });
  it('leaves the broker-internal routing decision, usage and dispatch refusal out of observations it answers over HTTP', async () => {
    const f = await fixture(), observation = { issueNumber: 1, executionId: 'a'.repeat(32), status: 'running',
      route: { record: { used: false, purpose: 'coding', reason: 'no-key', code: null, choice: null, confidence: null, model: 'typesafe/jev-1.14' }, agent: null },
      usage: { executionId: 'a'.repeat(32), costUsd: 1 }, billing: 'api', dispatchRefused: 'EXECUTOR_WRAPPER_RELEASE_MISMATCH' };
    f.controller.observations.mockResolvedValue([observation] as never);
    const answered = await (await f.call('/v1/repositories/42/observations', { executionIds: ['a'.repeat(32)] })).json();
    expect(answered).toEqual([{ issueNumber: 1, executionId: 'a'.repeat(32), status: 'running' }]);
  });
  it('loads only repository-scoped observations and applies commands to exact bindings', async () => {
    const f = await fixture(); expect((await f.call('/v1/repositories/42/runs')).status).toBe(200);
    expect((await f.call('/v1/repositories/42/observations', { executionIds: ['a'.repeat(32)] })).status).toBe(200);
    expect(f.controller.observations).toHaveBeenLastCalledWith(['a'.repeat(32)]);
    expect((await f.call(`/v1/repositories/42/runs/${'a'.repeat(32)}/approve`, { actor: 'maintainer', binding: 'b'.repeat(64) })).status).toBe(200);
    expect(f.controller.gate).toHaveBeenCalledWith('a'.repeat(32), 'b'.repeat(64), 'maintainer', true);
    expect((await f.call(`/v1/repositories/42/runs/${'a'.repeat(32)}/revoke`, { actor: 'maintainer', binding: 'b'.repeat(64) })).status).toBe(200);
    expect(f.controller.gate).toHaveBeenLastCalledWith('a'.repeat(32), 'b'.repeat(64), 'maintainer', false);
  });
  it('serializes manager reconciliation and refuses a repository using another engine', async () => {
    const f = await fixture(); expect((await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer' })).status).toBe(200);
    expect(f.store.tryLocked).toHaveBeenCalledWith(42, 'manager', expect.any(Function)); f.cfg.execution.engine = 'github-actions';
    expect((await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer' })).status).toBe(409);
  });
  it('chooses the planner from the configuration that is current at each reconciliation', async () => {
    const cfg = config(), github = new MemoryGitHub(); cfg.execution.engine = 'temporal';
    const controller = { observations: vi.fn(async () => []) }, seen: string[] = [];
    const store = { locked: vi.fn(async (_r: number, _id: string, work: () => Promise<unknown>) => work()),
    tryLocked: vi.fn(async (_r: number, _id: string, work: () => Promise<unknown>) => work()) };
    const planner = (current: typeof cfg) => { seen.push(current.llm.provider); return new StaticPlanner(); };
    const server = runtimeServer({ managerToken: 'm'.repeat(32), workerToken: 'w'.repeat(32), store: store as unknown as RuntimeStore,
      bindings: [{ repository: { repositoryId: 42, github, config: async () => cfg }, controller, planner } as unknown as RuntimeBinding] });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
    const reconcile = () => fetch(`http://127.0.0.1:${address.port}/v1/repositories/42/reconcile`, { method: 'POST',
      headers: { Authorization: `Bearer ${'m'.repeat(32)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ actor: 'maintainer' }) });
    cfg.llm.provider = 'openai'; expect((await reconcile()).status).toBe(200);
    // The repository is migrated to the deterministic planner while the broker keeps running.
    cfg.llm.provider = 'static'; expect((await reconcile()).status).toBe(200);
    expect(seen).toEqual(['openai', 'static']);
  });
  it('does not expose upstream exceptions or accept oversized request bodies', async () => {
    const f = await fixture(); f.controller.gate.mockRejectedValueOnce(new Error('private database password'));
    const denied = await f.call(`/v1/repositories/42/runs/${'a'.repeat(32)}/approve`, { actor: 'maintainer', binding: 'b'.repeat(64) });
    expect(await denied.text()).not.toContain('password');
    const large = await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer', data: 'x'.repeat(300001) }); expect(large.ok).toBe(false);
  });
  it('validates cancellation actors before dispatching a cancellation', async () => {
    const f = await fixture(), path = `/v1/repositories/42/runs/${'a'.repeat(32)}/cancel`;
    expect((await f.call(path, { actor: 'attacker' })).status).toBe(409); expect(f.controller.cancel).not.toHaveBeenCalled();
    expect((await f.call(path, { actor: 'maintainer' })).status).toBe(200); expect(f.controller.cancel).toHaveBeenCalledWith('a'.repeat(32));
  });
});

it('starts the merge pass after a reconciliation with the state it reconciled, without waiting for it', async () => {
  const start = vi.fn(() => new Promise<void>(() => {})), f = await fixture({ start });
  expect((await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer' })).status).toBe(200);
  expect(start).toHaveBeenCalledTimes(1);
  const [cfg, snapshot] = start.mock.calls[0]! as unknown as [unknown, { issues: unknown[] }];
  expect(cfg).toBe(f.cfg); expect(Array.isArray(snapshot.issues)).toBe(true);
});
it('reports what the last merge pass could not do with the next reconciliation', async () => {
  const f = await fixture({ start: vi.fn(() => null), errors: ['Merge: PR #42: review/update/merge not confirmed (403); no unreviewed merge performed'] });
  f.cfg.merge.enabled = true;
  const report = await (await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer' })).json() as { errors: string[] };
  expect(report.errors).toContain('Merge: PR #42: review/update/merge not confirmed (403); no unreviewed merge performed');
});

it('answers a reconciliation that overlaps a running one at once instead of queueing it', async () => {
  const f = await fixture();
  f.store.tryLocked.mockImplementationOnce(async () => { throw new Error('BUSY'); });
  const busy = await f.call('/v1/repositories/42/reconcile', { actor: 'maintainer' });
  expect(busy.status).toBe(409); expect(await busy.json()).toEqual({ code: 'RUNTIME_OPERATION_BLOCKED' });
  expect(f.store.locked).not.toHaveBeenCalledWith(42, 'manager', expect.any(Function));
});

describe('reason codes for refused worker calls (software-factory#93)', () => {
  it('names our own codes and failed GitHub calls, never error text', () => {
    expect(blockedReason(new Error('STALE_SNAPSHOT'))).toBe('STALE_SNAPSHOT');
    expect(blockedReason(Object.assign(new Error('API rate limit exceeded for installation'), { status: 403 }))).toBe('GITHUB_HTTP_403');
    expect(blockedReason(Object.assign(new Error('forbidden'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': '1794499586' } } }))).toBe('GITHUB_HTTP_403');
    expect(blockedReason(Object.assign(new Error('API rate limit exceeded'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1794499586' } } }))).toBe('GITHUB_RATE_LIMITED');
    expect(blockedReason(new Error('private connection string'))).toBe('OPERATION_FAILED');
  });
  it('tells the worker the reason, but not the manager', async () => {
    const f = await fixture();
    const worker = await f.call('/v1/worker/authorize', { snapshot: {} }, f.workerToken);
    expect(worker.status).toBe(400); expect(await worker.json()).toEqual({ code: 'INVALID_REQUEST', reason: 'OPERATION_FAILED' });
    f.controller.deployment.mockRejectedValueOnce(new Error('STALE_SNAPSHOT'));
    expect(await (await f.call('/v1/repositories/42/deployment')).json()).toEqual({ code: 'RUNTIME_OPERATION_BLOCKED' });
  });
  it('lets the worker fail with the broker code and stays generic for anything else', async () => {
    const reply = (body: string) => new Response(body, { status: 409, headers: { 'Content-Type': 'application/json' } });
    expect(await brokerReason(reply(JSON.stringify({ code: 'RUNTIME_OPERATION_BLOCKED', reason: 'GITHUB_HTTP_403' })))).toBe('GITHUB_HTTP_403');
    expect(await brokerReason(reply(JSON.stringify({ reason: 'not a code' })))).toBe('BROKER_REJECTED_OR_UNAVAILABLE');
    expect(await brokerReason(reply('<html>proxy error</html>'))).toBe('BROKER_REJECTED_OR_UNAVAILABLE');
  });
});

describe('remote runner pool routes (#359)', () => {
  async function poolServer(claim: (slot: string) => Promise<string | null>) {
    const managerToken = 'm'.repeat(32), workerToken = 'w'.repeat(32), poolToken = 'p'.repeat(32);
    const pool = { claim: vi.fn(claim), release: vi.fn() };
    const server = runtimeServer({ managerToken, workerToken, bindings: [], store: {} as RuntimeStore,
      runnerPool: { token: poolToken, pool: pool as unknown as RemoteRunnerPool } });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
    const call = (path: string, body: unknown, token = poolToken, method = 'POST') => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    return { call, pool, managerToken, workerToken };
  }
  it('claims and releases with the pool token only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = await poolServer(async slot => slot === 'r1' ? 'jit-config' : null);
    const claimed = await f.call('/v1/runner-pool/claim', { slot: 'r1' });
    expect(claimed.status).toBe(200); expect(await claimed.json()).toEqual({ jitconfig: 'jit-config' });
    expect((await f.call('/v1/runner-pool/claim', { slot: 'r2' })).status).toBe(204);
    expect((await f.call('/v1/runner-pool/release', { slot: 'r1' })).status).toBe(200);
    expect(f.pool.release).toHaveBeenCalledWith('r1');
    expect((await f.call('/v1/runner-pool/claim', { slot: 'r1' }, f.managerToken)).status).toBe(401);
    expect((await f.call('/v1/runner-pool/claim', { slot: '../etc' })).status).toBe(400);
    expect((await f.call('/v1/runner-pool/claim', { slot: 'r1', repository: 'o/a' })).status).toBe(400);
    // The pool token opens nothing else.
    expect((await f.call('/v1/queue', undefined, 'p'.repeat(32), 'GET')).status).toBe(401);
    expect(warn.mock.calls.map(c => c[0])).toContain(JSON.stringify({ event: 'runner-pool-auth-failed', failuresThisMinute: 1 }));
  });
  it('accepts a claim with or without the runner version and refuses a malformed one (#1151)', async () => {
    const f = await poolServer(async () => null);
    expect((await f.call('/v1/runner-pool/claim', { slot: 'r1', runnerVersion: '2.339.1' })).status).toBe(204);
    expect((await f.call('/v1/runner-pool/claim', { slot: 'r1' })).status).toBe(204);
    for (const runnerVersion of ['v2.339.1', '2..1', '2', '1.'.repeat(20) + '1', 2, null])
      expect((await f.call('/v1/runner-pool/claim', { slot: 'r1', runnerVersion })).status).toBe(400);
    expect(f.pool.claim.mock.calls).toEqual([['r1', '2.339.1'], ['r1', undefined]]);
  });
  it('rate limits repeated failed authentication', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = await poolServer(async () => 'jit');
    for (let i = 0; i < 10; i++) expect((await f.call('/v1/runner-pool/claim', { slot: 'r1' }, 'x'.repeat(32))).status).toBe(401);
    expect((await f.call('/v1/runner-pool/claim', { slot: 'r1' })).status).toBe(429);
  });
  it('requires a separate, long pool token and answers 404 without a pool', async () => {
    const managerToken = 'm'.repeat(32), workerToken = 'w'.repeat(32), pool = {} as RemoteRunnerPool;
    expect(() => runtimeServer({ managerToken, workerToken, bindings: [], store: {} as RuntimeStore, runnerPool: { token: managerToken, pool } })).toThrow('SEPARATE_RUNTIME_TOKENS_REQUIRED');
    expect(() => runtimeServer({ managerToken, workerToken, bindings: [], store: {} as RuntimeStore, runnerPool: { token: 'short', pool } })).toThrow('SEPARATE_RUNTIME_TOKENS_REQUIRED');
    const server = runtimeServer({ managerToken, workerToken, bindings: [], store: {} as RuntimeStore });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/runner-pool/claim`, { method: 'POST', headers: { Authorization: `Bearer ${'p'.repeat(32)}` }, body: '{"slot":"r1"}' });
    expect(response.status).toBe(404);
  });
});
