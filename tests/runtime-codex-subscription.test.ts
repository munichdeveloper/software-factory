import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { runtimeServer, type RuntimeBinding } from '../src/runtime/server.js';
import { CodexLogin, encryptLogin, type CodexLoginStore } from '../src/runtime/codex-login.js';
import { GithubOidcVerifier } from '../src/runtime/oidc.js';
import type { RuntimeStore, StoredRun } from '../src/runtime/store.js';
import type { Octokit } from '@octokit/rest';
import { ActionsCodingExecutor } from '../src/runtime/coding-executor.js';
import type { RunSnapshot } from '../src/runtime/contract.js';
import { hash } from '../src/state/identity.js';

const servers: Server[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r())))); });

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const sign = (claims: Record<string, unknown>, key: KeyObject = privateKey, kid = 'test-key') => {
  const head = `${b64({ alg: 'RS256', kid })}.${b64(claims)}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(key).toString('base64url')}`;
};
const nowSec = () => Math.floor(Date.now() / 1000);
const idA = 'a'.repeat(32), idB = 'b'.repeat(32);
/** The executor run of each execution, as the broker finds it on GitHub. */
const executorRuns: Record<string, number> = { [idA]: 123, [idB]: 456 };
const wrapperRef = (id: string) => `acme/app/.github/workflows/factory-temporal-executor.yml@refs/heads/sf-temporal-executor/${id}`;
const claimsOf = (extra: Record<string, unknown> = {}, id = idA) => ({ iss: 'https://token.actions.githubusercontent.com', aud: 'software-factory-broker', exp: nowSec() + 600, iat: nowSec(),
  repository: 'acme/app', repository_visibility: 'private', run_id: String(executorRuns[id] ?? 999), workflow_ref: wrapperRef(id), ...extra });

const accessToken = `${b64({ alg: 'none' })}.${b64({ exp: nowSec() + 10 * 3600 })}.sig`;
const key = Buffer.alloc(32, 3);
class Memory implements CodexLoginStore {
  login: { ciphertext: string; renewedAt: Date; exhaustedAt: Date | null; exhaustedUntil: Date | null } | null = { renewedAt: new Date(), exhaustedAt: null, exhaustedUntil: null,
    ciphertext: encryptLogin(JSON.stringify({ tokens: { access_token: accessToken, refresh_token: 'test-refresh-token', account_id: 'test-account' }, last_refresh: new Date().toISOString() }), key) };
  lease: { holder: string; expiresAt: number } | null = null;
  async codexLogin() { return this.login; }
  async insertCodexLogin() { return false; }
  async saveCodexLogin() {}
  async deleteCodexLogin() {}
  async markCodexExhausted() {}
  async tryCodexLease(holder: string, now: Date, expiresAt: Date) {
    if (this.lease && this.lease.holder !== holder && this.lease.expiresAt > now.getTime()) return false;
    this.lease = { holder, expiresAt: expiresAt.getTime() }; return true;
  }
  async codexLeaseHolder(now: Date) { return this.lease && this.lease.expiresAt > now.getTime() ? this.lease.holder : null; }
  async releaseCodexLease(holder: string) { if (this.lease?.holder === holder) this.lease = null; }
  async claimUsageAlert() { return true; }
}
const run = (id: string, extra: Partial<StoredRun> = {}) => ({ snapshot: { admission: { input: { executionId: id, limits: { timeoutMinutes: 30 } } } }, terminal: false, cancelled: false, ...extra }) as unknown as StoredRun;

async function fixture(runs: Record<string, StoredRun | null> = { [idA]: run(idA), [idB]: run(idB) }, assigned = true, busy?: (run: StoredRun) => Promise<void>) {
  const memory = new Memory();
  const jwks = vi.fn(async () => ({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }] }));
  const login = new CodexLogin(memory, { authJson: '{}', key, bin: 'codex' });
  const store = { get: vi.fn(async (_r: number, id: string) => runs[id] ?? null) };
  const binding = { repository: { repositoryId: 42, repository: 'acme/app' } } as unknown as RuntimeBinding;
  const server = runtimeServer({ managerToken: 'm'.repeat(32), workerToken: 'w'.repeat(32), bindings: [binding], store: store as unknown as RuntimeStore,
    codexSubscription: { verifier: new GithubOidcVerifier({ fetchJwks: jwks }), login, assigned: () => assigned, ...(busy ? { busy } : {}),
      executorRun: async (r: StoredRun) => executorRuns[r.snapshot.admission.input.executionId] ?? null } });
  servers.push(server); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
  const call = (token: string, body: unknown = { executionId: idA }) => fetch(`http://127.0.0.1:${address.port}/v1/codex-subscription/token`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { call, memory, jwks };
}

describe('POST /v1/codex-subscription/token', () => {
  it('hands the access token (never the refresh token) to a valid job and logs only repo, execution and result', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const f = await fixture();
    const response = await f.call(sign(claimsOf()));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accessToken, accountId: 'test-account', expiresAt: expect.any(String) });
    expect(JSON.stringify(log.mock.calls)).not.toContain(accessToken);
    expect(log.mock.calls.map(c => c[0])).toContain(JSON.stringify({ event: 'factory-codex-subscription-token', repository: 'acme/app', executionId: idA, outcome: 'granted' }));
    expect(f.memory.lease?.holder).toBe(idA);
    expect(f.memory.lease!.expiresAt).toBeGreaterThan(Date.now() + 45 * 60000 - 5000);
  });
  it('caches the JWKS across requests', async () => {
    const f = await fixture();
    await f.call(sign(claimsOf())); await f.call(sign(claimsOf()));
    expect(f.jwks).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['a wrong audience', claimsOf({ aud: 'someone-else' })],
    ['a wrong issuer', claimsOf({ iss: 'https://evil.example' })],
    ['an expired token', claimsOf({ exp: nowSec() - 3600 })],
  ])('refuses %s with 401', async (_n, claims) => {
    const f = await fixture();
    const response = await f.call(sign(claims));
    expect(response.status).toBe(401); expect(await response.json()).toEqual({ code: 'UNAUTHORIZED' });
  });
  it('refuses a token signed with another key and garbage', async () => {
    const f = await fixture();
    expect((await f.call(sign(claimsOf(), other.privateKey))).status).toBe(401);
    expect((await f.call('not-a-jwt')).status).toBe(401);
  });
  it('refuses a public repository and an unregistered one with 403', async () => {
    const f = await fixture();
    expect(await (await f.call(sign(claimsOf({ repository_visibility: 'public' })))).json()).toEqual({ code: 'REPOSITORY_NOT_PRIVATE' });
    const unknown = await f.call(sign(claimsOf({ repository: 'acme/other', workflow_ref: 'acme/other/.github/workflows/factory-temporal-executor.yml@refs/heads/sf-temporal-executor/' + idA })));
    expect(unknown.status).toBe(403); expect(await unknown.json()).toEqual({ code: 'REPOSITORY_NOT_REGISTERED' });
  });
  it('refuses a foreign, an ended, a cancelled and an unassigned execution with 403', async () => {
    const f = await fixture({ [idA]: run(idA, { terminal: true }), [idB]: run(idB, { cancelled: true }) });
    expect(await (await f.call(sign(claimsOf()), { executionId: 'c'.repeat(32) })).json()).toEqual({ code: 'EXECUTION_NOT_FOUND' });
    expect(await (await f.call(sign(claimsOf()), { executionId: idA })).json()).toEqual({ code: 'EXECUTION_NOT_RUNNING' });
    expect((await f.call(sign(claimsOf({}, idB)), { executionId: idB })).status).toBe(403);
    const g = await fixture(undefined, false);
    const response = await g.call(sign(claimsOf()));
    expect(response.status).toBe(403); expect(await response.json()).toEqual({ code: 'CODEX_SUBSCRIPTION_NOT_ASSIGNED' });
    expect(g.memory.lease).toBeNull();
  });
  it('gives the same execution the same lease again and another one 409 BUSY', async () => {
    const f = await fixture();
    expect((await f.call(sign(claimsOf()))).status).toBe(200);
    expect((await f.call(sign(claimsOf()))).status).toBe(200);
    const busy = await f.call(sign(claimsOf({}, idB)), { executionId: idB });
    expect(busy.status).toBe(409); expect(await busy.json()).toEqual({ code: 'CODEX_SUBSCRIPTION_BUSY' });
    expect(f.memory.lease?.holder).toBe(idA);
    await new CodexLogin(f.memory, { authJson: '{}', key, bin: 'codex' }).release(idA);
    expect((await f.call(sign(claimsOf({}, idB)), { executionId: idB })).status).toBe(200);
  });
  it('binds the request to the execution\'s own executor run: another workflow, ref or run gets 403 RUN_MISMATCH', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const f = await fixture();
    const refused = [
      // Another workflow of the same repository on the executor branch (e.g. a pull_request run with id-token: write).
      claimsOf({ workflow_ref: 'acme/app/.github/workflows/ci.yml@refs/heads/sf-temporal-executor/' + idA }),
      // The wrapper on another ref, and the wrapper of another execution.
      claimsOf({ workflow_ref: 'acme/app/.github/workflows/factory-temporal-executor.yml@refs/heads/main' }),
      claimsOf({ workflow_ref: wrapperRef(idB) }),
      // The right wrapper and ref, but another run than the one the broker dispatched.
      claimsOf({ run_id: '124' }),
      claimsOf({ run_id: String(executorRuns[idB]) }),
    ];
    for (const claims of refused) {
      const response = await f.call(sign(claims));
      expect(response.status).toBe(403); expect(await response.json()).toEqual({ code: 'EXECUTION_RUN_MISMATCH' });
    }
    expect(f.memory.lease).toBeNull();
    expect(log.mock.calls.map(c => JSON.parse(String(c[0])).outcome)).toEqual(refused.map(() => 'run-mismatch'));
  });
  it('refuses an execution without a running executor run', async () => {
    const id = 'c'.repeat(32);
    const f = await fixture({ [id]: run(id) });
    const response = await f.call(sign(claimsOf({ run_id: '999' }, id)), { executionId: id });
    expect(response.status).toBe(403); expect(await response.json()).toEqual({ code: 'EXECUTION_RUN_MISMATCH' });
  });
  it('releases the lease once the execution that holds it has ended', async () => {
    const runs: Record<string, StoredRun | null> = { [idA]: run(idA), [idB]: run(idB) };
    const f = await fixture(runs);
    expect((await f.call(sign(claimsOf()))).status).toBe(200);
    expect(f.memory.lease?.holder).toBe(idA);
    runs[idA] = run(idA, { terminal: true });
    expect((await f.call(sign(claimsOf()))).status).toBe(403);
    expect(f.memory.lease).toBeNull();
    expect((await f.call(sign(claimsOf({}, idB)), { executionId: idB })).status).toBe(200);
  });
  it('keeps the lease when a repeated call of the same execution fails', async () => {
    const f = await fixture();
    expect((await f.call(sign(claimsOf()))).status).toBe(200);
    const login = f.memory.login;
    f.memory.login = { ...login!, ciphertext: encryptLogin('{}', key) };
    expect((await f.call(sign(claimsOf()))).status).toBe(409);
    expect(f.memory.lease?.holder).toBe(idA);
    expect((await f.call(sign(claimsOf({}, idB)), { executionId: idB })).status).toBe(409);
  });
  it('answers 429 EXHAUSTED with the reset time and keeps no lease', async () => {
    const f = await fixture();
    const until = new Date(Date.now() + 2 * 3600000);
    f.memory.login = { ...f.memory.login!, exhaustedAt: new Date(), exhaustedUntil: until };
    const response = await f.call(sign(claimsOf()));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ code: 'CODEX_SUBSCRIPTION_EXHAUSTED', resetAt: until.toISOString() });
    expect(f.memory.lease).toBeNull();
  });
});

describe('the busy answer', () => {
  it('is recorded for the execution that met it, and only for that answer', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const met: string[] = [];
    const f = await fixture(undefined, true, async r => { met.push(r.snapshot.admission.input.executionId); });
    expect((await f.call(sign(claimsOf()))).status).toBe(200);
    expect((await f.call(sign(claimsOf()))).status).toBe(200);
    expect(met).toEqual([]);
    const second = await f.call(sign(claimsOf({}, idB)), { executionId: idB });
    expect(second.status).toBe(409); expect(await second.json()).toEqual({ code: 'CODEX_SUBSCRIPTION_BUSY' });
    expect(met).toEqual([idB]);
    expect(f.memory.login?.exhaustedAt).toBeNull();
  });
});

describe('GithubOidcVerifier', () => {
  const verifier = () => new GithubOidcVerifier({ fetchJwks: async () => ({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }] }) });
  it('accepts a valid token and rejects a wrong audience, key, expiry and algorithm', async () => {
    const v = verifier();
    expect(await v.verify(sign(claimsOf()))).toEqual({ repository: 'acme/app', repositoryVisibility: 'private', runId: '123', workflowRef: wrapperRef(idA) });
    await expect(v.verify(sign(claimsOf({ aud: 'x' })))).rejects.toThrow('OIDC_INVALID');
    await expect(v.verify(sign(claimsOf(), other.privateKey))).rejects.toThrow('OIDC_INVALID');
    await expect(v.verify(sign(claimsOf({ exp: nowSec() - 3600 })))).rejects.toThrow('OIDC_INVALID');
    const none = `${b64({ alg: 'none', kid: 'test-key' })}.${b64(claimsOf())}.`;
    await expect(v.verify(none)).rejects.toThrow('OIDC_INVALID');
  });
});

describe('ActionsCodingExecutor.executorRunId', () => {
  const snapshot = { repository: 'acme/app', admission: { input: { executionId: idA } } } as unknown as RunSnapshot;
  const binding = hash(snapshot);
  const runOf = (extra: Record<string, unknown> = {}) => ({ id: 123, display_title: `SF Temporal ${idA} ${binding}`, status: 'in_progress', actor: { login: 'factory-bot' }, ...extra });
  const executor = (runs: unknown[]) => {
    const paginate = vi.fn(async () => runs);
    const api = { paginate, actions: { listWorkflowRuns: {} } } as unknown as Octokit;
    return { paginate, executor: new ActionsCodingExecutor(api, () => { throw new Error('unused'); }, async () => {}, ['factory-bot']) };
  };
  it('finds the single running executor run dispatched on the executor ref by a trusted actor', async () => {
    const { executor: e, paginate } = executor([runOf(), runOf({ id: 7, display_title: `SF Temporal ${idB} ${binding}` })]);
    expect(await e.executorRunId(snapshot, binding)).toBe(123);
    expect(paginate).toHaveBeenCalledWith({}, expect.objectContaining({ owner: 'acme', repo: 'app', workflow_id: 'factory-temporal-executor.yml', branch: `sf-temporal-executor/${idA}`, event: 'workflow_dispatch' }));
  });
  it.each([
    ['no run', []],
    ['two runs', [runOf(), runOf({ id: 124 })]],
    ['a completed run', [runOf({ status: 'completed' })]],
    ['an untrusted actor', [runOf({ actor: { login: 'someone' } })]],
  ])('answers null for %s', async (_n, runs) => {
    expect(await executor(runs).executor.executorRunId(snapshot, binding)).toBeNull();
  });
  it('answers null for a foreign binding', async () => {
    expect(await executor([runOf()]).executor.executorRunId(snapshot, 'f'.repeat(64))).toBeNull();
  });
});
