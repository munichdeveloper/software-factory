import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Pool } from 'pg';
import { Connection, Client } from '@temporalio/client';
import { bundleWorkflowCode } from '@temporalio/worker';
import { Octokit } from '@octokit/rest';
import { attemptAgents, loadConfig, type Config } from '../config/index.js';
import { escalated } from './coding-context.js';
import { GitHubClient } from '../github/client.js';
import { CodingRepository } from '../github/coding.js';
import { ClaudePlanner, FallbackPlanner, StaticPlanner, OpenAIPlanner, type Planner } from '../llm/provider.js';
import { JevPlanner } from '../llm/jev-planner.js';
import { CachedRiskSplitter, ClaudeRiskSplitter, FallbackRiskSplitter, OpenAIRiskSplitter, RiskSplitPlanner } from '../llm/risk-split.js';
import { CachedSizeSplitter, ClaudeSizeSplitter, FallbackSizeSplitter, OpenAISizeSplitter, SizeSplitPlanner } from '../llm/size-split.js';
import { claudeModels, claudeStructured, type ClaudeCall } from '../llm/claude.js';
import { claudeCodeSettings, claudeCodeStructured, claudeWithSubscription } from '../llm/claude-code.js';
import { Reconciler } from './reconcile.js';
import { ModelRouter, RouterAlerts, Routing, routerEndpoint } from '../llm/router.js';
import { routedPlanner, routedReviewer, type RoutedModels } from '../llm/routed-models.js';
import { assertRetainedReleases } from './retention.js';
import { hash } from '../state/identity.js';
import { releaseSchema, baseRefSchema, executorWorkflowSchema } from './contract.js';
import { RuntimeStore, type Registration } from './store.js';
import { RuntimeController, type RuntimeRepository } from './controller.js';
import { githubPause, untilQuota } from './quota.js';
import { startReconcileSchedule, type ReconcileSchedule } from './schedule.js';
import { QueueBoard } from './queue.js';
import { AnalyticsIssueSync } from './analytics.js';
import { IncidentLog } from './incidents.js';
import { OpsAgent } from './ops-agent.js';
import { DeployPoller, eventBusSettings } from './deploy-events.js';
import { deployRerunner, githubDeployRunPort, type DeployRunPort } from './deploy-rerun.js';
import { ClaudeOpsReviewer, FallbackOpsReviewer, OpenAIOpsReviewer, OpsReviewService, opsReviewHome, startOpsReviewSchedule } from './ops-review.js';
import { githubOpsRepository } from './ops-agent-github.js';
import { AcceptanceRunner, startAcceptanceSchedule, startDocsMergeSchedule } from './acceptance.js';
import { AcceptanceStore } from './acceptance-store.js';
import { postJson, postWhenFree, readServiceResponse } from './acceptance-client.js';
import { githubAcceptancePort, BoundRepositories } from './acceptance-github.js';
import { acceptanceLimits } from '../acceptance/contract.js';
import type { MergeIntervention } from '../merge/contract.js';
import { GitHubOutcomeReader } from './outcomes.js';
import { GitHubTimelineReader } from './timeline.js';
import { configurePrices, setLlmCallSink } from '../llm/analytics.js';
import { SanityMonitor } from './sanity.js';
import { RuntimeEvents } from './events.js';
import { EventWebhooks } from './webhooks.js';
import { SlackSanityAlerts } from '../notifications/sanity-alerts.js';
import { CreditAlerts } from './credit-alerts.js';
import { CodexLogin, CodexLoginError, codexLoginSettings, markRunExhausted, startCodexLogin } from './codex-login.js';
import { dailyUsageReport, UsageAlerts, usageThresholds } from './usage.js';
import { CostEvaluator, costEvalSettings, weeklyCostReport } from './cost-eval.js';
import { SubscriptionCap, subscriptionMaxRunsPerDay } from './subscription.js';
import { LlmCallMeter, setLlmCallMeter } from '../llm/meter.js';
import { listenAddresses } from './listen.js';
import { chatgptPort, codexSubscriptionOption } from './codex-wiring.js';
import { runtimeServer, type RuntimeBinding } from './server.js';
import { startRuntimeWorker, type WorkerPackage } from './worker.js';
import { appCommitIdentity, appInstallationId, companionGitHub, scopedRuntimeGitHub } from './github-app.js';
import { persistentPoolLog, RemoteRunnerPool, RunnerDispenser, RunnerFallback, startRunnerFallback, type RunnerRepositoryPort } from './runners.js';
import { runnerRepository } from './runner-github.js';
import { ActionsCodingExecutor, codingWorkflow, storedSelection } from './coding-executor.js';
import { RuntimeEffects } from './effects.js';
import { RuntimeCodingPublisher, containsCommit, prReceipt } from './publisher.js';
import { IssueScopedGitHub } from './issue-scope.js';
import { defaultValidationPlan, validationPlanSchema } from './validation-contract.js';
import { RuntimeMerge } from './merge.js';
import { SlackSink } from '../notifications/slack.js';
import { GitHubMergePort } from '../merge/github.js';
import { MergeManager } from '../merge/manager.js';
import { CheckApprovals, GitHubCheckRuns } from '../merge/check-run.js';
import type { MergeObserver } from './merge.js';
import { BrokerLife, WorkerWatch } from './broker-health.js';
import { ProviderHolds } from './provider-hold.js';
import { confirmClaude, confirmCodex, probeClaude, probeCodex, type ProbeOutcome } from './agent-selection.js';
import { exhaustionOf, ProvidersExhausted, type Account } from '../llm/exhaustion.js';
import { assertCanaryConfig, bindCanaryRepository, canaryLabel, canaryRepository, judgeReconcileLog, runCanary } from './canary.js';
import { ClaudeMergeReviewer, FallbackMergeReviewer, OpenAIMergeReviewer } from '../merge/reviewer.js';
import { ClaudeObjectionChecker, FallbackObjectionChecker, OpenAIObjectionChecker } from '../merge/objection.js';
import { ClaudeRiskAssessor, FallbackRiskAssessor, OpenAIRiskAssessor } from '../merge/risk.js';
import { resolveModel } from '../llm/model-catalog.js';

const registrySchema = z.strictObject({
  namespace: z.string().regex(/^[a-z][a-z0-9-]{2,100}$/),
  repositories: z.array(z.strictObject({ repositoryId: z.number().int().positive().safe(), repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    githubTokenEnv: z.string().regex(/^SF_GH_[A-Z0-9_]{1,80}$/).optional(), githubInstallationId: z.number().int().positive().safe().optional(), release: releaseSchema,
    baseRef: baseRefSchema.optional(), executorWorkflow: executorWorkflowSchema.optional(),
    configPath: z.string().regex(/^\.github\/[\w.-]+\.ya?ml$/).default('.github/software-factory.yml'),
    issueNumbers: z.array(z.number().int().positive().safe()).min(1).max(100).optional(),
    allowedPaths: z.array(z.string().min(1).max(500)).min(1).max(100).optional(),
    approvalMode: z.enum(['manual', 'ready-label']).default('manual'),
    validateCoding: z.boolean().default(true),
    retainedReleases: releaseSchema.array().default([]), requireHumanGate: z.boolean().default(true) })
    .refine(item => Number(!!item.githubTokenEnv) + Number(!!item.githubInstallationId) === 1, 'Select exactly one scoped credential source')
    .refine(item => item.approvalMode !== 'ready-label' || !item.requireHumanGate, 'Ready label replaces the manual gate')).min(1).max(100),
});
/**
 * The registry entry of a repository the SF Manager registered: the rollout installs the executor wrapper as
 * factory-manager.yml, the ready label is the grant, and coding is validated independently.
 */
export function registeredItem(registration: Registration, release: unknown, retainedReleases: unknown[] = []) {
  return registrySchema.shape.repositories.element.parse({ ...registration, release, retainedReleases, executorWorkflow: 'factory-manager.yml',
    approvalMode: 'ready-label', requireHumanGate: false, validateCoding: true });
}
const packageRelease = (workerPackage: unknown) => releaseSchema.parse(z.object({ release: z.unknown() }).parse(workerPackage).release);
/**
 * The releases of the worker packages the host runs (the files `pack` writes): the current one serves every new run;
 * the previous one, where it differs, is retained only for runs admitted before the last host rollout.
 */
export function hostReleases(workerPackage: unknown, previousPackage?: unknown) {
  const release = packageRelease(workerPackage), previous = previousPackage === undefined ? null : packageRelease(previousPackage);
  return { release, retainedReleases: previous && hash(previous) !== hash(release) ? [previous] : [] };
}
/** Replaces every repository's releases with those of the host's worker packages. */
export function supersedeRelease(repositories: { release: unknown; retainedReleases?: unknown }[], workerPackage: unknown, previousPackage?: unknown) {
  const releases = hostReleases(workerPackage, previousPackage);
  for (const item of repositories) Object.assign(item, releases);
}
export async function main(args = process.argv.slice(2)) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    file: { type: 'string' }, output: { type: 'string' }, 'factory-sha': { type: 'string' }, 'harness-sha': { type: 'string' },
    harness: { type: 'string' }, deployment: { type: 'string' }, build: { type: 'string' }, queue: { type: 'string' },
    release: { type: 'string' }, timeout: { type: 'string' }, 'repository-id': { type: 'string' },
  } });
  if (positionals[0] === 'pack') {
    const out = resolve(values.output ?? '.runtime/temporal-package'), harness = resolve(z.string().min(1).parse(values.harness));
    const bundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('./workflow.js', import.meta.url)) });
    const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
    const release = releaseSchema.parse({ factorySha: values['factory-sha'], harnessSha: values['harness-sha'],
      workflowHash: digest(bundle.code), deploymentName: values.deployment, buildId: values.build, taskQueue: values.queue, schemaVersion: 1 });
    await mkdir(out, { recursive: true });
    await writeFile(resolve(out, 'workflow-bundle.js'), bundle.code);
    const pack: WorkerPackage = { release, bundlePath: resolve(out, 'workflow-bundle.js'), harnessEntrypoint: harness,
      harnessEntrypointHash: digest(await readFile(harness)) };
    await writeFile(resolve(out, 'worker-package.json'), JSON.stringify(pack, null, 2));
    console.log(JSON.stringify({ release, packageFile: resolve(out, 'worker-package.json') })); return;
  }
  if (positionals[0] === 'worker') {
    const pack = JSON.parse(await readFile(resolve(z.string().min(1).parse(values.file)), 'utf8')) as WorkerPackage;
    await startRuntimeWorker(pack, process.env.TEMPORAL_ADDRESS ?? 'localhost:7233', process.env.TEMPORAL_NAMESPACE ?? 'software-factory-poc',
      process.env.FACTORY_BROKER_URL ?? '', process.env.FACTORY_WORKER_TOKEN ?? ''); return;
  }
  if (positionals[0] === 'canary') { process.exitCode = await canary(values.release ?? '', values.timeout); return; }
  if (positionals[0] === 'canary-reconcile') {
    // The broker's log of the canary window on stdin: fails on any reconcile error that is not an isolated transient one.
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const verdict = judgeReconcileLog(Buffer.concat(chunks).toString('utf8'), Number(values['repository-id']));
    if (verdict.ignored.count) console.log(`Ignored ${verdict.ignored.count} transient upstream error(s) (HTTP ${verdict.ignored.statuses.join(', ')}) followed by a successful reconcile`);
    if (!verdict.ok) { console.log(`Canary failed at stage reconcile: the broker reported errors for repository ${values['repository-id']}:`); console.log(verdict.failures.slice(-5).join('\n')); process.exitCode = 1; }
    return;
  }
  if (positionals[0] !== 'serve') throw new Error('Use serve, worker, pack, canary or canary-reconcile');
  const registry = registrySchema.parse(JSON.parse(await readFile(resolve(z.string().min(1).parse(values.file)), 'utf8')));
  // A stack that builds its PINNED worker itself names that worker's release here, and the previous worker's release
  // it still runs; they replace the registry's release entries, so a release rollout needs no edit on the host. Runs of
  // any other release are not retained: the start guard below refuses to orphan them (software-factory#102).
  const packageFile = async (name: string) => process.env[name] ? JSON.parse(await readFile(resolve(process.env[name]!), 'utf8')) as unknown : undefined;
  const workerPackage = await packageFile('FACTORY_RELEASE_FILE'), previousPackage = await packageFile('FACTORY_PREVIOUS_RELEASE_FILE');
  const host = workerPackage === undefined ? null : hostReleases(workerPackage, previousPackage);
  // Runs of the previous release are ended after this many hours; 0 keeps them until they end by themselves.
  const retainedRunMs = z.coerce.number().min(0).max(720).parse(process.env.FACTORY_RETAINED_RUN_HOURS ?? '2') * 3600000;
  const store = new RuntimeStore(new Pool({ connectionString: process.env.FACTORY_RUNTIME_DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 }));
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233', connectTimeout: '5 seconds' });
  const temporal = new Client({ connection, namespace: registry.namespace });
  // Used-up agent credit (workers.coding.agents) goes to this channel, at most three times per agent.
  // The broker's own Anthropic key (deploy secret BROKER_ANTHROPIC_API_KEY): planner, merge review and risk ask Claude first.
  const claude = process.env.ANTHROPIC_API_KEY ? claudeStructured(process.env.ANTHROPIC_API_KEY) : undefined, models = claudeModels(process.env);
  // The Claude subscription (deploy secret BROKER_CLAUDE_CODE_OAUTH_TOKEN) through the Claude Code CLI in the image: the
  // last fallback of every broker model call, after the API key and OpenAI (Johannes, 2026-12-02).
  // The cost evaluation and the weekly cost report run on it alone, never on the API key (Johannes, 2026-12-24).
  const claudeCode = claudeCodeSettings(process.env), subscription = claudeCode ? claudeCodeStructured(claudeCode) : undefined;
  const creditChannel = process.env.FACTORY_CREDIT_ALERT_CHANNEL;
  // The ChatGPT login (deploy secrets BROKER_CODEX_AUTH_JSON and BROKER_CODEX_AUTH_KEY): kept valid by the Codex CLI; without both nothing runs.
  // A malformed key switches only this off (logged), never the broker start.
  const codexSettings = (() => {
    try { return codexLoginSettings(process.env); } catch (error) {
      console.warn(JSON.stringify({ event: 'factory-codex-login', outcome: 'off', code: error instanceof CodexLoginError ? error.code : 'unknown' }));
      return undefined;
    }
  })();
  const codexLogin = codexSettings ? new CodexLogin(store, codexSettings, process.env.SLACK_BOT_TOKEN && creditChannel ? { sink: new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN), channel: creditChannel } : {}) : undefined;
  const creditAlerts = process.env.SLACK_BOT_TOKEN && creditChannel ? new CreditAlerts(store, new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN), creditChannel) : undefined;
  // Runs on the Claude subscription (credential subscription) per 24 hours across all repositories; the cap goes to the credit channel.
  const subscriptionCap = new SubscriptionCap(store, subscriptionMaxRunsPerDay(process.env),
    process.env.SLACK_BOT_TOKEN && (creditChannel || process.env.FACTORY_SUBSCRIPTION_APPROVAL_CHANNEL) ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined, creditChannel,
    undefined, process.env.FACTORY_SUBSCRIPTION_APPROVAL_CHANNEL || undefined);
  // The model router (router: in a repository's configuration) asks Jev with the broker's own key: directly at TypeSafe
  // (deploy secret BROKER_TYPESAFE_API_KEY) or through OpenRouter (BROKER_OPENROUTER_API_KEY); FACTORY_ROUTER_API
  // chooses, and without it a TypeSafe key wins. Without the key every routed purpose runs its configured models and,
  // with FACTORY_ROUTER_ALERT_CHANNEL, Slack hears about it.
  // Token usage (Johannes, 2026-11-19): every coding run's usage is stored and logged; runs above the thresholds, runs
  // stopped by their spend cap, runs that used tokens without a result and a repository's daily spend go to Slack, and
  // a report of the previous day is posted each morning. The broker's own model calls are counted against loops.
  const usageChannel = process.env.FACTORY_USAGE_ALERT_CHANNEL, usageSink = process.env.SLACK_BOT_TOKEN && usageChannel ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined;
  const usageAlerts = new UsageAlerts(store, usageSink, usageChannel, usageThresholds(process.env));
  // Cost evaluation of every coding run (#231): Sonnet per run against absolute yardsticks, Opus once a week across all
  // verdicts, both on the Claude subscription and skipped without it; FACTORY_COST_EVAL=off turns it off.
  const costEvaluator = new CostEvaluator(store, subscription, costEvalSettings(process.env), usageSink, usageChannel);
  // Cost analytics: the broker's own model calls (review, risk, planner) are stored with their step, pull request and
  // issue; prices are list prices, FACTORY_MODEL_PRICES adds or overrides models (e.g. OpenAI fallbacks).
  configurePrices(process.env);
  setLlmCallSink(store);
  setLlmCallMeter(new LlmCallMeter(usageSink, usageChannel, z.coerce.number().int().min(1).max(10000).parse(process.env.FACTORY_LLM_CALLS_ALERT_PER_HOUR ?? '20')));
  // The provider hold (SF #393): when every account configured for coding runs or merge reviews is used up, the broker
  // holds that purpose per repository instead of letting each run and review fail on its own. One notice per hold start
  // and end goes to the repository's attention channel (notifications.slack.events.attention_required, #factory-todo).
  const holdConfigs = new Map<number, () => Promise<Config>>();
  const holdAlerts = process.env.SLACK_BOT_TOKEN ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined;
  const probeAnswer = (outcome: ProbeOutcome) => outcome === 'exhausted' ? 'exhausted' as const : outcome === 'available' ? 'available' as const : 'unknown' as const;
  const providerHolds = new ProviderHolds({
    // The global limit state survives a broker restart (SF #590).
    ledger: { load: () => store.accountLimits(), save: record => store.saveAccountLimit(record), remove: account => store.removeAccountLimit(account) },
    notice: async (target, text) => {
      const config = await holdConfigs.get(target.repositoryId)?.(), slack = config?.notifications.slack, rule = slack?.events.attention_required;
      const channel = rule?.channel ?? slack?.channel;
      if (holdAlerts && slack?.enabled && rule?.enabled && channel) await holdAlerts.post(channel, text);
    },
    // The broker's own review accounts, probed with the existing minimal request; the subscription with one tiny call.
    probe: async (target, _purpose, account) => {
      if (account === 'anthropic') return probeAnswer(await probeClaude(process.env.ANTHROPIC_API_KEY, models.review));
      if (account === 'openai') {
        const config = await holdConfigs.get(target.repositoryId)?.();
        return config ? probeAnswer(await probeCodex(process.env.OPENAI_API_KEY, config.merge.review.model)) : 'unknown';
      }
      if (!subscription) return 'unknown';
      try { await subscription({ model: models.risk, maxTokens: 16, timeoutMs: 120000, system: 'Reply with ok true.', input: 'OK', schema: z.object({ ok: z.boolean() }) }); return 'available'; }
      catch (error) { return exhaustionOf(error) ? 'exhausted' : 'unknown'; }
    },
    // A deactivated API account comes back only on a real answer; it names no repository, so any repository's review model will do.
    reactivationProbe: async (_target, _purpose, account) => {
      if (account === 'anthropic') return confirmClaude(process.env.ANTHROPIC_API_KEY, models.review);
      if (account !== 'openai') return 'unknown';
      const config = await holdConfigs.values().next().value?.();
      return config ? confirmCodex(process.env.OPENAI_API_KEY, config.merge.review.model) : 'unknown';
    } });
  // Review, risk and objection calls leave out an account the global limit state marks as used up (SF #590): its call answers at once
  // with the exhaustion the chain understands, so the next link runs, and where all are out the review hold starts without any request.
  const guarded = (call: ClaudeCall, account: Account): ClaudeCall => (async request => {
    if (providerHolds.skip(account)) throw new ProvidersExhausted([providerHolds.exhaustionOf(account) ?? { account, resetAt: null }]);
    const answer = await call(request);
    providerHolds.accountWorked(account);
    return answer;
  });
  const openaiFetch: typeof fetch = async (input, init) => {
    if (providerHolds.skip('openai')) return new Response(JSON.stringify({ error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'account deactivated by the Factory' } }), { status: 429 });
    const response = await fetch(input, init);
    if (response.ok) providerHolds.accountWorked('openai');
    return response;
  };
  const routerChannel = process.env.FACTORY_ROUTER_ALERT_CHANNEL;
  const endpoint = routerEndpoint(process.env);
  console.log(JSON.stringify({ event: 'factory-router-endpoint', api: endpoint.api, key: !!endpoint.key }));
  const routing = new Routing(new ModelRouter(endpoint),
    process.env.SLACK_BOT_TOKEN && routerChannel ? new RouterAlerts(new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN), routerChannel) : undefined);
  // Repositories with a start waiting for the busy ChatGPT subscription: reconciled when its lease is released.
  const chatgptWaiting = new Set<number>();
  // Production deploys from the Business OS event bus (software-factory#1106); off without both FACTORY_EVENT_BUS_URL and _TOKEN.
  const eventBus = eventBusSettings(process.env);
  try {
    await store.migrate();
    await providerHolds.restore();
    type Item = z.infer<typeof registrySchema>['repositories'][number];
    // Self-hosted runner fallback (software-factory#110): every App-bound repository; public ones are skipped by the
    // fallback itself. The admin token is limited to this repository and to runners and variables.
    const runnerPorts: RunnerRepositoryPort[] = [];
    const addRunnerPort = (item: Item, actions: Octokit) => {
      if (!item.githubInstallationId || runnerPorts.some(p => p.repositoryId === item.repositoryId)) return;
      runnerPorts.push(runnerRepository(item.repositoryId, item.repository, actions, scopedRuntimeGitHub({ appId: process.env.GITHUB_APP_ID ?? '',
        privateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? '', installationId: item.githubInstallationId, repositoryId: item.repositoryId,
        permissions: { administration: 'write', actions_variables: 'write' } })));
    };
    // Restarts of deploys that did not reach their server (software-factory#1040), filled when a repository is bound.
    const deployPorts = new Map<number, DeployRunPort>();
    // Every repository bound so far (static registry and SF Manager registrations): the doc repository is looked up here at run time.
    const boundItems = new BoundRepositories<Item>();
    const bind = async (item: Item): Promise<RuntimeBinding> => {
      if (item.githubInstallationId && !(process.env.GITHUB_ALLOWED_INSTALLATION_IDS ?? '').split(',').includes(String(item.githubInstallationId))) throw new Error('INSTALLATION_NOT_ALLOWLISTED');
      const token = item.githubTokenEnv ? z.string().min(1).parse(process.env[item.githubTokenEnv]) : '';
      const api = item.githubInstallationId ? scopedRuntimeGitHub({ appId: z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID),
        privateKey: z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY), installationId: item.githubInstallationId, repositoryId: item.repositoryId }) : new Octokit({ auth: token });
      const source = new GitHubClient(item.repository, token, 30000, fetch, api);
      const github = item.issueNumbers ? new IssueScopedGitHub(source, item.issueNumbers) : source;
      const [owner, repo] = item.repository.split('/') as [string, string];
      const { data: bound } = await api.repos.get({ owner, repo });
      if (bound.id !== item.repositoryId) throw new Error('REPOSITORY_ID_MISMATCH');
      // The SF Manager's config pull requests merge only where the config is read from the default branch.
      const defaultConfigPath = !item.baseRef || item.baseRef === bound.default_branch ? item.configPath : undefined;
      boundItems.add(item);
      addRunnerPort(item, api);
      deployPorts.set(item.repositoryId, githubDeployRunPort(item.repository, api));
      const isCanary = canaryItem?.repositoryId === item.repositoryId;
      const repository: RuntimeRepository = { ...item, github, retainedRunMs, config: async () => {
        const config = loadConfig(await source.readConfig(item.configPath, item.baseRef));
        return isCanary ? assertCanaryConfig(config) : config;
      },
        baseSha: async () => item.baseRef ? (await api.git.getRef({ ...{ owner, repo }, ref: `heads/${item.baseRef}` })).data.object.sha : (await new CodingRepository(item.repository, token, fetch, api).base()).sha };
      repository.baseContains = async sha => containsCommit(api, { owner, repo }, await repository.baseSha(), sha);
      // Stack branches (state/stack.ts): created from the default branch for the first part of a stack.
      repository.stackRef = async branch => {
        try { return (await api.git.getRef({ owner, repo, ref: `heads/${branch}` })).data.object.sha; }
        catch (error) {
          if (!(error && typeof error === 'object' && 'status' in error && error.status === 404)) throw error;
          const sha = (await new CodingRepository(item.repository, token, fetch, api).base()).sha;
          try { await api.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha }); }
          catch (created) { if (!(created && typeof created === 'object' && 'status' in created && created.status === 422)) throw created; }
          return (await api.git.getRef({ owner, repo, ref: `heads/${branch}` })).data.object.sha;
        }
      };
      holdConfigs.set(item.repositoryId, repository.config);
      repository.providerHold = marks => providerHolds.coding(item, marks);
      const chatgpt = codexLogin ? chatgptPort(store, async () => (await api.repos.get({ owner, repo })).data.private === true,
        account => providerHolds.skip(account), () => { chatgptWaiting.add(item.repositoryId); }) : undefined;
      if (chatgpt) repository.chatgpt = chatgpt;
      repository.subscriptionCapped = () => subscriptionCap.capped();
      repository.executorWrapper = async () => {
        try {
          const data = (await api.repos.getContent({ owner, repo, path: `.github/workflows/${item.executorWorkflow ?? codingWorkflow}`, ref: await repository.baseSha() })).data;
          return 'content' in data && data.encoding === 'base64' ? Buffer.from(data.content, 'base64').toString('utf8') : null;
        } catch (error) { if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null; throw error; }
      };
      const controller = new RuntimeController(repository, store, temporal);
      if (item.approvalMode === 'ready-label') {
        repository.readyApproval = async (number, expected, rework) => source.readyApproval(number, (await repository.config()).manager.trustedActors, expected, rework);
        repository.managedApproval = async number => source.managedApproval(number, (await repository.config()).manager.trustedActors);
      }
      if (item.validateCoding) repository.validationPlan = async () => {
        try {
          const data = (await api.repos.getContent({ owner, repo, path: '.github/software-factory.validation.json', ref: await repository.baseSha() })).data;
          if (!('content' in data) || data.encoding !== 'base64' || data.size > 6000) throw new Error('INVALID_VALIDATION_PLAN');
          return validationPlanSchema.parse(JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')));
        } catch (error) {
          if (error && typeof error === 'object' && 'status' in error && error.status === 404) return defaultValidationPlan();
          throw error;
        }
      };
      /** The draft PR receipt an earlier attempt's publication confirmed; null where it published none. */
      const previousPublication = async (executionId: string) => { const receipt = prReceipt.safeParse(await store.effectReceipt(item.repositoryId, executionId, 'draft-pr')); return receipt.success ? receipt.data : null; };
      const effects = (snapshot: Parameters<ActionsCodingExecutor['poll']>[0], binding: string) => new RuntimeEffects(store, repository.repositoryId, snapshot.admission.input.executionId, binding);
      repository.coding = { executor: new ActionsCodingExecutor(api, effects, (snapshot, binding) => controller.authorize(snapshot, binding), async () => (await repository.config()).manager.trustedActors,
        id => store.validation(repository.repositoryId, id),
        async (_snapshot, selection) => { try { await creditAlerts?.observe(item.repository, selection); } catch { /* an alert never fails a run */ } },
        routing,
        async entry => { try { await usageAlerts.observe(entry); } catch { /* an alert never fails a run */ }
          void costEvaluator.evaluate(entry, entry.task ?? null); },
        { allowed: async name => { try { return await subscriptionCap.allowed(name); } catch { return false; } },
          usage: () => subscriptionCap.usage(), approvalRequested: async request => { try { await subscriptionCap.approvalRequested(request); } catch { /* a notice never fails a run */ } } },
        // Survey of related work before a first attempt (SF #255): GitHub facts, condensed by Claude Haiku with the
        // broker's key; without the key only the overlap facts. FACTORY_RECONCILE=off turns it off.
        process.env.FACTORY_RECONCILE === 'off' ? undefined : new Reconciler(api, claudeWithSubscription(claude, subscription)),
        { held: () => providerHolds.held(item, 'coding'), skipped: () => providerHolds.skipped(),
          ...(chatgpt ? { chatgptInUse: (executionId: string) => chatgpt.inUse(executionId) } : {}),
          observe: async (_snapshot, answers, at) => {
            for (const a of answers) if (a.outcome === 'exhausted') providerHolds.exhaustedAnswer(item, 'coding', a, at); else await providerHolds.workingAnswer(item, 'coding', a.account, at);
          },
          // Only a run that met the ChatGPT subscription's usage limit marks it used up in the broker, never a probe's answer.
          runExhausted: markRunExhausted(codexLogin) },
        previousPublication, process.env.FACTORY_PUBLIC_URL || undefined),
        publish: async (snapshot, binding, artifact, createdAt, validation, gate) => { const config = await repository.config();
          // The agent that ran: the executor's stored choice for a priority list, otherwise the configured agent.
          const chosen = await storedSelection(effects(snapshot, binding), snapshot.admission.input.executionId, () => controller.authorize(snapshot, binding));
          const agent = chosen?.selected?.worker ?? (config.workers.coding ? attemptAgents(config.workers.coding, escalated(snapshot.admission.input))[0]!.agent : 'codex');
          // Commits show the App's bot user as author; without it Vercel and GitHub see a stranger's noreply account.
          const identity = item.githubInstallationId ? await appCommitIdentity(z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID),
            z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY), api).catch(error => {
            console.log(JSON.stringify({ event: 'factory-commit-identity', outcome: 'legacy', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
            return undefined;
          }) : undefined;
          return new RuntimeCodingPublisher(api, effects(snapshot, binding), () => controller.authorize(snapshot, binding), config.manager.trustedActors,
            agent, identity, previousPublication, async (executionId, previousId) => {
              // The rework context the executor stored for this execution names the head of the branch its worker continued.
              const stored = z.object({ entries: z.string().array() }).safeParse(await store.effectReceipt(item.repositoryId, executionId, 'coding-context'));
              return stored.success ? stored.data.entries.map(e => e.match(/^sf-context rework ([a-f0-9]{40}) ([a-f0-9]{32})$/)).find(m => m?.[2] === previousId)?.[1] ?? null : null;
            })
            .publish(snapshot, artifact, createdAt, validation, gate); } };
      // Refuse a registry rollout which would orphan any running version, including long human gates.
      await assertRetainedReleases(item.repositoryId, [item.release, ...item.retainedReleases], store, temporal);
      await repository.config(); // An unreadable or invalid configuration fails the start, not the first reconciliation.
      // Chosen per reconciliation: a configuration change in the repository applies without restarting the broker.
      // Claude first, OpenAI second (as for the coding agents), when the broker has an Anthropic key.
      // A purpose the repository routes (router: review, planner) asks the router first; its configured chain below stays
      // the fallback. The merge risk is never routed: the fixed Claude Haiku (claudeRiskModel) first, OpenAI second.
      const routed: RoutedModels = { routing, repository: item.repository, claude, openaiKey: process.env.OPENAI_API_KEY ?? '' };
      // Risk isolation (SF #210): the split texts come from the planner's Claude model (they write tasks), Claude first.
      const plainSplitter = new OpenAIRiskSplitter(process.env.OPENAI_API_KEY ?? '');
      const riskSplitChain = claude ? new FallbackRiskSplitter(new ClaudeRiskSplitter(claude, models.planner), plainSplitter) : plainSplitter;
      const splitter = new CachedRiskSplitter(subscription ? new FallbackRiskSplitter(riskSplitChain, new ClaudeRiskSplitter(subscription, models.planner), 'subscription') : riskSplitChain);
      // Size split (SF #315): the same models cut a task that is too large for one run into the tasks that replace it.
      const plainSizeSplitter = new OpenAISizeSplitter(process.env.OPENAI_API_KEY ?? '');
      const sizeSplitChain = claude ? new FallbackSizeSplitter(new ClaudeSizeSplitter(claude, models.planner), plainSizeSplitter) : plainSizeSplitter;
      const sizeSplitter = new CachedSizeSplitter(subscription ? new FallbackSizeSplitter(sizeSplitChain, new ClaudeSizeSplitter(subscription, models.planner), 'subscription') : sizeSplitChain);
      const sized = (inner: Planner) => new SizeSplitPlanner(new RiskSplitPlanner(inner, splitter), sizeSplitter);
      const openai = new OpenAIPlanner(process.env.OPENAI_API_KEY ?? ''), deterministic = sized(new StaticPlanner()),
        jev = sized(new JevPlanner(routing, item.repository, new StaticPlanner(), splitter, sizeSplitter));
      // Every configured chain ends with the subscription when the broker has one: API key, OpenAI, then the subscription.
      const plannerChain = claude ? new FallbackPlanner(new ClaudePlanner(claude, models.planner), openai) : openai;
      const planner = new SizeSplitPlanner(routedPlanner(routed, subscription ? new FallbackPlanner(plannerChain, new ClaudePlanner(subscription, models.planner), 'subscription') : plannerChain), sizeSplitter);
      const reviewer = (config: Config) => { const plain = new OpenAIMergeReviewer(process.env.OPENAI_API_KEY ?? '', config, openaiFetch);
        const chain = claude ? new FallbackMergeReviewer(new ClaudeMergeReviewer(guarded(claude, 'anthropic'), models.review, config), plain) : plain;
        return routedReviewer(routed, config, subscription ? new FallbackMergeReviewer(chain, new ClaudeMergeReviewer(guarded(subscription, 'subscription'), models.review, config), 'subscription') : chain); };
      const assessor = (config: Config) => { const plain = new OpenAIRiskAssessor(process.env.OPENAI_API_KEY ?? '', config, openaiFetch);
        const chain = claude ? new FallbackRiskAssessor(new ClaudeRiskAssessor(guarded(claude, 'anthropic'), models.risk, config), plain) : plain;
        return subscription ? new FallbackRiskAssessor(chain, new ClaudeRiskAssessor(guarded(subscription, 'subscription'), models.risk, config), 'subscription') : chain; };
      const objectionChecker = (config: Config) => { const plain = new OpenAIObjectionChecker(process.env.OPENAI_API_KEY ?? '', config, openaiFetch);
        const chain = claude ? new FallbackObjectionChecker(new ClaudeObjectionChecker(guarded(claude, 'anthropic'), models.review, config), plain) : plain;
        return subscription ? new FallbackObjectionChecker(chain, new ClaudeObjectionChecker(guarded(subscription, 'subscription'), models.review, config), 'subscription') : chain; };
      // The merge pass as a check run on each pull request (issue #208), with its own token limited to checks:write so
      // that an installation without that permission only loses the check run, never the broker's other tokens.
      const checkRuns = item.githubInstallationId ? new GitHubCheckRuns(item.repository, scopedRuntimeGitHub({ appId: process.env.GITHUB_APP_ID ?? '',
        privateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? '', installationId: item.githubInstallationId, repositoryId: item.repositoryId,
        permissions: { checks: 'write' } })) : undefined;
      // Only pull requests the Factory published for its tasks in an issue-scoped registry entry; closed ones while a merge's follow-up may be open.
      const approvals = new CheckApprovals();
      // Its own token that may also write workflow files, created only when held-back GitHub folder files are pushed after
      // a person's approval (software-factory#320); every other call keeps the narrower runtime permissions.
      const workflowsApi = item.githubInstallationId ? scopedRuntimeGitHub({ appId: process.env.GITHUB_APP_ID ?? '',
        privateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? '', installationId: item.githubInstallationId, repositoryId: item.repositoryId,
        permissions: { contents: 'write', workflows: 'write' } }) : undefined;
      // Its own token limited to checks:read for the check runs of external apps (GitHub Actions' token cannot read them); an
      // installation without that permission only loses this evidence, the other tokens stay as they are.
      const checksReadApi = item.githubInstallationId ? scopedRuntimeGitHub({ appId: process.env.GITHUB_APP_ID ?? '',
        privateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? '', installationId: item.githubInstallationId, repositoryId: item.repositoryId,
        permissions: { checks: 'read' } }) : undefined;
      const mergeManager = (config: Config, observe?: MergeObserver, intervention?: (i: MergeIntervention) => void) => new MergeManager(
        new GitHubMergePort(item.repository, api, config.factory.scope, config.merge.adoptLabel, fetch, 48 * 3600000, Date.now, config.manager.trustedActors, workflowsApi, config.merge.additionalBaseBranches, checksReadApi),
        config, reviewer(config), `temporal-merge:${item.repositoryId}`, github,
        { ownedOnly: !!item.issueNumbers, ...(defaultConfigPath ? { configPath: defaultConfigPath } : {}), assessor: assessor(config), objection: objectionChecker(config), ...(observe ? { observe } : {}), ...(intervention ? { intervention } : {}), ...(checkRuns ? { checkRuns, approvals } : {}),
          reviewHold: { held: () => providerHolds.reviewHeld(item), exhausted: accounts => providerHolds.reviewExhausted(item, accounts), succeeded: () => providerHolds.reviewSucceeded(item) } });
      const mergePort = (config: Config) => new GitHubMergePort(item.repository, api, config.factory.scope, config.merge.adoptLabel, fetch, 48 * 3600000, Date.now, config.manager.trustedActors, workflowsApi, config.merge.additionalBaseBranches, checksReadApi);
      const merge = new RuntimeMerge(item.repositoryId, (config, snapshot, observe, intervention) => mergeManager(config, observe, intervention).run(snapshot));
      if (checkRuns) merge.checkApproval = (config, click) => mergeManager(config).checkApproval(click);
      // The ops agent reads the repository from the queue view, which exists once the schedule runs: built on demand.
      // The question of an ops run also goes to the attention channel (Slack #factory-todo) where Slack is configured.
      const attention = async (text: string) => {
        const slack = (await repository.config()).notifications.slack, rule = slack.events.attention_required, channel = rule?.channel ?? slack.channel;
        if (holdAlerts && slack.enabled && rule?.enabled && channel) await holdAlerts.post(channel, text);
      };
      const ops = (queue: QueueBoard) => githubOpsRepository({ repositoryId: item.repositoryId, repository: item.repository, api, config: repository.config, queue, merge, store, mergePort, notice: attention, deploys: !!eventBus });
      // Repository names are compared without case: GitHub treats `Owner/Repo` and `owner/repo` as the same repository.
      const docInstallation = (repository: string) => boundItems.docInstallation(item.repository, repository);
      const acceptance = () => githubAcceptancePort({ repositoryId: item.repositoryId, repository: item.repository, api, config: repository.config,
        // The documentation repository of a `docs` asset: the App's token for that repository (another registered repository of the same installation), otherwise this repository's client.
        apiFor: repository => {
          const other = docInstallation(repository);
          return other?.githubInstallationId ? scopedRuntimeGitHub({ appId: z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID), privateKey: z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY),
            installationId: other.githubInstallationId, repositoryId: other.repositoryId }) : api;
        },
        clientKind: repository => boundItems.clientKind(item.repository, repository),
        // The private companion repository: an own token for that repository only (issues: write), its installation found at run time and allow-listed.
        privateApi: slug => companionGitHub({ appId: z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID), privateKey: z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY),
          slug, allowedInstallationIds: process.env.GITHUB_ALLOWED_INSTALLATION_IDS }),
        factoryLogin: async () => (await appCommitIdentity(z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID), z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY), api)).name,
        // The neutral notice of a security finding that could not become an advisory: the channel of the attention_required messages, never with details.
        notice: async text => {
          const slack = (await repository.config()).notifications.slack, rule = slack.events.attention_required, channel = rule?.channel ?? slack.channel;
          if (holdAlerts && slack.enabled && rule?.enabled && channel) await holdAlerts.post(channel, text);
        } });
      return { repository, controller, ops, acceptance, planner: config => config.llm.provider === 'static' ? deterministic : config.llm.provider === 'jev' ? jev : planner, merge,
        outcomes: new GitHubOutcomeReader(api, owner, repo), timeline: new GitHubTimelineReader(api, owner, repo) };
    };
    const bindings: RuntimeBinding[] = [];
    // Repositories the SF Manager registered (Temporal rollout): served with the PINNED worker release, the ready
    // label as grant and independent validation. A registration that cannot be bound is reported, never fatal for
    // the repositories of the static registry.
    const registered = async (registration: Registration) => {
      if (!host) throw new Error('REGISTRATION_REQUIRES_PINNED_RELEASE');
      return bind(registeredItem(registration, host.release, host.retainedReleases));
    };
    const register = async (registration: Registration) => {
      const binding = await registered(registration);
      await store.register(registration);
      return binding;
    };

    const notifications = process.env.SLACK_BOT_TOKEN ? new SlackSink(process.env.SLACK_BOT_TOKEN) : undefined;
    const monitor = new SanityMonitor(store, undefined, process.env.SLACK_BOT_TOKEN ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined);
    // The broker reconciles its repositories itself; 0 leaves it to external callers (the SF Manager) as before.
    // 180 s like the Manager did. A pass over all repositories counts about 280 requests against the App installation's
    // 5000 per hour (2026-11-20, 8 repositories), so a shorter interval runs into the limit. Fast reactions come from
    // webhook nudges instead (software-factory#197); with them the schedule is only a safety net (900 s).
    const interval = z.coerce.number().int().min(0).max(3600).parse(process.env.FACTORY_RECONCILE_INTERVAL_SECONDS ?? '180');
    // The job queue view for software-factory-monitor; FACTORY_MONITOR_TOKEN opens it read-only (unset: manager token only).
    const queue = new QueueBoard(undefined, interval || null);
    queue.providerHolds = repositoryId => providerHolds.view(repositoryId);
    queue.accountLimits = () => providerHolds.limits();
    queue.githubPausedUntil = () => githubPause.until();
    // Cost analytics (GET /v1/analytics, same token as the queue): issue titles and merges from each reconciliation.
    const analytics = new AnalyticsIssueSync(store);
    // Intervention log (software-factory#437): measures how often a person has to step in; GET /v1/incidents and /v1/intervention-rate.
    const incidents = new IncidentLog(store);
    // Runtime events (issue #188): failed validations, refused and resumed starts, failed runs, tasks that need a person.
    const events = new RuntimeEvents(store, undefined, process.env.SLACK_BOT_TOKEN ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined,
      new EventWebhooks(process.env.FACTORY_WEBHOOK_SECRET || undefined));
    // The schedule starts after the servers listen; a nudge that arrives before is refused and the next webhook or pass catches up.
    const scheduled: { current?: ReconcileSchedule } = {};
    const nudge = (repositoryId: number) => scheduled.current?.nudge(repositoryId) ?? false;
    store.onCodexLeaseReleased = () => { for (const id of chatgptWaiting) nudge(id); chatgptWaiting.clear(); };
    // Self-hosted runner fallback (software-factory#110): off unless the deployment turns it on, because the App needs
    // Administration and Variables write for it. Local slots share a volume with the broker; a remote pool claims its
    // configurations over HTTPS with FACTORY_RUNNER_POOL_TOKEN (software-factory#359) and drains the local slots.
    const runnerFallback = process.env.FACTORY_RUNNER_FALLBACK === 'on' ? (() => {
      const channel = process.env.FACTORY_RUNNER_ALERT_CHANNEL, slack = process.env.SLACK_BOT_TOKEN && channel ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined;
      // The pool's log lines also go to a file on a volume: the console log is lost when a deploy replaces the container.
      const logFile = process.env.FACTORY_RUNNER_LOG_FILE, log = logFile ? persistentPoolLog(logFile) : undefined;
      const fallback = new RunnerFallback(runnerPorts, { ...(slack ? { alerts: { post: text => slack.post(channel!, text) } } : {}), ...(log ? { log } : {}) });
      const slots = process.env.FACTORY_RUNNER_SLOTS_DIR, dispenser = slots ? new RunnerDispenser(fallback, slots, log) : null;
      const token = process.env.FACTORY_RUNNER_POOL_TOKEN || undefined;
      // Slot versions, contacts and delivered warnings sit next to the pool log, on the same volume.
      const state = logFile ? { stateFile: join(dirname(logFile), 'runner-pool-state.json') } : {};
      const remote = token ? new RemoteRunnerPool(fallback, dispenser, { ...state, ...(log ? { log } : {}) }) : undefined;
      if (remote) dispenser?.attach(remote);
      return { fallback, dispenser, runnerPool: token && remote ? { token, pool: remote } : undefined };
    })() : undefined;
    // The acceptance run (software-factory#602): needs FACTORY_ACCEPTANCE_AT (HH:MM, Europe/Berlin) and the service's address; without them nothing runs
    // (the list endpoints still serve what the volume holds). Only repositories with an `acceptance` section are touched.
    const acceptanceAt = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().parse(process.env.FACTORY_ACCEPTANCE_AT || undefined);
    const acceptanceService = z.url({ protocol: /^https?$/ }).optional().parse(process.env.FACTORY_ACCEPTANCE_SERVICE_URL || undefined);
    const acceptanceStore = new AcceptanceStore(process.env.FACTORY_ACCEPTANCE_DIR ?? '/data/acceptance');
    const acceptance = new AcceptanceRunner({ store: acceptanceStore, ports: () => bindings.flatMap(b => b.acceptance ? [b.acceptance()] : []),
      ...(process.env.FACTORY_ACCEPTANCE_MONITOR_URL ? { monitorUrl: process.env.FACTORY_ACCEPTANCE_MONITOR_URL } : {}),
      service: async request => {
        const response = await postWhenFree(() => postJson(new URL('/v1/run', acceptanceService).toString(), request, Math.max(acceptanceLimits.runMs, request.timeoutMs) + 60000));
        if (response.status !== 200) throw new Error('ACCEPTANCE_SERVICE_UNAVAILABLE');
        return readServiceResponse(response.json(), request);
      } });
    // The nightly documentation check (software-factory#804): needs FACTORY_DOCS_AT (HH:MM, Europe/Berlin) and the service's address; without them nothing runs.
    const docsAt = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().parse(process.env.FACTORY_DOCS_AT || undefined);
    const serverOptions = { acceptance: { runner: acceptance, store: acceptanceStore, times: { acceptanceAt, docsAt } }, limits: { reactivate: (account: Account, actor: string) => providerHolds.reactivate(account, actor) }, monitor, queue, analytics, events, incidents, nudge, managerToken: process.env.FACTORY_MANAGER_TOKEN ?? '', workerToken: process.env.FACTORY_WORKER_TOKEN ?? '', bindings, store, register,
      monitorToken: process.env.FACTORY_MONITOR_TOKEN ?? '', ...(notifications ? { notifications } : {}), ...(runnerFallback?.runnerPool ? { runnerPool: runnerFallback.runnerPool } : {}),
      ...codexSubscriptionOption(codexLogin, store, () => bindings) };
    let serving: Promise<{ port: number; addresses: string[]; servers: ReturnType<typeof runtimeServer>[] }> | undefined;
    // The HTTP API listens before the first GitHub call that may have to wait for the quota (software-factory#588), else at the latest here.
    const serve = () => serving ??= (async () => {
    const port = z.coerce.number().int().min(1024).max(65535).parse(process.env.FACTORY_RUNTIME_PORT ?? '8095');
    const addresses = await listenAddresses(process.env.FACTORY_RUNTIME_LISTEN_ALIAS);
    // One server per address; they share the options, so a registration through either is served by both.
    const servers = addresses.map(() => runtimeServer(serverOptions));
    await Promise.all(servers.map((server, i) => new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, addresses[i], resolve); })));
    return { port, addresses, servers };
    })();

    // The acceptance repository of the deployment canary (software-factory#27): bound without a ready grant and with the
    // test worker only. Configured through the deployment (FACTORY_CANARY_REPOSITORY), never by editing the host.
    // A canary that cannot be bound is logged and left out: it must never keep the broker from serving the others.
    const canaryItem = await untilQuota('canary', () => boundCanary(), { waiting: async () => { await serve(); } }).catch(error => {
      console.error(JSON.stringify({ event: 'factory-canary', outcome: 'unbound', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
      return null;
    });
    if (canaryItem && host && !registry.repositories.some(r => r.repositoryId === canaryItem.repositoryId)) {
      registry.repositories.push(registrySchema.shape.repositories.element.parse({ ...canaryItem, release: host.release,
        approvalMode: 'manual', requireHumanGate: false, validateCoding: false }));
    }
    if (workerPackage !== undefined) supersedeRelease(registry.repositories, workerPackage, previousPackage);
    for (const item of registry.repositories) bindings.push(await untilQuota(`bind ${item.repository}`, () => bind(item), { waiting: async () => { await serve(); } }));
    // Private repositories the runtime does not serve but whose CI should follow the fallback too (for example the
    // SF Manager itself): "id:owner/name" pairs, reached through the App installation of the bound repositories.
    const runnerInstallation = registry.repositories.find(item => item.githubInstallationId)?.githubInstallationId;
    for (const entry of (process.env.FACTORY_RUNNER_REPOSITORIES ?? '').split(',').map(e => e.trim()).filter(Boolean)) {
      const [, id, repository] = /^([0-9]+):([\w.-]+\/[\w.-]+)$/.exec(entry) ?? [];
      if (!id || !repository || !runnerInstallation) throw new Error(`INVALID_RUNNER_REPOSITORY ${entry}`);
      const item = { repositoryId: Number(id), repository, githubInstallationId: runnerInstallation } as Item;
      addRunnerPort(item, scopedRuntimeGitHub({ appId: z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID),
        privateKey: z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY), installationId: runnerInstallation, repositoryId: item.repositoryId }));
    }
    for (const registration of await store.registrations()) {
      if (bindings.some(b => b.repository.repositoryId === registration.repositoryId)) continue;
      try { bindings.push(await untilQuota(`bind ${registration.repository}`, () => registered(registration), { waiting: async () => { await serve(); } })); }
      catch (error) { console.warn(JSON.stringify({ event: 'factory-registration-unavailable', repositoryId: registration.repositoryId,
        reason: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'BINDING_FAILED' })); }
    }
    const { port, addresses, servers } = await serve();
    const schedule = scheduled.current = startReconcileSchedule(bindings, { store, monitor, queue, analytics, events, incidents, ...(notifications ? { notifications } : {}) }, interval * 1000);
    // The ops agent (software-factory#438): looks for stuck work every 15 minutes; nothing else calls it. FACTORY_OPS_AGENT=off turns it off.
    // Issues for repository-wide stuck items go to the factory repository (FACTORY_OPS_HOME_REPOSITORY).
    const opsAgent = process.env.FACTORY_OPS_AGENT === 'off' ? undefined : new OpsAgent({ store, home: process.env.FACTORY_OPS_HOME_REPOSITORY ?? 'munichdeveloper/software-factory',
      // Stuck tasks and pull requests get an ops run on the coding executor (software-factory#540): no model call of the agent itself.
      repositories: () => bindings.flatMap(b => b.ops ? [b.ops(queue)] : []) });
    opsAgent?.start();
    const deployPoller = eventBus ? new DeployPoller({ settings: eventBus, store,
      rerun: deployRerunner({ port: id => deployPorts.get(id), state: (id, environment) => store.deployState(id, environment) }),
      repositories: async () => new Set([...registry.repositories, ...await store.registrations()].map(r => r.repositoryId)) }) : undefined;
    deployPoller?.start();
    // The weekly review (software-factory#841): Monday 06:00 Europe/Berlin, one `triage` issue per week in the home repository. The model is the merge review's provider chain.
    const reviewHome = process.env.FACTORY_OPS_HOME_REPOSITORY ?? opsReviewHome;
    const opsReview = new OpsReviewService({ store, issues: () => bindings.find(b => b.repository.repository === reviewHome)?.ops?.(queue).issues,
      reviewer: async () => {
        const binding = bindings.find(b => b.repository.repository === reviewHome);
        if (!binding) return undefined;
        const config = await binding.repository.config(), plain = new OpenAIOpsReviewer(process.env.OPENAI_API_KEY ?? '', config, openaiFetch);
        const chain = claude ? new FallbackOpsReviewer(new ClaudeOpsReviewer(guarded(claude, 'anthropic'), models.review, config), plain) : plain;
        return subscription ? new FallbackOpsReviewer(chain, new ClaudeOpsReviewer(guarded(subscription, 'subscription'), models.review, config), 'subscription') : chain;
      } });
    const stopOpsReview = process.env.FACTORY_OPS_REVIEW === 'off' ? () => {} : startOpsReviewSchedule(opsReview);
    const stopAcceptance = acceptanceAt && acceptanceService ? startAcceptanceSchedule(acceptance, acceptanceAt) : () => {};
    const stopDocs = docsAt && acceptanceService ? startAcceptanceSchedule(acceptance, docsAt, () => new Date(), 'docs') : () => {};
    // The event mode `docs.onMerge` (software-factory#806): polled every five minutes; repositories without it cost one configuration read.
    const stopDocsMerge = acceptanceService ? startDocsMergeSchedule(acceptance) : () => {};
    const stopCodexLogin = codexLogin ? startCodexLogin(codexLogin) : () => {};
    const stopSchedule = () => { opsAgent?.stop(); deployPoller?.stop(); stopOpsReview(); stopAcceptance(); stopDocs(); stopDocsMerge(); stopCodexLogin(); return schedule.stop(); };
    // Own interval (software-factory#197): refused jobs must move to the own runner quickly even when the schedule runs every 15 minutes.
    const runnerInterval = z.coerce.number().int().min(60).max(3600).parse(process.env.FACTORY_RUNNER_INTERVAL_SECONDS ?? '180');
    const stopRunners = runnerFallback ? startRunnerFallback(runnerFallback.fallback, runnerFallback.dispenser, runnerInterval * 1000) : () => {};
    const stopPoolWatch = runnerFallback?.runnerPool?.pool.watch.start() ?? (() => {});
    // Crashes of the broker and task queues no worker polls go to Slack (software-factory#194).
    const runtimeChannel = process.env.FACTORY_RUNTIME_ALERT_CHANNEL, runtimeSink = process.env.SLACK_BOT_TOKEN && runtimeChannel ? new SlackSanityAlerts(process.env.SLACK_BOT_TOKEN) : undefined;
    const life = new BrokerLife(store, randomUUID(), runtimeSink, runtimeChannel);
    await life.start();
    const workers = new WorkerWatch(async taskQueue => {
      const { pollers } = await temporal.workflowService.describeTaskQueue({ namespace: registry.namespace, taskQueue: { name: taskQueue }, taskQueueType: 1 });
      return (pollers ?? []).flatMap(p => p.lastAccessTime?.seconds == null ? [] : [new Date(Number(p.lastAccessTime.seconds) * 1000)]);
    }, () => bindings.map(b => b.repository.release.taskQueue), runtimeSink, runtimeChannel);
    const watch = setInterval(() => { void workers.check().catch(() => undefined); }, 60000);
    watch.unref();
    const report = setInterval(() => {
      if (usageSink && usageChannel) void dailyUsageReport(store, usageSink, usageChannel, new Date()).catch(() => undefined);
      if (costEvalSettings(process.env).enabled) void weeklyCostReport(store, subscription, new Date(), resolveModel(process.env.FACTORY_COST_REPORT_MODEL || 'opus'), usageSink, usageChannel).catch(() => undefined);
    }, 600000);
    report.unref();
    // Deactivated API accounts are asked again once an hour and come back by themselves after a top-up (provider-hold.ts).
    const reactivation = setInterval(() => { void providerHolds.probeDeactivated().catch(() => undefined); }, 5 * 60000);
    reactivation.unref();
    void providerHolds.probeDeactivated().catch(() => undefined);
    console.log(JSON.stringify({ service: 'factory-runtime', port, addresses, reconcileIntervalSeconds: interval, repositories: bindings.map(b => b.repository.repositoryId) }));
    await new Promise<void>(resolve => {
      const stop = () => { void life.stopped(); clearInterval(watch); stopRunners(); stopPoolWatch(); clearInterval(report); clearInterval(reactivation); void stopSchedule().finally(() => Promise.all(servers.map(server => new Promise<void>(done => server.close(() => done())))).then(() => resolve())); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
    });
  } finally { await connection.close(); await store.pool.end(); }
}
/** FACTORY_CANARY_REPOSITORY with its App installation, or null when no canary is configured. */
async function boundCanary() {
  const item = canaryRepository(process.env.FACTORY_CANARY_REPOSITORY);
  if (!item) return null;
  return bindCanaryRepository(item, process.env.GITHUB_ALLOWED_INSTALLATION_IDS, (owner, repo) => appInstallationId({
    appId: z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID), privateKey: z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY) }, owner, repo));
}
/**
 * The deployment canary, run inside the broker container after a deployment: one task in the acceptance repository
 * through the whole chain (software-factory#27). Prints one JSON line and returns the exit code: 0 passed or no canary
 * configured, 1 failed (the line names the stage that did not complete).
 */
async function canary(release: string, timeout: string | undefined): Promise<number> {
  if (!canaryRepository(process.env.FACTORY_CANARY_REPOSITORY)) { console.log(JSON.stringify({ event: 'factory-canary', outcome: 'skipped', reason: 'FACTORY_CANARY_REPOSITORY not set' })); return 0; }
  const item = await boundCanary().catch((error: unknown) => {
    console.log(JSON.stringify({ event: 'factory-canary', outcome: 'failed', stage: 'create', detail: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
    return null;
  });
  if (!item) return 1;
  const api = scopedRuntimeGitHub({ appId: z.string().regex(/^[0-9]+$/).parse(process.env.GITHUB_APP_ID),
    privateKey: z.string().min(1).parse(process.env.GITHUB_APP_PRIVATE_KEY), installationId: item.githubInstallationId, repositoryId: item.repositoryId });
  const github = new GitHubClient(item.repository, '', 30000, fetch, api);
  const [owner, repo] = item.repository.split('/') as [string, string];
  const port = z.coerce.number().int().min(1024).max(65535).parse(process.env.FACTORY_RUNTIME_PORT ?? '8095');
  const token = z.string().min(32).parse(process.env.FACTORY_MANAGER_TOKEN);
  const outcome = await runCanary({
    openCanaries: async () => (await api.paginate(api.issues.listForRepo, { owner, repo, labels: canaryLabel, state: 'open', per_page: 100 }))
      .filter(i => !i.pull_request).map(i => i.number),
    createIssue: (title, body, labels) => github.createIssue(title, body, labels),
    getIssue: number => github.getIssue(number),
    comments: number => github.comments(number),
    close: number => github.updateIssue(number, { state: 'closed' }),
    observations: async executionIds => {
      const response = await fetch(`http://127.0.0.1:${port}/v1/repositories/${item.repositoryId}/observations`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ executionIds }) });
      if (!response.ok) throw new Error('CANARY_OBSERVATIONS_UNAVAILABLE');
      return await response.json() as Awaited<ReturnType<RuntimeController['observations']>>;
    },
    config: async () => assertCanaryConfig(loadConfig(await github.readConfig('.github/software-factory.yml'))),
    now: () => new Date(), sleep: ms => new Promise(done => setTimeout(done, ms)),
  }, { release, timeoutMs: z.coerce.number().int().min(60).max(3600).parse(timeout ?? '900') * 1000 });
  console.log(JSON.stringify({ event: 'factory-canary', outcome: outcome.ok ? 'passed' : 'failed', repositoryId: item.repositoryId, ...outcome }));
  return outcome.ok ? 0 : 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => {
  console.error('FACTORY_RUNTIME_FAILED'); process.exitCode = 1;
});
