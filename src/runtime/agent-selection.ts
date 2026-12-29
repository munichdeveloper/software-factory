import Anthropic from '@anthropic-ai/sdk';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { codingExecutionSchema, type CodingExecutionRequest, type CodingFallback } from './coding-contract.js';
import { resolveModel } from '../llm/model-catalog.js';

/**
 * Agent selection for workers.coding.agents (software-factory#133). Neither Anthropic nor OpenAI publishes the
 * remaining prepaid credit of an API key, so the executor asks each provider with a minimal request, in priority
 * order, whether the key can still be used, and runs the first agent that can. Only a definite answer skips an agent
 * (credit used up, spend limit reached, key missing or refused); a transient failure (rate limit, overload, network)
 * keeps the agent, which then retries as usual.
 */
export type ProbeOutcome = 'available' | 'exhausted' | 'missing-key' | 'rejected';
/** An exhausted answer may name when the account works again (the Claude subscription's usage window). */
export type ProbeAnswer = ProbeOutcome | { outcome: ProbeOutcome; resetAt?: string };
export type Probe = (agent: CodingFallback) => Promise<ProbeAnswer>;
const agentSchema = z.strictObject({ worker: z.enum(['codex', 'claude']), model: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/), effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
  /** subscription: Claude Code with the Claude subscription's OAuth token, or Codex with the ChatGPT subscription's token, instead of the API key. */
  credential: z.literal('subscription').optional() });
/** What the executor uploads as coding-agent-<executionId>; the broker names the agent and alerts from it. */
export const agentSelectionSchema = z.strictObject({ version: z.literal(1), executionId: z.string().regex(/^[a-f0-9]{32}$/),
  selected: agentSchema.nullable(),
  skipped: z.strictObject({ ...agentSchema.shape, reason: z.enum(['exhausted', 'missing-key', 'rejected', 'private-only']),
    /** When an exhausted account works again, where its answer named it (the subscription's usage window, SF #393). */
    resetAt: z.iso.datetime().optional() }).array().max(4) });
export type AgentSelection = z.infer<typeof agentSelectionSchema>;

/**
 * Returns the plain request for the Harness (or null when no agent can run) and the record of the choice. The chosen
 * agent's credential is not part of the request: the executor hands the Harness the matching secret instead.
 */
export async function selectAgent(input: CodingExecutionRequest, probe: Probe): Promise<{ request: CodingExecutionRequest | null; selection: AgentSelection }> {
  const { fallbacks, ...plain } = input;
  delete plain.probe; // a broker hint only; the Harness gets a plain request
  delete plain.brokerUrl;
  const { credential: mainCredential, ...rest } = plain;
  const candidates: CodingFallback[] = [{ worker: plain.worker, model: plain.model, effort: plain.effort, ...(mainCredential ? { credential: mainCredential } : {}) }, ...(fallbacks ?? [])];
  const skipped: AgentSelection['skipped'] = [];
  for (const candidate of candidates) {
    const answer = await probe(candidate), outcome = typeof answer === 'string' ? answer : answer.outcome;
    const resetAt = typeof answer === 'string' || outcome !== 'exhausted' ? undefined : answer.resetAt;
    if (outcome === 'available') {
      const request = codingExecutionSchema.parse({ ...rest, worker: candidate.worker, model: candidate.model, effort: candidate.effort });
      return { request, selection: { version: 1, executionId: plain.executionId, selected: candidate, skipped } };
    }
    skipped.push({ ...candidate, reason: outcome, ...(resetAt ? { resetAt } : {}) });
  }
  return { request: null, selection: { version: 1, executionId: plain.executionId, selected: null, skipped } };
}

const probeText = 'Reply with OK.';
const probeTimeout = 20000;

/** Anthropic: a one-line Messages request with the agent's own model, so a model the key cannot use also shows. */
export async function probeClaude(key: string | undefined, model: string, client?: Anthropic): Promise<ProbeOutcome> {
  const id = resolveModel(model);
  if (!key) return 'missing-key';
  const anthropic = client ?? new Anthropic({ apiKey: key, maxRetries: 0, timeout: probeTimeout });
  try {
    await anthropic.messages.create({ model: id, max_tokens: 16, messages: [{ role: 'user', content: probeText }] });
    return 'available';
  } catch (error) {
    if (anthropicExhausted(error)) return 'exhausted';
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) return 'rejected';
    return 'available';
  }
}
/**
 * The definite answers of the Anthropic API that its credit is used up (SF #393: the probe and the provider hold use the
 * same ones). The monthly spend cap of the usage tier (a 429 that does not clear by waiting), a used-up prepaid balance
 * or the workspace/organization usage limit set in the Console (2026-11-23: "You have reached your specified API usage
 * limits. You will regain access on <date>"), both 400 invalid_request_error, and 402. A rate limit without the spend
 * cap, an overload, a timeout or a network error is no such answer.
 */
export const anthropicExhaustedText = /credit balance|reached your specified API usage limits/i;
export function anthropicExhausted(error: unknown): boolean {
  if (error instanceof Anthropic.EnforcedSpendLimitReachedError) return true;
  if (error instanceof Anthropic.RateLimitError) return /enforced_spend_limit_reached/.test(JSON.stringify(error.error ?? null));
  if (error instanceof Anthropic.BadRequestError) return anthropicExhaustedText.test(error.message);
  return error instanceof Anthropic.APIError && error.status === 402;
}
/** OpenAI's definite answer that the credit is used up: 429 with insufficient_quota, or its "Quota exceeded" text. */
export const openaiExhausted = (status: number, code: string, message = '') =>
  status === 429 && (/insufficient_quota/.test(code) || /Quota exceeded/i.test(message));
/**
 * When the Claude subscription's usage window ends, from Claude Code's usage-limit answer ("Claude AI usage limit
 * reached|<epoch seconds>"); null where the answer names no exact time.
 */
export function subscriptionResetAt(text: string): string | null {
  const match = /usage limit reached\|([0-9]{9,11})\b/i.exec(text);
  if (!match) return null;
  const at = Number(match[1]) * 1000;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
/** OpenAI: a minimal Responses request; insufficient_quota means the credit is used up. */
export async function probeCodex(key: string | undefined, model: string, fetcher: Fetcher = fetch): Promise<ProbeOutcome> {
  const id = resolveModel(model);
  if (!key) return 'missing-key';
  let response: Response;
  try {
    response = await fetcher('https://api.openai.com/v1/responses', { method: 'POST', signal: AbortSignal.timeout(probeTimeout),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, input: probeText, max_output_tokens: 16, store: false }) });
  } catch { return 'available'; }
  if (response.ok) return 'available';
  if (response.status === 401 || response.status === 403) return 'rejected';
  let code = '', message = '';
  try { const body = await response.json() as { error?: { code?: unknown; type?: unknown; message?: unknown } }; code = `${String(body.error?.code ?? '')} ${String(body.error?.type ?? '')}`; message = String(body.error?.message ?? ''); } catch { /* no body */ }
  return openaiExhausted(response.status, code, message) ? 'exhausted' : 'available';
}

/**
 * The strict probe that may reactivate a deactivated API account (provider-hold.ts probeDeactivated): only a real answer counts as
 * available. A timeout, network error, 5xx, rate limit or refused key is 'unknown' and keeps the account deactivated, unlike the
 * run probes above, which let a run try on anything but a definite exhaustion answer.
 */
export async function confirmClaude(key: string | undefined, model: string, client?: Anthropic): Promise<'available' | 'exhausted' | 'unknown'> {
  const id = resolveModel(model);
  if (!key) return 'unknown';
  const anthropic = client ?? new Anthropic({ apiKey: key, maxRetries: 0, timeout: probeTimeout });
  try {
    await anthropic.messages.create({ model: id, max_tokens: 16, messages: [{ role: 'user', content: probeText }] });
    return 'available';
  } catch (error) { return anthropicExhausted(error) ? 'exhausted' : 'unknown'; }
}
/** OpenAI's strict reactivation probe (see confirmClaude). */
export async function confirmCodex(key: string | undefined, model: string, fetcher: Fetcher = fetch): Promise<'available' | 'exhausted' | 'unknown'> {
  const id = resolveModel(model);
  if (!key) return 'unknown';
  let response: Response;
  try {
    response = await fetcher('https://api.openai.com/v1/responses', { method: 'POST', signal: AbortSignal.timeout(probeTimeout),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, input: probeText, max_output_tokens: 16, store: false }) });
  } catch { return 'unknown'; }
  if (response.ok) return 'available';
  let code = '', message = '';
  try { const body = await response.json() as { error?: { code?: unknown; type?: unknown; message?: unknown } }; code = `${String(body.error?.code ?? '')} ${String(body.error?.type ?? '')}`; message = String(body.error?.message ?? ''); } catch { /* no body */ }
  return openaiExhausted(response.status, code, message) ? 'exhausted' : 'unknown';
}

export type CommandRunner = (command: string, args: string[], env: Record<string, string>, timeoutMs: number) => Promise<{ code: number; stdout: string }>;
const runCommand: CommandRunner = (command, args, env, timeoutMs) => new Promise(resolve => {
  const child = execFile(command, args, { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout) => {
    resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout) });
  });
  child.stdin?.end();
});
/**
 * A Claude subscription (OAuth token from `claude setup-token`): one minimal print-mode run of the pinned Claude Code
 * CLI, because subscription tokens are meant for Claude Code. A 429 means the subscription's usage limit is reached
 * (5-hour or weekly window), 401/403 a token that no longer works. Anything else, an install failure included, keeps the
 * agent: the run itself then decides. Without retries, and without the API key in the environment, which Claude Code
 * would otherwise prefer.
 */
export async function probeClaudeSubscription(token: string | undefined, model: string, version: string, run: CommandRunner = runCommand): Promise<ProbeAnswer> {
  if (!token) return 'missing-key';
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) return 'available';
  const home = await mkdtemp(join(tmpdir(), 'sf-claude-probe-'));
  try {
    const result = await run('npx', ['--yes', `@anthropic-ai/claude-code@${version}`, '--print', '--model', resolveModel(model), '--max-turns', '1',
      '--output-format', 'json', '--strict-mcp-config', probeText], {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_MAX_RETRIES: '0',
      DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}), ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {})
    }, 180000);
    let status: unknown = null, text: unknown = null;
    try { ({ api_error_status: status, result: text } = JSON.parse(result.stdout.trim().split('\n').pop() ?? '') as { api_error_status?: unknown; result?: unknown }); } catch { return 'available'; }
    // The usage window of the plan; its answer often names the reset time, until which the subscription is held (SF #393).
    if (status === 429) { const resetAt = typeof text === 'string' ? subscriptionResetAt(text) : null; return resetAt ? { outcome: 'exhausted', resetAt } : 'exhausted'; }
    if (status === 401 || status === 403) return 'rejected';
    return 'available';
  } finally { await rm(home, { recursive: true, force: true }); }
}

/** The audience of the job's OIDC token for the broker (runtime/oidc.ts oidcAudience). */
const brokerAudience = 'software-factory-broker';
/**
 * The ChatGPT subscription (Codex, concept #440): the probe fetches the access token from the broker's token route with
 * the job's GitHub OIDC token, the way the Harness will. Without the OIDC permission (`id-token: write`) the job has no
 * request URL and the entry counts as missing-key. 200 = available (the token itself is not read), 409 (busy with
 * another execution) and 429 (usage limit, with `resetAt` where named) = exhausted, 401/403 = rejected. Anything else
 * (unreachable broker or timeout, 404 route off, 5xx) counts as missing-key: the broker cannot give a token, so the next agent runs.
 */
export async function probeCodexSubscription(broker: { brokerUrl?: string; executionId: string }, env: Record<string, string | undefined>, fetcher: Fetcher = fetch): Promise<ProbeAnswer> {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL, requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken || !broker.brokerUrl) return 'missing-key';
  let oidc: string;
  try {
    const url = new URL(requestUrl); url.searchParams.set('audience', brokerAudience);
    const answer = await fetcher(url.toString(), { signal: AbortSignal.timeout(probeTimeout), headers: { authorization: `Bearer ${requestToken}` } });
    if (!answer.ok) return 'missing-key';
    const value = ((await answer.json()) as { value?: unknown }).value;
    if (typeof value !== 'string' || !value) return 'missing-key';
    oidc = value;
  } catch { return 'missing-key'; }
  let response: Response;
  try {
    response = await fetcher(`${broker.brokerUrl.replace(/\/+$/, '')}/v1/codex-subscription/token`, { method: 'POST', signal: AbortSignal.timeout(probeTimeout),
      headers: { authorization: `Bearer ${oidc}`, 'content-type': 'application/json' }, body: JSON.stringify({ executionId: broker.executionId }) });
  } catch { return 'missing-key'; }
  if (response.ok) return 'available';
  if (response.status === 401 || response.status === 403) return 'rejected';
  if (response.status === 409) return 'exhausted';
  if (response.status === 429) {
    try {
      const resetAt = ((await response.json()) as { resetAt?: unknown }).resetAt;
      if (typeof resetAt === 'string' && z.iso.datetime({ offset: true }).safeParse(resetAt).success) return { outcome: 'exhausted', resetAt: new Date(resetAt).toISOString() };
    } catch { /* no readable body: no reset time */ }
    return 'exhausted';
  }
  // Anything else (404 from an unwired route, 5xx, ...): the broker cannot give a token, so the next agent of the list runs.
  return 'missing-key';
}

export function providerProbe(env: Record<string, string | undefined>, broker: { brokerUrl?: string; executionId?: string } = {}): Probe {
  return agent => agent.credential === 'subscription'
    ? agent.worker === 'codex' ? probeCodexSubscription({ brokerUrl: broker.brokerUrl, executionId: broker.executionId ?? '' }, env)
      : probeClaudeSubscription(env.CLAUDE_CODE_OAUTH_TOKEN, agent.model, env.CLAUDE_CODE_VERSION ?? '')
    : agent.worker === 'claude' ? probeClaude(env.ANTHROPIC_API_KEY, agent.model) : probeCodex(env.OPENAI_API_KEY, agent.model);
}
