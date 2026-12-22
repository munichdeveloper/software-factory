import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { NativeConnection, Worker } from '@temporalio/worker';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { releaseSchema, snapshotSchema, type RunSnapshot } from './contract.js';
import type { RuntimeActivities } from './workflow.js';
import { HarnessProcessClient } from '../workers/harness-client.js';
import { workerResultSchema, type WorkerResult } from '../workers/contract.js';
import { hash } from '../state/identity.js';
import { runtimeJson, runtimeUrl } from './transport.js';

export interface WorkerPackage { release: ReturnType<typeof releaseSchema.parse>; bundlePath: string; harnessEntrypoint: string; harnessEntrypointHash: string }
export function createActivities(pack: WorkerPackage, broker: (operation: string, snapshot: RunSnapshot, binding: string, result?: WorkerResult) => Promise<unknown>): RuntimeActivities {
  const validate = (value: RunSnapshot) => {
    const snapshot = snapshotSchema.parse(value);
    if (hash(snapshot.release) !== hash(pack.release)) throw new Error('WORKER_RELEASE_MISMATCH');
    return snapshot;
  };
  return {
    async authorize(value, binding) { await broker('authorize', validate(value), binding); },
    async gateApproved(value, binding) { return (await broker('gate', validate(value), binding)) === true; },
    async execute(value, binding) {
      const snapshot = validate(value);
      const deadline = Date.now() + (snapshot.admission.input.limits.timeoutMinutes + (snapshot.validationPlan ? 40 : 0)) * 60000;
      // Nothing ran yet: a rate-limited check waits for the reset (heartbeating) instead of failing the run (software-factory#530),
      // and so does a check that found no broker (software-factory#1007).
      const authorization = brokerWaits(deadline, () => Context.current().heartbeat());
      await authorization(() => broker('authorize', snapshot, binding));
      if (snapshot.admission.input.worker === 'codex') {
        const context = Context.current(), heartbeat = setInterval(() => context.heartbeat(), 10000);
        // A finished run must not be lost to an exhausted GitHub rate limit (software-factory#530) or a broker restart
        // (software-factory#1007): wait, heartbeating, within the deadline, and poll again.
        const poll = brokerWaits(deadline, () => context.heartbeat());
        try { while (Date.now() < deadline) {
          context.heartbeat();
          const result = await poll(() => broker('coding-execution', snapshot, binding));
          if (result !== null) return workerResultSchema.parse(result);
          // A validated run takes ten minutes or more; every poll costs GitHub requests from the installation's budget.
          await new Promise(resolve => setTimeout(resolve, snapshot.validationPlan ? 30000 : 4000));
        } } finally { clearInterval(heartbeat); }
        throw new Error('CODING_EXECUTOR_DEADLINE');
      }
      const context = Context.current(), heartbeat = setInterval(() => context.heartbeat(), 10000);
      try { context.heartbeat(); return await new HarnessProcessClient(pack.harnessEntrypoint).execute(snapshot.admission.input); }
      finally { clearInterval(heartbeat); }
    },
    async publish(value, binding, result) { return workerResultSchema.parse(await broker('publish', validate(value), binding, result)); },
  };
}
const rateLimited = (error: unknown): error is ApplicationFailure => error instanceof ApplicationFailure && error.type === rateLimitedType;
/** How long an unreachable broker is waited for, and the longest pause between two tries (software-factory#1007). */
const brokerOutageMs = 600000, brokerMaxDelayMs = 15000;
/**
 * Runs broker calls of one activity, waiting out an exhausted GitHub rate limit and an unreachable broker (at most ten
 * minutes per outage), heartbeating and never past `deadline`. Every other failure is thrown as it is.
 */
function brokerWaits(deadline: number, heartbeat: () => void) {
  return async <T>(call: () => Promise<T>): Promise<T> => {
    let outageSince: number | undefined, delay = 1000;
    for (;;) {
      try { return await call(); }
      catch (error) {
        if (unreachable(error)) {
          outageSince ??= Date.now();
          const until = Math.min(deadline - 1000, outageSince + brokerOutageMs);
          if (until <= Date.now()) throw error;
          heartbeat();
          await new Promise(resolve => setTimeout(resolve, Math.min(delay, until - Date.now())));
          delay = Math.min(brokerMaxDelayMs, delay * 2);
          continue;
        }
        if (!rateLimited(error)) throw error;
        outageSince = undefined; delay = 1000;
        await untilReset(error, deadline, heartbeat);
      }
    }
  };
}
/** Waits until shortly after the rate-limit reset in `error` (a minute where GitHub gave none), never past `deadline`. */
async function untilReset(error: ApplicationFailure, deadline: number, heartbeat: () => void) {
  const reset = typeof error.details?.[0] === 'number' ? error.details[0] : Date.now() + 60000;
  const until = Math.min(deadline - 1000, Math.max(Date.now() + 5000, reset + 5000));
  if (until <= Date.now()) throw error;
  while (Date.now() < until) { heartbeat(); await new Promise(resolve => setTimeout(resolve, Math.min(10000, until - Date.now()))); }
}
/** The broker's fixed reason code for a refused call, so the run's failure names it; anything else stays generic. */
export async function brokerReason(response: Response): Promise<string> { return (await brokerRefusal(response)).reason; }
async function brokerRefusal(response: Response): Promise<{ reason: string; resetAt?: number }> {
  try {
    const body = await runtimeJson(response, 2000);
    const reason = body && typeof body === 'object' && 'reason' in body ? body.reason : undefined;
    const resetAt = body && typeof body === 'object' && 'resetAt' in body && typeof body.resetAt === 'number' && Number.isFinite(body.resetAt) ? body.resetAt : undefined;
    if (typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(reason)) return { reason, ...(resetAt !== undefined ? { resetAt } : {}) };
  } catch { /* An unreadable refusal is reported like an unreachable broker. */ }
  return { reason: 'BROKER_REJECTED_OR_UNAVAILABLE' };
}
/**
 * The failure of a refused broker call. An exhausted GitHub rate limit is not retried by the activity (the next try would
 * meet the same limit within seconds): the workflow waits for the reset time in the failure's detail instead (software-factory#530).
 */
export const rateLimitedType = 'GITHUB_RATE_LIMITED';
async function brokerFailure(response: Response): Promise<Error> {
  const { reason, resetAt } = await brokerRefusal(response);
  if (reason === rateLimitedType) return ApplicationFailure.nonRetryable(reason, rateLimitedType, resetAt ?? null);
  // A gateway status without a reason code of the broker: the broker itself did not answer.
  if (reason === 'BROKER_REJECTED_OR_UNAVAILABLE' && [502, 503, 504].includes(response.status)) return ApplicationFailure.nonRetryable(reason, brokerUnreachableType);
  return new Error(reason);
}
/**
 * The failure of a broker call that found no broker (software-factory#1007). Not retried by the activity: the workflow, or
 * `execute` itself, waits for the broker instead.
 */
export const brokerUnreachableType = 'BROKER_UNREACHABLE';
const unreachable = (error: unknown) => error instanceof ApplicationFailure && error.type === brokerUnreachableType;
/** A connection refused or broken off (fetch's TypeError with a system or socket code), or a request that timed out. */
const connectionLost = (error: unknown): error is Error => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' ||
  (error instanceof TypeError && typeof (error.cause as { code?: unknown } | undefined)?.code === 'string'));
/** The worker's calls to the broker's /v1/worker API. */
export function brokerClient(url: URL, token: string) {
  return async (operation: string, snapshot: RunSnapshot, binding: string, result?: WorkerResult): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetch(new URL(`/v1/worker/${operation}`, url), { method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot, binding, ...(result ? { result } : {}) }), signal: AbortSignal.timeout(operation === 'publish' ? 110000 : 25000) });
      if (response.ok) return await runtimeJson(response, 100000);
    } catch (error) {
      throw connectionLost(error) ? ApplicationFailure.nonRetryable(error.message, brokerUnreachableType) : error;
    }
    throw await brokerFailure(response);
  };
}
export async function startRuntimeWorker(pack: WorkerPackage, address: string, namespace: string, brokerUrl: string, token: string) {
  const release = releaseSchema.parse(pack.release), url = runtimeUrl(brokerUrl);
  if (!isAbsolute(pack.bundlePath) || !isAbsolute(pack.harnessEntrypoint) || token.length < 32 ||
    (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || url.username || url.password) throw new Error('INVALID_WORKER_CONFIGURATION');
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_APP_PRIVATE_KEY', 'OPENAI_API_KEY', 'FACTORY_MANAGER_TOKEN', 'FACTORY_RUNTIME_DATABASE_URL', 'DATABASE_URL', 'DOCKER_HOST', 'NODE_OPTIONS']) {
    if (process.env[key]) throw new Error('WORKER_SECRET_BOUNDARY_VIOLATION');
  }
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  if (digest(await readFile(pack.bundlePath)) !== release.workflowHash || digest(await readFile(pack.harnessEntrypoint)) !== pack.harnessEntrypointHash) throw new Error('WORKER_PACKAGE_INTEGRITY_FAILED');
  const activities = createActivities(pack, brokerClient(url, token));
  const connection = await NativeConnection.connect({ address });
  try {
    const worker = await Worker.create({ connection, namespace, taskQueue: release.taskQueue,
      workflowBundle: { codePath: pack.bundlePath }, activities,
      workerDeploymentOptions: { version: { deploymentName: release.deploymentName, buildId: release.buildId }, useWorkerVersioning: true, defaultVersioningBehavior: 'PINNED' },
      maxConcurrentActivityTaskExecutions: 2, maxConcurrentWorkflowTaskExecutions: 4 });
    await worker.run();
  } finally { await connection.close(); }
}
