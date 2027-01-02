import { z } from 'zod';
import { parseDocument } from 'yaml';
import { globPattern, riskClassSchema } from '../merge/risk.js';
import { acceptanceApiSchema, acceptanceDatabaseSchema, acceptanceMailboxSchema, acceptanceEnvName, acceptanceExtraLoginsSchema, acceptanceLoginLabel, acceptanceRolesSchema, docKind } from '../acceptance/contract.js';
import { knownModelName, modelProvider, unknownModelMessage } from '../llm/model-catalog.js';

export const actionKinds = ['transition', 'close_issue', 'create_followup', 'prioritize', 'approve_task',
  'start_worker', 'retry_worker', 'cancel_worker', 'expand_scope', 'merge_pr'] as const;
export const permissionSchema = z.enum(['allow', 'deny', 'approval']);
const bounded = (min: number, max: number, value: number) => z.number().int().min(min).max(max).default(value);
const slackChannel = z.string().regex(/^(?:[CG][A-Z0-9]{8,}|#[a-z0-9_-]{1,80})$/);
const notificationRule = z.strictObject({ enabled: z.boolean().default(false), channel: slackChannel.nullable().default(null) });
/**
 * The broker's sanity check of a repository's Factory runs (stuck runs, dead ends, endless retries). Optional and without
 * defaults in the parsed configuration: a repository that does not set it keeps its configuration hash, so in-flight runs
 * stay current. Read it through monitoringSettings().
 */
export const monitoringSchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** A run waiting this long at its approval gate is reported. */
  approvalWaitHours: bounded(1, 720, 48),
  /** This many attempts of a task in a row ending with the same error code count as an endless retry. */
  repeatedFailures: bounded(2, 20, 3),
  /** Posts new and resolved findings to Slack with the broker's bot, in `channel` or else the notifications channel where notifications are enabled. */
  slack: z.boolean().default(true),
  channel: slackChannel.nullable().default(null)
});
export type MonitoringSettings = z.infer<typeof monitoringSchema>;
/** Removed settings that repositories may still carry: accepted and ignored for one release so their configuration keeps loading. */
const removedMonitoringKeys = { stuckRunMinutes: z.number().int().optional(), stalledPasses: z.number().int().optional() };
const codingAgentName = z.enum(['codex', 'claude']);
/** A short name of the model list or an exact model ID. Kept as written: llm/model-catalog.ts resolves where the model is used. */
const namedModel = (schema: z.ZodString) => schema.refine(knownModelName, { error: issue => unknownModelMessage(issue.input) });
const codingModel = namedModel(z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/));
const codingEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
function agentRules(entry: { agent: 'codex' | 'claude'; model: string; reasoningEffort: string }, context: z.RefinementCtx) {
  if (entry.agent === 'claude' && modelProvider(entry.model) !== 'claude') {
    context.addIssue({ code: 'custom', path: ['model'], message: 'agent claude needs a Claude model, for example claude-opus-5-6' });
  }
  if (entry.agent === 'codex' && modelProvider(entry.model) === 'claude') {
    context.addIssue({ code: 'custom', path: ['model'], message: 'a Claude model needs agent claude' });
  }
  if (entry.agent === 'codex' && entry.reasoningEffort === 'max') {
    context.addIssue({ code: 'custom', path: ['reasoningEffort'], message: 'max is available for agent claude only' });
  }
}
/**
 * One entry of workers.coding.agents. credential subscription (agent claude): Claude Code runs with the OAuth token
 * of a Claude subscription (repository secret CLAUDE_CODE_OAUTH_TOKEN, from `claude setup-token`) instead of the API
 * key, within the subscription's usage limits and the broker's daily cap (FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY). It may
 * stand anywhere in a list, also first. With agent codex it is the broker's ChatGPT subscription (private repositories only,
 * token from the broker's token route; no daily cap). Optional without a default, so entries that leave it out keep their hash.
 */
const codingAgentSchema = z.strictObject({ agent: codingAgentName, model: codingModel, reasoningEffort: codingEffort.default('high'),
  credential: z.literal('subscription').optional(),
  /** enabled: false switches the entry off without deleting it: it is left out as if it were not in the list. Optional without a default, so entries that leave it out keep their hash. */
  enabled: z.literal(false).optional() })
  .superRefine((entry, context) => {
    agentRules(entry, context);
  });
export type CodingAgent = z.infer<typeof codingAgentSchema>;
/** The most entries of workers.coding.agents and retryAgents; the executor request (main agent plus fallbacks) carries as many. */
const maxCodingAgents = 4;
// The limit itself is checked in the superRefine of workers.coding: inside its union an array maximum surfaces only as
// "Invalid input". The JSON schema still states it.
const codingAgentList = () => z.array(codingAgentSchema).min(1).meta({ maxItems: maxCodingAgents });
/** An option the model router may pick; id names it in the decision. Jev sees its model, runner and effort, plus the optional description. */
const routerOptionId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), routerDescription = z.string().min(1).max(300).optional();
const codingCandidateSchema = z.strictObject({ id: routerOptionId, agent: codingAgentName, model: codingModel, reasoningEffort: codingEffort,
  description: routerDescription }).superRefine((entry, context) => agentRules(entry, context));
/** A broker-side model (merge review, risk assessment, planner): Claude with the broker's Anthropic key or OpenAI. */
const llmCandidateSchema = z.strictObject({ id: routerOptionId, provider: z.enum(['claude', 'openai']), model: codingModel,
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']), description: routerDescription }).superRefine((entry, context) => {
  if (entry.provider !== modelProvider(entry.model)) context.addIssue({ code: 'custom', path: ['model'], message: 'provider claude needs a Claude model, provider openai a non-Claude model' });
});
/** Room for a full matrix of models and efforts (Johannes, 2026-11-19: Jev chooses freely between models and efforts). */
export const maxRouterCandidates = 16;
const routerCandidates = <T extends z.ZodType<{ id: string }>>(candidate: T) => z.strictObject({ candidates: z.array(candidate).min(2).max(maxRouterCandidates) })
  .superRefine((value, context) => {
    if (new Set(value.candidates.map(c => c.id)).size !== value.candidates.length) context.addIssue({ code: 'custom', path: ['candidates'], message: 'candidate ids must be unique' });
  });
/**
 * Model router: before a model works, a decision model (TypeSafe Jev via OpenRouter, the broker's OPENROUTER_API_KEY)
 * picks one of the candidates of that purpose. Without an answer above minConfidence the configured models run as
 * before, and the broker reports it. A purpose without candidates is not routed. Optional without a default, so
 * configurations that leave it out keep their hash.
 */
export const routerSchema = z.strictObject({
  enabled: z.boolean().default(true),
  model: z.string().regex(/^~?[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]{0,80}$/).default('typesafe/jev-1.14'),
  minConfidence: z.number().min(0).max(1).default(0.5),
  timeoutSeconds: bounded(1, 30, 10),
  /** First attempts of coding runs (Temporal engine); escalated attempts keep retryAgents. */
  coding: routerCandidates(codingCandidateSchema).optional(),
  review: routerCandidates(llmCandidateSchema).optional(),
  /**
   * Merge risk: no longer routed. Since 0.26.0 a fixed Claude Haiku assesses the class behind hard rules (Johannes,
   * 2026-11-22); Jev neither assesses nor chooses. `candidates` and `certainty` stay accepted so older configurations
   * keep their hash, but have no effect.
   */
  risk: z.strictObject({ candidates: z.array(llmCandidateSchema).min(2).max(maxRouterCandidates).optional(),
    certainty: z.number().min(0.5).max(1).optional() }).superRefine((value, context) => {
    if (value.candidates && new Set(value.candidates.map(c => c.id)).size !== value.candidates.length) context.addIssue({ code: 'custom', path: ['candidates'], message: 'candidate ids must be unique' });
  }).optional(),
  planner: routerCandidates(llmCandidateSchema).optional()
});
export type RouterConfig = z.infer<typeof routerSchema>;
export type CodingCandidate = z.infer<typeof codingCandidateSchema>;
export type LlmCandidate = z.infer<typeof llmCandidateSchema>;
/** The longest agent limit a repository may set; the coding executor's job limit leaves room for it (software-factory#356). */
export const maxWorkerTimeoutMinutes = 60;
export const maxDispatchGraceMinutes = 60;
/**
 * Acceptance run (software-factory#602): once a day the broker checks recently merged and deployed tasks of the repository
 * against the running app. Optional without a default: without this section there is no acceptance run, and configurations
 * that leave it out keep their hash. The login values never stand here, only the names of environment variables of the acceptance service; the names carry the prefix SF_ACCEPTANCE_ so a configuration can never point at a Factory secret.
 */
export const acceptanceInstanceSchema = z.strictObject({
  /** 1 to 20 characters of A–Z and 0–9; binds the login names (`SF_ACCEPTANCE_<repository id>_<ID>_…`) and the label `sf:abnahme-ziel-<id>`. */
  id: acceptanceLoginLabel.refine(id => id !== 'DEFAULT', { message: 'the instance id DEFAULT is reserved for the default instance' }),
  url: z.url({ protocol: /^https?$/ }).max(500),
  login: z.strictObject({ usernameEnv: acceptanceEnvName, passwordEnv: acceptanceEnvName }),
  /** When a task goes to this instance: issue labels and/or globs on the changed files of the merged pull request; at least one of them. */
  match: z.strictObject({ labels: z.array(z.string().min(1).max(100)).min(1).max(20).optional(), paths: z.array(globPattern).min(1).max(20).optional() })
    .refine(m => m.labels !== undefined || m.paths !== undefined, { message: 'match needs labels or paths' }),
  /** Without it a task counts as deployed for this instance as soon as it does for the default instance. */
  deploymentEnvironment: z.string().min(1).max(200).optional(),
  versionUrl: z.string().regex(/^\/(?!\/)[^\s\\]{0,299}$/).optional(),
  notes: z.string().min(1).max(2000).optional(),
  testData: z.enum(['read-only', 'may-change']).optional(),
  api: acceptanceApiSchema.optional()
});
export type AcceptanceInstance = z.infer<typeof acceptanceInstanceSchema>;
export const acceptanceSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(500),
  login: z.strictObject({ usernameEnv: acceptanceEnvName, passwordEnv: acceptanceEnvName }),
  maxTasksPerDay: z.number().int().min(1).max(50),
  notes: z.string().min(1).max(2000).optional(),
  /** Trust of the repository configuration (not of the notes): `may-change` lets the acceptance run create and change its own test data in the test instance. Without it `read-only`. */
  testData: z.enum(['read-only', 'may-change']).optional(),
  /** GitHub deployment environment whose successful deployments mark a task as deployed. Without it `production`. */
  deploymentEnvironment: z.string().min(1).max(200).optional(),
  /** Path on the app's origin (software-factory#778, e.g. a health or version page) that shows the running version; the agent reads it at the start of each run. No default. */
  versionUrl: z.string().regex(/^\/(?!\/)[^\s\\]{0,299}$/).optional(),
  /** Private companion repository (`owner/name`, software-factory#796): security findings of the bug hunt become issues there. Without it nothing changes. */
  privateRepository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional(),
  /** Private repository (`owner/name`, software-factory#1088): follow-up issues for a person are created there instead of in the checked repository. No default. */
  followUpRepository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional(),
  /** Test API for read-only calls (software-factory#708). Without it nothing changes. tokenEnv must be exactly SF_ACCEPTANCE_<repository id>_API_TOKEN (checked with the login binding); `login` (path, tokenField, optional usernameField) signs in with `login` above instead and excludes tokenEnv. */
  api: acceptanceApiSchema.optional(),
  /** Test database for read-only queries (software-factory#709). Without it nothing changes. urlEnv must be exactly SF_ACCEPTANCE_<repository id>_DATABASE_URL. */
  database: acceptanceDatabaseSchema.optional(),
  /** Test mailbox the agent reads mails from (software-factory#1194). Without it nothing changes. authEnv must be exactly SF_ACCEPTANCE_<repository id>_MAILBOX_AUTH. */
  mailbox: acceptanceMailboxSchema.optional(),
  /** Additional test accounts for the roles (software-factory#716); the names are bound to the repository (acceptanceLogins). */
  logins: acceptanceExtraLoginsSchema.optional(),
  /** Further roles of the acceptance service (the first: bug-hunt, weekly). Without it only the acceptance runs. */
  roles: acceptanceRolesSchema.optional(),
  /** Additional, named test instances (e.g. one with premium backend); the fields above stay the default instance. Without a default, so configurations without it keep their hash. */
  instances: z.array(acceptanceInstanceSchema).min(1).max(3).refine(list => new Set(list.map(i => i.id)).size === list.length, { message: 'instance ids must be unique' }).optional()
}).refine(a => (a.roles ?? []).every(r => r.instance === undefined || (a.instances ?? []).some(i => i.id === r.instance)), { message: 'a role names an instance that does not exist', path: ['roles'] });
export type AcceptanceConfig = z.infer<typeof acceptanceSchema>;
/**
 * Documentation check (software-factory#804): which documents are compared with the code, and when. Optional without any default: without this
 * section nothing happens, and configurations that leave it out keep their hash. `onMerge` switches on the event mode after merges (software-factory#806).
 */
export const docsAssetSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  kind: docKind,
  /** A file or a directory of the documentation repository; without it the document does not exist yet or the whole repository is meant. */
  path: z.string().min(1).max(300).optional(),
  /** `owner/name` of the repository that holds the document; without it the repository of the configuration. */
  repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional(),
  /** Free text; shortened to 500 characters when it is handed to the agent. */
  audience: z.string().min(1),
  /** Globs of the code the document covers. */
  covers: z.array(z.string().min(1).max(200)).min(1).max(50).optional()
});
export const docsSchema = z.strictObject({
  onMerge: z.boolean(),
  nightly: z.boolean(),
  maxCostUsd: z.number().positive().max(5),
  assets: z.array(docsAssetSchema).min(1).max(10).refine(list => new Set(list.map(a => a.id)).size === list.length, { message: 'asset ids must be unique' })
});
export type DocsConfig = z.infer<typeof docsSchema>;
export type DocsAsset = z.infer<typeof docsAssetSchema>;
export const configSchema = z.strictObject({
  version: z.literal(1),
  factory: z.strictObject({ enabled: z.boolean().default(true), scope: z.string().min(1).max(4000) }),
  manager: z.strictObject({
    workflow: z.string().regex(/^[a-zA-Z0-9_-]+\.ya?ml$/).default('factory-manager.yml'),
    maxActions: bounded(1, 100, 10), timeoutMinutes: bounded(1, 30, 15),
    maxContextTasks: bounded(1, 100, 20), maxContextChars: bounded(1000, 100000, 20000),
    trustedActors: z.array(z.string().min(1)).min(1).default(['github-actions[bot]'])
  }).prefault({}),
  autonomy: z.strictObject({
    profile: z.enum(['advisory', 'supervised', 'autonomous']).default('supervised'),
    overrides: z.partialRecord(z.enum(actionKinds), permissionSchema).default({}),
    /**
     * What admits a run in a repository the SF Manager registered with the ready label as grant. `ready-label`: only
     * `harness:ready` applied by a person with write access. `managed-label`: `harness:managed` applied by a person
     * with write access is the grant, and the Factory's own follow-ups inherit it. `none`: no grant; every managed, runnable task starts
     * within the autonomy policy and the execution limits.
     */
    startGrant: z.enum(['ready-label', 'managed-label', 'none']).default('ready-label'),
    /**
     * A task the planner (Jev: too-large) or the coding agent (`Split:` result) finds too large for one run is cut by the
     * Factory into a few smaller tasks that replace it (SF #315). On unless false; it also needs `create_followup`
     * to be permitted. No default: the configuration hash of running tasks stays the same.
     */
    splitTasks: z.boolean().optional()
  }).prefault({}),
  execution: z.strictObject({
    engine: z.enum(['github-actions', 'temporal']).default('github-actions'),
    dryRun: z.boolean().default(false), maxParallelWorkers: bounded(1, 20, 1),
    maxRetries: bounded(0, 5, 2), maxNewIssues: bounded(0, 20, 3),
    workerTimeoutMinutes: bounded(1, maxWorkerTimeoutMinutes, 30), dispatchGraceMinutes: bounded(1, maxDispatchGraceMinutes, 10),
    /** A failed independent validation starts a further attempt, within maxRetries, instead of waiting for a person. */
    rework: z.boolean().default(false),
    /**
     * At most this many open pull requests the Factory opened (draft or not, stack parts included), counting active
     * executions that have not published one yet; no new task starts above it (M3). No default: without the key,
     * behaviour and the configuration hash of existing repositories stay the same.
     */
    maxOpenPullRequests: z.number().int().min(1).max(20).optional(),
    /**
     * A task does not start while an open pull request of the repository (whoever opened it) or a running task touches
     * the files it is expected to touch (M3). No default: without the key, behaviour and the configuration hash stay the same.
     */
    overlapCheck: z.boolean().optional(),
    /**
     * Rescue attempt (docs/failure-events.md 6.5, tier 3; issue #188 step 7): once maxRetries is used up for a reason the
     * agent owns, one further attempt on workers.coding.retryAgents, at most once per task version and maxPerDay per
     * repository. Optional without a default, so the configuration hash of existing repositories stays.
     */
    rescue: z.strictObject({ enabled: z.boolean().default(false), maxPerDay: bounded(1, 20, 3) }).optional()
  }).prefault({}),
  llm: z.strictObject({
    // 'static' plans deterministically without a model (every startable issue by priority label, then number); 'mock' is
    // its former name and still read as 'static', so existing repository configurations keep working (SF #200).
    // 'jev' (SF #203): the static selection, with TypeSafe Jev deciding start order and start readiness in the broker;
    // its settings come from the router block, and every router skip plans like 'static'.
    provider: z.enum(['static', 'mock', 'openai', 'jev']).default('static').transform(p => p === 'mock' ? 'static' as const : p), model: namedModel(z.string().min(1)).default('gpt-4.1-mini'),
    reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']).nullable().default(null),
    maxOutputTokens: bounded(256, 16000, 4000), timeoutSeconds: bounded(1, 120, 60),
    maxCalls: bounded(0, 3, 1)
  }).prefault({}),
  workers: z.strictObject({
    test: z.strictObject({ enabled: z.boolean().default(true), operation: z.enum(['sha256', 'fail', 'blocked']).default('sha256') })
      .prefault({}),
    coding: z.union([z.literal(false), z.strictObject({ enabled: z.boolean(),
      /**
       * codex (OpenAI Codex CLI, OPENAI_API_KEY) or claude (Claude Code CLI, ANTHROPIC_API_KEY; Temporal engine only).
       * Name either agent (one agent, with model and reasoningEffort below) or agents (a priority list).
       */
      agent: codingAgentName.optional(),
      /**
       * Priority list, Temporal engine only: before each run the executor asks each agent's provider, in this order,
       * whether its credit is used up, and runs the first one that still has credit. Optional without a default, so
       * configurations that leave it out keep their hash and in-flight runs stay current.
       */
      agents: codingAgentList().optional(),
      /**
       * Optional priority list for escalated attempts, Temporal engine only: a further attempt after an earlier attempt
       * failed for a reason the agent owns (failed validation, requested changes, failed or timed-out agent run). A retry
       * after the runner failed before the agent started keeps agents. Without it every attempt uses agents (or agent). Optional without a default, so configurations that leave it out keep their hash.
       */
      retryAgents: codingAgentList().optional(),
      /** The default is a Codex model; with agent claude name a Claude model such as claude-opus-5-6 or claude-sonnet-5-6. */
      model: codingModel.default('gpt-6.1-sol'),
      /** max is available for Claude only. */
      reasoningEffort: codingEffort.default('high'),
      validationWorkflow: z.string().regex(/^[a-zA-Z0-9_-]+\.ya?ml$/).nullable().default(null),
      /** Temporal executor: the worker's commands may use a private loopback (local server, browser tests); other network stays closed. */
      loopback: z.boolean().default(false),
      /**
       * Temporal executor: the worker's network also reaches the package registries (`registryAllowlist`), so it builds and
       * tests like the repository's CI. Needs the executor workflow and Harness that open exactly those hosts. Optional without
       * a default, so configurations that leave it out keep their hash.
       */
      registries: z.boolean().optional(),
      /** Tells the worker to keep each change to the task's one concern and to propose a split instead of one large PR. */
      smallPullRequests: z.boolean().default(true),
      /**
       * Spend cap per coding attempt in US dollars, Temporal engine only: Claude Code stops at it (--max-budget-usd; Codex
       * has no such limit). Without it the broker uses 10 $. Optional without a default, so configurations keep their hash.
       */
      maxCostUsd: z.number().positive().max(1000).optional() }).superRefine((coding, context) => {
      for (const key of ['agents', 'retryAgents'] as const) {
        const seen = new Set<string>();
        if ((coding[key]?.length ?? 0) > maxCodingAgents) context.addIssue({ code: 'custom', path: [key], message: `at most ${maxCodingAgents} agents per list (got ${coding[key]!.length})` });
        if (coding[key]?.length && coding[key]!.every(entry => entry.enabled === false)) context.addIssue({ code: 'custom', path: [key], message: `${key} needs at least one entry that is not switched off (enabled: false)` });
        coding[key]?.forEach((entry, index) => {
          const id = `${entry.agent}:${entry.credential ?? 'api-key'}`;
          if (seen.has(id)) context.addIssue({ code: 'custom', path: [key, index, 'agent'], message: 'each agent may appear once (claude or codex may appear once more with credential subscription)' });
          seen.add(id);
        });
      }
      if (coding.agents) {
        if (coding.agent) context.addIssue({ code: 'custom', path: ['agent'], message: 'name either agent or agents, not both' });
        return;
      }
      if (!coding.agent) { context.addIssue({ code: 'custom', path: ['agent'], message: 'name agent or agents' }); return; }
      agentRules({ agent: coding.agent, model: coding.model, reasoningEffort: coding.reasoningEffort }, context);
    })]).default(false),
    review: z.literal(false).default(false)
  }).prefault({}),
  reporting: z.strictObject({ persistDecisions: z.boolean().default(true) }).prefault({}),
  merge: z.strictObject({
    enabled: z.boolean().default(false), includeFactoryPRs: z.boolean().default(true),
    adoptLabel: z.string().min(1).max(100).default('sf:automerge'),
    // Side branches besides the default branch whose pull requests the merge pass handles like those on the default branch
    // (e.g. a promotion branch). Optional without a default: configurations that leave it out keep their hash.
    additionalBaseBranches: z.array(z.string().min(1).max(200)).min(1).max(10).optional(),
    method: z.enum(['squash', 'merge', 'rebase']).default('squash'), updateBranch: z.boolean().default(true),
    // 'github': server-side branch rules with strict required checks are mandatory. 'factory': for repositories whose
    // plan has no branch rules, the Factory itself requires requiredChecks on the exact head and a head containing the
    // current base. People with write access can still merge directly; only the Factory's own merges are gated.
    protection: z.enum(['github', 'factory']).default('github'),
    // [] is valid: the repository deliberately has no required check (software-factory#998). Only names of Actions jobs belong
    // here: the broker's token does not read the check runs of external apps, so such a check would count as missing forever.
    requiredChecks: z.array(z.string().min(1).max(200)).max(30).default(['test-backend', 'test-frontend', 'test-docker']),
    // Dispatched for the new head after a branch update; null where the pull request's own checks run on every push.
    validationWorkflow: z.string().regex(/^[a-zA-Z0-9_-]+\.ya?ml$/).nullable().default('test.yml'),
    maxReviewsPerRun: bounded(1, 5, 2), maxActionsPerRun: bounded(1, 3, 1),
    review: z.strictObject({
      // 'llm' follows llm.provider, so a static configuration never approves a merge. 'openai' always reviews with OpenAI,
      // also when planning stays deterministic (llm.provider static).
      provider: z.enum(['llm', 'openai']).default('llm'),
      model: namedModel(z.string().min(1).max(100)).default('gpt-6.1-sol'),
      reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).default('high'),
      timeoutSeconds: bounded(10, 120, 120), maxOutputTokens: bounded(1000, 12000, 6000),
      maxFiles: bounded(1, 100, 60), maxContextBytes: bounded(10000, 500000, 250000),
      // A larger change set is reviewed in up to maxParts parts of maxContextBytes each (1: no parts, rejected as before).
      // Optional without a default (4 applies, reviewParts): configurations that leave it out keep their hash, so runs
      // in flight across the broker deploy stay current.
      maxParts: z.number().int().min(1).max(8).optional()
    }).prefault({}),
    postMergeWorkflows: z.array(z.string().regex(/^[a-zA-Z0-9_-]+\.ya?ml$/)).max(10).default([]),
    // The merge pass as the check run "Software Factory / Merge" on each pull request's head (issue #208); needs the App
    // permission Checks: write and switches itself off without it. Optional without a default (on): configurations that
    // leave it out keep their hash.
    checkRun: z.boolean().optional(),
    // Risk-based auto-merge: a risk class per head decides whether merge_pr 'allow' merges on its own or needs approval.
    risk: z.strictObject({
      enabled: z.boolean().default(false),
      // observe: classify and show only; enforce: above the threshold a person approves (or merges) instead of the Factory.
      mode: z.enum(['enforce', 'observe']).default('enforce'),
      autoMergeUpTo: z.enum(['low', 'medium', 'high']).default('medium'),
      aboveThreshold: z.enum(['approval', 'block']).default('approval'),
      // Objection check (#466): from this class up, a PR above autoMergeUpTo whose review decided merge is merged without a person
      // unless a model finds a concrete reason against it. Optional without a default (off): configurations that leave it
      // out keep their hash.
      objectionCheckFrom: z.enum(['high', 'critical']).optional(),
      // Size says little about risk: only very large changes are high because of size alone, content decides (#209).
      maxLowRiskLines: bounded(1, 100000, 300), maxMediumRiskLines: bounded(1, 100000, 5000),
      // Optional without a default (100 applies, defaultMaxMediumRiskFiles in merge/risk.ts).
      maxMediumRiskFiles: z.number().int().min(1).max(10000).optional(),
      assessor: z.strictObject({
        provider: z.enum(['llm', 'openai']).default('llm'),
        model: namedModel(z.string().min(1).max(100)).default('gpt-6.1-sol'),
        reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).default('medium'),
        timeoutSeconds: bounded(10, 120, 90)
      }).prefault({}),
      guidance: z.string().min(1).max(2000).nullable().default(null),
      areas: z.array(z.strictObject({
        name: z.string().regex(/^[^\n]{1,100}$/),
        paths: z.array(globPattern).min(1).max(20),
        class: riskClassSchema
      })).max(30).default([])
    }).superRefine((risk, context) => {
      if (risk.maxMediumRiskLines < risk.maxLowRiskLines) context.addIssue({ code: 'custom', path: ['maxMediumRiskLines'], message: 'must not be lower than maxLowRiskLines' });
      if (new Set(risk.areas.map(a => a.name)).size !== risk.areas.length) context.addIssue({ code: 'custom', path: ['areas'], message: 'area names must be unique' });
    }).prefault({})
  }).superRefine((merge, context) => {
    if (merge.risk.enabled && !merge.enabled) context.addIssue({ code: 'custom', path: ['risk', 'enabled'], message: 'requires merge.enabled' });
  }).prefault({}),
  deploy: z.strictObject({
    enabled: z.boolean().default(false),
    provider: z.literal('docker-ssh').default('docker-ssh'),
    trigger: z.enum(['checks', 'push']).default('checks'),
    workflows: z.array(z.string().min(1).max(200)).max(10).default([]),
    environment: z.string().regex(/^[A-Za-z0-9 ._-]{1,100}$/).default('production'),
    host: z.string().regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$|^\[?[0-9a-fA-F:.]+\]?$/).nullable().default(null),
    port: z.number().int().min(1).max(65535).nullable().default(null),
    user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).nullable().default(null),
    path: z.string().regex(/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/).refine(p => !p.split('/').includes('..'), 'must not contain ..').default('/opt/app'),
    composeFile: z.string().regex(/^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.ya?ml$/).refine(p => !p.split('/').includes('..'), 'must not contain ..').default('compose.yaml'),
    project: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).nullable().default(null),
    envFile: z.string().regex(/^(?:\/)?(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/).refine(p => !p.split('/').includes('..'), 'must not contain ..').nullable().default('.env'),
    healthcheck: z.strictObject({
      url: z.url({ protocol: /^https?$/ }).nullable().default(null),
      timeoutSeconds: bounded(10, 900, 180)
    }).prefault({}),
    rollback: z.boolean().default(true),
    // An end-to-end check after the release is healthy, e.g. the runtime canary (software-factory#27). A failure fails the
    // deployment; with verify.rollback the previous release is started again, otherwise the new release keeps running.
    verify: z.strictObject({
      script: z.string().regex(/^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.sh$/).refine(p => !p.split('/').includes('..'), 'must not contain ..').nullable().default(null),
      timeoutSeconds: bounded(30, 3600, 900),
      rollback: z.boolean().default(false),
    }).prefault({}),
    keepReleases: bounded(1, 20, 5),
    timeoutMinutes: bounded(5, 60, 30),
    githubDeployment: z.boolean().default(false),
    // Application secrets from the deploy environment's GitHub secrets: variable name -> secret name. The SF Manager
    // writes them into the wrapper's deploy-env (NAME=${{ secrets.SECRET }}); the values never enter this file.
    // The deployment's own credentials (DEPLOY_*) and GitHub's reserved names cannot be passed on.
    secrets: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/).refine(s => !/^(?:GITHUB_|DEPLOY_)/i.test(s), 'must not name a GITHUB_ or DEPLOY_ secret'))
      .refine(s => Object.keys(s).length <= 30, 'at most 30 secrets').default({})
  }).superRefine((deploy, context) => {
    if (deploy.enabled && deploy.trigger === 'checks' && !deploy.workflows.length) {
      context.addIssue({ code: 'custom', path: ['workflows'], message: 'trigger checks requires at least one workflow name' });
    }
  }).prefault({}),
  notifications: z.strictObject({ slack: z.strictObject({
    enabled: z.boolean().default(false), channel: slackChannel.nullable().default(null),
    maxPerRun: bounded(1, 100, 20),
    since: z.iso.datetime().nullable().default(null),
    events: z.strictObject({
      // Optional without a default, so configurations that leave it out keep their hash and in-flight runs stay current.
      run_started: notificationRule.optional(),
      // A PR whose risk class is above merge.risk.autoMergeUpTo waits for `/harness approve`; optional for the same reason.
      approval_required: notificationRule.optional(),
      // A task that waits for nothing but a person's `harness:ready` grant (ready-label repositories); optional for the same reason.
      grant_required: notificationRule.optional(),
      // A Factory PR the review handed over to a person (merge_handover); optional for the same reason.
      handover_required: notificationRule.optional(),
      // A PR a risk class above the threshold stops with aboveThreshold: block (merge_risk_handover); optional for the same reason.
      risk_handover_required: notificationRule.optional(),
      // Runtime events (docs/failure-events.md, issue #188), posted by the broker; optional for the same reason.
      // start_refused posts only refusals that hold for the whole repository, once per repository, code and day.
      validation_failed: notificationRule.optional(),
      start_refused: notificationRule.optional(),
      attention_required: notificationRule.optional(),
      issue_created: notificationRule.prefault({}),
      pr_merged: notificationRule.extend({ actors: z.array(z.string().regex(/^[A-Za-z0-9_-]+(?:\[bot\])?$/)).max(20).default([]) }).prefault({})
    }).prefault({})
  }).prefault({}),
  // Signed POSTs of runtime events (docs/failure-events.md 5.2, issue #188 step 4), signed with the broker's
  // FACTORY_WEBHOOK_SECRET. Optional without a default, so the configuration hash of existing repositories stays.
  webhooks: z.array(z.strictObject({
    url: z.url({ protocol: /^https$/ }).max(500),
    events: z.array(z.enum(['validation_failed', 'start_refused', 'start_resumed', 'run_failed', 'rescue_started', 'attention_required', 'start_held'])).min(1).max(7)
  })).max(5).optional() }).prefault({}),
  monitoring: monitoringSchema.partial().extend(removedMonitoringKeys).optional(),
  router: routerSchema.optional(),
  acceptance: acceptanceSchema.optional(),
  docs: docsSchema.optional()
}).superRefine((config, context) => {
  if (config.router?.coding && config.execution.engine !== 'temporal') context.addIssue({ code: 'custom', path: ['router', 'coding'], message: 'router.coding requires execution.engine temporal' });
  // The Claude worker and the agent priority list exist only in the Temporal executor; the legacy Actions coding workflow runs Codex.
  if (config.workers.coding && config.execution.engine !== 'temporal') {
    if (config.workers.coding.retryAgents) context.addIssue({ code: 'custom', path: ['workers', 'coding', 'retryAgents'], message: 'retryAgents requires execution.engine temporal' });
    if (config.workers.coding.agents) context.addIssue({ code: 'custom', path: ['workers', 'coding', 'agents'], message: 'agents requires execution.engine temporal' });
    else if (config.workers.coding.agent === 'claude') context.addIssue({ code: 'custom', path: ['workers', 'coding', 'agent'], message: 'agent claude requires execution.engine temporal' });
  }
});
export type Config = z.infer<typeof configSchema>;
const switchedOn = (agents: CodingAgent[]) => agents.filter(a => a.enabled !== false);
/** The repository's coding agents in priority order, entries with enabled: false left out: agents, or the single agent with model and reasoningEffort. */
export function codingAgents(coding: Exclude<Config['workers']['coding'], false>): CodingAgent[] {
  return switchedOn(allCodingAgents(coding));
}
/** The configured list of one attempt including the entries switched off: the router must know whether an agent's API-key entry is off. */
export function allAttemptAgents(coding: Exclude<Config['workers']['coding'], false>, escalate: boolean): CodingAgent[] {
  return escalate && coding.retryAgents ? coding.retryAgents : allCodingAgents(coding);
}
const allCodingAgents = (coding: Exclude<Config['workers']['coding'], false>): CodingAgent[] =>
  coding.agents ?? [{ agent: coding.agent ?? 'codex', model: coding.model, reasoningEffort: coding.reasoningEffort }];
/** The agents of one attempt: retryAgents for an escalated attempt when configured, otherwise the regular list; entries with enabled: false are left out. */
export function attemptAgents(coding: Exclude<Config['workers']['coding'], false>, escalate: boolean): CodingAgent[] {
  return switchedOn(allAttemptAgents(coding, escalate));
}
export function loadConfig(source: string): Config {
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length) throw new Error(`Invalid YAML: ${doc.errors.map(e => e.message).join('; ')}`);
  const result = configSchema.safeParse(doc.toJS({ maxAliasCount: 20 }));
  if (!result.success) throw new Error(`Invalid factory configuration: ${result.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`);
  return result.data;
}
export const monitoringSettings = (config: Config): MonitoringSettings => {
  const current: Record<string, unknown> = { ...config.monitoring };
  for (const key of Object.keys(removedMonitoringKeys)) delete current[key];
  return monitoringSchema.parse(current);
};
/** Where a repository's sanity findings go in Slack, or null. */
export function monitoringChannel(config: Config): string | null {
  const settings = monitoringSettings(config);
  if (!settings.enabled || !settings.slack) return null;
  return settings.channel ?? (config.notifications.slack.enabled ? config.notifications.slack.channel : null);
}
