import { z } from 'zod';

/**
 * The contract between the broker and the acceptance service (`runtime-acceptance`, software-factory#602). The service
 * runs Claude Code with a browser against the deployed app; the broker selects tasks and writes to GitHub. Both sides
 * parse with these schemas: an answer that does not fit is never a result.
 */
export const acceptanceResult = z.enum(['passed', 'failed', 'not_testable']);
export type AcceptanceResult = z.infer<typeof acceptanceResult>;
/** Names of the environment variables that hold a test login: a fixed prefix, so a repository configuration can never name a Factory secret (model credentials, broker secrets). */
export const acceptanceEnvName = z.string().regex(/^SF_ACCEPTANCE_[A-Z0-9_]{1,120}$/);
/**
 * The prefix a repository's test-login names must carry: `SF_ACCEPTANCE_<OWNER>_<NAME>_`, upper case, every other character `_`.
 * All logins live in one `acceptance.env`, so the prefix alone would let one repository's configuration name another
 * repository's login and send it to a URL it controls. The broker and the service both check that the names belong to the
 * repository the run is for.
 */
export const acceptanceLoginPrefix = (repository: string) => `SF_ACCEPTANCE_${repository.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
export const acceptanceLoginBound = (repository: string, ...names: string[]) =>
  names.every(name => name.startsWith(acceptanceLoginPrefix(repository)) && acceptanceEnvName.safeParse(name).success);
const text = (max: number) => z.string().min(1).max(max);
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/);

/** What the agent answers (also the --json-schema of the Claude Code call). */
export const agentAnswerSchema = z.strictObject({
  outcome: acceptanceResult,
  criteria: z.array(z.strictObject({
    criterion: text(1000), result: acceptanceResult, observed: text(600), screenshots: z.array(fileName).max(10)
  })).min(1).max(30),
  summary: text(3000),
  followUp: z.strictObject({ title: text(200), observed: text(2000), expected: text(2000), acceptanceCriteria: z.array(text(500)).min(1).max(10) }).optional()
}).superRefine((answer, context) => {
  if (answer.outcome === 'failed' && !answer.followUp) context.addIssue({ code: 'custom', path: ['followUp'], message: 'a failed acceptance needs followUp' });
  if (answer.outcome === 'passed' && answer.criteria.some(c => c.result !== 'passed')) context.addIssue({ code: 'custom', path: ['outcome'], message: 'passed needs every criterion passed' });
  if (answer.outcome === 'failed' && !answer.criteria.some(c => c.result === 'failed')) context.addIssue({ code: 'custom', path: ['outcome'], message: 'failed needs a failed criterion' });
});
export type AgentAnswer = z.infer<typeof agentAnswerSchema>;

export const serviceRequestSchema = z.strictObject({
  runId: z.string().regex(/^[a-z0-9-]{8,80}$/),
  /** owner/name of the repository the run is for; the login names must carry its prefix (acceptanceLoginPrefix). */
  repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
  url: z.url({ protocol: /^https?$/ }).max(500),
  usernameEnv: acceptanceEnvName, passwordEnv: acceptanceEnvName,
  notes: z.string().max(2000).optional(),
  /** The most this run may cost; the service passes it to Claude Code as its budget. */
  maxCostUsd: z.number().positive().max(10),
  timeoutMs: z.number().int().min(10000).max(15 * 60000),
  task: z.strictObject({
    issue: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(20000) }),
    pullRequest: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(10000), files: z.array(z.string().max(300)).max(200) })
  })
});
export type ServiceRequest = z.infer<typeof serviceRequestSchema>;

export const serviceResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), answer: agentAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(500) }),
  /** A limit ended the run without a result: cost (budget), timeout, or the model account (usage). The task is chosen again the next day. */
  z.strictObject({ status: z.literal('limit'), reason: z.enum(['cost', 'timeout', 'usage']), costUsd: z.number().min(0) }),
  /** The agent's answer did not fit the schema. */
  z.strictObject({ status: z.literal('invalid'), costUsd: z.number().min(0) })
]);
export type ServiceResponse = z.infer<typeof serviceResponseSchema>;

/** The limits, enforced in code on both sides. */
export const acceptanceLimits = { runMs: 15 * 60000, runUsd: 2, dayUsd: 10, retentionDays: 30, maxInvalidDays: 3, mergedWithinDays: 7 } as const;
export const acceptanceModel = 'claude-sonnet-5-5', acceptanceEffort = 'medium';
export const acceptanceLabels = { passed: 'sf:abgenommen', failed: 'sf:abnahme-fehlgeschlagen', not_testable: 'sf:abnahme-nicht-pruefbar' } as const;
export const followUpLabel = 'sf:abnahme';
