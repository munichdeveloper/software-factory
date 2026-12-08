import { z } from 'zod';
/**
 * The limits of the harness request contract (dev-agent-harness src/contract.ts). A request beyond them is rejected by
 * the harness before any agent starts, so the Factory checks them itself: at intake for the task text, and when it
 * assembles the request for the context it adds on its own.
 */
export const harnessRequestLimits = { descriptionChars: 20000, acceptanceCriteria: 20, acceptanceCriterionChars: 1000,
  contextReferences: 30, contextReferenceChars: 1000 } as const;
const limits = harnessRequestLimits;
/** One context reference shortened to the harness limit, never splitting a surrogate pair. */
export function fitContextReference(reference: string): string {
  if (reference.length <= limits.contextReferenceChars) return reference;
  return `${reference.slice(0, limits.contextReferenceChars - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}
/** Context references within the harness limits: each shortened, the list capped (the first ones are kept). */
export const fitContextReferences = (references: string[]): string[] => references.slice(0, limits.contextReferences).map(fitContextReference);
/** Every block reason for a task text beyond the harness limits ends with this request to the author. */
export const requestLimitBlockSuffix = 'Bitte kürzen oder aufteilen';
/**
 * Why a task text breaks the harness request limits, naming the limit and the item, or undefined when it fits. Lengths
 * are counted as the contract counts them (UTF-16 code units). `acceptanceCriteria` must be the full, uncapped list.
 */
export function requestLimitViolation(task: { description: string; acceptanceCriteria: string[]; contextReferences?: string[] }): string | undefined {
  const found: string[] = [];
  if (task.description.length > limits.descriptionChars) found.push(`Die Aufgabenbeschreibung ist ${task.description.length} Zeichen lang (höchstens ${limits.descriptionChars})`);
  if (task.acceptanceCriteria.length > limits.acceptanceCriteria) found.push(`Die Aufgabe hat ${task.acceptanceCriteria.length} Akzeptanzkriterien (höchstens ${limits.acceptanceCriteria})`);
  task.acceptanceCriteria.forEach((c, i) => { if (c.length > limits.acceptanceCriterionChars) found.push(`Akzeptanzkriterium ${i + 1} ist ${c.length} Zeichen lang (höchstens ${limits.acceptanceCriterionChars})`); });
  const refs = task.contextReferences ?? [];
  if (refs.length > limits.contextReferences) found.push(`Die Aufgabe hat ${refs.length} Kontextverweise (höchstens ${limits.contextReferences})`);
  refs.forEach((r, i) => { if (r.length > limits.contextReferenceChars) found.push(`Kontextverweis ${i + 1} ist ${r.length} Zeichen lang (höchstens ${limits.contextReferenceChars})`); });
  if (!found.length) return undefined;
  return `${found.slice(0, 3).join('; ')}${found.length > 3 ? ` (und ${found.length - 3} weitere)` : ''}. ${requestLimitBlockSuffix}`;
}
const worker = z.enum(['codex', 'claude']), model = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/), effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
// Same rules as the harness (dev-agent-harness coding request 3.0): max effort and claude- models belong to Claude only.
const agentValid = (r: { worker: string; model: string; effort: string }) => (r.worker === 'claude' || r.effort !== 'max') && (r.worker === 'claude') === /^claude-/.test(r.model);
/** subscription: Claude Code with the OAuth token of a Claude subscription, or Codex with the ChatGPT subscription's token from the broker, instead of the API key. */
const credential = z.literal('subscription').optional();
/** A further agent of workers.coding.agents, tried in order when the providers of the agents before it report no credit. */
export const codingFallbackSchema = z.strictObject({ worker, model, effort, credential }).refine(agentValid);
export type CodingFallback = z.infer<typeof codingFallbackSchema>;
export const codingExecutionSchema = z.strictObject({ contractVersion: z.literal('3.0'), executionId: z.string().regex(/^[a-f0-9]{32}$/), worker,
  task: z.strictObject({ id: z.string().min(1).max(200), version: z.string().regex(/^[a-f0-9]{64}$/), description: z.string().min(1).max(limits.descriptionChars),
    acceptanceCriteria: z.string().min(1).max(limits.acceptanceCriterionChars).array().min(1).max(limits.acceptanceCriteria),
    contextReferences: z.string().max(limits.contextReferenceChars).array().max(limits.contextReferences) }),
  baseSha: z.string().regex(/^[a-f0-9]{40}$/), allowedActions: z.tuple([z.literal('edit_workspace'), z.literal('run_commands')]),
  model, effort,
  /** Broker to executor only: the main agent runs on the Claude subscription (it may stand first in the list); the executor removes it. */
  credential,
  /** Broker to executor only: the broker's public address, where a Codex subscription entry fetches its token (POST /v1/codex-subscription/token); the Harness gets a plain request without it. */
  brokerUrl: z.url().max(300).optional(),
  limits: z.strictObject({ timeoutMinutes: z.number().int().min(1).max(60), maxFiles: z.literal(100), maxPatchBytes: z.literal(5000000),
    /** Spend cap of the attempt (harness: Claude Code --max-budget-usd); absent for executions dispatched before caps existed. */
    maxCostUsd: z.number().positive().max(1000).optional() }),
  /**
   * Broker to executor only: the executor's agent selection removes it and may swap in the first fallback whose
   * provider still has credit, so the Harness always receives a plain 3.0 request. Absent for a single agent.
   */
  fallbacks: codingFallbackSchema.array().min(1).max(3).optional(),
  /** Broker to executor only: probe the credit of the agent although no fallback follows (the daily cap removed the subscription). Absent for executions dispatched before. */
  probe: z.literal(true).optional() })
  .refine(r => r.worker === 'claude' || r.effort !== 'max', { path: ['effort'] })
  .refine(r => (r.worker === 'claude') === /^claude-/.test(r.model), { path: ['model'] });
export type CodingExecutionRequest = z.infer<typeof codingExecutionSchema>;
