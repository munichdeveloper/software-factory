import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import { recordLlmCall } from './analytics.js';

/**
 * Claude as the broker's first model provider (Johannes, 2026-11-18): planner, merge review and risk assessment ask
 * Claude first and fall back to OpenAI, in the order the coding agents use. The repository configuration still names
 * OpenAI models; the Claude models come from the broker's environment, so no configuration hash changes.
 */
export interface ClaudeModels { planner: string; review: string; risk: string }
/**
 * The merge risk assessor, fixed (Johannes, 2026-11-22: "nimm ein Haiku mal fest rein dafür"): neither the router nor
 * the broker's environment chooses it. It classifies behind the hard rules of merge/risk.ts, which it cannot lower.
 */
export const claudeRiskModel = 'claude-haiku-5-5';
export const claudeModels = (env: Record<string, string | undefined>): ClaudeModels => ({
  planner: env.FACTORY_CLAUDE_PLANNER_MODEL || 'claude-opus-5-5',
  review: env.FACTORY_CLAUDE_REVIEW_MODEL || 'claude-opus-5-5',
  risk: claudeRiskModel
});
export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** OpenAI effort names onto Claude's; no effort configured means the model's own default. */
export const claudeEffort = (effort: string | null | undefined): ClaudeEffort | undefined =>
  !effort ? undefined : ['none', 'minimal', 'low'].includes(effort) ? 'low' : (effort as ClaudeEffort);

/** A failed Claude call with a fixed code only; the provider's own text never leaves this module. */
export class ClaudeError extends Error {
  /** account subscription: the answer came from the Claude subscription (Claude Code); resetAt: when its usage window ends, where named. */
  readonly account?: 'subscription'; readonly resetAt?: string | null;
  constructor(readonly code: string, readonly status?: number, details: { account?: 'subscription'; resetAt?: string | null } = {}) {
    super(`Claude ${code}`);
    if (details.account) this.account = details.account;
    if (details.resetAt !== undefined) this.resetAt = details.resetAt;
  }
}
export function claudeCode(error: unknown): string {
  if (error instanceof ClaudeError) return error.code;
  if (error instanceof Anthropic.APIConnectionTimeoutError) return 'CLAUDE_TIMEOUT';
  if (error instanceof Anthropic.APIConnectionError) return 'CLAUDE_TRANSPORT';
  if (error instanceof Anthropic.APIError && error.status) return `CLAUDE_HTTP_${error.status}`;
  return 'CLAUDE_FAILED';
}

export interface StructuredRequest<T extends z.ZodType> {
  model: string; effort?: ClaudeEffort | undefined; maxTokens: number; timeoutMs: number;
  system: string; input: string; schema: T;
}
export type ClaudeCall = <T extends z.ZodType>(request: StructuredRequest<T>) => Promise<z.infer<T>>;

/** One structured-output request. Throws ClaudeError (or the SDK's typed errors) when no valid answer came back. */
export function claudeStructured(key: string, client?: Anthropic): ClaudeCall {
  return async request => {
    if (!key && !client) throw new ClaudeError('CLAUDE_KEY_MISSING');
    // No SDK retries: the caller falls back to OpenAI instead of waiting, and the next reconciliation asks again.
    const anthropic = client ?? new Anthropic({ apiKey: key, maxRetries: 0 });
    const response = await anthropic.messages.parse({
      model: request.model, max_tokens: request.maxTokens, system: request.system,
      messages: [{ role: 'user', content: request.input }],
      output_config: { ...(request.effort ? { effort: request.effort } : {}), format: zodOutputFormat(request.schema) }
    }, { timeout: request.timeoutMs });
    const tokens = usageTokens(request.model, response.usage);
    const parsed = request.schema.safeParse(response.parsed_output);
    const failure = response.stop_reason === 'refusal' ? 'CLAUDE_REFUSED' : response.stop_reason === 'max_tokens' ? 'CLAUDE_INCOMPLETE'
      : response.parsed_output === null || response.parsed_output === undefined || !parsed.success ? 'CLAUDE_INVALID_OUTPUT' : null;
    recordLlmCall('claude', request.model, request.effort, tokens, failure ? 'failed' : 'success');
    if (failure || !parsed.success) throw new ClaudeError(failure ?? 'CLAUDE_INVALID_OUTPUT');
    return parsed.data;
  };
}

/** Tokens of every broker call, for the usage review (no text, ids and numbers only); logged, and returned for the analytics. */
function usageTokens(model: string, raw: unknown) {
  const usage = raw as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | undefined;
  console.log(JSON.stringify({ event: 'factory-llm-usage', provider: 'claude', model, input: usage?.input_tokens ?? null,
    output: usage?.output_tokens ?? null, cacheRead: usage?.cache_read_input_tokens ?? null, cacheWrite: usage?.cache_creation_input_tokens ?? null }));
  return usage && typeof usage.input_tokens === 'number' && typeof usage.output_tokens === 'number'
    ? { input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 } : null;
}

/** A tool the model may call in a tool loop: its name, what it does and the JSON schema of its input. */
export interface LoopTool { name: string; description: string; parameters: Record<string, unknown> }
export interface ToolLoopRequest<T extends z.ZodType> extends StructuredRequest<T> {
  tools: LoopTool[];
  /** At most this many model calls; the last one may call no tool any more. */
  maxRounds: number;
  /** Answers one tool call with a text; it never throws. */
  run(name: string, input: unknown): Promise<string>;
  /** True when no further tool call would be answered: the next call may call no tool and must answer. */
  exhausted?(): boolean;
}
/**
 * A structured answer after a short loop of tool calls (software-factory#534): the model may call the tools, then answers in the
 * schema. Null when it still called tools after maxRounds. `timeoutMs` covers the whole loop.
 */
export type ClaudeToolLoop = <T extends z.ZodType>(request: ToolLoopRequest<T>) => Promise<z.infer<T> | null>;
/** What the model said goes back to it as it was (text, tool calls, thinking); an empty text block would be refused. */
const asParam = (block: Anthropic.ContentBlock): Anthropic.ContentBlockParam[] =>
  block.type === 'text' ? (block.text ? [{ type: 'text', text: block.text }] : []) : block.type === 'tool_use' ? [{ type: 'tool_use', id: block.id, name: block.name, input: block.input }]
    : block.type === 'thinking' ? [{ type: 'thinking', thinking: block.thinking, signature: block.signature }] : block.type === 'redacted_thinking' ? [{ type: 'redacted_thinking', data: block.data }] : [];
/** The tool loop on the Claude API key. Every call is recorded in the analytics like a structured call. Throws ClaudeError where a call fails. */
export function claudeToolLoop(key: string, client?: Anthropic): ClaudeToolLoop {
  return async request => {
    if (!key && !client) throw new ClaudeError('CLAUDE_KEY_MISSING');
    const anthropic = client ?? new Anthropic({ apiKey: key, maxRetries: 0 });
    const deadline = Date.now() + request.timeoutMs;
    const tools: Anthropic.Tool[] = request.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool['input_schema'] }));
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: request.input }];
    for (let round = 0; round < request.maxRounds; round++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ClaudeError('CLAUDE_TIMEOUT');
      const last = round === request.maxRounds - 1 || !!request.exhausted?.();
      const response = await anthropic.messages.parse({
        model: request.model, max_tokens: request.maxTokens, system: request.system, messages, tools, tool_choice: last ? { type: 'none' } : { type: 'auto' },
        output_config: { ...(request.effort ? { effort: request.effort } : {}), format: zodOutputFormat(request.schema) }
      }, { timeout: remaining });
      const tokens = usageTokens(request.model, response.usage);
      const calls = response.content.flatMap(b => b.type === 'tool_use' ? [b] : []);
      if (response.stop_reason === 'tool_use' && calls.length) {
        recordLlmCall('claude', request.model, request.effort, tokens, 'success');
        messages.push({ role: 'assistant', content: response.content.flatMap(asParam) });
        const results: Anthropic.ContentBlockParam[] = [];
        for (const call of calls) results.push({ type: 'tool_result', tool_use_id: call.id, content: await request.run(call.name, call.input) });
        messages.push({ role: 'user', content: results });
        continue;
      }
      const parsed = request.schema.safeParse(response.parsed_output);
      const failure = response.stop_reason === 'refusal' ? 'CLAUDE_REFUSED' : response.stop_reason === 'max_tokens' ? 'CLAUDE_INCOMPLETE'
        : response.parsed_output === null || response.parsed_output === undefined || !parsed.success ? 'CLAUDE_INVALID_OUTPUT' : null;
      recordLlmCall('claude', request.model, request.effort, tokens, failure ? 'failed' : 'success');
      if (failure || !parsed.success) throw new ClaudeError(failure ?? 'CLAUDE_INVALID_OUTPUT');
      return parsed.data;
    }
    return null;
  };
}

/**
 * Where a fallback chain goes next: 'openai' after the Claude API key, 'subscription' (the Claude subscription through
 * Claude Code, llm/claude-code.ts) after everything before it failed.
 */
export type FallbackTarget = 'openai' | 'subscription';
/** One log line when a provider failed and the next one was asked instead: fixed codes only. */
export function logFallback(role: 'planner' | 'review' | 'risk' | 'size-split', error: unknown, to: FallbackTarget = 'openai') {
  console.warn(JSON.stringify({ event: 'factory-llm-fallback', role, from: to === 'openai' ? 'claude' : 'chain', to, code: claudeCode(error) }));
}
