import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { codexSubscriptionOption } from '../src/runtime/codex-wiring.js';
import type { CodexLogin } from '../src/runtime/codex-login.js';
import type { RuntimeStore, StoredRun } from '../src/runtime/store.js';
import type { RuntimeBinding } from '../src/runtime/server.js';
import { hash } from '../src/state/identity.js';
import { codexAssignedOf } from '../src/runtime/coding-executor.js';

const id = 'a'.repeat(32);
const run = { binding: 'test-binding', snapshot: { repositoryId: 42, repository: 'acme/app', admission: { input: { executionId: id } } } } as unknown as StoredRun;
/** A store whose locked() hands the effect query a client that answers with the given row. */
const storeWith = (receipt: unknown) => ({ locked: async (_r: number, _e: string, fn: (c: unknown) => Promise<unknown>) => fn({ query: async () => ({ rows: receipt === undefined ? [] : [{ payload_hash: hash({ binding: 'test-binding', payload: { executionId: id } }), phase: 'confirmed', receipt }] }) }) }) as unknown as RuntimeStore;

describe('codexSubscriptionOption', () => {
  it('leaves the option unset without a ChatGPT login', () => {
    expect(codexSubscriptionOption(undefined, storeWith(undefined), () => [])).toEqual({});
  });
  it('sets the route when a login exists', () => {
    const login = {} as CodexLogin;
    const option = codexSubscriptionOption(login, storeWith(undefined), () => []);
    expect(option.codexSubscription).toMatchObject({ login });
    expect(option.codexSubscription!.verifier).toBeDefined();
  });
  it('assigned reads the stored request only', async () => {
    const assigned = (receipt: unknown) => codexSubscriptionOption({} as CodexLogin, storeWith(receipt), () => [])!.codexSubscription!.assigned(run);
    await expect(assigned({ codexSubscription: true })).resolves.toBe(true);
    await expect(assigned({ codexSubscription: false })).resolves.toBe(false);
    await expect(assigned(undefined)).resolves.toBe(false);
  });
  it('executorRun uses the executor of the run repository', async () => {
    const executorRunId = vi.fn(async () => 777);
    const bindings = [{ repository: { repositoryId: 41 } }, { repository: { repositoryId: 42, coding: { executor: { executorRunId } } } }] as unknown as RuntimeBinding[];
    const option = codexSubscriptionOption({} as CodexLogin, storeWith(undefined), () => bindings);
    await expect(option.codexSubscription!.executorRun(run)).resolves.toBe(777);
    expect(executorRunId).toHaveBeenCalledWith(run.snapshot, 'test-binding');
    await expect(codexSubscriptionOption({} as CodexLogin, storeWith(undefined), () => [])!.codexSubscription!.executorRun(run)).resolves.toBeNull();
  });
});

describe('codexAssignedOf', () => {
  it('is true only for a codex subscription entry of the request', () => {
    expect(codexAssignedOf({ worker: 'codex', credential: 'subscription' })).toBe(true);
    expect(codexAssignedOf({ worker: 'claude', fallbacks: [{ worker: 'codex', credential: 'subscription' }] })).toBe(true);
    expect(codexAssignedOf({ worker: 'codex' })).toBe(false);
    expect(codexAssignedOf({ worker: 'claude', credential: 'subscription', fallbacks: [{ worker: 'codex' }] })).toBe(false);
  });
});

describe('the server wiring in main.ts', () => {
  it('passes codexSubscription to the server options', () => {
    expect(readFileSync('src/runtime/main.ts', 'utf8')).toMatch(/\.\.\.codexSubscriptionOption\(codexLogin,/);
  });
});

describe('the broker image', () => {
  it('copies the system CA bundle into the broker stage', () => {
    const file = readFileSync('operations/temporal-runtime/Dockerfile', 'utf8');
    const broker = file.slice(file.indexOf('AS broker'), file.indexOf('AS runtime'));
    expect(broker).toContain('COPY --from=worker-tools /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt');
    const tools = file.slice(file.indexOf('AS worker-tools'), file.indexOf('AS worker-build'));
    expect(tools).toContain('ca-certificates');
  });
});
