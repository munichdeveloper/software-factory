import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Manager } from '../manager/index.js';
import type { Planner } from '../llm/provider.js';
import type { Config } from '../config/index.js';
import type { Snapshot } from '../types.js';
import { admissionSchema, executionKey, snapshotSchema } from './contract.js';
import { workerResultSchema } from '../workers/contract.js';
import { RuntimeController, type RuntimeRepository } from './controller.js';
import type { Registration, RuntimeStore, StoredRun } from './store.js';
import type { RuntimeMerge } from './merge.js';
import type { NotificationSink } from '../notifications/slack.js';
import type { SanityMonitor } from './sanity.js';
import type { RuntimeEvents } from './events.js';
import type { QueueBoard } from './queue.js';
import type { OpsRepository } from './ops-agent.js';
import { loadAnalytics, type AnalyticsIssueSync } from './analytics.js';
import type { OutcomeReader } from './outcomes.js';
import type { Timeline, TimelineReader } from './timeline.js';
import { loadMetrics } from './metrics.js';
import type { AcceptancePort, AcceptanceRunner } from './acceptance.js';
import type { AcceptanceStore } from './acceptance-store.js';
import { loadOpsAudit, parseOpsAuditQuery } from './ops-audit.js';
import { loadOpsReview, previousWeek } from './ops-review.js';
import { loadIncidents, loadInterventionRate, type IncidentLog } from './incidents.js';
import { runnerVersionPattern, type RemoteRunnerPool } from './runners.js';
import { rateLimitReset } from './quota.js';
import { CodexLoginError, type CodexLogin } from './codex-login.js';
import { OidcError, type GithubOidcVerifier } from './oidc.js';
import { codingWorkflow } from './coding-executor.js';

export interface RuntimeBinding { repository: RuntimeRepository; controller: RuntimeController;
  /** A planner, or a choice made from the repository configuration that is current at each reconciliation. */
  planner: Planner | ((config: Config) => Planner);
  /** Reviews and merges the Factory's validated pull requests after a reconciliation, where configured. */
  merge?: RuntimeMerge;
  /** Reads the GitHub side of an issue's outcome class and wait phases (cost analytics); absent where nothing is derived. */
  outcomes?: OutcomeReader;
  /** Reads one task's timeline from GitHub for the monitor's Gantt chart (runtime/timeline.ts); absent where not offered. */
  timeline?: TimelineReader;
  /** The ops agent's view of the repository (runtime/ops-agent.ts); only the ops agent reads it. */
  ops?: (queue: QueueBoard) => OpsRepository;
  /** The acceptance run's GitHub access for the repository (runtime/acceptance.ts). */
  acceptance?: () => AcceptancePort }
export interface ServerOptions { managerToken: string; workerToken: string; bindings: RuntimeBinding[]; store: RuntimeStore;
  /** Binds and persists a repository the SF Manager rolls out to Temporal; absent where the runtime takes no registrations. */
  register?: (registration: Registration) => Promise<RuntimeBinding>;
  /** Slack delivery for repositories whose configuration enables notifications (the broker's own bot token). */
  notifications?: NotificationSink;
  /** The broker's sanity check, told about every completed reconciliation. */
  monitor?: SanityMonitor;
  /**
   * Reactivates a deactivated API account (SF #590), POST /v1/limits/reactivate {"account"}: open to the manager and the monitor token,
   * since it only lets the Factory use an account again after a person topped it up.
   */
  limits?: { reactivate(account: 'anthropic' | 'openai' | 'subscription' | 'chatgpt', actor: string): boolean };
  /** The job queue view, told about every reconciliation; served at GET /v1/queue. */
  queue?: QueueBoard;
  /** Read-only credential for GET /v1/queue and GET /v1/analytics (software-factory-monitor); it grants nothing else. */
  monitorToken?: string;
  /** The acceptance run's list and evidence files (software-factory#602): GET /v1/acceptance and GET /v1/acceptance/{id}/files/{name}. */
  acceptance?: { runner: AcceptanceRunner; store: AcceptanceStore; /** The times (HH:MM, Berlin) of the broker's timers (FACTORY_ACCEPTANCE_AT, FACTORY_DOCS_AT), for GET /v1/acceptance/schedule. */ times?: { acceptanceAt?: string | undefined; docsAt?: string | undefined } };
  /** Keeps issue titles and merges for the cost analytics, told about every reconciliation. */
  analytics?: AnalyticsIssueSync;
  /** Runtime events (validation_failed, start_refused …), derived from every reconciliation; served at GET …/events. */
  events?: RuntimeEvents;
  /** The intervention log (software-factory#437), told about every reconciliation; served at GET /v1/incidents and /v1/intervention-rate. */
  incidents?: IncidentLog;
  /** Asks the schedule for a reconciliation soon (POST …/nudge, GitHub webhooks through the SF Manager); see ReconcileSchedule. */
  nudge?: (repositoryId: number) => boolean;
  /** Remote runner pool (POST /v1/runner-pool/claim|release, software-factory#359): its own token opens these routes and nothing else. */
  runnerPool?: { token: string; pool: RemoteRunnerPool };
  /**
   * POST /v1/codex-subscription/token: a coding job fetches the ChatGPT login's access token with its GitHub OIDC token
   * (no shared secret). `assigned` tells whether the broker commissioned the execution with a Codex subscription entry;
   * `executorRun` gives the GitHub Actions run id of the execution's running executor run (null: none), which the job's
   * `run_id` claim must name (see ActionsCodingExecutor.executorRunId).
   */
  codexSubscription?: { verifier: GithubOidcVerifier; login: CodexLogin; assigned: (run: StoredRun) => boolean | Promise<boolean>;
    executorRun: (run: StoredRun) => Promise<number | null>;
    /** Stores that the execution was answered busy, so its probe report marks no account as used up. */
    busy?: (run: StoredRun) => Promise<void> } }
/** `since` of an events request: an ISO time, default the last 24 hours, never more than 30 days back. */
function eventsSince(url: string | undefined): Date {
  const value = new URL(url ?? '/', 'http://localhost').searchParams.get('since');
  const floor = Date.now() - 30 * 86400000;
  const since = value === null ? Date.now() - 86400000 : Date.parse(z.iso.datetime({ offset: true }).parse(value));
  return new Date(Math.max(since, floor));
}
const registrationSchema = z.strictObject({ repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/), githubInstallationId: z.number().int().positive().safe() });
/** Failed pool authentications per minute before the pool routes answer 429 for the rest of that minute. */
const runnerPoolAuthLimit = 10;
const secureEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const actorSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}(?:\[bot\])?$/);
async function read(request: IncomingMessage): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of request) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 300000) throw new Error('BODY_LIMIT'); chunks.push(bytes); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
/**
 * The fixed code that names why an operation was blocked: an error code of our own, the HTTP status of a GitHub call
 * that failed (for example 403 when the App installation's rate limit is used up), or OPERATION_FAILED.
 */
export function blockedReason(error: unknown): string {
  if (rateLimitReset(error) !== null) return 'GITHUB_RATE_LIMITED';
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.message)) return error.message;
  const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  return status && Number.isInteger(status) && status >= 100 && status < 600 ? `GITHUB_HTTP_${status}` : 'OPERATION_FAILED';
}
const send = (response: ServerResponse, code: number, body: unknown) => { response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(body)); };
/**
 * One reconciliation of a repository: picks up ready tasks, starts and advances runs, then the merge pass. Callers are the
 * broker's own schedule and, while it still sends them, the SF Manager. The actor of a Manager call never grants execution.
 */
/** Observations as the HTTP API answers them: without the broker-internal routing decision (see observationSchema). */
const wire = <T extends { route?: unknown; usage?: unknown; billing?: unknown; dispatchRefused?: unknown; validated?: unknown }>(observation: T): Omit<T, 'route' | 'usage' | 'billing' | 'dispatchRefused' | 'validated'> => {
  const { route: _route, usage: _usage, billing: _billing, dispatchRefused: _refused, validated: _validated, ...rest } = observation; void _route; void _usage; void _billing; void _refused; void _validated; return rest;
};
export async function reconcileBinding(binding: RuntimeBinding, options: Pick<ServerOptions, 'store' | 'notifications' | 'monitor' | 'queue' | 'analytics' | 'events' | 'incidents'>) {
  const config = await binding.repository.config();
  if (config.execution.engine !== 'temporal') throw new Error('TEMPORAL_NOT_ENABLED');
  // Runs the previous release still serves end after their retention, so the planner can retry them on this release.
  const expired = await binding.controller.expireRetained?.() ?? [];
  if (expired.length) console.log(JSON.stringify({ event: 'factory-retained-release-expired', repositoryId: binding.repository.repositoryId, executions: expired }));
  const planner = typeof binding.planner === 'function' ? binding.planner(config) : binding.planner;
  const manager = new Manager(binding.repository.github, config, planner, { correlationId: `temporal:${binding.repository.repositoryId}`, workerRuntime: binding.controller,
    ...(options.notifications ? { notifications: options.notifications } : {}),
    ...(options.queue ? { planned: (snapshot: Snapshot, starts: number[]) => options.queue!.planned(binding.repository, config, snapshot, starts, binding.merge?.progress()) } : {}) });
  // A reconciliation still running answers the next request with BUSY instead of queueing it: callers retry on a
  // schedule and give up after their own timeout, so waiting requests would pile up and exhaust the database pool.
  const report = await options.store.tryLocked(binding.repository.repositoryId, 'manager', async () => {
    options.queue?.reconciling(binding.repository);
    try { return await manager.run(); } catch (error) { options.queue?.reconcileEnded(binding.repository); throw error; }
  });
  if (manager.lastSnapshot) void binding.merge?.start(config, manager.lastSnapshot);
  // The merge pass runs after the response; what its last pass could not do is reported here.
  if (config.merge.enabled && binding.merge?.errors.length) report.errors.push(...binding.merge.errors);
  // One line per reconciliation that did or could not do something. Blockers and errors carry only
  // issue numbers and fixed codes, never repository content or external error text.
  const executed = report.decisions.filter(d => d.executed).map(d => `${d.action.kind}#${d.action.issueNumber}${d.action.status ? `:${d.action.status}` : ''}`);
  if (executed.length || report.errors.length || report.blockers.length) console.log(JSON.stringify({ event: 'factory-reconcile',
    repositoryId: binding.repository.repositoryId, outcome: report.outcome, executed, errors: report.errors, blockers: report.blockers }));
  await options.monitor?.observed(binding.repository, config, manager.lastSnapshot, report);
  await options.events?.observed(binding.repository, config, manager.lastSnapshot, manager.lastPreflightRefusals, manager.lastHolds, manager.lastWaits);
  options.queue?.observed(binding.repository, config, manager.settledSnapshot, report, manager.lastRejections, binding.merge?.progress(), manager.lastHolds);
  await options.analytics?.observed(binding.repository.repository, manager.settledSnapshot, binding.merge?.progress(), binding.outcomes);
  await options.incidents?.observed(binding.repository.repository, config, manager.settledSnapshot, binding.merge);
  return report;
}

/** The overall time limit of a run, as the worker computes it (the validation adds its own budget). */
const runLimitMs = (run: StoredRun) => (run.snapshot.admission.input.limits.timeoutMinutes + (run.snapshot.validationPlan ? 40 : 0)) * 60000;
async function codexToken(request: IncomingMessage, response: ServerResponse, bearer: string,
  codex: NonNullable<ServerOptions['codexSubscription']>, options: Pick<ServerOptions, 'bindings' | 'store'>) {
  let repository = '-', executionId = '-';
  const done = (status: number, outcome: string, body: unknown) => {
    console.log(JSON.stringify({ event: 'factory-codex-subscription-token', repository, executionId, outcome }));
    send(response, status, body);
  };
  let claims;
  try { claims = await codex.verifier.verify(bearer); } catch (error) {
    if (error instanceof OidcError && error.code === 'OIDC_UNAVAILABLE') { done(503, 'oidc-unavailable', { code: 'OIDC_UNAVAILABLE' }); return; }
    done(401, 'unauthorized', { code: 'UNAUTHORIZED' }); return;
  }
  repository = claims.repository;
  const input = z.strictObject({ executionId: executionKey }).safeParse(await read(request));
  if (!input.success) { done(400, 'invalid-request', { code: 'INVALID_REQUEST' }); return; }
  executionId = input.data.executionId;
  const binding = options.bindings.find(b => b.repository.repository.toLowerCase() === claims.repository.toLowerCase());
  if (!binding) { done(403, 'repository-not-registered', { code: 'REPOSITORY_NOT_REGISTERED' }); return; }
  if (claims.repositoryVisibility !== 'private') { done(403, 'repository-not-private', { code: 'REPOSITORY_NOT_PRIVATE' }); return; }
  const run = await options.store.get(binding.repository.repositoryId, executionId);
  if (!run) { done(403, 'execution-unknown', { code: 'EXECUTION_NOT_FOUND' }); return; }
  if (run.terminal || run.cancelled) { await codex.login.release(executionId).catch(() => {}); done(403, 'execution-ended', { code: 'EXECUTION_NOT_RUNNING' }); return; }
  if (!await codex.assigned(run)) { done(403, 'not-assigned', { code: 'CODEX_SUBSCRIPTION_NOT_ASSIGNED' }); return; }
  // Bound to the execution's own executor run: the registered wrapper on its executor ref, in the run the broker dispatched.
  // Any other workflow or run of the repository (a pull_request run on the Factory branch, too) is refused.
  const workflowRef = `${binding.repository.repository}/.github/workflows/${run.snapshot.executorWorkflow ?? codingWorkflow}@refs/heads/sf-temporal-executor/${executionId}`;
  if (claims.workflowRef.toLowerCase() !== workflowRef.toLowerCase()) { done(403, 'run-mismatch', { code: 'EXECUTION_RUN_MISMATCH' }); return; }
  let executorRun: number | null;
  try { executorRun = await codex.executorRun(run); } catch { done(503, 'executor-run-unavailable', { code: 'CODEX_SUBSCRIPTION_UNAVAILABLE' }); return; }
  if (executorRun === null || String(executorRun) !== claims.runId) { done(403, 'run-mismatch', { code: 'EXECUTION_RUN_MISMATCH' }); return; }
  try {
    const grant = await codex.login.grant(executionId, runLimitMs(run));
    done(200, 'granted', { accessToken: grant.accessToken, accountId: grant.accountId, expiresAt: grant.expiresAt });
  } catch (error) {
    const code = error instanceof CodexLoginError ? error.code : 'OPERATION_FAILED';
    if (code === 'CODEX_LEASE_BUSY') {
      // The probe reads every 409 as exhausted: the broker remembers that this one only meant busy.
      await codex.busy?.(run).catch(() => console.warn(JSON.stringify({ event: 'factory-codex-subscription-token', repository, executionId, outcome: 'busy-not-recorded' })));
      done(409, 'busy', { code: 'CODEX_SUBSCRIPTION_BUSY' }); return;
    }
    if (code === 'CODEX_EXHAUSTED' || code === 'CODEX_USAGE_LIMIT') {
      const exhaustion = await codex.login.exhaustion().catch(() => null);
      done(429, 'exhausted', { code: 'CODEX_SUBSCRIPTION_EXHAUSTED', ...(exhaustion?.resetAt ? { resetAt: exhaustion.resetAt } : {}) }); return;
    }
    // 409, not 503: released versions of the probe treat 409 as not usable; the real reason stays in the log line.
    done(409, `unavailable:${code}`, { code: 'CODEX_SUBSCRIPTION_UNAVAILABLE' });
  }
}

const timelineCacheMs = 120000;
export function runtimeServer(options: ServerOptions) {
  if (options.managerToken.length < 32 || options.workerToken.length < 32 || secureEqual(options.managerToken, options.workerToken)) throw new Error('SEPARATE_RUNTIME_TOKENS_REQUIRED');
  if (new Set(options.bindings.map(b => b.repository.repositoryId)).size !== options.bindings.length) throw new Error('DUPLICATE_REPOSITORY_BINDING');
  const monitorToken = options.monitorToken || undefined;
  if (monitorToken && (monitorToken.length < 32 || secureEqual(monitorToken, options.managerToken) || secureEqual(monitorToken, options.workerToken))) throw new Error('SEPARATE_RUNTIME_TOKENS_REQUIRED');
  const poolToken = options.runnerPool?.token;
  if (poolToken !== undefined && (poolToken.length < 32 || [options.managerToken, options.workerToken, monitorToken ?? ''].some(t => secureEqual(poolToken, t)))) throw new Error('SEPARATE_RUNTIME_TOKENS_REQUIRED');
  const poolFailures = { minute: 0, count: 0 };
  const timelines = new Map<string, { at: number; value: Timeline }>();
  return createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname, token = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (path === '/health' && request.method === 'GET') { send(response, 200, { service: 'factory-runtime', alive: true }); return; }
      if (path === '/v1/queue') {
        // Read-only: the monitor token opens this view and nothing else; the manager token opens it as well.
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        if (!options.queue) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        send(response, 200, options.queue.view(options.bindings.map(b => b.repository))); return;
      }
      if (path === '/v1/limits/reactivate') {
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'POST') throw new Error('METHOD');
        if (!options.limits) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        const input = z.strictObject({ account: z.enum(['anthropic', 'openai', 'subscription', 'chatgpt']) }).safeParse(await read(request));
        if (!input.success) { send(response, 400, { code: 'INVALID_REQUEST' }); return; }
        const actor = monitorToken && secureEqual(token, monitorToken) ? 'monitor' : 'manager';
        send(response, 200, { account: input.data.account, reactivated: options.limits.reactivate(input.data.account, actor) }); return;
      }
      if (path === '/v1/events') {
        // Read-only, like the queue: the runtime events of all repositories since a point in time (monitor, subscribers).
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        send(response, 200, { events: await options.store.events(null, eventsSince(request.url)) }); return;
      }
      if (path === '/v1/analytics') {
        // Read-only, like the queue: cost per issue, step and model (software-factory-monitor's analytics page).
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
        if (query.get('repository') && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(query.get('repository')!)) { send(response, 400, { code: 'INVALID_REPOSITORY' }); return; }
        send(response, 200, await loadAnalytics(options.store, query)); return;
      }
      if (path === '/v1/acceptance' || path.startsWith('/v1/acceptance/')) {
        // Read-only, monitor or manager token: the list of acceptance runs and their evidence files.
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        if (!options.acceptance) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        if (path === '/v1/acceptance') {
          const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
          if (query.get('repository') && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(query.get('repository')!)) { send(response, 400, { code: 'INVALID_REPOSITORY' }); return; }
          const days = Number(query.get('days') ?? '30');
          if (!Number.isInteger(days) || days < 1 || days > 365) { send(response, 400, { code: 'INVALID_DAYS' }); return; }
          send(response, 200, { runs: await options.acceptance.runner.list(days, query.get('repository') ?? undefined) }); return;
        }
        if (path === '/v1/acceptance/schedule') { send(response, 200, await options.acceptance.runner.schedule(options.acceptance.times ?? {})); return; }
        const match = /^\/v1\/acceptance\/([a-z0-9-]{8,80})\/files\/([^/]{1,300})$/.exec(path);
        let name = '';
        try { name = match ? decodeURIComponent(match[2]!) : ''; } catch { name = ''; }
        const file = match && name ? await options.acceptance.store.file(match[1]!, name) : null;
        if (!file) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        const type = /\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.webm$/i.test(name) ? 'video/webm' : /\.zip$/i.test(name) ? 'application/zip' : 'application/octet-stream';
        response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment' });
        options.acceptance.store.stream(file).on('error', () => response.destroy()).pipe(response); return;
      }
      if (path === '/v1/metrics') {
        // Read-only, like the analytics: lead time from intake to merge and flow metrics (software-factory-monitor's metrics page).
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
        if (query.get('repository') && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(query.get('repository')!)) { send(response, 400, { code: 'INVALID_REPOSITORY' }); return; }
        send(response, 200, await loadMetrics(options.store, query)); return;
      }
      if (path === '/v1/timeline') {
        // Read-only, like the metrics: one task's steps and the time between them (software-factory#744, monitor Gantt chart).
        // Read from GitHub on demand and cached for two minutes per task, so an open page does not drain the installation's quota.
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
        const repository = query.get('repository') ?? '', issue = Number(query.get('issue'));
        if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)) { send(response, 400, { code: 'INVALID_REPOSITORY' }); return; }
        if (!Number.isInteger(issue) || issue < 1 || issue > 10_000_000) { send(response, 400, { code: 'INVALID_ISSUE' }); return; }
        const binding = options.bindings.find(b => b.repository.repository.toLowerCase() === repository.toLowerCase());
        if (!binding?.timeline) { send(response, 404, { code: 'UNKNOWN_REPOSITORY' }); return; }
        const key = `${binding.repository.repositoryId}#${issue}`, cached = timelines.get(key);
        if (cached && Date.now() - cached.at < timelineCacheMs) { send(response, 200, cached.value); return; }
        let value: Timeline;
        try { value = await binding.timeline.read(issue, (await binding.repository.config()).manager.trustedActors); }
        catch (error) {
          if (error instanceof Error && error.message === 'NOT_AN_ISSUE' || blockedReason(error) === 'GITHUB_HTTP_404') { send(response, 404, { code: 'ISSUE_NOT_FOUND' }); return; }
          throw error;
        }
        timelines.delete(key); timelines.set(key, { at: Date.now(), value });
        while (timelines.size > 100) timelines.delete(timelines.keys().next().value!);
        send(response, 200, value); return;
      }
      if (path === '/v1/incidents' || path === '/v1/intervention-rate') {
        // Read-only, like the metrics: the intervention log and the intervention rate computed from it.
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
        if (query.get('repository') && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(query.get('repository')!)) { send(response, 400, { code: 'INVALID_REPOSITORY' }); return; }
        if (query.get('bucket') && !['day', 'week'].includes(query.get('bucket')!)) { send(response, 400, { code: 'INVALID_BUCKET' }); return; }
        send(response, 200, path === '/v1/incidents' ? await loadIncidents(options.store, query) : await loadInterventionRate(options.store, query)); return;
      }
      if (path === '/v1/ops-audit') {
        // Read-only, like the incidents: what the ops agent did, one entry per action and per result of a run it ordered.
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        const parsed = parseOpsAuditQuery(new URL(request.url ?? '/', 'http://localhost').searchParams);
        if (!parsed.ok) { send(response, 400, { code: parsed.code }); return; }
        send(response, 200, await loadOpsAudit(options.store, parsed.query)); return;
      }
      if (path === '/v1/ops-review') {
        // The weekly review's numbers (ops-review.ts), computed on demand; rights as for the ops audit.
        if (!(monitorToken && secureEqual(token, monitorToken)) && !secureEqual(token, options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
        if (request.method !== 'GET') throw new Error('METHOD');
        const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
        const week = query.has('week') ? query.get('week')! : previousWeek(new Date());
        const review = await loadOpsReview(options.store, week);
        if (!review) { send(response, 400, { code: 'INVALID_WEEK' }); return; }
        send(response, 200, { generatedAt: new Date().toISOString(), ...review }); return;
      }
      if (path.startsWith('/v1/runner-pool/')) {
        // The remote runner pool: its token claims one-job runner configurations and nothing else.
        if (!options.runnerPool) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        const minute = Math.floor(Date.now() / 60000);
        if (poolFailures.minute !== minute) { poolFailures.minute = minute; poolFailures.count = 0; }
        if (poolFailures.count >= runnerPoolAuthLimit) { send(response, 429, { code: 'RATE_LIMITED' }); return; }
        if (!secureEqual(token, options.runnerPool.token)) {
          poolFailures.count++;
          console.warn(JSON.stringify({ event: 'runner-pool-auth-failed', failuresThisMinute: poolFailures.count }));
          send(response, 401, { code: 'UNAUTHORIZED' }); return;
        }
        if (request.method !== 'POST') throw new Error('METHOD');
        const { slot, runnerVersion } = z.strictObject({ slot: z.string().regex(/^[a-z0-9-]{1,40}$/), runnerVersion: z.string().regex(runnerVersionPattern).optional() }).parse(await read(request));
        if (path === '/v1/runner-pool/claim') {
          const jitconfig = await options.runnerPool.pool.claim(slot, runnerVersion);
          if (jitconfig === null) { response.writeHead(204, { 'Cache-Control': 'no-store' }); response.end(); return; }
          send(response, 200, { jitconfig }); return;
        }
        if (path === '/v1/runner-pool/release') { options.runnerPool.pool.release(slot); send(response, 200, { ok: true }); return; }
        throw new Error('NOT_FOUND');
      }
      if (path === '/v1/codex-subscription/token') {
        // Authenticated by the job's GitHub OIDC token alone; the token never appears in a log, an event or an error.
        if (!options.codexSubscription) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        if (request.method !== 'POST') throw new Error('METHOD');
        await codexToken(request, response, token, options.codexSubscription, options);
        return;
      }
      const worker = path.startsWith('/v1/worker/');
      if (!secureEqual(token, worker ? options.workerToken : options.managerToken)) { send(response, 401, { code: 'UNAUTHORIZED' }); return; }
      if (worker) {
        if (request.method !== 'POST') throw new Error('METHOD');
        const body = z.strictObject({ snapshot: snapshotSchema, binding: z.string().regex(/^[a-f0-9]{64}$/), result: workerResultSchema.optional() }).parse(await read(request));
        const binding = options.bindings.find(b => b.repository.repositoryId === body.snapshot.repositoryId);
        if (!binding) throw new Error('UNKNOWN_REPOSITORY');
        if (path === '/v1/worker/gate') send(response, 200, await binding.controller.gateApproved(body.snapshot, body.binding));
        else if (path === '/v1/worker/authorize') { await binding.controller.authorize(body.snapshot, body.binding); send(response, 200, { ok: true }); }
        else if (path === '/v1/worker/coding-execution') {
          // The worker aborts after its timeout and retries; work for the abandoned request must not dispatch a run nobody awaits.
          const gone = new AbortController();
          response.on('close', () => { if (!response.writableFinished) gone.abort(); });
          send(response, 200, await binding.controller.executeCoding(body.snapshot, body.binding, gone.signal));
        }
        else if (path === '/v1/worker/publish' && body.result) {
          const published = await binding.controller.publish(body.snapshot, body.binding, body.result);
          // A booked result with a pull request: reconcile now (like a webhook) instead of waiting for the next pass (#919).
          if (published.artifacts.some(a => /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/.test(a))) {
            const nudged = options.nudge?.(binding.repository.repositoryId) ?? false;
            console.log(JSON.stringify({ event: 'factory-nudge', repositoryId: binding.repository.repositoryId, trigger: 'result.published', accepted: nudged }));
          }
          send(response, 200, published);
        }
        else throw new Error('UNKNOWN_OPERATION');
        return;
      }
      const registration = path.match(/^\/v1\/repositories\/([1-9][0-9]{0,15})\/registration$/);
      if (registration && request.method === 'PUT') {
        const input = registrationSchema.parse(await read(request)), repositoryId = Number(registration[1]);
        const existing = options.bindings.find(b => b.repository.repositoryId === repositoryId);
        if (existing) {
          if (existing.repository.repository.toLowerCase() !== input.repository.toLowerCase()) throw new Error('REGISTRATION_CONFLICT');
          send(response, 200, { repositoryId, registered: true }); return;
        }
        if (!options.register) throw new Error('REGISTRATION_UNSUPPORTED');
        // One registration at a time: a concurrent request for the same repository must not bind it twice.
        const binding = await options.store.locked(repositoryId, 'registration', async () =>
          options.bindings.find(b => b.repository.repositoryId === repositoryId) ?? await options.register!({ repositoryId, ...input }));
        if (!options.bindings.includes(binding)) options.bindings.push(binding);
        console.log(JSON.stringify({ event: 'factory-repository-registered', repositoryId }));
        send(response, 200, { repositoryId, registered: true }); return;
      }
      // A webhook nudge (software-factory#197): answered at once, the reconciliation runs in the background. It needs no
      // actor and no GitHub request, because it decides nothing: the reconciliation reads the state from GitHub itself.
      const nudge = path.match(/^\/v1\/repositories\/([1-9][0-9]{0,15})\/nudge$/);
      if (nudge) {
        if (request.method !== 'POST') throw new Error('METHOD');
        const input = z.strictObject({ event: z.string().regex(/^[a-z_]{1,40}(?:\.[a-z_]{1,40})?$/).optional() }).parse(await read(request));
        const repositoryId = Number(nudge[1]);
        if (!options.nudge) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        if (!options.nudge(repositoryId)) throw new Error('UNKNOWN_REPOSITORY');
        console.log(JSON.stringify({ event: 'factory-nudge', repositoryId, ...(input.event ? { trigger: input.event } : {}) }));
        send(response, 202, { repositoryId, accepted: true }); return;
      }
      // The button "Freigeben" of the GitHub check (software-factory#246): the SF Manager forwards the click it received as a
      // webhook, authenticated like every Manager call. `login` is the sender of the click; it must pass canApprove like the
      // author of a `/harness approve` comment, and the identifier must match the approval the button was shown for.
      const checkApproval = path.match(/^\/v1\/repositories\/([1-9][0-9]{0,15})\/check-approval$/);
      if (checkApproval) {
        if (request.method !== 'POST') throw new Error('METHOD');
        const input = z.strictObject({ repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/), pullRequest: z.number().int().positive().safe(), head: z.string().length(40),
          identifier: z.string().min(1).max(20), login: actorSchema, deliveryId: z.string().regex(/^[\w:.-]{1,100}$/) }).parse(await read(request));
        const binding = options.bindings.find(b => b.repository.repositoryId === Number(checkApproval[1]));
        if (!binding) throw new Error('UNKNOWN_REPOSITORY');
        if (binding.repository.repository.toLowerCase() !== input.repository.toLowerCase()) throw new Error('REPOSITORY_MISMATCH');
        if (!binding.merge?.checkApproval) { send(response, 404, { code: 'NOT_FOUND' }); return; }
        const { repository: _repository, ...click } = input; void _repository;
        const result = await binding.merge.checkApproval(await binding.repository.config(), click);
        console.log(JSON.stringify({ event: 'factory-check-approval', repositoryId: binding.repository.repositoryId, pullRequest: click.pullRequest, approver: click.login, deliveryId: click.deliveryId, applied: result.applied }));
        if (result.applied) options.nudge?.(binding.repository.repositoryId);
        send(response, 200, { ok: true, ...result }); return;
      }
      const match = path.match(/^\/v1\/repositories\/([1-9][0-9]*)\/(runs|observations|reconcile|deployment|findings|events)(?:\/([a-f0-9]{32})(?:\/(approve|revoke|cancel))?)?$/);
      if (!match) { send(response, 404, { code: 'NOT_FOUND' }); return; }
      const binding = options.bindings.find(b => b.repository.repositoryId === Number(match[1]));
      if (!binding) throw new Error('UNKNOWN_REPOSITORY');
      const [, , resource, id, action] = match;
      if (request.method === 'GET' && resource === 'deployment' && !id) {
        send(response, 200, await binding.controller.deployment()); return;
      }
      if (request.method === 'GET' && resource === 'events' && !id) {
        send(response, 200, { events: await options.store.events(binding.repository.repositoryId, eventsSince(request.url)) }); return;
      }
      if (request.method === 'GET' && resource === 'findings' && !id) {
        send(response, 200, { findings: await options.store.findings(binding.repository.repositoryId) }); return;
      }
      if (request.method === 'GET' && resource === 'runs' && !id) {
        const rows = await options.store.list(binding.repository.repositoryId);
        send(response, 200, (await binding.controller.observations(rows.map(r => r.snapshot.admission.input.executionId))).map(wire)); return;
      }
      if (request.method !== 'POST') throw new Error('METHOD');
      const body = await read(request);
      if (resource === 'observations' && !id) {
        const input = z.strictObject({ executionIds: executionKey.array().max(1000) }).parse(body);
        send(response, 200, (await binding.controller.observations(input.executionIds)).map(wire)); return;
      }
      if (resource === 'runs' && !id) { send(response, 200, wire(await binding.controller.start(admissionSchema.parse(body)))); return; }
      if (resource === 'reconcile' && !id) {
        const input = z.strictObject({ actor: actorSchema }).parse(body);
        if (!await binding.repository.github.canApprove(input.actor)) throw new Error('ACTOR_NOT_AUTHORIZED');
        send(response, 200, await reconcileBinding(binding, options)); return;
      }
      if (resource === 'runs' && id && action === 'cancel') {
        // Machine callers are authorized by the scoped admission identity; UI additionally checks its actor.
        const input = z.strictObject({ actor: actorSchema.optional() }).parse(body);
        if (input.actor && !await binding.repository.github.canApprove(input.actor)) throw new Error('ACTOR_NOT_AUTHORIZED');
        await binding.controller.cancel(id); send(response, 200, { ok: true }); return;
      }
      if (resource === 'runs' && id && (action === 'approve' || action === 'revoke')) {
        const input = z.strictObject({ actor: actorSchema, binding: z.string().regex(/^[a-f0-9]{64}$/) }).parse(body);
        await binding.controller.gate(id, input.binding, input.actor, action === 'approve'); send(response, 200, { ok: true }); return;
      }
      throw new Error('NOT_FOUND');
    } catch (error) {
      const reason = blockedReason(error);
      console.warn(JSON.stringify({ event: 'factory-runtime-blocked', reason,
        // Only the error's class (e.g. ZodError, DataCloneError, TypeError), never its message: an untyped failure stays traceable.
        ...(reason === 'OPERATION_FAILED' && error instanceof Error ? { errorType: error.name.slice(0, 64) } : {}),
        httpStatus: error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : undefined }));
      // Never serialize external API/PG errors, request bodies or connection strings.
      const code = error instanceof z.ZodError || error instanceof SyntaxError ? 'INVALID_REQUEST' : 'RUNTIME_OPERATION_BLOCKED';
      // The worker carries the fixed reason code into its Temporal failure, so a failed run can say why it failed
      // (software-factory#93). Only the code leaves the broker, never the error text.
      const worker = (request.url ?? '').startsWith('/v1/worker/');
      const resetAt = rateLimitReset(error);
      send(response, code === 'INVALID_REQUEST' ? 400 : 409, { code, ...(worker ? { reason, ...(resetAt !== null ? { resetAt } : {}) } : {}) });
    }
  });
}
