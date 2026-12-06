import { z } from 'zod';
import type { ClaudeCall, ClaudeToolLoop } from '../llm/claude.js';
import { openaiTokens, recordLlmCall } from '../llm/analytics.js';
import { decisionAnswerSchema, decisionTimeoutMs, lookupLimits, type OpsDecider } from './ops-agent.js';

/**
 * The ops agent's language model (software-factory#467): the same provider chain as the merge review (Claude API key, OpenAI, then the
 * Claude subscription), recorded as step `ops-agent` through the calls' own analytics. Any failure of a link goes to the next; when
 * every link fails the error reaches the agent, which escalates.
 *
 * The lookups (software-factory#534): with a lookup session the Claude API key (`claudeTools`) and OpenAI links run a short tool loop,
 * at most `maxRounds` model calls, the last one without tools, and answer in decisionAnswerSchema as before. The Claude subscription
 * (the Claude Code CLI) cannot hand tool calls back: it makes today's single call with the excerpts, and so does the API key link
 * without `claudeTools`. A loop that ends without an answer returns null, which the agent counts as escalate.
 */
export const maxRounds = lookupLimits.calls + 2;
export function opsDecider(a: { claude?: ClaudeCall | undefined; claudeTools?: ClaudeToolLoop | undefined; subscription?: ClaudeCall | undefined; claudeModel: string; openaiKey: string;
  fetcher?: typeof fetch }): OpsDecider {
  const fetcher = a.fetcher ?? fetch;
  type DecideRequest = Parameters<OpsDecider['decide']>[0];
  const viaClaude = (call: ClaudeCall) => ({ system, context }: DecideRequest) =>
    call({ model: a.claudeModel, maxTokens: 2000, timeoutMs: decisionTimeoutMs - 5000, system, input: context, schema: decisionAnswerSchema });
  const viaClaudeLoop = (loop: ClaudeToolLoop, single: ClaudeCall | undefined) => (request: DecideRequest) => {
    const lookups = request.lookups;
    if (!lookups) { if (!single) throw new Error('CLAUDE_KEY_MISSING'); return viaClaude(single)(request); }
    return loop({ model: a.claudeModel, maxTokens: 2000, timeoutMs: decisionTimeoutMs - 5000, system: lookups.system, input: request.context, schema: decisionAnswerSchema,
      tools: lookups.tools, maxRounds, run: (name, input) => lookups.run(name, input), exhausted: () => lookups.exhausted() });
  };
  // The OpenAI link uses the repository's merge review model (merge.review.model), like the merge review; without one it is skipped.
  const viaOpenAI = async ({ system, context, openaiModel, lookups }: DecideRequest) => {
    if (!a.openaiKey) throw new Error('OPENAI_KEY_MISSING');
    if (!openaiModel) throw new Error('OPENAI_MODEL_MISSING');
    const deadline = Date.now() + decisionTimeoutMs - 5000;
    const format = { format: { type: 'json_schema', name: 'ops_decision', strict: true, schema: z.toJSONSchema(decisionAnswerSchema) } };
    const tools = lookups?.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: true })) ?? [];
    let input: unknown[] = [{ role: 'user', content: context }];
    for (let round = 0; round < (lookups ? maxRounds : 1); round++) {
      const last = round === maxRounds - 1 || !!lookups?.exhausted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('OPENAI_TIMEOUT');
      const response = await fetcher('https://api.openai.com/v1/responses', { method: 'POST', signal: AbortSignal.timeout(remaining),
        headers: { Authorization: `Bearer ${a.openaiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: openaiModel, store: false, max_output_tokens: 2000, instructions: lookups ? lookups.system : system, input: lookups ? input : context, text: format,
          ...(lookups ? { tools, tool_choice: last ? 'none' : 'auto' } : {}) }) });
      if (!response.ok) throw new Error('OPENAI_UNAVAILABLE');
      const body = await response.json() as { status?: string; output?: { type?: string; call_id?: string; name?: string; arguments?: string; content?: { type?: string; text?: string }[] }[] };
      recordLlmCall('openai', openaiModel, null, openaiTokens(body), body.status === 'completed' ? 'success' : 'failed');
      if (body.status !== 'completed') throw new Error('OPENAI_INCOMPLETE');
      const calls = lookups ? (body.output ?? []).filter(o => o.type === 'function_call' && typeof o.call_id === 'string' && typeof o.name === 'string') : [];
      if (calls.length && lookups) {
        // Stateless (store: false): the calls go back as they were, without their ids (those name stored items), with the answers.
        const answers = [];
        for (const c of calls) {
          let args: unknown;
          try { args = JSON.parse(c.arguments ?? '{}'); } catch { args = null; }
          answers.push({ type: 'function_call_output', call_id: c.call_id, output: await lookups.run(c.name!, args) });
        }
        input = [...input, ...calls.map(c => ({ type: 'function_call', call_id: c.call_id, name: c.name, arguments: c.arguments ?? '{}' })), ...answers];
        continue;
      }
      return decisionAnswerSchema.parse(JSON.parse(body.output?.flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text ?? '').join('') ?? ''));
    }
    return null;
  };
  const chain = [...(a.claudeTools ? [viaClaudeLoop(a.claudeTools, a.claude)] : a.claude ? [viaClaude(a.claude)] : []), ...(a.openaiKey ? [viaOpenAI] : []),
    ...(a.subscription ? [viaClaude(a.subscription)] : [])];
  return { async decide(request) {
    let last: unknown = new Error('NO_MODEL');
    for (const link of chain) { try { return await link(request); } catch (error) { last = error; } }
    throw last;
  } };
}
