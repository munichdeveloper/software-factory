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
 * The only test-login names a repository may use: `SF_ACCEPTANCE_<repository id>_USERNAME` and `…_PASSWORD`, matched exactly.
 * All logins live in one `.sf-acceptance.env` (written by the deployment from the `acceptance-env` input), so the prefix alone would let one repository's configuration name another
 * repository's login and send it to a URL it controls. The numeric GitHub repository id is unique and cannot collide the
 * way encoded names do (owner/name-x vs owner/name, a-b/c vs a/b-c). Broker and service both check it.
 */
const loginName = (repositoryId: number, kind: 'USERNAME' | 'PASSWORD') => ['SF_ACCEPTANCE', String(repositoryId), kind].join('_');
export const acceptanceLoginNames = (repositoryId: number) => ({ usernameEnv: loginName(repositoryId, 'USERNAME'), passwordEnv: loginName(repositoryId, 'PASSWORD') });
export const acceptanceLoginBound = (repositoryId: number, usernameEnv: string, passwordEnv: string) => {
  const expected = acceptanceLoginNames(repositoryId);
  return usernameEnv === expected.usernameEnv && passwordEnv === expected.passwordEnv;
};
/** The only API-token name a repository may use: `SF_ACCEPTANCE_<repository id>_API_TOKEN`, bound to the repository like the login. */
export const acceptanceApiTokenName = (repositoryId: number) => ['SF_ACCEPTANCE', String(repositoryId), 'API_TOKEN'].join('_');
export const acceptanceApiBound = (repositoryId: number, tokenEnv: string | undefined) => tokenEnv === undefined || tokenEnv === acceptanceApiTokenName(repositoryId);
/** The only database-URL name a repository may use: `SF_ACCEPTANCE_<repository id>_DATABASE_URL`, bound to the repository like the login. */
export const acceptanceDatabaseUrlName = (repositoryId: number) => ['SF_ACCEPTANCE', String(repositoryId), 'DATABASE_URL'].join('_');
export const acceptanceDatabaseBound = (repositoryId: number, urlEnv: string | undefined) => urlEnv === undefined || urlEnv === acceptanceDatabaseUrlName(repositoryId);
/** Test database (`acceptance.database`): the agent gets the read-only tools sql_query and list_tables for the allowed schemas. */
export const acceptanceDatabaseSchema = z.strictObject({
  urlEnv: acceptanceEnvName,
  schemas: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/)).min(1).max(20)
});
const text = (max: number) => z.string().min(1).max(max);
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/);

/** `fix`: code must change, the Factory implements it. `precondition`: a person must provide something (test data, a page in the CMS, a test user). */
export const followUpKind = z.enum(['fix', 'precondition']);
export type FollowUpKind = z.infer<typeof followUpKind>;

/** What the agent answers (also the --json-schema of the Claude Code call). */
export const agentAnswerSchema = z.strictObject({
  outcome: acceptanceResult,
  criteria: z.array(z.strictObject({
    criterion: text(1000), result: acceptanceResult, observed: text(600), screenshots: z.array(fileName).max(10), evidenceFiles: z.array(fileName).max(20).default([])
  })).min(1).max(30),
  summary: text(3000),
  followUp: z.strictObject({ kind: followUpKind, title: text(200), observed: text(2000), expected: text(2000), acceptanceCriteria: z.array(text(500)).min(1).max(10) }).optional()
}).superRefine((answer, context) => {
  if (answer.outcome === 'failed' && !answer.followUp) context.addIssue({ code: 'custom', path: ['followUp'], message: 'a failed acceptance needs followUp' });
  if (answer.outcome === 'passed' && answer.criteria.some(c => c.result !== 'passed')) context.addIssue({ code: 'custom', path: ['outcome'], message: 'passed needs every criterion passed' });
  if (answer.outcome === 'failed' && !answer.criteria.some(c => c.result === 'failed')) context.addIssue({ code: 'custom', path: ['outcome'], message: 'failed needs a failed criterion' });
});
export type AgentAnswer = z.infer<typeof agentAnswerSchema>;

export const serviceRequestSchema = z.strictObject({
  runId: z.string().regex(/^[a-z0-9-]{8,80}$/),
  /** GitHub id of the repository the run is for; the login names must be exactly its names (acceptanceLoginNames). */
  repositoryId: z.number().int().positive(),
  url: z.url({ protocol: /^https?$/ }).max(500),
  usernameEnv: acceptanceEnvName, passwordEnv: acceptanceEnvName,
  notes: z.string().max(2000).optional(),
  /** Test API of the repository (`acceptance.api`): the agent gets the read-only http_get tool for it. */
  api: z.strictObject({ baseUrl: z.url({ protocol: /^https?$/ }).max(500), tokenEnv: acceptanceEnvName.optional() }).optional(),
  database: acceptanceDatabaseSchema.optional(),
  /** The most this run may cost; the service passes it to Claude Code as its budget. */
  maxCostUsd: z.number().positive().max(10),
  timeoutMs: z.number().int().min(10000).max(15 * 60000),
  /** The original ticket of a follow-up issue (untrusted data): the agent also judges the criteria of it that are still open. */
  origin: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(20000) }).optional(),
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
/** The longest chain of follow-up issues counted from the original task; after it an sf:ops issue is opened. */
export const maxFollowUpChain = 5;
/** Set by a person: check the task again although its merge is older than the 7-day window (still within the 30 days the GitHub port reads). Remove the result label as well. */
export const repeatLabel = 'sf:abnahme-wiederholen';
