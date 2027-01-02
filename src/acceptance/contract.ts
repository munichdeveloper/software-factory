import { z } from 'zod';
import { knownModelName, resolveModel, unknownModelMessage } from '../llm/model-catalog.js';

/**
 * The contract between the broker and the acceptance service (`runtime-acceptance`, software-factory#602). The service
 * runs Claude Code with a browser against the deployed app; the broker selects tasks and writes to GitHub. Both sides
 * parse with these schemas: an answer that does not fit is never a result.
 */
export const acceptanceResult = z.enum(['passed', 'partial', 'failed', 'not_testable']);
export type AcceptanceResult = z.infer<typeof acceptanceResult>;
/** The result of one criterion: `covered_by_ci` is only for development criteria (tests, lint, typecheck, build, docs), which the PR validation already proved; they do not count towards the outcome. */
export const criterionResult = z.enum(['passed', 'failed', 'not_testable', 'covered_by_ci']);
export type CriterionResult = z.infer<typeof criterionResult>;
/** `app`: checkable in the browser or with the API/DB tool. `development`: tests, lint, typecheck, build, docs, test files. */
export const criterionKind = z.enum(['app', 'development']);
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
export const acceptanceLoginBound = (repositoryId: number, usernameEnv: string, passwordEnv: string, instance?: string) => {
  const expected = instance ? instanceLoginNames(repositoryId, instance) : acceptanceLoginNames(repositoryId);
  return usernameEnv === expected.usernameEnv && passwordEnv === expected.passwordEnv;
};
/**
 * Additional test accounts (`acceptance.logins`, role bug-hunt): `SF_ACCEPTANCE_<repository id>_<NAME>_USERNAME` / `…_PASSWORD`, `<NAME>` 1 to 20 characters of A–Z and 0–9
 * (no underscore, so such a name never collides with the base login or with the API token and database URL names). Bound to the repository like the base login.
 */
export const acceptanceLoginLabel = z.string().regex(/^[A-Z0-9]{1,20}$/);
export const extraLoginNames = (repositoryId: number, name: string) => ({ usernameEnv: ['SF_ACCEPTANCE', String(repositoryId), name, 'USERNAME'].join('_'), passwordEnv: ['SF_ACCEPTANCE', String(repositoryId), name, 'PASSWORD'].join('_') });
/** Login of an additional test instance (`acceptance.instances`): `SF_ACCEPTANCE_<repository id>_<ID>_USERNAME` / `…_PASSWORD`, `<ID>` as an extra login name. */
export const instanceLoginNames = (repositoryId: number, id: string) => extraLoginNames(repositoryId, id);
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
export const acceptanceRoleName = z.enum(['acceptance', 'bug-hunt', 'ui-review', 'doc-check', 'pentest']);
export type AcceptanceRoleName = z.infer<typeof acceptanceRoleName>;
export const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
export const weekdayName = z.enum(weekdays);
/** A role's model: a short name of the model list or an exact model ID. */
const roleModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).refine(knownModelName, { error: issue => unknownModelMessage(issue.input) }).optional();
export const bugHuntRoleSchema = z.strictObject({
  kind: z.literal('bug-hunt'),
  /** Id of an additional test instance (`acceptance.instances`); without it the default instance. */
  instance: acceptanceLoginLabel.optional(),
  weekday: weekdayName,
  maxMinutes: z.number().int().min(5).max(60),
  maxCostUsd: z.number().positive().max(10),
  model: roleModel,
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
  /** Id of an additional test instance (`acceptance.instances`); without it the default instance. */
  instance: acceptanceLoginLabel.optional(),
  weekday: weekdayName,
  maxMinutes: z.number().int().min(5).max(60),
  maxCostUsd: z.number().positive().max(10),
  model: roleModel,
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  notes: z.string().max(2000).optional(),
  /** Without it: all three engines. */
  browsers: browsersList.optional(),
  /** Widths in px; without it: 390, 768, 1280. */
  viewports: viewportsList.optional()
});
export type UiReviewRole = z.infer<typeof uiReviewRoleSchema>;
/**
 * The areas of the pentest role (software-factory#822), loosely after OWASP WSTG/ASVS. A fixed list in code: the configuration (`focus`), the broker's rotation and the
 * answer's coverage all use exactly these names.
 */
export const pentestAreas = ['authentication', 'session', 'access-control', 'input-validation', 'xss', 'csrf-cors', 'headers-tls', 'error-handling', 'file-upload', 'ssrf', 'business-logic', 'dependencies'] as const;
export const pentestArea = z.enum(pentestAreas);
export type PentestArea = z.infer<typeof pentestArea>;
export const pentestRoleSchema = z.strictObject({
  kind: z.literal('pentest'),
  /** Id of an additional test instance (`acceptance.instances`); without it the default instance. */
  instance: acceptanceLoginLabel.optional(),
  weekday: weekdayName,
  maxMinutes: z.number().int().min(5).max(90),
  maxCostUsd: z.number().positive().max(15),
  model: roleModel,
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  notes: z.string().max(2000).optional(),
  /** Areas the run concentrates on; without it the broker rotates through all of them. */
  focus: z.array(pentestArea).min(1).refine(list => new Set(list).size === list.length, { message: 'focus areas must be unique' }).optional(),
  /** Required and only `test`: the role attacks the team's test instance, never production. The broker also refuses the run when the URL is the production deployment's. */
  target: z.literal('test')
});
export type PentestRole = z.infer<typeof pentestRoleSchema>;
/** A list of roles; each kind at most once per repository. */
export const acceptanceRolesSchema = z.array(z.discriminatedUnion('kind', [bugHuntRoleSchema, uiReviewRoleSchema, pentestRoleSchema])).max(5)
  .refine(list => new Set(list.map(r => r.kind)).size === list.length, { message: 'each role kind may appear once' });
/** The default model and effort of the bug hunt (Opus, high). */
export const bugHuntModel = resolveModel('opus'), bugHuntEffort = 'high';

/**
 * Test API of the repository (`acceptance.api`, software-factory#708). With `login` the API tool signs in itself with the test login (`acceptance.login`):
 * POST of JSON {username, password} (`usernameField` renames `username`, software-factory#1209; no default, so the hash stays) to `path` on the API origin, the token is the string field `tokenField` of the JSON answer. `login` excludes `tokenEnv`.
 */
export const acceptanceApiSchema = z.strictObject({
  baseUrl: z.url({ protocol: /^https?$/ }).max(500),
  tokenEnv: acceptanceEnvName.optional(),
  login: z.strictObject({ path: z.string().regex(/^\/(?!\/)[^\s\\]{0,499}$/), tokenField: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), usernameField: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional() }).optional()
}).refine(api => !(api.login && api.tokenEnv), { message: 'login and tokenEnv exclude each other', path: ['login'] });
/** The only API-token name a repository may use: `SF_ACCEPTANCE_<repository id>_API_TOKEN`, bound to the repository like the login. */
export const acceptanceApiTokenName = (repositoryId: number) => ['SF_ACCEPTANCE', String(repositoryId), 'API_TOKEN'].join('_');
/** With an instance id (`acceptance.instances`): `SF_ACCEPTANCE_<repository id>_<ID>_API_TOKEN`. */
export const instanceApiTokenName = (repositoryId: number, id: string) => ['SF_ACCEPTANCE', String(repositoryId), id, 'API_TOKEN'].join('_');
export const acceptanceApiBound = (repositoryId: number, tokenEnv: string | undefined, instance?: string) => tokenEnv === undefined || tokenEnv === (instance ? instanceApiTokenName(repositoryId, instance) : acceptanceApiTokenName(repositoryId));
/** The only database-URL name a repository may use: `SF_ACCEPTANCE_<repository id>_DATABASE_URL`, bound to the repository like the login. */
export const acceptanceDatabaseUrlName = (repositoryId: number) => ['SF_ACCEPTANCE', String(repositoryId), 'DATABASE_URL'].join('_');
export const acceptanceDatabaseBound = (repositoryId: number, urlEnv: string | undefined) => urlEnv === undefined || urlEnv === acceptanceDatabaseUrlName(repositoryId);
/** Test database (`acceptance.database`): the agent gets the read-only tools sql_query and list_tables for the allowed schemas. */
export const acceptanceDatabaseSchema = z.strictObject({
  urlEnv: acceptanceEnvName,
  schemas: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/)).min(1).max(20)
});
/** The only mailbox-credential name a repository may use: `SF_ACCEPTANCE_<repository id>_MAILBOX_AUTH`, bound to the repository like the login. */
export const acceptanceMailboxAuthName = (repositoryId: number) => ['SF_ACCEPTANCE', String(repositoryId), 'MAILBOX_AUTH'].join('_');
export const acceptanceMailboxBound = (repositoryId: number, authEnv: string | undefined) => authEnv === undefined || authEnv === acceptanceMailboxAuthName(repositoryId);
/**
 * Test mailbox (`acceptance.mailbox`, software-factory#1194): the agent gets the read-only tools mail_search and mail_read. The configuration check does not know the
 * repository id, so it checks the form of the name; broker and service check the id. The value of `authEnv` is `user:password` (HTTP Basic auth).
 */
export const acceptanceMailboxSchema = z.strictObject({
  kind: z.literal('mailpit'),
  baseUrl: z.url({ protocol: /^https$/ }).max(500),
  authEnv: z.string().regex(/^SF_ACCEPTANCE_[1-9][0-9]{0,19}_MAILBOX_AUTH$/)
});
const text = (max: number) => z.string().min(1).max(max);
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/);

/** `fix`: code must change, the Factory implements it. `precondition`: a person must provide something (test data, a page in the CMS, a test user). */
export const followUpKind = z.enum(['fix', 'precondition']);
export type FollowUpKind = z.infer<typeof followUpKind>;

/**
 * The state the run was made against (software-factory#778). `app`: commit or version according to the app, or "nicht ermittelbar"; `deployment`: commit of the latest
 * successful production deployment; `matches`: app and deployment fit together (null when the app shows no version); `containsMerge`: the deployment contains the merge commit.
 */
export const deployedStateSchema = z.strictObject({ app: z.string().min(1).max(200), deployment: z.string().min(1).max(200), matches: z.boolean().nullable(), containsMerge: z.boolean() });
export type DeployedState = z.infer<typeof deployedStateSchema>;
export const notDetermined = 'nicht ermittelbar';
/** The deploy context the broker gives every run (untrusted data for the agent): GitHub's view of the deployments. */
export const deployContextSchema = z.strictObject({
  /** Commit of the latest successful deployment of the environment; null without one. */
  deployedSha: z.string().max(100).nullable(),
  /** Merge commit of the task (acceptance role only). */
  mergeSha: z.string().max(100).optional(),
  /** The newest deployments (at most 10), also failed and hanging ones. */
  deployments: z.array(z.strictObject({ sha: z.string().max(100), createdAt: z.string().max(40), state: z.string().max(40) })).max(10),
  /** Set by the broker when the latest deployment failed or hangs. */
  problem: z.enum(['failed', 'hanging']).optional()
});
export type DeployContext = z.infer<typeof deployContextSchema>;
/** Reason of a run that was not accepted because of the deployed state. */
export const deployMismatchReason = 'Deploy-Stand passt nicht';

/** What the agent answers (also the --json-schema of the Claude Code call). */
export const agentAnswerSchema = z.strictObject({
  outcome: acceptanceResult,
  criteria: z.array(z.strictObject({
    criterion: text(1000), kind: criterionKind.default('app'), result: criterionResult, observed: text(600), screenshots: z.array(fileName).max(10), evidenceFiles: z.array(fileName).max(20).default([]),
    /** The test instance the criterion was checked on (`default` or an id); absent: the main instance. Deliberately unchecked here: an unknown name is dropped, never a rejected answer. */
    instance: z.string().optional()
  })).min(1).max(30),
  summary: text(3000),
  deployedState: deployedStateSchema.optional(),
  followUp: z.strictObject({ kind: followUpKind, title: text(200), observed: text(2000), expected: text(2000), acceptanceCriteria: z.array(text(500)).min(1).max(10) }).optional()
}).superRefine((answer, context) => {
  if (answer.outcome === 'failed' && !answer.followUp) context.addIssue({ code: 'custom', path: ['followUp'], message: 'a failed acceptance needs followUp' });
  const bad = (message: string, path: (string | number)[] = ['outcome']) => context.addIssue({ code: 'custom', path, message });
  answer.criteria.forEach((c, i) => {
    if (c.kind === 'development' && c.result !== 'covered_by_ci') bad('a development criterion has the result covered_by_ci', ['criteria', i, 'result']);
    if (c.kind === 'app' && c.result === 'covered_by_ci') bad('covered_by_ci is only for development criteria', ['criteria', i, 'result']);
  });
  const app = answer.criteria.filter(c => c.kind === 'app');
  const count = (r: CriterionResult) => app.filter(c => c.result === r).length;
  if (answer.outcome === 'passed' && (count('passed') === 0 || count('passed') !== app.length)) bad('passed needs every app criterion passed (and at least one)');
  if (answer.outcome === 'partial' && !(count('failed') === 0 && count('passed') > 0 && count('not_testable') > 0)) bad('partial needs no failed, at least one passed and at least one not_testable app criterion');
  if (answer.outcome === 'failed' && count('failed') === 0) bad('failed needs a failed app criterion');
  if (answer.outcome === 'not_testable' && (count('failed') > 0 || count('passed') > 0)) bad('not_testable needs an app criterion that could not be checked and none passed or failed');
});
export type AgentAnswer = z.infer<typeof agentAnswerSchema>;
/** Drops the `instance` of criteria that names no instance of the run (the answer stays valid); `unknown` are the dropped names, shortened for the log. */
export function knownInstances(answer: AgentAnswer, run: string[]): { answer: AgentAnswer; unknown: string[] } {
  const unknown = new Set<string>();
  const criteria = answer.criteria.map(c => {
    if (c.instance === undefined || run.includes(c.instance)) return c;
    unknown.add(c.instance.slice(0, 40));
    const { instance: _unknown, ...rest } = c; void _unknown;
    return rest;
  });
  return { answer: { ...answer, criteria }, unknown: [...unknown] };
}

/** The most the docCheck part of a request may be as JSON (the service takes bodies up to 200000 bytes). */
export const docCheckMaxBytes = 150000;
/** Role doc-check (software-factory#803): checks read-only whether a document still matches the code. */
export const docKinds = ['manual', 'spec', 'reference', 'readme'] as const;
export const docKind = z.enum(docKinds);
export type DocKind = z.infer<typeof docKind>;
/** The directory of an already unpacked archive: absolute, no parent segments. */
const runDirectory = z.string().min(1).max(500).refine(p => p.startsWith('/') && !p.includes('\0') && !p.split('/').includes('..'), { message: 'an absolute directory without ..' });
export const docCheckRequestSchema = z.strictObject({
  document: z.strictObject({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
    kind: docKind,
    path: z.string().min(1).max(300),
    audience: z.string().min(1).max(500)
  }),
  /** Run directories of the two unpacked archives; they may be the same repository (and the same directory). */
  codeDir: runDirectory,
  docDir: runDirectory,
  /** Merged pull requests since the last check, shortened. */
  recentChanges: z.array(z.strictObject({
    number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(4000), files: z.array(z.string().max(300)).max(100)
  })).max(50).optional(),
  /** Already in work: open documentation issues (with the titles of their deviations) and open documentation pull requests (shortened diff). */
  inProgress: z.strictObject({
    issues: z.array(z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), deviations: z.array(z.string().max(300)).max(50) })).max(50),
    pullRequests: z.array(z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), diff: z.string().max(20000) })).max(20)
  }).optional()
});
export type DocCheckRequest = z.infer<typeof docCheckRequestSchema>;

/** The pentest may run longer and cost more than the other roles (90 minutes, 15 USD); the request schema allows these upper limits and checks the lower ones of the other roles. */
const pentestMaxMs = 90 * 60000, pentestMaxUsd = 15;
const bugHuntLimits = { maxUsd: 10, maxMs: 60 * 60000 } as const;
/** The GitHub hints of a pentest run (software-factory#824): at most 30 alerts per kind and 20 pull requests; the prompt cuts them to 20000 characters together. */
export const pentestHintLimits = { alerts: 30, pullRequests: 20, chars: 20000 } as const;
export const pentestHintsSchema = z.strictObject({
  dependabot: z.array(z.strictObject({ package: z.string().max(200), version: z.string().max(200), advisory: z.string().max(100), severity: z.string().max(40), summary: z.string().max(500) })).max(pentestHintLimits.alerts).default([]),
  codeScanning: z.array(z.strictObject({ rule: z.string().max(200), file: z.string().max(500), line: z.number().int().nonnegative().nullable(), severity: z.string().max(40) })).max(pentestHintLimits.alerts).default([]),
  pullRequests: z.array(z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), files: z.array(z.string().max(500)).max(50), reasons: z.array(z.string().max(100)).max(10) })).max(pentestHintLimits.pullRequests).default([])
});
export type PentestHints = z.infer<typeof pentestHintsSchema>;
/** How a run names a test instance: `default` (the top-level fields of `acceptance`) or the id of an entry of `acceptance.instances`. */
export const runInstanceName = z.union([z.literal('default'), acceptanceLoginLabel.refine(id => id !== 'DEFAULT')]);
/** A further test instance of an acceptance run (software-factory#1146): the run starts on the main instance and may switch to these for single criteria. */
export const otherInstanceSchema = z.strictObject({
  instance: runInstanceName,
  url: z.url({ protocol: /^https?$/ }).max(500),
  usernameEnv: acceptanceEnvName, passwordEnv: acceptanceEnvName,
  notes: z.string().max(2000).optional(),
  testData: z.enum(['read-only', 'may-change']).optional(),
  api: acceptanceApiSchema.optional(),
  versionUrl: z.string().regex(/^\/(?!\/)[^\s\\]{0,299}$/).optional()
});
export type OtherInstance = z.infer<typeof otherInstanceSchema>;
const requestBase = z.strictObject({
  runId: z.string().regex(/^[a-z0-9-]{8,80}$/),
  /** GitHub id of the repository the run is for; the login names must be exactly its names (acceptanceLoginNames). */
  repositoryId: z.number().int().positive(),
  /** Required for every role but doc-check (no app, no login). */
  url: z.url({ protocol: /^https?$/ }).max(500).optional(),
  usernameEnv: acceptanceEnvName.optional(), passwordEnv: acceptanceEnvName.optional(),
  /** Id of the additional test instance (`acceptance.instances`) the run is for; absent: the default instance. The login and API token names must be bound to it. */
  instance: acceptanceLoginLabel.optional(),
  /** Role acceptance: all other test instances of the repository; absent without `acceptance.instances`. */
  otherInstances: z.array(otherInstanceSchema).min(1).max(3).optional(),
  notes: z.string().max(2000).optional(),
  /** Role acceptance: `may-change` extends the rules of the system prompt (trusted, from the repository configuration). */
  testData: z.enum(['read-only', 'may-change']).optional(),
  /** Test API of the repository (`acceptance.api`): the agent gets the read-only http_get tool for it. */
  api: acceptanceApiSchema.optional(),
  database: acceptanceDatabaseSchema.optional(),
  /** Role acceptance: the repository's test mailbox (`acceptance.mailbox`). */
  mailbox: acceptanceMailboxSchema.optional(),
  /** The most this run may cost; the service passes it to Claude Code as its budget. */
  maxCostUsd: z.number().positive().max(pentestMaxUsd),
  timeoutMs: z.number().int().min(10000).max(pentestMaxMs),
  /** The original ticket of a follow-up issue (untrusted data): the agent also judges the criteria of it that are still open. */
  origin: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(20000) }).optional(),
  /** Without a value: `acceptance`. */
  role: acceptanceRoleName.optional(),
  /** Role acceptance: the task to check. */
  task: z.strictObject({
    issue: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(20000) }),
    pullRequest: z.strictObject({ number: z.number().int().positive(), title: z.string().max(300), body: z.string().max(10000), files: z.array(z.string().max(300)).max(200) })
  }).optional(),
  /** Role pentest: the areas the run starts with (chosen by the broker). */
  focus: z.array(pentestArea).min(1).max(pentestAreas.length).optional(),
  /** Roles bug-hunt and pentest: the additional test accounts (`acceptance.logins`), typed into the browser as `<NAME>_USERNAME` / `<NAME>_PASSWORD`. */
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
  /** Role pentest: hints from GitHub (open Dependabot and code scanning alerts, merged security-relevant pull requests); untrusted data, never findings by themselves. */
  hints: pentestHintsSchema.optional(),
  /** Role ui-review: the engines (one browser server each) and the widths in px the agent goes through. Absent: all engines, 390/768/1280. Model and effort default to Sonnet, medium. */
  browsers: browsersList.optional(),
  viewports: viewportsList.optional(),
  /** Optional path on the app's origin (`acceptance.versionUrl`) that shows the running version; the agent reads it at the start of the run. */
  versionUrl: z.string().regex(/^\/(?!\/)[^\s\\]{0,299}$/).optional(),
  /** Every role with an app: the deployments according to GitHub (untrusted data). */
  deployContext: deployContextSchema.optional(),
  /** Role doc-check: the document, the unpacked archives and what changed lately (all untrusted data in the prompt). */
  docCheck: docCheckRequestSchema.optional()
});
export const serviceRequestSchema = requestBase.superRefine((request, context) => {
  if (request.otherInstances) {
    const names = [request.instance ?? 'default', ...request.otherInstances.map(i => i.instance)];
    if ((request.role ?? 'acceptance') !== 'acceptance') context.addIssue({ code: 'custom', path: ['otherInstances'], message: 'otherInstances belong to the acceptance role' });
    if (new Set(names).size !== names.length) context.addIssue({ code: 'custom', path: ['otherInstances'], message: 'instances must be unique' });
  }
  if (request.role === 'doc-check') {
    if (!request.docCheck) context.addIssue({ code: 'custom', path: ['docCheck'], message: 'doc-check needs docCheck' });
    // The service refuses bodies above 200000 bytes (acceptanceServer): do not accept requests it would never take.
    if (request.docCheck && JSON.stringify(request.docCheck).length > docCheckMaxBytes) context.addIssue({ code: 'custom', path: ['docCheck'], message: `docCheck is at most ${docCheckMaxBytes} characters` });
    if (request.maxCostUsd > docCheckMaxUsd) context.addIssue({ code: 'custom', path: ['maxCostUsd'], message: `doc-check costs at most ${docCheckMaxUsd} USD` });
    if (request.task || request.origin || request.database || request.mailbox || request.api || request.logins || request.source || request.known || request.browsers || request.viewports || request.url || request.usernameEnv || request.passwordEnv || request.notes || request.deployContext || request.versionUrl) context.addIssue({ code: 'custom', path: ['role'], message: 'doc-check takes only the document, the directories and the changes' });
    return;
  }
  if (request.docCheck) context.addIssue({ code: 'custom', path: ['docCheck'], message: 'docCheck belongs to the doc-check role' });
  if (!request.url || !request.usernameEnv || !request.passwordEnv) context.addIssue({ code: 'custom', path: ['url'], message: 'url and login are required' });
  const bugHunt = request.role === 'bug-hunt', uiReview = request.role === 'ui-review', pentest = request.role === 'pentest', hunting = bugHunt || pentest;
  if (!hunting && !uiReview && !request.task) context.addIssue({ code: 'custom', path: ['task'], message: 'the acceptance role needs a task' });
  if ((hunting || uiReview) && (request.task || request.origin || request.database)) context.addIssue({ code: 'custom', path: ['role'], message: 'bug-hunt, pentest and ui-review take neither task, origin nor database' });
  if (!hunting && !uiReview && (request.logins || request.source || request.known || request.recheck || request.model || request.reasoningEffort)) context.addIssue({ code: 'custom', path: ['role'], message: 'logins, source, known and model belong to the bug-hunt, pentest and ui-review roles' });
  if ((hunting || uiReview) && request.mailbox) context.addIssue({ code: 'custom', path: ['mailbox'], message: 'mailbox belongs to the acceptance role' });
  if (uiReview && (request.logins || request.source)) context.addIssue({ code: 'custom', path: ['role'], message: 'ui-review takes neither logins nor source' });
  if (!uiReview && (request.browsers || request.viewports)) context.addIssue({ code: 'custom', path: ['role'], message: 'browsers and viewports belong to the ui-review role' });
  if (!pentest && request.hints) context.addIssue({ code: 'custom', path: ['hints'], message: 'hints belong to the pentest role' });
  if (!pentest && request.focus) context.addIssue({ code: 'custom', path: ['focus'], message: 'focus belongs to the pentest role' });
  // Only the pentest may run up to 90 minutes and 15 USD; every other role keeps its limits.
  if (!pentest && request.maxCostUsd > bugHuntLimits.maxUsd) context.addIssue({ code: 'custom', path: ['maxCostUsd'], message: `this role costs at most ${bugHuntLimits.maxUsd} USD` });
  if (!pentest && request.timeoutMs > bugHuntLimits.maxMs) context.addIssue({ code: 'custom', path: ['timeoutMs'], message: `this role runs at most ${bugHuntLimits.maxMs} ms` });
});
export type ServiceRequest = z.infer<typeof serviceRequestSchema>;

export const findingSeverity = z.enum(['low', 'medium', 'high', 'critical']);
/** At most this many findings per bug-hunt run. */
export const maxFindings = 5;
const findingFields = {
  title: text(200),
  /** yes: a vulnerability or anything that exposes data or permissions; such a finding never becomes a public issue. */
  security: z.boolean(),
  severity: findingSeverity,
  steps: z.array(text(500)).min(1).max(20),
  observed: text(2000), expected: text(2000),
  evidenceFiles: z.array(fileName).max(20).default([]),
  acceptanceCriteria: z.array(text(500)).min(1).max(10)
};
/** One entry per issue of `recheck`: fixed or still present. */
const rechecksSchema = z.array(z.strictObject({ number: z.number().int().positive(), fixed: z.boolean(), observed: text(1000) })).max(10).default([]);
/** What the bug-hunt agent answers (also the --json-schema of the Claude Code call). */
export const bugHuntAnswerSchema = z.strictObject({
  summary: text(3000),
  deployedState: deployedStateSchema.optional(),
  findings: z.array(z.strictObject(findingFields)).max(maxFindings),
  rechecks: rechecksSchema
});
/** `CWE-<number>`, e.g. CWE-79. */
export const cweId = z.string().regex(/^CWE-[1-9][0-9]{0,5}$/);
/** A CVSS 3.1 base vector with all eight metrics in the official order, e.g. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N. */
export const cvss31Vector = z.string().regex(/^CVSS:3\.1\/AV:[NALP]\/AC:[LH]\/PR:[NLH]\/UI:[NR]\/S:[UC]\/C:[NLH]\/I:[NLH]\/A:[NLH]$/);
export const pentestCoverageStatus = z.enum(['tested', 'not-applicable', 'not-tested']);
export type PentestCoverageStatus = z.infer<typeof pentestCoverageStatus>;
/** What the pentest agent answers (also the --json-schema of the Claude Code call): findings like the bug hunt's plus CWE and CVSS, and exactly one coverage entry per area. */
export const pentestAnswerSchema = z.strictObject({
  summary: text(3000),
  deployedState: deployedStateSchema.optional(),
  findings: z.array(z.strictObject({ ...findingFields, cwe: cweId, cvss: cvss31Vector })).max(maxFindings),
  coverage: z.array(z.strictObject({ area: pentestArea, status: pentestCoverageStatus, note: text(300) })).length(pentestAreas.length)
    .refine(list => pentestAreas.every(area => list.filter(c => c.area === area).length === 1), { message: 'coverage needs exactly one entry per area' }),
  rechecks: rechecksSchema
});
export type PentestAnswer = z.infer<typeof pentestAnswerSchema>;
/** The most a doc-check run may cost, USD. */
export const docCheckMaxUsd = 5;
export const maxDocDeviations = 10, maxDocOutline = 30;
/** Label of the documentation issues and pull requests; the daily cap (USD) for all doc-check runs together, separate from `acceptanceLimits.dayUsd`; time per run. */
export const docLabel = 'sf:doku';
export const docLimits = { dayUsd: 5, runMs: 20 * 60000, maxInvalidDays: 3 } as const;
/** What the doc-check agent answers (also the --json-schema of the Claude Code call). */
export const docCheckAnswerSchema = z.strictObject({
  status: z.enum(['up-to-date', 'drift', 'missing']),
  summary: text(3000),
  deviations: z.array(z.strictObject({ title: text(200), codeRef: text(500), docRef: text(500), observed: text(2000), expected: text(2000) })).max(maxDocDeviations),
  /** Status missing: the proposed outline of the document. */
  outline: z.array(text(300)).max(maxDocOutline).optional(),
  /** More than 10 deviations: a proposal how to split the work. */
  split: text(2000).optional()
}).superRefine((answer, context) => {
  if (answer.status === 'missing' && !answer.outline?.length) context.addIssue({ code: 'custom', path: ['outline'], message: 'missing needs an outline' });
  if (answer.status !== 'missing' && answer.outline) context.addIssue({ code: 'custom', path: ['outline'], message: 'only missing has an outline' });
  if (answer.status === 'drift' && !answer.deviations.length) context.addIssue({ code: 'custom', path: ['deviations'], message: 'drift needs deviations' });
  if (answer.status === 'up-to-date' && answer.deviations.length) context.addIssue({ code: 'custom', path: ['deviations'], message: 'up-to-date has no deviations' });
});
export type DocCheckAnswer = z.infer<typeof docCheckAnswerSchema>;
export type BugHuntAnswer = z.infer<typeof bugHuntAnswerSchema>;

/** At most this many defects and this many suggestions per ui-review run. */
export const maxUiDefects = 5, maxUiSuggestions = 5;
/** What the ui-review agent answers (also the --json-schema of the Claude Code call). */
export const uiReviewAnswerSchema = z.strictObject({
  summary: text(3000),
  deployedState: deployedStateSchema.optional(),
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

/**
 * Why a run is `invalid`: the CLI's output cannot be read, the CLI reported an error (or exited with one without output), the answer does not
 * fit the schema, a login, token or database URL of the run is missing or unusable, or the request itself does not fit the service.
 * `response-rejected` is set by the broker: the service's response does not fit `serviceResponseSchema`.
 */
export const invalidReasons = ['unreadable-output', 'cli-error', 'schema-mismatch', 'missing-credentials', 'invalid-request', 'response-rejected'] as const;
export type InvalidReason = (typeof invalidReasons)[number];

/** At most this many evidence files in one response. */
export const maxEvidenceFiles = 500;

export const serviceResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), answer: agentAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(maxEvidenceFiles) }),
  /** Role bug-hunt: a valid list of findings (possibly empty). */
  z.strictObject({ status: z.literal('findings'), answer: bugHuntAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(maxEvidenceFiles) }),
  /** Role doc-check: the verdict on one document. */
  z.strictObject({ status: z.literal('doc-check'), answer: docCheckAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(maxEvidenceFiles) }),
  /** Role pentest: valid findings (possibly none) and the coverage of every area. */
  z.strictObject({ status: z.literal('pentest'), answer: pentestAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(maxEvidenceFiles) }),
  /** Role ui-review: valid lists of defects and suggestions (possibly empty). */
  z.strictObject({ status: z.literal('ui-review'), answer: uiReviewAnswerSchema, costUsd: z.number().min(0), files: z.array(z.string().max(300)).max(maxEvidenceFiles) }),
  /** A limit ended the run without a result: cost (budget), timeout, or the model account (usage). The task is chosen again the next day. */
  z.strictObject({ status: z.literal('limit'), reason: z.enum(['cost', 'timeout', 'usage']), costUsd: z.number().min(0) }),
  /** The run gave no usable answer; `reason` says why (absent from a service of an earlier version). */
  z.strictObject({ status: z.literal('invalid'), reason: z.enum(invalidReasons).optional(), costUsd: z.number().min(0) })
]);
export type ServiceResponse = z.infer<typeof serviceResponseSchema>;

/** The limits, enforced in code on both sides. */
export const acceptanceLimits = { runMs: 15 * 60000, runUsd: 2, /** For all roles together. */ dayUsd: 15, bugHuntMaxMs: 60 * 60000, bugHuntMaxUsd: 10, pentestMaxMs, pentestMaxUsd, retentionDays: 30, maxInvalidDays: 3, mergedWithinDays: 7 } as const;
export const acceptanceModel = resolveModel('sonnet'), acceptanceEffort = 'medium';
/** Labels of the ui-review role: defects (with harness:managed) and design suggestions (a person decides). */
export const uiDefectLabel = 'sf:ui-pruefung', uiSuggestionLabel = 'sf:ui-vorschlag';
export const acceptanceLabels = { passed: 'sf:abgenommen', partial: 'sf:teilweise-abgenommen', failed: 'sf:abnahme-fehlgeschlagen', not_testable: 'sf:abnahme-nicht-pruefbar' } as const;
export const followUpLabel = 'sf:abnahme';
/** Label of the private pentest findings (software-factory#822); they never become public issues. */
export const pentestLabel = 'sf:pentest';
/** The longest chain of follow-up issues counted from the original task; after it an sf:ops issue is opened. */
export const maxFollowUpChain = 5;
/** Set by a person: check the task again although its merge is older than the 7-day window (still within the 30 days the GitHub port reads). Remove the result label as well. */
export const repeatLabel = 'sf:abnahme-wiederholen';
/** Set by a person: the task is checked against the additional test instance `<id>` (`acceptance.instances`); wins over every `match`. */
export const instanceLabelPrefix = 'sf:abnahme-ziel-';
