import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { confirmCodex, probeClaude, probeClaudeSubscription, probeCodex, probeCodexSubscription, providerProbe, selectAgent, type CommandRunner, type ProbeOutcome } from '../src/runtime/agent-selection.js';
import { codingExecutionSchema, type CodingExecutionRequest } from '../src/runtime/coding-contract.js';

const request = (fallbacks?: CodingExecutionRequest['fallbacks']): CodingExecutionRequest => codingExecutionSchema.parse({
  contractVersion: '3.0', executionId: 'a'.repeat(32), worker: 'claude', model: 'claude-opus-5-5', effort: 'high',
  task: { id: 'github:o/r#1', version: 'b'.repeat(64), description: 'Do it', acceptanceCriteria: ['done'], contextReferences: [] },
  baseSha: 'c'.repeat(40), allowedActions: ['edit_workspace', 'run_commands'], limits: { timeoutMinutes: 30, maxFiles: 100, maxPatchBytes: 5000000 },
  ...(fallbacks ? { fallbacks } : {}) });
const codex = { worker: 'codex' as const, model: 'gpt-6.1-sol', effort: 'high' as const };

describe('selectAgent', () => {
  it('probes a lone agent when the request asks for it and keeps the probe flag from the Harness', async () => {
    const probed = codingExecutionSchema.parse({ ...request(), probe: true });
    const asked: string[] = [];
    const result = await selectAgent(probed, async agent => { asked.push(agent.worker); return 'available'; });
    expect(asked).toEqual(['claude']);
    expect(result.request).toEqual(request());
    const none = await selectAgent(probed, async () => 'exhausted');
    expect(none.request).toBeNull(); expect(none.selection.skipped.map(s => s.reason)).toEqual(['exhausted']);
  });
  it('runs the first agent whose provider has credit and hands the Harness a plain request', async () => {
    const asked: string[] = [];
    const result = await selectAgent(request([codex]), async agent => { asked.push(agent.worker); return 'available'; });
    expect(asked).toEqual(['claude']);
    expect(result.request).toEqual(request());
    expect(result.request).not.toHaveProperty('fallbacks');
    expect(result.selection).toEqual({ version: 1, executionId: 'a'.repeat(32), selected: { worker: 'claude', model: 'claude-opus-5-5', effort: 'high' }, skipped: [] });
  });
  it('falls back in order when a provider reports used-up credit or refuses the key', async () => {
    const outcomes: Record<string, ProbeOutcome> = { claude: 'exhausted', codex: 'available' };
    const result = await selectAgent(request([codex]), async agent => outcomes[agent.worker]!);
    expect(result.request).toMatchObject({ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    expect(result.selection.skipped).toEqual([{ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'exhausted' }]);
    const none = await selectAgent(request([codex]), async agent => agent.worker === 'claude' ? 'missing-key' : 'exhausted');
    expect(none.request).toBeNull();
    expect(none.selection.selected).toBeNull();
    expect(none.selection.skipped.map(s => s.reason)).toEqual(['missing-key', 'exhausted']);
  });
  it('records the subscription credential in the choice but hands the Harness a plain request', async () => {
    const sub = { worker: 'claude' as const, model: 'claude-sonnet-5-5', effort: 'medium' as const, credential: 'subscription' as const };
    const result = await selectAgent(request([codex, sub]), async agent => agent.credential ? 'available' : 'exhausted');
    expect(result.request).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(result.request).not.toHaveProperty('credential');
    expect(result.selection.selected).toEqual(sub);
    expect(result.selection.skipped.map(s => s.worker)).toEqual(['claude', 'codex']);
  });
});
describe('selectAgent with the subscription first and four entries', () => {
  const sub = { worker: 'claude' as const, model: 'claude-sonnet-5-5', effort: 'medium' as const, credential: 'subscription' as const };
  const opus = { worker: 'claude' as const, model: 'claude-opus-5-5', effort: 'high' as const };
  const terra = { worker: 'codex' as const, model: 'gpt-6.1-terra', effort: 'medium' as const };
  const four = () => codingExecutionSchema.parse({ ...request([opus, codex, terra]), worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', credential: 'subscription' });
  it('accepts four entries and runs the subscription when it is available', async () => {
    const asked: unknown[] = [];
    const result = await selectAgent(four(), async agent => { asked.push(agent.credential); return 'available'; });
    expect(asked).toEqual(['subscription']);
    expect(result.selection.selected).toEqual(sub);
  });
  it('moves on when the subscription is exhausted', async () => {
    const result = await selectAgent(four(), async agent => agent.credential ? 'exhausted' : 'available');
    expect(result.request).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5' });
    expect(result.selection.skipped).toEqual([{ ...sub, reason: 'exhausted' }]);
  });
  it('has no request left when all four are used up, and the list of five is refused', async () => {
    const none = await selectAgent(four(), async () => 'exhausted');
    expect(none.request).toBeNull(); expect(none.selection.skipped).toHaveLength(4);
    expect(() => codingExecutionSchema.parse({ ...four(), fallbacks: [opus, codex, terra, terra] })).toThrow();
  });
  it('a subscription dropped by the daily cap leaves the next entry as the main agent', async () => {
    const capped = codingExecutionSchema.parse({ ...request([codex, terra]), worker: 'claude', model: 'claude-opus-5-5', effort: 'high' });
    expect((await selectAgent(capped, async () => 'available')).selection.selected).toEqual(opus);
  });
});
describe('probeClaudeSubscription', () => {
  const runner = (stdout: string, seen?: { args: string[]; env: Record<string, string> }[]): CommandRunner => async (_c, args, env) => { seen?.push({ args, env }); return { code: 0, stdout }; };
  it('runs the pinned Claude Code with only the OAuth token and reads the API status of its result', async () => {
    const seen: { args: string[]; env: Record<string, string> }[] = [];
    expect(await probeClaudeSubscription('tok', 'claude-sonnet-5-5', '2.1.355', runner('{"is_error":false,"api_error_status":null}', seen))).toBe('available');
    expect(seen[0]!.args.slice(0, 2)).toEqual(['--yes', '@anthropic-ai/claude-code@2.1.355']);
    expect(seen[0]!.args).toContain('claude-sonnet-5-5');
    expect(seen[0]!.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CODE_MAX_RETRIES: '0' });
    expect(seen[0]!.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(await probeClaudeSubscription(undefined, 'claude-sonnet-5-5', '2.1.355')).toBe('missing-key');
    expect(await probeClaudeSubscription('tok', 'claude-sonnet-5-5', '2.1.355', runner('{"is_error":true,"api_error_status":429}'))).toBe('exhausted');
    expect(await probeClaudeSubscription('tok', 'claude-sonnet-5-5', '2.1.355', runner('{"is_error":true,"api_error_status":401}'))).toBe('rejected');
    expect(await probeClaudeSubscription('tok', 'claude-sonnet-5-5', '2.1.355', runner('{"is_error":true,"api_error_status":529}'))).toBe('available');
    expect(await probeClaudeSubscription('tok', 'claude-sonnet-5-5', '2.1.355', runner('npm ERR! network'))).toBe('available');
    expect(await probeClaudeSubscription('tok', 'claude-sonnet-5-5', 'latest', runner('{"api_error_status":429}'))).toBe('available');
  });
  it('probes the subscription only with the OAuth token', async () => {
    const probe = providerProbe({ ANTHROPIC_API_KEY: 'k' });
    expect(await probe({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', credential: 'subscription' })).toBe('missing-key');
  });
});

const fakeClaude = (error?: unknown) => ({ messages: { create: async () => { if (error) throw error; return {}; } } }) as unknown as Anthropic;
const apiError = (status: number, body: unknown) => Anthropic.APIError.generate(status, body, JSON.stringify(body), new Headers());
describe('probeClaude', () => {
  it('tells used-up credit, spend caps and refused keys from transient failures', async () => {
    expect(await probeClaude(undefined, 'claude-opus-5-5')).toBe('missing-key');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude())).toBe('available');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } })))).toBe('exhausted');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.' } })))).toBe('exhausted');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(402, { type: 'error', error: { type: 'billing_error', message: 'Billing' } })))).toBe('exhausted');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(429, { type: 'error', error: { type: 'rate_limit_error', message: 'cap', details: { error_code: 'enforced_spend_limit_reached' } } })))).toBe('exhausted');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(401, { type: 'error', error: { type: 'authentication_error', message: 'x' } })))).toBe('rejected');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } })))).toBe('available');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(apiError(529, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } })))).toBe('available');
    expect(await probeClaude('k', 'claude-opus-5-5', fakeClaude(new Error('boom')))).toBe('available');
  });
});
describe('probeCodex', () => {
  const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  it('sends a minimal Responses request with the agent model and reads insufficient_quota as used-up credit', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    expect(await probeCodex('sk-x', 'gpt-6.1-sol', async (url, init) => { sent = { url, init }; return new Response('{}', { status: 200 }); })).toBe('available');
    expect(sent!.url).toBe('https://api.openai.com/v1/responses');
    expect(JSON.parse(String(sent!.init.body))).toMatchObject({ model: 'gpt-6.1-sol', max_output_tokens: 16 });
    expect(await probeCodex(undefined, 'gpt-6.1-sol')).toBe('missing-key');
    expect(await probeCodex('sk-x', 'gpt-6.1-sol', reply(429, { error: { code: 'insufficient_quota', type: 'insufficient_quota' } }))).toBe('exhausted');
    expect(await probeCodex('sk-x', 'gpt-6.1-sol', reply(429, { error: { code: 'rate_limit_exceeded' } }))).toBe('available');
    expect(await probeCodex('sk-x', 'gpt-6.1-sol', reply(401, { error: { code: 'invalid_api_key' } }))).toBe('rejected');
    expect(await probeCodex('sk-x', 'gpt-6.1-sol', reply(500, {}))).toBe('available');
    expect(await probeCodex('sk-x', 'gpt-6.1-sol', async () => { throw new Error('network'); })).toBe('available');
  });
});

describe('the strict reactivation probe', () => {
  const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  it('counts only a real answer as available', async () => {
    expect(await confirmCodex('test-key', 'gpt-6.1-sol', reply(200, {}))).toBe('available');
    expect(await confirmCodex('test-key', 'gpt-6.1-sol', reply(429, { error: { code: 'insufficient_quota', type: 'insufficient_quota' } }))).toBe('exhausted');
    expect(await confirmCodex('test-key', 'gpt-6.1-sol', reply(429, { error: { code: 'rate_limit_exceeded' } }))).toBe('unknown');
    expect(await confirmCodex('test-key', 'gpt-6.1-sol', reply(500, {}))).toBe('unknown');
    expect(await confirmCodex('test-key', 'gpt-6.1-sol', async () => { throw new Error('network'); })).toBe('unknown');
    expect(await confirmCodex(undefined, 'gpt-6.1-sol')).toBe('unknown');
  });
});

describe('the ChatGPT subscription (codex, credential subscription)', () => {
  const codexSub = { worker: 'codex' as const, model: 'gpt-6.1-sol', effort: 'high' as const, credential: 'subscription' as const };
  const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example/token?x=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-request-token' };
  const broker = { brokerUrl: 'https://broker.example/', executionId: 'a'.repeat(32) };
  /** The OIDC request answers with a token, the broker route with the given status and body. */
  const fetcher = (status: number, body: unknown = {}, seen: { url: string; init?: RequestInit }[] = []) => (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return url.startsWith('https://actions.example') ? Response.json({ value: 'test-oidc-token' }) : Response.json(body, { status });
  }) as unknown as Parameters<typeof probeCodexSubscription>[2];
  it('asks the broker with the OIDC token of the job and maps the answers', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    expect(await probeCodexSubscription(broker, env, fetcher(200, { accessToken: 'x' }, seen))).toBe('available');
    expect(seen[0]!.url).toContain('audience=software-factory-broker');
    expect(seen[1]!.url).toBe('https://broker.example/v1/codex-subscription/token');
    expect(seen[1]!.init).toMatchObject({ method: 'POST', body: JSON.stringify({ executionId: 'a'.repeat(32) }) });
    expect((seen[1]!.init!.headers as Record<string, string>).authorization).toBe('Bearer test-oidc-token');
    expect(await probeCodexSubscription(broker, env, fetcher(409, { code: 'CODEX_SUBSCRIPTION_BUSY' }))).toBe('exhausted');
    expect(await probeCodexSubscription(broker, env, fetcher(429, { code: 'CODEX_SUBSCRIPTION_EXHAUSTED' }))).toBe('exhausted');
    expect(await probeCodexSubscription(broker, env, fetcher(429, { code: 'CODEX_SUBSCRIPTION_EXHAUSTED', resetAt: '2026-12-09T15:15:00.000Z' })))
      .toEqual({ outcome: 'exhausted', resetAt: '2026-12-09T15:15:00.000Z' });
    expect(await probeCodexSubscription(broker, env, fetcher(401))).toBe('rejected');
    expect(await probeCodexSubscription(broker, env, fetcher(403))).toBe('rejected');
  });
  it.each([404, 500, 503])('counts a %i answer as not usable', async status => {
    expect(await probeCodexSubscription(broker, env, fetcher(status))).toBe('missing-key');
  });
  it('counts a network error or timeout of the broker as not usable', async () => {
    const down = (async (url: string) => { if (url.startsWith('https://actions.example')) return Response.json({ value: 'test-oidc-token' }); throw new TypeError('fetch failed'); }) as unknown as Parameters<typeof probeCodexSubscription>[2];
    expect(await probeCodexSubscription(broker, env, down)).toBe('missing-key');
  });
  it('counts the entry as missing-key without OIDC permission or a broker address', async () => {
    expect(await probeCodexSubscription(broker, {}, fetcher(200))).toBe('missing-key');
    expect(await probeCodexSubscription({ ...broker, brokerUrl: undefined }, env, fetcher(200))).toBe('missing-key');
    const denied = (async () => new Response('no', { status: 403 })) as unknown as Parameters<typeof probeCodexSubscription>[2];
    expect(await probeCodexSubscription(broker, env, denied)).toBe('missing-key');
  });
  it('providerProbe routes the entry to the broker, not to the API key or the Claude token', async () => {
    expect(await providerProbe({ OPENAI_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' }, broker)(codexSub)).toBe('missing-key');
  });
  const base = () => codingExecutionSchema.parse({ ...request([codex]), worker: 'codex', model: 'gpt-6.1-sol', effort: 'high', credential: 'subscription', brokerUrl: 'https://broker.example',
    fallbacks: [{ worker: 'claude', model: 'claude-opus-5-5', effort: 'high' }, { ...codexSub, model: 'gpt-6.1-terra' }] });
  it('selects it first, reports the credential and hands the Harness a plain request', async () => {
    const result = await selectAgent(base(), async () => 'available');
    expect(result.selection.selected).toEqual({ ...codexSub });
    expect(result.request).toMatchObject({ worker: 'codex', model: 'gpt-6.1-sol' });
    expect(result.request).not.toHaveProperty('credential'); expect(result.request).not.toHaveProperty('brokerUrl'); expect(result.request).not.toHaveProperty('fallbacks');
  });
  it('selects it at a later position after the earlier entries are skipped', async () => {
    const plain = codingExecutionSchema.parse({ ...request([{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, codexSub]), brokerUrl: 'https://broker.example' });
    const result = await selectAgent(plain, async agent => agent.credential ? { outcome: 'available' as const } .outcome : 'exhausted');
    expect(result.selection.selected).toMatchObject({ worker: 'codex', credential: 'subscription' });
    expect(result.selection.skipped.map(s => [s.worker, s.reason])).toEqual([['claude', 'exhausted'], ['codex', 'exhausted']]);
  });
});
