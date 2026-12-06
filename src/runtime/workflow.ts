import { ActivityFailure, ApplicationFailure, condition, defineQuery, defineSignal, proxyActivities, setHandler, sleep } from '@temporalio/workflow';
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
/** Waits at most this long per rate-limit wait, and tries this often: the limit window is an hour. */
const rateLimitMaxWaitMs = 3600000, rateLimitMaxWaits = 4;
export async function factoryExecution(snapshot: RunSnapshot, binding: string): Promise<WorkerResult | null> {
  const { authorize, gateApproved } = proxyActivities<RuntimeActivities>({
    startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 5, initialInterval: '1 second', maximumInterval: '10 seconds' },
  });
  const { publish } = proxyActivities<RuntimeActivities>({ startToCloseTimeout: '2 minutes', retry: { maximumAttempts: 5, initialInterval: '1 second', maximumInterval: '10 seconds' } });
  const { execute } = proxyActivities<RuntimeActivities>({
    startToCloseTimeout: `${snapshot.admission.input.limits.timeoutMinutes + 1 + (snapshot.validationPlan ? 40 : 0)} minutes`,
    scheduleToCloseTimeout: `${snapshot.admission.input.limits.timeoutMinutes + 2 + (snapshot.validationPlan ? 40 : 0)} minutes`,
    heartbeatTimeout: snapshot.admission.input.worker === 'codex' ? '45 seconds' : undefined,
    retry: { maximumAttempts: snapshot.admission.input.worker === 'codex' ? 5 : 1, initialInterval: '5 seconds' },
  });
  const state: RuntimeState = { phase: 'starting', binding, result: null };
  let wake = false, cancelled = false;
  setHandler(runtimeState, () => state);
  setHandler(runtimeDefinition, () => ({ revision: 2, release: snapshot.release }));
  setHandler(approvalChanged, () => { wake = true; });
  setHandler(cancelRequested, () => { cancelled = true; wake = true; });
  if (snapshot.requireHumanGate) {
    state.phase = 'awaiting-approval';
    while (!cancelled) {
      wake = false;
      if (await gateApproved(snapshot, binding)) break;
      // Recheck even if a broker write succeeded but its signal receipt was lost.
      await condition(() => wake, '30 seconds');
    }
  }
  if (cancelled) { state.phase = 'cancelled'; return null; }
  state.phase = 'authorizing';
  await authorize(snapshot, binding);
  state.phase = 'running';
  const result = await execute(snapshot, binding);
  if (cancelled) { state.phase = 'cancelled'; return null; }
  // The execution is finished and its artifact stored: an exhausted GitHub rate limit waits for its reset instead of failing
  // the run, and the same artifact is published afterwards (no new coding run, no attempt of the task; software-factory#530).
  const afterReset = async <T>(work: () => Promise<T>): Promise<T> => {
    for (let waited = 0; ; waited++) {
      try { return await work(); }
      catch (error) {
        const reset = rateLimitWait(error);
        if (reset === undefined || waited >= rateLimitMaxWaits) throw error;
        await sleep(Math.min(rateLimitMaxWaitMs, Math.max(5000, (reset ?? Date.now() + 60000) - Date.now() + 5000)));
      }
    }
  };
  // Revalidate issue, policy, base and approval after user-controlled work and before any side effect.
  await afterReset(() => authorize(snapshot, binding));
  state.phase = 'publishing';
  state.result = await afterReset(() => publish(snapshot, binding, result));
  state.phase = 'completed';
  return state.result;
}
/** Readiness probe: executes on the exact PINNED package, without activities or GitHub writes. */
export async function factoryHealth() { return 'sf-runtime-ready-v1'; }
