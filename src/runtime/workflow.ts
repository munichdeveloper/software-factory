import { ActivityFailure, ApplicationFailure, condition, defineQuery, defineSignal, proxyActivities, setHandler } from '@temporalio/workflow';
import type { RunSnapshot, RuntimeState, RuntimeRelease } from './contract.js';
import type { WorkerResult } from '../workers/contract.js';

export interface RuntimeActivities {
  authorize(snapshot: RunSnapshot, binding: string): Promise<void>;
  gateApproved(snapshot: RunSnapshot, binding: string): Promise<boolean>;
  execute(snapshot: RunSnapshot, binding: string): Promise<WorkerResult>;
  publish(snapshot: RunSnapshot, binding: string, result: WorkerResult): Promise<WorkerResult>;
}
export const runtimeState = defineQuery<RuntimeState>('factoryState');
export const runtimeDefinition = defineQuery<{ revision: 2; release: RuntimeRelease }>('factoryDefinition');
// Signals only wake the workflow. Permission is read from the broker, never trusted from signal payloads.
export const approvalChanged = defineSignal('approvalChanged');
export const cancelRequested = defineSignal('cancelRequested');
/**
 * The reset time (epoch milliseconds, or null where GitHub gave none) of a failure caused by an exhausted GitHub rate limit
 * (the type is worker.ts's rateLimitedType); undefined for every other failure.
 */
export function rateLimitWait(error: unknown): number | null | undefined {
  const cause = error instanceof ActivityFailure ? error.cause : error;
  if (!(cause instanceof ApplicationFailure) || cause.type !== 'GITHUB_RATE_LIMITED') return undefined;
  const at = cause.details?.[0];
  return typeof at === 'number' && Number.isFinite(at) ? at : null;
}
/** A broker call that found no broker (a restart by a deploy); the type is worker.ts's brokerUnreachableType. */
function brokerUnreachable(error: unknown): boolean {
  const cause = error instanceof ActivityFailure ? error.cause : error;
  return cause instanceof ApplicationFailure && cause.type === 'BROKER_UNREACHABLE';
}
/** An unreachable broker is waited for this long per call, with at most this much between two tries (software-factory#1007). */
const brokerOutageMs = 600000, brokerMaxDelayMs = 15000;
/** Waits at most this long per rate-limit wait, and at most this often per run in total: the limit window is an hour. */
const rateLimitMaxWaitMs = 3600000, rateLimitMaxWaits = 4;
/** What a wait returns when the run was cancelled meanwhile. */
const cancelledRun = Symbol('cancelled');
export async function factoryExecution(snapshot: RunSnapshot, binding: string): Promise<WorkerResult | null> {
  const { authorize, gateApproved } = proxyActivities<RuntimeActivities>({
    startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 5, initialInterval: '1 second', maximumInterval: '10 seconds' },
  });
  const { publish } = proxyActivities<RuntimeActivities>({ startToCloseTimeout: '2 minutes', retry: { maximumAttempts: 5, initialInterval: '1 second', maximumInterval: '10 seconds' } });
  const { execute } = proxyActivities<RuntimeActivities>({
    startToCloseTimeout: `${snapshot.admission.input.limits.timeoutMinutes + 1 + (snapshot.validationPlan ? 40 : 0)} minutes`,
    scheduleToCloseTimeout: `${snapshot.admission.input.limits.timeoutMinutes + 2 + (snapshot.validationPlan ? 40 : 0)} minutes`,
    // Every worker heartbeats (src/runtime/worker.ts): a worker restarted by a deploy is noticed within the timeout, not at startToCloseTimeout.
    heartbeatTimeout: '45 seconds',
    retry: { maximumAttempts: snapshot.admission.input.worker === 'codex' ? 5 : 1, initialInterval: '5 seconds' },
  });
  const state: RuntimeState = { phase: 'starting', binding, result: null };
  let wake = false, cancelled = false;
  setHandler(runtimeState, () => state);
  setHandler(runtimeDefinition, () => ({ revision: 2, release: snapshot.release }));
  setHandler(approvalChanged, () => { wake = true; });
  setHandler(cancelRequested, () => { cancelled = true; wake = true; });
  // Rate-limit waits of this run (software-factory#530): at most rateLimitMaxWaits in total, each ended by a cancellation.
  // An unreachable broker is waited for too (software-factory#1007), ended by a cancellation like the other wait.
  let rateLimitWaits = 0;
  const afterReset = async <T>(work: () => Promise<T>): Promise<T | typeof cancelledRun> => {
    let outageSince: number | undefined, delay = 1000;
    for (;;) {
      if (cancelled) return cancelledRun;
      try { return await work(); }
      catch (error) {
        if (brokerUnreachable(error)) {
          outageSince ??= Date.now();
          const left = outageSince + brokerOutageMs - Date.now();
          if (left <= 0) throw error;
          await condition(() => cancelled, Math.min(delay, left));
          delay = Math.min(brokerMaxDelayMs, delay * 2);
          continue;
        }
        outageSince = undefined; delay = 1000;
        const reset = rateLimitWait(error);
        if (reset === undefined || rateLimitWaits >= rateLimitMaxWaits) throw error;
        rateLimitWaits++;
        await condition(() => cancelled, Math.min(rateLimitMaxWaitMs, Math.max(5000, (reset ?? Date.now() + 60000) - Date.now() + 5000)));
      }
    }
  };
  if (snapshot.requireHumanGate) {
    state.phase = 'awaiting-approval';
    while (!cancelled) {
      wake = false;
      const approved = await afterReset(() => gateApproved(snapshot, binding));
      if (approved === cancelledRun || approved) break;
      // Recheck even if a broker write succeeded but its signal receipt was lost.
      await condition(() => wake, '30 seconds');
    }
  }
  if (cancelled) { state.phase = 'cancelled'; return null; }
  state.phase = 'authorizing';
  // Before the run nothing is lost by waiting: a rate-limited start waits for the reset like the publication.
  if (await afterReset(() => authorize(snapshot, binding)) === cancelledRun) { state.phase = 'cancelled'; return null; }
  state.phase = 'running';
  const result = await execute(snapshot, binding);
  if (cancelled) { state.phase = 'cancelled'; return null; }
  // The execution is finished and its artifact stored: an exhausted GitHub rate limit waits for its reset instead of failing
  // the run, and the same artifact is published afterwards (no new coding run, no attempt of the task; software-factory#530).
  // A cancellation ends every wait at once, and nothing is authorized or published after it.
  const published = await afterReset(() => authorize(snapshot, binding)).then(async authorized => {
    if (authorized === cancelledRun) return cancelledRun;
    state.phase = 'publishing';
    return afterReset(() => publish(snapshot, binding, result));
  });
  if (published === cancelledRun) { state.phase = 'cancelled'; return null; }
  state.result = published;
  state.phase = 'completed';
  return state.result;
}
/** Readiness probe: executes on the exact PINNED package, without activities or GitHub writes. */
export async function factoryHealth() { return 'sf-runtime-ready-v1'; }
