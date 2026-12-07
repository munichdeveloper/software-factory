import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@temporalio/client';
import { holdProbeIntervalMs, ProviderHolds, type AccountProbe } from '../src/runtime/provider-hold.js';
import { RuntimeController, type RuntimeRepository } from '../src/runtime/controller.js';
import { RuntimeAdmissionRejected } from '../src/runtime/contract.js';
import type { RuntimeStore } from '../src/runtime/store.js';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { queueEntries } from '../src/runtime/queue.js';
import { decodeEvent } from '../src/state/events.js';
import { infrastructureFailureSummary, providerExhaustedCode, reconstruct } from '../src/state/reconstruct.js';
import { chainFailure, exhaustionOf, openaiFailure, ProvidersExhausted } from '../src/llm/exhaustion.js';
import { ClaudeError } from '../src/llm/claude.js';
import { clock, config, issue, MemoryGitHub } from './helpers.js';
import { World } from './scenario-world.js';
import type { Config } from '../src/config/index.js';

// SF #393: when every configured account of a purpose is used up, the Factory holds that purpose instead of letting each
// run and review fail on its own, and resumes by itself once an account works again.
const target = { repositoryId: 42, repository: 'owner/target' };
function holds(probe?: AccountProbe) {
  let now = Date.parse('2026-12-02T01:16:00Z');
  const notices: string[] = [];
  const store = new ProviderHolds({ now: () => now, notice: async (_t, text) => { notices.push(text); }, ...(probe ? { probe } : {}) });
  return { store, notices, advance: (ms: number) => { now += ms; }, now: () => now };
}
const all = [{ account: 'anthropic' as const }, { account: 'subscription' as const, capped: true }, { account: 'openai' as const }];

describe('the coding hold', () => {
  it('holds when every configured account is used up or capped, with one notice for the start', async () => {
    const h = holds();
    h.store.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    h.store.exhaustedAnswer(target, 'coding', { account: 'openai', resetAt: null });
    const reason = 'Alle konfigurierten Konten erschöpft: Anthropic API, Abo (Tageslimit), OpenAI';
    expect(await h.store.coding(target, all)).toEqual({ held: true, reason, probe: false });
    expect(await h.store.coding(target, all)).toEqual({ held: true, reason, probe: false });
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain(`SF Coding pausiert: owner/target\n${reason}.`);
    expect(h.store.view(42)).toEqual([expect.objectContaining({ purpose: 'coding', reason, accounts: ['Anthropic API', 'Abo (Tageslimit)', 'OpenAI'] })]);
  });
  it('runs when one agent still has credit', async () => {
    const h = holds();
    h.store.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    expect(await h.store.coding(target, [{ account: 'anthropic' }, { account: 'openai' }])).toEqual({ held: false });
    expect(h.notices).toEqual([]); expect(h.store.view(42)).toEqual([]);
  });
  it('lets one probe start through per 15 minutes, and a working answer lifts the hold with one notice', async () => {
    const h = holds();
    for (const account of ['anthropic', 'openai'] as const) h.store.exhaustedAnswer(target, 'coding', { account, resetAt: null });
    expect(await h.store.coding(target, all)).toMatchObject({ held: true, probe: false });
    h.advance(holdProbeIntervalMs - 1000);
    expect(await h.store.coding(target, all)).toMatchObject({ held: true, probe: false });
    h.advance(1000);
    expect(await h.store.coding(target, all)).toMatchObject({ held: true, probe: true });
    expect(await h.store.coding(target, all)).toMatchObject({ held: true, probe: false });
    await h.store.workingAnswer(target, 'coding', 'openai');
    expect(await h.store.coding(target, all)).toEqual({ held: false });
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toContain('SF Coding läuft wieder: owner/target');
  });
  it('holds the subscription until the reset time of its usage window, then uses it again on its own', async () => {
    const h = holds();
    h.store.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt: new Date(h.now() + 3600000).toISOString() });
    expect(await h.store.coding(target, [{ account: 'subscription' }])).toMatchObject({ held: true, reason: 'Alle konfigurierten Konten erschöpft: Abo (Nutzungslimit bis 02:16 UTC)' });
    h.advance(3600000);
    expect(await h.store.coding(target, [{ account: 'subscription' }])).toEqual({ held: false });
  });
  it('ignores an exhaustion answer older than a later success', async () => {
    const h = holds(), earlier = h.now() - 60000;
    await h.store.workingAnswer(target, 'coding', 'openai');
    h.store.exhaustedAnswer(target, 'coding', { account: 'openai', resetAt: null }, earlier);
    expect(await h.store.coding(target, [{ account: 'openai' }])).toEqual({ held: false });
  });
});

describe('the runtime preflight', () => {
  const agents = [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }];
  const controller = (h: ReturnType<typeof holds>, retryAgents?: unknown[]) => {
    const cfg = config(); cfg.execution.engine = 'temporal';
    cfg.workers.coding = { enabled: true, agents, ...(retryAgents ? { retryAgents } : {}), validationWorkflow: null, loopback: false, smallPullRequests: true } as unknown as Config['workers']['coding'];
    const repo = { repositoryId: 42, repository: 'owner/target', config: async () => cfg, coding: {}, providerHold: (marks: Parameters<ProviderHolds['coding']>[1]) => h.store.coding(target, marks) } as unknown as RuntimeRepository;
    return new RuntimeController(repo, {} as RuntimeStore, {} as Client);
  };
  it('refuses a start with PROVIDER_HOLD and the exhausted accounts when every agent is used up', async () => {
    const h = holds();
    for (const account of ['anthropic', 'openai'] as const) h.store.exhaustedAnswer(target, 'coding', { account, resetAt: null });
    const refusal = await controller(h).preflight(1).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RuntimeAdmissionRejected);
    expect(refusal).toMatchObject({ code: 'PROVIDER_HOLD', detail: 'Alle konfigurierten Konten erschöpft: Anthropic API, OpenAI' });
  });
  it('starts when one agent has credit, and an escalated attempt asks for its retryAgents', async () => {
    const h = holds();
    h.store.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    await expect(controller(h).preflight(1)).resolves.toBeUndefined();
    const escalated = controller(h, [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'max' }]);
    await expect(escalated.preflight(1, undefined, { escalate: true })).rejects.toMatchObject({ code: 'PROVIDER_HOLD' });
  });
  it('does not hold after a timeout: only definite answers start a hold', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    expect(exhaustionOf(timeout)).toBeNull();
    expect(exhaustionOf(Object.assign(new Error('Merge review provider unavailable'), { status: 429 }))).toBeNull();
    expect(exhaustionOf(new ClaudeError('CLAUDE_HTTP_529', 529, { account: 'subscription' }))).toBeNull();
    expect(exhaustionOf(await openaiFailure({ status: 429, json: async () => ({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' } }) }, 'x'))).toBeNull();
    expect(exhaustionOf(await openaiFailure({ status: 503, json: async () => { throw new Error('no body'); } }, 'x'))).toBeNull();
    expect(chainFailure(new ClaudeError('CLAUDE_HTTP_429', 429, { account: 'subscription' }), timeout)).toBe(timeout);
    // Nothing was recorded, so nothing holds.
    const h = holds();
    await expect(controller(h).preflight(1)).resolves.toBeUndefined();
    expect(h.notices).toEqual([]);
  });
  it('recognises the definite answers of every provider', async () => {
    expect(exhaustionOf(await openaiFailure({ status: 429, json: async () => ({ error: { code: 'insufficient_quota', type: 'insufficient_quota' } }) }, 'x'))).toEqual([{ account: 'openai', resetAt: null }]);
    expect(exhaustionOf(await openaiFailure({ status: 429, json: async () => ({ error: { message: 'Quota exceeded. Check your plan and billing details.' } }) }, 'x'))).toEqual([{ account: 'openai', resetAt: null }]);
    expect(exhaustionOf(new ClaudeError('CLAUDE_HTTP_429', 429, { account: 'subscription', resetAt: '2026-12-02T07:00:00.000Z' }))).toEqual([{ account: 'subscription', resetAt: '2026-12-02T07:00:00.000Z' }]);
    const chain = chainFailure(new ProvidersExhausted([{ account: 'anthropic', resetAt: null }]), await openaiFailure({ status: 429, json: async () => ({ error: { code: 'insufficient_quota' } }) }, 'x'));
    expect(exhaustionOf(chain)).toEqual([{ account: 'anthropic', resetAt: null }, { account: 'openai', resetAt: null }]);
  });
});

describe('a held start in the Manager', () => {
  it('writes no intent, spends no attempt and keeps the task queued with the hold reason', async () => {
    const github = new MemoryGitHub(), cfg = config(); cfg.execution.engine = 'temporal';
    github.state.issues.push({ ...issue(), readyAt: clock.toISOString() });
    const reason = 'Alle konfigurierten Konten erschöpft: Anthropic API, Abo (Tageslimit), OpenAI';
    const start = vi.fn(async () => { throw new Error('must not start'); });
    const preflight = vi.fn(async () => { throw new RuntimeAdmissionRejected('PROVIDER_HOLD', reason); });
    const manager = new Manager(github, cfg, new StaticPlanner(), { correlationId: 'hold-test', now: () => clock,
      workerRuntime: { start, preflight, readyIsGrant: true, observations: async () => [], cancel: vi.fn(async () => {}) } });
    const report = await manager.run();
    expect(start).not.toHaveBeenCalled();
    expect((github.state.comments.get(1) ?? []).some(c => decodeEvent(c, cfg.manager.trustedActors)?.data.type === 'intent')).toBe(false);
    const task = reconstruct(manager.settledSnapshot!, cfg, clock)[0]!;
    expect(task.attemptsUsed).toBe(0); expect(task.issue.labels).not.toContain('harness:failed');
    const status = (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status).toContain(reason);
    const [entry] = queueEntries(manager.settledSnapshot!, cfg, report, github.repository, manager.lastRejections, clock, new Map(), manager.lastHolds, reason);
    expect(entry).toMatchObject({ stage: 'queued', reason, attempts: { used: 0 } });
  });
  it('counts no attempt for runs that met only used-up accounts, beyond the free runner failures', async () => {
    const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    for (let i = 0; i < 4; i++) {
      const id = w.running()[0]!.snapshot.admission.input.executionId;
      await w.finish(id, 'failed', providerExhaustedCode, infrastructureFailureSummary); await w.tick(); await w.tick();
    }
    const observations = await w.controller.observations([...w.store.rows.keys()]);
    const task = reconstruct({ ...structuredClone(w.github.state), runtimeExecutions: observations, readyIsGrant: true }, w.cfg, w.now)[0]!;
    expect(task.executions.filter(e => e.exhausted)).toHaveLength(4);
    // Only the fifth run, which is running now, is an attempt.
    expect(task.attemptsUsed).toBe(1);
    expect(task.issue.labels).not.toContain('harness:failed');
  });
});

describe('the review hold', () => {
  it('probes at most every 15 minutes and lifts the hold on the first successful probe', async () => {
    const probe = vi.fn<AccountProbe>(async () => 'exhausted');
    const h = holds(probe);
    await h.store.reviewExhausted(target, [{ account: 'anthropic', resetAt: null }, { account: 'openai', resetAt: null }]);
    expect(await h.store.reviewHeld(target)).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    h.advance(holdProbeIntervalMs);
    expect(await h.store.reviewHeld(target)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(await h.store.reviewHeld(target)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    h.advance(holdProbeIntervalMs);
    probe.mockResolvedValueOnce('available');
    expect(await h.store.reviewHeld(target)).toBe(false);
    expect(h.store.view(42)).toEqual([]);
    expect(h.notices).toHaveLength(2);
    expect(h.notices[0]).toContain('KI-Review pausiert: alle Review-Konten erschöpft');
    expect(h.notices[1]).toContain('SF KI-Review läuft wieder: owner/target');
  });
  it('treats a probe timeout as no answer: the hold stays', async () => {
    const h = holds(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
    await h.store.reviewExhausted(target, [{ account: 'openai', resetAt: null }]);
    h.advance(holdProbeIntervalMs);
    expect(await h.store.reviewHeld(target)).toBe(true);
    expect(h.notices).toHaveLength(1);
  });
});

describe('the ChatGPT subscription as its own account', () => {
  it('names codex with credential subscription ChatGPT-Abo, apart from the Claude subscription and OpenAI', async () => {
    const { accountOf } = await import('../src/runtime/provider-hold.js');
    expect(accountOf({ agent: 'codex', credential: 'subscription' })).toBe('chatgpt');
    expect(accountOf({ worker: 'codex', credential: 'subscription' })).toBe('chatgpt');
    expect(accountOf({ agent: 'claude', credential: 'subscription' })).toBe('subscription');
    expect(accountOf({ agent: 'codex' })).toBe('openai');
    const { holdReason } = await import('../src/runtime/provider-hold.js');
    expect(holdReason([{ account: 'subscription', capped: true }, { account: 'chatgpt' }, { account: 'openai' }])).toBe('Alle konfigurierten Konten erschöpft: Abo (Tageslimit), ChatGPT-Abo, OpenAI');
  });
});
