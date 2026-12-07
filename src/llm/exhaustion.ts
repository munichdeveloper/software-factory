import { anthropicExhausted, openaiExhausted } from '../runtime/agent-selection.js';
import { ClaudeError } from './claude.js';

/**
 * Used-up provider accounts (SF #393). Only a definite answer of the provider counts, the same ones the credit probe
 * uses (runtime/agent-selection.ts): Anthropic's credit balance, Console usage limit or spend cap, OpenAI's
 * insufficient_quota or "Quota exceeded", and the Claude subscription's usage limit. A timeout, a rate limit without a
 * quota code, a 5xx or a network error never is.
 */
export type Account = 'anthropic' | 'openai' | 'subscription' | 'chatgpt';
export interface Exhaustion { account: Account; resetAt: string | null }

/** Every account a fallback chain asked answered with exhaustion. */
export class ProvidersExhausted extends Error {
  constructor(readonly accounts: Exhaustion[]) { super('PROVIDERS_EXHAUSTED'); this.name = 'ProvidersExhausted'; }
}
/** The accounts a failed call found used up, from a definite provider answer only; null for anything else. */
export function exhaustionOf(error: unknown): Exhaustion[] | null {
  if (error instanceof ProvidersExhausted) return error.accounts;
  if (error instanceof ClaudeError) return error.account === 'subscription' && error.status === 429 ? [{ account: 'subscription', resetAt: error.resetAt ?? null }] : null;
  if (anthropicExhausted(error)) return [{ account: 'anthropic', resetAt: null }];
  if (error instanceof Error && 'provider' in error && error.provider === 'openai' && 'exhausted' in error && error.exhausted === true) return [{ account: 'openai', resetAt: null }];
  return null;
}
/** What a fallback chain throws when its next link failed as well: exhaustion only when both links answered with it. */
export function chainFailure(first: unknown, second: unknown): unknown {
  const a = exhaustionOf(first), b = exhaustionOf(second);
  if (!a || !b) return second;
  return new ProvidersExhausted([...a, ...b].filter((x, i, all) => all.findIndex(y => y.account === x.account) === i));
}
/**
 * The error of a failed OpenAI response: the fixed message and HTTP status as before, plus whether the answer said that
 * the quota is used up. The provider's own text is read for that decision only and not kept.
 */
export async function openaiFailure(response: { status: number; json?: () => Promise<unknown> }, message: string): Promise<Error> {
  let code = '', text = '';
  try {
    const body = await response.json!() as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    code = `${String(body.error?.code ?? '')} ${String(body.error?.type ?? '')}`; text = String(body.error?.message ?? '');
  } catch { /* no readable body: no definite answer */ }
  return Object.assign(new Error(message), { status: response.status, provider: 'openai' as const, exhausted: openaiExhausted(response.status, code, text) });
}
