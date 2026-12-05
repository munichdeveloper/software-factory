import { z } from 'zod';
import type { ClaudeCall } from '../llm/claude.js';
import { openaiTokens, recordLlmCall } from '../llm/analytics.js';
import { decisionAnswerSchema, decisionTimeoutMs, type OpsDecider } from './ops-agent.js';

/**
 * The ops agent's language model (software-factory#467): the same provider chain as the merge review (Claude API key, OpenAI, then the
 * Claude subscription), one structured call per decision, recorded as step `ops-agent` through the calls' own analytics. Any failure
 * of a link goes to the next; when every link fails the error reaches the agent, which escalates.
 */
export function opsDecider(a: { claude?: ClaudeCall | undefined; subscription?: ClaudeCall | undefined; claudeModel: string; openaiKey: string; openaiModel?: string; fetcher?: typeof fetch }): OpsDecider {
  const fetcher = a.fetcher ?? fetch, openaiModel = a.openaiModel ?? 'gpt-6.1-sol';
  const viaClaude = (call: ClaudeCall) => ({ system, context }: { system: string; context: string }) =>
    call({ model: a.claudeModel, maxTokens: 2000, timeoutMs: decisionTimeoutMs - 5000, system, input: context, schema: decisionAnswerSchema });
  const viaOpenAI = async ({ system, context }: { system: string; context: string }) => {
    if (!a.openaiKey) throw new Error('OPENAI_KEY_MISSING');
    const response = await fetcher('https://api.openai.com/v1/responses', { method: 'POST', signal: AbortSignal.timeout(decisionTimeoutMs - 5000),
      headers: { Authorization: `Bearer ${a.openaiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: openaiModel, store: false, max_output_tokens: 2000, instructions: system, input: context,
        text: { format: { type: 'json_schema', name: 'ops_decision', strict: true, schema: z.toJSONSchema(decisionAnswerSchema) } } }) });
    if (!response.ok) throw new Error('OPENAI_UNAVAILABLE');
    const body = await response.json() as { status?: string; output?: { content?: { type?: string; text?: string }[] }[] };
    recordLlmCall('openai', openaiModel, null, openaiTokens(body), body.status === 'completed' ? 'success' : 'failed');
    if (body.status !== 'completed') throw new Error('OPENAI_INCOMPLETE');
    return decisionAnswerSchema.parse(JSON.parse(body.output?.flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text ?? '').join('') ?? ''));
  };
  const chain = [...(a.claude ? [viaClaude(a.claude)] : []), ...(a.openaiKey ? [viaOpenAI] : []), ...(a.subscription ? [viaClaude(a.subscription)] : [])];
  return { async decide(request) {
    let last: unknown = new Error('NO_MODEL');
    for (const link of chain) { try { return await link(request); } catch (error) { last = error; } }
    throw last;
  } };
}
