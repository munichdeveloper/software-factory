import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@temporalio/client';
import { apiReactivationProbeIntervalMs, holdProbeIntervalMs, ProviderHolds, type AccountProbe } from '../src/runtime/provider-hold.js';
import { RuntimeController, type RuntimeRepository } from '../src/runtime/controller.js';
import { RuntimeAdmissionRejected } from '../src/runtime/contract.js';
import { RuntimeStore as RealRuntimeStore, type RuntimeStore } from '../src/runtime/store.js';
import { chatgptPort } from '../src/runtime/codex-wiring.js';
import type { Pool } from 'pg';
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
    // One notice per deactivated API account, and one for the pause.
    expect(h.notices.filter(n => n.startsWith('SF API-Konto deaktiviert'))).toHaveLength(2);
    expect(h.notices.filter(n => n.startsWith('SF Coding pausiert'))).toHaveLength(1);
    expect(h.notices.find(n => n.startsWith('SF Coding pausiert'))).toContain(`SF Coding pausiert: owner/target\n${reason}.`);
    expect(h.store.view(42)).toEqual([expect.objectContaining({ purpose: 'coding', reason, accounts: ['Anthropic API', 'Abo (Tageslimit)', 'OpenAI'] })]);
  });
  it('runs when one agent still has credit', async () => {
    const h = holds();
    h.store.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    expect(await h.store.coding(target, [{ account: 'anthropic' }, { account: 'openai' }])).toEqual({ held: false });
    expect(h.notices.filter(n => !n.startsWith('SF API-Konto deaktiviert'))).toEqual([]); expect(h.store.view(42)).toEqual([]);
  });
  it('lets one probe start through per 15 minutes, and a working answer lifts the hold with one notice', async () => {
    const h = holds(), marks = [{ account: 'subscription' as const }, { account: 'openai' as const }];
    for (const account of ['subscription', 'openai'] as const) h.store.exhaustedAnswer(target, 'coding', { account, resetAt: null });
    expect(await h.store.coding(target, marks)).toMatchObject({ held: true, probe: false });
    h.advance(holdProbeIntervalMs - 1000);
    expect(await h.store.coding(target, marks)).toMatchObject({ held: true, probe: false });
    h.advance(1000);
    expect(await h.store.coding(target, marks)).toMatchObject({ held: true, probe: true });
    expect(await h.store.coding(target, marks)).toMatchObject({ held: true, probe: false });
    await h.store.workingAnswer(target, 'coding', 'subscription');
    expect(await h.store.coding(target, marks)).toEqual({ held: false });
    expect(h.notices.filter(n => n.startsWith('SF Coding'))).toHaveLength(2);
    expect(h.notices.at(-1)).toContain('SF Coding läuft wieder: owner/target');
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

describe('a start while the ChatGPT subscription is busy', () => {
  const codexSub = { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', credential: 'subscription' };
  const claude = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
  /** A controller over a real lease store: `holder` holds the subscription's lease until it is released. */
  const setup = (agents: unknown[], h = holds(), isPrivate = true) => {
    const cfg = config(); cfg.execution.engine = 'temporal';
    cfg.workers.coding = { enabled: true, agents, validationWorkflow: null, loopback: false, smallPullRequests: true } as unknown as Config['workers']['coding'];
    const lease: { holder: string | null } = { holder: null }, waiting = vi.fn();
    const chatgpt = chatgptPort({ codexLeaseHolder: async () => lease.holder }, async () => isPrivate, account => h.store.skip(account), waiting);
    const repo = { repositoryId: 42, repository: 'owner/target', config: async () => cfg, coding: {}, chatgpt,
      providerHold: (marks: Parameters<ProviderHolds['coding']>[1]) => h.store.coding(target, marks) } as unknown as RuntimeRepository;
    return { h, lease, waiting, chatgpt, controller: new RuntimeController(repo, {} as RuntimeStore, {} as Client) };
  };
  it('starts when another account of the list is usable', async () => {
    const f = setup([codexSub, claude]); f.lease.holder = 'other';
    await expect(f.controller.preflight(1)).resolves.toBeUndefined();
    expect(f.waiting).not.toHaveBeenCalled();
  });
  it('refuses a start without one, and starts it once the lease is free, with no hold and no notice', async () => {
    const f = setup([codexSub]); f.lease.holder = 'other';
    await expect(f.controller.preflight(1)).rejects.toMatchObject({ code: 'CHATGPT_BUSY', detail: 'Das ChatGPT-Abo wird gerade von einem anderen Lauf genutzt' });
    expect(f.waiting).toHaveBeenCalledTimes(1);
    expect(f.h.store.skipped()).toEqual([]); expect(f.h.store.view(42)).toEqual([]); expect(f.h.notices).toEqual([]);
    f.lease.holder = null;
    await expect(f.controller.preflight(1)).resolves.toBeUndefined();
  });
  it('refuses a start whose other accounts are used up', async () => {
    const f = setup([codexSub, claude]); f.lease.holder = 'other';
    f.h.store.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    await expect(f.controller.preflight(1)).rejects.toMatchObject({ code: 'CHATGPT_BUSY' });
  });
  it('changes nothing for the execution that holds the lease, a public repository or a free lease', async () => {
    const f = setup([codexSub]); f.lease.holder = 'same';
    expect(await f.chatgpt.inUse('same')).toBe(false);
    expect(await f.chatgpt.inUse('new')).toBe(true);
    const open = setup([codexSub], holds(), false); open.lease.holder = 'other';
    await expect(open.controller.preflight(1)).resolves.toBeUndefined();
  });
  it('keeps the hold, with its reset time, for a subscription that is really used up', async () => {
    const f = setup([codexSub]); f.lease.holder = 'other';
    f.h.store.exhaustedAnswer(target, 'coding', { account: 'chatgpt', resetAt: new Date(f.h.now() + 3600000).toISOString() });
    await expect(f.controller.preflight(1)).rejects.toMatchObject({ code: 'PROVIDER_HOLD' });
  });
  it('tells the release of a held lease, and only of a held one', async () => {
    let rowCount = 0;
    const store = new RealRuntimeStore({ query: async () => ({ rowCount, rows: [] }) } as unknown as Pool), released = vi.fn();
    store.onCodexLeaseReleased = released;
    await store.releaseCodexLease('other'); expect(released).not.toHaveBeenCalled();
    rowCount = 1;
    await store.releaseCodexLease('holder'); expect(released).toHaveBeenCalledTimes(1);
  });
  it('writes no intent, spends no attempt and keeps the task queued with the busy reason', async () => {
    const github = new MemoryGitHub(), cfg = config(); cfg.execution.engine = 'temporal';
    github.state.issues.push({ ...issue(), readyAt: clock.toISOString() });
    const reason = 'Das ChatGPT-Abo wird gerade von einem anderen Lauf genutzt';
    const start = vi.fn(async () => { throw new Error('must not start'); });
    const manager = new Manager(github, cfg, new StaticPlanner(), { correlationId: 'busy-test', now: () => clock,
      workerRuntime: { start, preflight: async () => { throw new RuntimeAdmissionRejected('CHATGPT_BUSY', reason); }, readyIsGrant: true, observations: async () => [], cancel: vi.fn(async () => {}) } });
    const report = await manager.run();
    expect(start).not.toHaveBeenCalled();
    const task = reconstruct(manager.settledSnapshot!, cfg, clock)[0]!;
    expect(task.attemptsUsed).toBe(0); expect(task.issue.labels).not.toContain('harness:failed');
    const status = (github.state.comments.get(1) ?? []).find(c => c.body.startsWith('<!-- software-factory:status -->'))!.body;
    expect(status).toContain(reason); expect(status).not.toContain('erschöpft');
    const [entry] = queueEntries(manager.settledSnapshot!, cfg, report, github.repository, manager.lastRejections, clock, new Map(), manager.lastHolds);
    expect(entry).toMatchObject({ stage: 'queued', reason });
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
    await h.store.reviewExhausted(target, [{ account: 'subscription', resetAt: null }, { account: 'chatgpt', resetAt: null }]);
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
    await h.store.reviewExhausted(target, [{ account: 'subscription', resetAt: null }]);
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

// SF #590: one global, durable limit state per account.
describe('the global account limits', () => {
  const other = { repositoryId: 7, repository: 'owner/other' };
  function ledgerHolds() {
    let now = Date.parse('2026-12-07T18:24:00Z');
    const rows = new Map<string, { account: 'anthropic' | 'openai' | 'subscription' | 'chatgpt'; kind: 'api' | 'subscription'; at: string; resetAt: string | null }>();
    const notices: string[] = [];
    const make = () => new ProviderHolds({ now: () => now, notice: async (_t, text) => { notices.push(text); },
      ledger: { load: async () => [...rows.values()], save: async r => { rows.set(r.account, r); }, remove: async a => { rows.delete(a); } } });
    return { make, rows, notices, advance: (ms: number) => { now += ms; }, now: () => now };
  }
  it('remembers an exhausted account for every repository, with kind, time and reset time, across a restart', async () => {
    const h = ledgerHolds(), first = h.make(), resetAt = new Date(h.now() + 3600000).toISOString();
    first.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt });
    await new Promise(r => setTimeout(r));
    expect(h.rows.get('subscription')).toEqual({ account: 'subscription', kind: 'subscription', at: new Date(h.now()).toISOString(), resetAt });
    const restarted = h.make(); await restarted.restore();
    expect(await restarted.coding(other, [{ account: 'subscription' }])).toMatchObject({ held: true });
    expect(restarted.limits()).toEqual([expect.objectContaining({ account: 'subscription', state: 'exhausted', resetAt, resumesAt: resetAt })]);
    h.advance(3600000);
    expect(await restarted.coding(other, [{ account: 'subscription' }])).toEqual({ held: false });
    await new Promise(r => setTimeout(r));
    expect(h.rows.size).toBe(0);
  });
  it('skips an exhausted account in the chain and runs on the free one', async () => {
    const h = ledgerHolds(), limits = h.make();
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt: new Date(h.now() + 3600000).toISOString() });
    expect(limits.skipped()).toEqual(['subscription']);
    expect(await limits.coding(other, [{ account: 'subscription' }, { account: 'openai' }])).toEqual({ held: false });
  });
  it('without a reset time the subscription is asked again after 15 minutes', async () => {
    const h = ledgerHolds(), limits = h.make();
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt: null });
    expect(limits.skip('subscription')).toBe(true);
    h.advance(holdProbeIntervalMs);
    expect(limits.skip('subscription')).toBe(false);
    expect(limits.limits()).toHaveLength(1);
  });
  it('pauses when every account is out, notifies once with the Berlin reset time, and resumes at the reset time', async () => {
    const h = ledgerHolds(), limits = h.make(), resetAt = '2026-12-07T20:30:00.000Z';
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt });
    for (let i = 0; i < 3; i++) expect(await limits.coding(target, [{ account: 'subscription' }])).toMatchObject({ held: true, probe: false });
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('SF Coding pausiert');
    expect(h.notices[0]).toContain('07.12. 21:30 Uhr (Europe/Berlin)');
    h.advance(3 * 3600000);
    expect(await limits.coding(target, [{ account: 'subscription' }])).toEqual({ held: false });
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toContain('SF Coding läuft wieder');
    expect(h.notices[1]).toContain('21:30 Uhr (Europe/Berlin)');
  });
  it('deactivates an API account until a person reactivates it, with one notice that names the top-up', async () => {
    const h = ledgerHolds(), limits = h.make();
    limits.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    limits.exhaustedAnswer(other, 'review', { account: 'anthropic', resetAt: null });
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('SF API-Konto deaktiviert: Anthropic API');
    expect(h.notices[0]).toContain('nach dem Aufladen von selbst wieder');
    h.advance(24 * 3600000);
    await limits.workingAnswer(target, 'coding', 'anthropic');
    expect(limits.skip('anthropic')).toBe(true);
    expect(limits.limits()).toEqual([expect.objectContaining({ account: 'anthropic', kind: 'api', state: 'disabled', resumesAt: null })]);
    // Never probed: the hold stays without a probe start.
    for (let i = 0; i < 2; i++) expect(await limits.coding(target, [{ account: 'anthropic' }])).toMatchObject({ held: true, probe: false });
    h.advance(holdProbeIntervalMs);
    expect(await limits.coding(target, [{ account: 'anthropic' }])).toMatchObject({ held: true, probe: false });
    expect(limits.reactivate('anthropic', 'monitor')).toBe(true);
    expect(limits.skip('anthropic')).toBe(false);
    expect(await limits.coding(target, [{ account: 'anthropic' }])).toEqual({ held: false });
    await new Promise(r => setTimeout(r));
    expect(h.rows.size).toBe(0);
  });
  it('asks a deactivated API account once an hour and reactivates it when the probe answers', async () => {
    let now = Date.parse('2026-12-15T12:00:00Z');
    const answers: Record<string, 'available' | 'exhausted' | 'unknown'> = { anthropic: 'exhausted', openai: 'unknown' };
    const asked: string[] = [];
    const rows = new Map<string, unknown>();
    const limits = new ProviderHolds({ now: () => now, probe: async (_t, _p, account) => { asked.push(account); return answers[account]!; },
      ledger: { load: async () => [], save: async r => { rows.set(r.account, r); }, remove: async a => { rows.delete(a); } } });
    limits.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    limits.exhaustedAnswer(target, 'review', { account: 'openai', resetAt: null });
    expect(await limits.probeDeactivated()).toEqual([]);
    expect(asked).toEqual([]);
    now += apiReactivationProbeIntervalMs;
    expect(await limits.probeDeactivated()).toEqual([]);
    expect(asked).toEqual(['anthropic', 'openai']);
    expect(limits.skip('anthropic')).toBe(true);
    // Within the hour nothing is asked again.
    now += apiReactivationProbeIntervalMs / 2;
    answers.anthropic = 'available';
    expect(await limits.probeDeactivated()).toEqual([]);
    expect(asked).toHaveLength(2);
    now += apiReactivationProbeIntervalMs / 2;
    expect(await limits.probeDeactivated()).toEqual(['anthropic']);
    expect(limits.skip('anthropic')).toBe(false);
    expect(limits.skip('openai')).toBe(true);
    expect(await limits.coding(target, [{ account: 'anthropic' }])).toEqual({ held: false });
    await new Promise(r => setTimeout(r));
    expect([...rows.keys()]).toEqual(['openai']);
    // A subscription account is never asked by this probe.
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt: null });
    now += apiReactivationProbeIntervalMs;
    asked.length = 0;
    await limits.probeDeactivated();
    expect(asked).toEqual(['openai']);
  });
  it('starts the hour anew after a manual reactivation and a new deactivation', async () => {
    let now = Date.parse('2026-12-15T12:00:00Z');
    const asked: string[] = [];
    const limits = new ProviderHolds({ now: () => now, reactivationProbe: async (_t, _p, account) => { asked.push(account); return 'exhausted'; } });
    limits.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    now += apiReactivationProbeIntervalMs;
    await limits.probeDeactivated();
    expect(asked).toEqual(['anthropic']);
    limits.reactivate('anthropic', 'monitor');
    now += 60000;
    limits.exhaustedAnswer(target, 'coding', { account: 'anthropic', resetAt: null });
    now += apiReactivationProbeIntervalMs / 2;
    await limits.probeDeactivated();
    expect(asked).toEqual(['anthropic']);
  });
  it('asks a deactivation restored after a broker restart at once', async () => {
    const at = '2026-12-01T10:00:00.000Z', asked: string[] = [];
    const limits = new ProviderHolds({ now: () => Date.parse('2026-12-15T12:00:00Z'), probe: async (_t, _p, account) => { asked.push(account); return 'available'; },
      ledger: { load: async () => [{ account: 'anthropic', kind: 'api', at, resetAt: null }], save: async () => undefined, remove: async () => undefined } });
    await limits.restore();
    expect(limits.skip('anthropic')).toBe(true);
    expect(await limits.probeDeactivated()).toEqual(['anthropic']);
    expect(asked).toEqual(['anthropic']);
    expect(limits.limits()).toEqual([]);
  });
  it('keeps the reported reset time when a later answer names none, and never probes before it', async () => {
    const h = ledgerHolds(), limits = h.make(), resetAt = new Date(h.now() + 3 * 3600000).toISOString();
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt });
    limits.exhaustedAnswer(other, 'review', { account: 'anthropic', resetAt: null });
    h.advance(holdProbeIntervalMs);
    // The rejection of the skipped subscription (the review path writes it back as an answer) changes nothing.
    limits.exhaustedAnswer(other, 'review', limits.exhaustionOf('subscription')!);
    limits.exhaustedAnswer(other, 'review', { account: 'subscription', resetAt: null });
    expect(limits.exhaustionOf('subscription')).toEqual({ account: 'subscription', resetAt });
    expect(limits.limits().find(l => l.account === 'subscription')).toMatchObject({ since: new Date(h.now() - holdProbeIntervalMs).toISOString(), resetAt, resumesAt: resetAt });
    await new Promise(r => setTimeout(r));
    expect(h.rows.get('subscription')?.resetAt).toBe(resetAt);
    // No probe start in the pause while the subscription has a reset time and the API account is deactivated, however long it lasts.
    for (let i = 0; i < 4; i++) {
      h.advance(holdProbeIntervalMs);
      expect(await limits.coding(target, [{ account: 'subscription' }, { account: 'anthropic' }])).toMatchObject({ held: true, probe: false });
    }
    expect(limits.skipped().sort()).toEqual(['anthropic', 'subscription']);
  });
  it('asks again every 15 minutes for a subscription without a reset time, and a repeated answer does not postpone it', async () => {
    const h = ledgerHolds(), limits = h.make();
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt: null });
    expect(await limits.coding(target, [{ account: 'subscription' }])).toMatchObject({ held: true, probe: false });
    h.advance(holdProbeIntervalMs - 60000);
    limits.exhaustedAnswer(other, 'review', { account: 'subscription', resetAt: null });
    h.advance(60000);
    expect(limits.skip('subscription')).toBe(false);
    expect(await limits.coding(target, [{ account: 'subscription' }])).toMatchObject({ held: true, probe: true });
  });
  it('lets a successful call release its own account only', async () => {
    const h = ledgerHolds(), limits = h.make(), resetAt = new Date(h.now() + 3600000).toISOString();
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt });
    limits.exhaustedAnswer(target, 'review', { account: 'openai', resetAt: null });
    await limits.reviewExhausted(target, [{ account: 'subscription', resetAt }, { account: 'openai', resetAt: null }]);
    limits.accountWorked('anthropic');
    await limits.reviewSucceeded(target);
    expect(limits.view(target.repositoryId)).toEqual([]);
    expect(limits.skipped().sort()).toEqual(['openai', 'subscription']);
  });
  it('notifies once per purpose for all repositories, and again only when the last one resumes', async () => {
    const h = ledgerHolds(), limits = h.make(), resetAt = new Date(h.now() + 3600000).toISOString();
    limits.exhaustedAnswer(target, 'coding', { account: 'subscription', resetAt });
    await limits.coding(target, [{ account: 'subscription' }]);
    await limits.coding(other, [{ account: 'subscription' }]);
    await limits.coding(target, [{ account: 'subscription' }]);
    expect(h.notices.filter(n => n.startsWith('SF Coding pausiert'))).toHaveLength(1);
    h.advance(3600000);
    await limits.coding(target, [{ account: 'subscription' }]);
    await limits.coding(other, [{ account: 'subscription' }]);
    expect(h.notices.filter(n => n.startsWith('SF Coding läuft wieder'))).toHaveLength(1);
  });
  it('ends a review pause of API accounts after reactivation', async () => {
    const h = ledgerHolds(), limits = h.make();
    await limits.reviewExhausted(target, [{ account: 'anthropic', resetAt: null }, { account: 'openai', resetAt: null }]);
    h.advance(holdProbeIntervalMs * 4);
    expect(await limits.reviewHeld(target)).toBe(true);
    limits.reactivate('openai', 'manager');
    expect(await limits.reviewHeld(target)).toBe(false);
    expect(limits.view(target.repositoryId)).toEqual([]);
  });
  it('keeps a deactivated API account off after a restart', async () => {
    const h = ledgerHolds(), first = h.make();
    first.exhaustedAnswer(target, 'coding', { account: 'openai', resetAt: null });
    await new Promise(r => setTimeout(r));
    const restarted = h.make(); await restarted.restore();
    expect(restarted.skipped()).toEqual(['openai']);
  });
});
