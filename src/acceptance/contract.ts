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
/**
 * Additional test accounts (`acceptance.logins`, role bug-hunt): `SF_ACCEPTANCE_<repository id>_<NAME>_USERNAME` / `…_PASSWORD`, `<NAME>` 1 to 20 characters of A–Z and 0–9
 * (no underscore, so such a name never collides with the base login or with the API token and database URL names). Bound to the repository like the base login.
 */
export const acceptanceLoginLabel = z.string().regex(/^[A-Z0-9]{1,20}$/);
export const extraLoginNames = (repositoryId: number, name: string) => ({ usernameEnv: ['SF_ACCEPTANCE', String(repositoryId), name, 'USERNAME'].join('_'), passwordEnv: ['SF_ACCEPTANCE', String(repositoryId), name, 'PASSWORD'].join('_') });
export const extraLoginBound = (repositoryId: number, login: { name: string; usernameEnv: string; passwordEnv: string }) => {
  if (!acceptanceLoginLabel.safeParse(login.name).success) return false;
  const expected = extraLoginNames(repositoryId, login.name);
  return login.usernameEnv === expected.usernameEnv && login.passwordEnv === expected.passwordEnv;
};
export const acceptanceExtraLoginSchema = z.strictObject({ name: acceptanceLoginLabel, usernameEnv: acceptanceEnvName, passwordEnv: acceptanceEnvName });
export type AcceptanceExtraLogin = z.infer<typeof acceptanceExtraLoginSchema>;
/** The names must be unique, they become the browser placeholders `<NAME>_USERNAME` and `<NAME>_PASSWORD`. */
export const acceptanceExtraLoginsSchema = z.array(acceptanceExtraLoginSchema).max(10).refine(list => new Set(list.map(l => l.name)).size === list.length, { message: 'login names must be unique' });

/** Roles of the acceptance service (software-factory#716): a role is a briefing, tools, a trigger and a budget. `acceptance` is the original role. */
export const acceptanceRoleName = z.enum(['acceptance', 'bug-hunt', 'ui-review']);
export type AcceptanceRoleName = z.infer<typeof acceptanceRoleName>;
export const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
export const weekdayName = z.enum(weekdays);
export const bugHuntRoleSchema = z.strictObject({
  kind: z.literal('bug-hunt'),
  weekday: weekdayName,
  maxMinutes: z.number().int().min(5).max(60),
  maxCostUsd: z.number().positive().max(10),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  notes: z.string().max(2000).optional()
});
export type BugHuntRole = z.infer<typeof bugHuntRoleSchema>;
/** Browser engines of the ui-review role (software-factory#717): the current version of each, no old versions. */
export const browserEngines = ['chromium', 'firefox', 'webkit'] as const;
export const browserEngine = z.enum(browserEngines);
export type BrowserEngine = z.infer<typeof browserEngine>;
/** Default widths in px: phone, tablet, desktop. */
export const defaultViewports = [390, 768, 1280] as const;
const browsersList = z.array(browserEngine).min(1).max(3).refine(list => new Set(list).size === list.length, { message: 'browsers must be unique' });
const viewportsList = z.array(z.number().int().min(200).max(3840)).min(1).max(6).refine(list => new Set(list).size === list.length, { message: 'viewports must be unique' });
export const uiReviewRoleSchema = z.strictObject({
  kind: z.literal('ui-review'),
  weekday: weekdayName,
  maxMinutes: z.number().int().min(5).max(60),
  maxCostUsd: z.number().positive().max(10),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  notes: z.string().max(2000).optional(),
  /** Without it: all three engines. */
  browsers: browsersList.optional(),
  /** Widths in px; without it: 390, 768, 1280. */
  viewports: viewportsList.optional()
});
export type UiReviewRole = z.infer<typeof uiReviewRoleSchema>;
/** A list of roles; each kind at most once per repository. */
export const acceptanceRolesSchema = z.array(z.discriminatedUnion('kind', [bugHuntRoleSchema, uiReviewRoleSchema])).max(5)
  .refine(list => new Set(list.map(r => r.kind)).size === list.length, { message: 'each role kind may appear once' });
/** The default model and effort of the bug hunt (Opus, high). */
export const bugHuntModel = 'claude-opus-5-5', bugHuntEffort = 'high';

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

const requestBase = z.strictObject({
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
  timeoutMs: z.number().int().min(10000).max(60 * 60000),
  /** The original ticket of a follow-up issue (untrusted data): the agent also judges the criteria of it that are still open. */
  origin: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(20000) }).optional(),
  /** Without a value: `acceptance`. */
  role: acceptanceRoleName.optional(),
  /** Role acceptance: the task to check. */
  task: z.strictObject({
    issue: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(20000) }),
    pullRequest: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(10000), files: z.array(z.string().max(300)).max(200) })
  }).optional(),
  /** Role bug-hunt: the additional test accounts (`acceptance.logins`), typed into the browser as `<NAME>_USERNAME` / `<NAME>_PASSWORD`. */
  logins: acceptanceExtraLoginsSchema.optional(),
  /** Role bug-hunt: model and effort of the role (default Opus, high). */
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  /** Role bug-hunt: the deployed commit of a public repository; the service loads its archive from codeload.github.com without a token. Absent: no source (private repository). */
  source: z.strictObject({ repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/), sha: z.string().regex(/^[0-9a-f]{40}$/) }).optional(),
  /** Role bug-hunt: titles of the open sf:fehlersuche issues and advisory drafts (untrusted data); the agent reports none of them again. */
  known: z.array(z.string().max(300)).max(200).optional(),
  /** Role bug-hunt: closed finding issues of the private repository to check again (untrusted data). */
  recheck: z.array(z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(6000) })).max(10).optional(),
  /** Role ui-review: the engines (one browser server each) and the widths in px the agent goes through. Absent: all engines, 390/768/1280. Model and effort default to Sonnet, medium. */
  browsers: browsersList.optional(),
  viewports: viewportsList.optional()
});
export const serviceRequestSchema = requestBase.superRefine((request, context) => {
  const bugHunt = request.role === 'bug-hunt', uiReview = request.role === 'ui-review';
  if (!bugHunt && !uiReview && !request.task) context.addIssue({ code: 'custom', path: ['task'], message: 'the acceptance role needs a task' });
  if ((bugHunt || uiReview) && (request.task || request.origin || request.database)) context.addIssue({ code: 'custom', path: ['role'], message: 'bug-hunt and ui-review take neither task, origin nor database' });
  if (!bugHunt && !uiReview && (request.logins || request.source || request.known || request.recheck || request.model || request.reasoningEffort)) context.addIssue({ code: 'custom', path: ['role'], message: 'logins, source, known and model belong to the bug-hunt and ui-review roles' });
  if (uiReview && (request.logins || request.source)) context.addIssue({ code: 'custom', path: ['role'], message: 'ui-review takes neither logins nor source' });
  if (!uiReview && (request.browsers || request.viewports)) context.addIssue({ code: 'custom', path: ['role'], message: 'browsers and viewports belong to the ui-review role' });
});
export type ServiceRequest = z.infer<typeof serviceRequestSchema>;

export const findingSeverity = z.enum(['low', 'medium', 'high', 'critical']);
/** At most this many findings per bug-hunt run. */
export const maxFindings = 5;
/** What the bug-hunt agent answers (also the --json-schema of the Claude Code call). */
export const bugHuntAnswerSchema = z.strictObject({
  summary: text(3000),
  findings: z.array(z.strictObject({
    title: text(200),
    /** yes: a vulnerability or anything that exposes data or permissions; such a finding never becomes a public issue. */
    security: z.boolean(),
    severity: findingSeverity,
    steps: z.array(text(500)).min(1).max(20),
    observed: text(2000), expected: text(2000),
    evidenceFiles: z.array(fileName).max(20).default([]),
    acceptanceCriteria: z.array(text(500)).min(1).max(10)
  })).max(maxFindings),
  /** One entry per issue of `recheck`: fixed or still present. */
  rechecks: z.array(z.strictObject({ number: z.number().int().positive(), fixed: z.boolean(), observed: text(1000) })).max(10).default([])
});
export type BugHuntAnswer = z.infer<typeof bugHuntAnswerSchema>;

/** At most this many defects and this many suggestions per ui-review run. */
export const maxUiDefects = 5, maxUiSuggestions = 5;
/** What the ui-review agent answers (also the --json-schema of the Claude Code call). */
export const uiReviewAnswerSchema = z.strictObject({
  summary: text(3000),
  defects: z.array(z.strictObject({
    title: text(200),
    browser: browserEngine,
    /** The viewport width in px the defect was seen at. */
    width: z.number().int().min(200).max(3840),
    steps: z.array(text(500)).min(1).max(20),
    observed: text(2000), expected: text(2000),
    evidenceFiles: z.array(fileName).max(20).default([]),
    acceptanceCriteria: z.array(text(500)).min(1).max(10)
  })).max(maxUiDefects),
  suggestions: z.array(z.strictObject({
    title: text(200),
    rationale: text(2000),
    evidenceFiles: z.array(fileName).max(20).default([])
  })).max(maxUiSuggestions)
});
export type UiReviewAnswer = z.infer<typeof uiReviewAnswerSchema>;

export const serviceResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), answer: agentAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(500) }),
  /** Role bug-hunt: a valid list of findings (possibly empty). */
  z.strictObject({ status: z.literal('findings'), answer: bugHuntAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(500) }),
  /** Role ui-review: valid lists of defects and suggestions (possibly empty). */
  z.strictObject({ status: z.literal('ui-review'), answer: uiReviewAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(500) }),
  /** A limit ended the run without a result: cost (budget), timeout, or the model account (usage). The task is chosen again the next day. */
  z.strictObject({ status: z.literal('limit'), reason: z.enum(['cost', 'timeout', 'usage']), costUsd: z.number().min(0) }),
  /** The agent's answer did not fit the schema. */
  z.strictObject({ status: z.literal('invalid'), costUsd: z.number().min(0) })
]);
export type ServiceResponse = z.infer<typeof serviceResponseSchema>;

/** The limits, enforced in code on both sides. */
export const acceptanceLimits = { runMs: 15 * 60000, runUsd: 2, /** For all roles together. */ dayUsd: 15, bugHuntMaxMs: 60 * 60000, bugHuntMaxUsd: 10, retentionDays: 30, maxInvalidDays: 3, mergedWithinDays: 7 } as const;
export const acceptanceModel = 'claude-sonnet-5-5', acceptanceEffort = 'medium';
/** Labels of the ui-review role: defects (with harness:managed) and design suggestions (a person decides). */
export const uiDefectLabel = 'sf:ui-pruefung', uiSuggestionLabel = 'sf:ui-vorschlag';
export const acceptanceLabels = { passed: 'sf:abgenommen', failed: 'sf:abnahme-fehlgeschlagen', not_testable: 'sf:abnahme-nicht-pruefbar' } as const;
export const followUpLabel = 'sf:abnahme';
/** The longest chain of follow-up issues counted from the original task; after it an sf:ops issue is opened. */
export const maxFollowUpChain = 5;
/** Set by a person: check the task again although its merge is older than the 7-day window (still within the 30 days the GitHub port reads). Remove the result label as well. */
export const repeatLabel = 'sf:abnahme-wiederholen';
