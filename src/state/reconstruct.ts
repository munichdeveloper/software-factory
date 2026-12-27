import type { Config } from '../config/index.js';
import type { Issue, PullRequest, Snapshot, Status, WorkflowRun } from '../types.js';
import type { WorkerInput, WorkerResult } from '../workers/contract.js';
import { decodeEvent, type BlockCause, type HarnessEvent } from './events.js';
import { currentAutomaticBlock } from './blocks.js';
import { acceptanceCriteria, acceptanceCriteriaItems, declaredDependencies, dokuOrder, hasReadyGrant, issueStatus } from './lifecycle.js';
import { requestLimitBlockSuffix, requestLimitViolation } from '../runtime/coding-contract.js';
import { hash, taskVersion } from './identity.js';
import { inputFingerprint, loopHold, resultFingerprint, type LoopHold, type ResultFingerprint } from './loop.js';
import { protectedPathBlockReason } from './protected-paths.js';
import { splitComplete, splitPartsOf, waitsForPart } from './size-split.js';
import { issueMeta } from './meta.js';
import { stackOf } from './stack.js';
import { subscriptionApprovalCode, subscriptionApprovalUsage } from './subscription-approval.js';
import { policyVersion } from '../policies/engine.js';
import type { MergeReview } from '../merge/contract.js';
import { conflictRework, opsRework, opsRunOfTask, reworkOf } from '../runtime/coding-context.js';

/** Summary of the cancelled result the Manager writes when the runtime definitely refused a start. */
export const admissionRejectedSummary = 'Runtime admission rejected before start';
/** A refused start is offered again at the latest after this wait, doubling per refusal in a row (software-factory#53). */
/** Error code and summary of a coding run that failed before any agent started (runner or workspace setup). */
export const infrastructureFailureCode = 'EXECUTOR_INFRASTRUCTURE_FAILURE';
/**
 * The code of a run whose workflow ended without an inner error code (`workflowFailure` in the controller): the runtime
 * lost the run, e.g. a deploy restarted it (SF #458). The agent's own failures reach the journal with their own code.
 */
export const lostRunCode = 'WORKFLOW_FAILED';
/** A failure the agent does not own: the runner failed before the agent started, or the runtime lost the run. */
export const infrastructureFailure = (error: string | null | undefined) => error === infrastructureFailureCode || error === lostRunCode;
export const infrastructureFailureSummary = 'The coding run failed before the agent started';
/** The workspace's locked npm dependencies could not be installed before the agent; costs an attempt (letterflow#34). */
export const dependenciesFailureCode = 'WORKSPACE_DEPENDENCIES_FAILED';
export const dependenciesFailureSummary = 'Installing the locked npm dependencies of the workspace failed before the agent started (package.json and package-lock.json do not match, or a package cannot be resolved)';
/**
 * A coding run that met only used-up provider accounts (credit, quota, the subscription's usage limit; SF #393): every
 * probed agent answered exhausted, or the agent's provider answered so during the run. Costs no attempt, without limit:
 * the provider hold (runtime/provider-hold.ts) lets at most one such run through per repository every 15 minutes.
 */
export const providerExhaustedCode = 'PROVIDER_EXHAUSTED';
export const providerExhaustedSummary = 'Every configured provider account answered that its credit, quota or usage limit is used up; no attempt was spent';
/**
 * Such failures cost no attempt, up to this many per task version: a setup step that fails every time (a broken
 * lockfile, say) must still reach the retry limit instead of retrying without end.
 */
export const freeInfrastructureFailures = 3;
/**
 * The harness rejected the coding request (or its artifact) itself (`Coding request or artifact rejected:` in the run):
 * a deterministic rejection that no retry repairs. The task is blocked with that text until its text changes.
 */
export const harnessRejectedCode = 'HARNESS_REQUEST_REJECTED';
export const harnessRejectedSummary = 'The coding harness rejected the request or its artifact';
/** The block reason of a task whose latest attempt the harness rejected, quoting the rejection inertly. */
export function harnessRejectedBlockReason(summary: string): string {
  const text = summary.startsWith(`${harnessRejectedSummary}: `) ? summary.slice(harnessRejectedSummary.length + 2) : summary;
  const inert = [...text].filter(c => c >= ' ' && c !== '`' && c !== String.fromCharCode(127)).join('').trim().slice(0, 300);
  return `Der Coding-Harness hat die Anfrage abgelehnt (\`${inert || 'ohne Angabe'}\`). ${requestLimitBlockSuffix}`;
}
export const admissionBackoffMinutes = (refusals: number) => Math.min(15 * 2 ** Math.max(0, refusals - 1), 360);
/** Refusal codes whose cause the runtime can check again on its own (issue #188 step 3). */
export const clearableRefusals = ['EXECUTOR_WRAPPER_RELEASE_MISMATCH', 'UNKNOWN_WORKER_DEPLOYMENT_VERSION'];

/**
 * Conflict reworks per task (all versions of its text), a safety net against cost: they use no attempt of the task (see reconstruct). Each one
 * needs a new reason by nature (new commits on the base, since a rework's result merges cleanly on the base it was built
 * on) and a successful, validated previous attempt; a failed conflict rework ends the series.
 */
export const maxConflictReworks = 6;
export interface Execution { input: WorkerInput; attempt: number; actionId: string; at: string; run?: WorkflowRun; runtime?: import('../runtime/contract.js').RuntimeObservation; result?: WorkerResult; active: boolean; ambiguous: boolean; timedOut: boolean;
  /** A Temporal run whose task was closed or revised underneath it: its result can no longer be published. */
  orphaned: boolean;
  /** The runtime refused to start this execution (its code). Nothing ran, so it is not an attempt. */
  rejected?: string;
  /** The policy version the refusal happened under, where the journal records it. */
  rejectedPolicy?: string;
  /** The run failed before any agent started and is within the free allowance: it is no attempt. */
  infrastructure?: boolean;
  /** The run met only used-up provider accounts (providerExhaustedCode): it is no attempt. */
  exhausted?: boolean;
  /** A rework that resolves a merge conflict with the base: it uses no attempt (maxConflictReworks bounds it). */
  conflictRework?: boolean;
  /** A run the ops agent ordered (a rework on a pull request's branch, or a run of the task on a new branch): it uses no attempt unless it fails (the ops agent's cost ceiling bounds it). */
  opsRework?: boolean;
  /** The run ended held for a person's approval of a run beyond the Claude subscription's daily cap (SF #330): no attempt. */
  subscriptionHeld?: boolean;
  /** Fingerprint of the run's inputs (see state/loop.ts). */
  inputFingerprint?: string;
  /** Fingerprint of the run's outcome; absent where the run has no result of its own (lost run, infrastructure failure before the agent). */
  resultFingerprint?: ResultFingerprint;
  /** The base commit the run was dispatched on, where the journal records it. */
  baseCommit?: string }
/** A task whose latest execution is held for the approval of one run beyond the subscription cap (SF #330). */
export interface SubscriptionHold { executionId: string; runs: number | null; max: number | null;
  /** A person approved; the next start of this task version carries the approval and is the one run it releases. */
  approved: boolean; approver?: string }
/** The last start of the current task version was refused by the runtime, and no real attempt followed. */
export interface AdmissionRefusal { code: string; at: string; refusals: number;
  /** The refusal still holds: neither grant, policy nor configuration changed and the backoff has not run out. */
  waiting: boolean; until: string }
export interface Task {
  issue: Issue; version: string; status: Status; desiredStatus: Status; events: HarnessEvent[];
  executions: Execution[];
  /** The latest real attempt of the current task version; a start the runtime refused is none. */
  latest?: Execution;
  /** Real attempts of the current task version (refused starts and free infrastructure failures excluded): what counts against execution.maxRetries. */
  attemptsUsed: number;
  /** Conflict reworks of the task over all versions of its text; at maxConflictReworks the merge pass hands a conflict over. */
  conflictReworks: number;
  /** Whether a further conflict rework is within maxConflictReworks. */
  conflictReworkAllowed: boolean;
  /**
   * The attempt a conflict rework continues when its pull request conflicts (software-factory#495): the latest attempt that
   * succeeded or ended blocked by a failed validation, or the one that published the open pull request while a later rework
   * failed. A conflict of any other attempt's pull request goes to a person.
   */
  conflictReworkFor?: string;
  /** Ops runs of the current task version (informative; the ops agent's cost ceiling bounds them). */
  opsReworks: number;
  /** An ops run of a task without an open pull request is ordered and not started yet (software-factory#579): it runs on a new branch from the base. */
  opsRun?: { context?: string };
  /** The merge review rejected the open pull request of the task and no rework is left: it waits for a person (or the ops agent). */
  rejectedNoRework?: boolean;
  /** The head of the pull request the rejection in `rejectedNoRework` is for. */
  rejectedHead?: string;
  /** The attempt number of the next intent; refused starts keep their numbers, so execution IDs stay unique. */
  nextAttempt: number;
  refusal?: AdmissionRefusal;
  /** The task is held back from a new run: the last two runs ended the same way on unchanged input, or runs without a result pause it (#675). */
  loop?: LoopHold;
  /** What loopHold found, also where `loop` is left out for an ops order or a spent retry budget; the ops agent reads it. */
  loopDetected?: LoopHold;
  /** Fingerprint of the input a run started now would have; the Manager records it with the run's intent. */
  inputNow: string;
  /** Set while the last execution of the current task version waits for, or has just received, the approval of a run beyond the subscription cap. */
  subscriptionApproval?: SubscriptionHold;
  blocked: boolean; blockReason?: string;
  /** An ops order may start despite the block: none, or only the harness's rejection of the text (once). */
  opsUnblocked?: boolean;
  hasOpenPR: boolean; hasClosingMerge: boolean;
  /** A documentation order whose pull request a person closed without merging (software-factory#805): the task ends, no new start. */
  dokuAbandoned?: boolean; criteria: string[];
  /** Every dependency: the `Depends on:` line, the `sf:meta` block and GitHub's native "blocked by", merged. */
  dependsOn: number[];
  /** Problems of `sf:meta` blocks of the task text and its open pull requests; ignored, named on the status comment. */
  metaProblems: string[];
  /**
   * The latest attempt failed only its independent validation, or the independent merge review asked for changes to its
   * pull request, and a further attempt is allowed to repair it.
   */
  reworkable: boolean;
  /** The merge review a rework answers, when the review (not the validation) is what it repairs. */
  reworkReview?: MergeReview;
  /**
   * The attempt a rework continues when it is not `latest`: the task text was revised while the open pull request of an
   * attempt at the earlier text still waited for its rework (issue #188 step 5, variant A).
   */
  reworkFrom?: Execution;
  /** The failed attempt at the current text that reworked `reworkFrom`, an attempt at an earlier text; its grant carries the next rework. */
  reworkBridge?: Execution;
  /** Real attempts this task version may use: maxRetries + 1, plus a rescue attempt while one is due or used (issue #188 step 7). */
  attemptLimit: number;
  /** Blocking findings of the merge review of each attempt of this task version that got one, oldest first (the trace of the progress). */
  progress?: number[];
  /** The attempt limit includes extra attempts granted because the reviews converge (3 → 2 → 1 blocking findings). */
  progressExtra?: number;
  /** The next attempt is the rescue attempt: it runs on retryAgents and names rescueMarker. */
  rescueDue?: boolean;
  /** Why the merge side asked for that rework: review findings, or a conflict of the branch with the base. */
  reworkCause?: 'review' | 'conflict' | 'checks' | 'threads' | 'ops';
  /** An ops order the Manager cannot start (#867): journaled with a code as `ops_order_refused`. */
  opsOrderRefused?: { reviewKey: string; executionId: string; code: string };
  /** An ops run (cause ops, software-factory#540): the hang context the ops agent journaled with its order, for the run's description. */
  reworkContext?: string;
  automaticBlockCause?: BlockCause;
  /** Open follow-up issues the Factory created from this task (`Origin: #n`). */
  openFollowups: number[];
  /** Every part of this task's size split exists (SF #315): their issue numbers in build order. */
  splitParts?: number[];
  /** Some, not all, parts of this task's size split exist (their issue numbers): the split is completed, the task itself never starts. */
  splitPending?: number[];
  /** This size split part builds on the open part with this issue number and waits for it. */
  waitsForPart?: number;
  /** The origin of the stack this task is a part of: it is built on, and merged into, the stack branch. */
  stack?: number;
  /** Another part of the same stack (this issue number) has an open pull request or a running attempt: this one waits. */
  stackWaits?: number;
}
/** A Factory follow-up names its origin task and carries the follow-up marker. */
export const followupOrigin = (body: string): number | null =>
  body.includes('<!-- harness:followup:') ? Number(body.match(/^Origin: #(\d+)$/m)?.[1] ?? NaN) || null : null;
/** Context reference of a rescue attempt (issue #188 step 7). */
export const rescueMarker = 'urn:sf-rescue';
/** Extra rework attempts per task version beyond maxRetries while the merge reviews measurably converge (docs/configuration.md). */
export const maxProgressAttempts = 2;
const blockingOf = (review: MergeReview) => review.findings.filter(f => f.severity === 'blocking');
const findingKey = (f: { path: string; explanation: string }) => `${f.path}\n${f.explanation}`;
/** Fixed allowance for the independent validation after coding: the runtime's validation deadline (runtime worker and workflow). */
export const validationAllowanceMinutes = 40;
/** Overall execution limit the Manager cancels at: coding limit + validation allowance (only with a validation plan, like the workflow) + dispatch grace. */
export const overallLimitMinutes = (codingMinutes: number, dispatchGraceMinutes: number, validated = false): number => codingMinutes + (validated ? validationAllowanceMinutes : 0) + dispatchGraceMinutes;
/** Error code of an execution the Manager cancelled for exceeding the overall limit. */
export const executionTimeoutCode = 'EXECUTION_TIMEOUT';
export function reconstruct(snapshot: Snapshot, config: Config, now = new Date()): Task[] {
  // Rescue attempts of the whole repository within the last 24 hours (execution.rescue.maxPerDay).
  const dayAgo = now.getTime() - 24 * 3600 * 1000;
  const rescuesToday = [...snapshot.comments.values()].reduce((n, comments) => n + comments.filter(c => {
    const event = c.body.includes(rescueMarker) ? decodeEvent(c, config.manager.trustedActors) : null;
    return event?.data.type === 'intent' && event.data.input.contextReferences.includes(rescueMarker) && new Date(event.at).getTime() >= dayAgo;
  }).length, 0);
  const tasks: Task[] = snapshot.issues.map((issue): Task => {
    const version = taskVersion(issue);
    const events = (snapshot.comments.get(issue.number) ?? []).flatMap(c => {
      const event = decodeEvent(c, config.manager.trustedActors);
      return event ? [event] : [];
    });
    const executions: Execution[] = [];
    for (const event of events) {
      if (event.data.type !== 'intent' || executions.some(e => e.input.executionId === (event.data.type === 'intent' ? event.data.input.executionId : ''))) continue;
      const { input, attempt, actionId } = event.data;
      const recordedInput = event.data.inputFingerprint;
      if (input.issueNumber !== issue.number) continue;
      const matching = snapshot.runs.filter(r => [`Factory worker ${input.executionId}`, `Harness worker ${input.executionId}`].includes(r.title));
      const run = matching.find(r => r.status !== 'completed') ?? matching[0];
      const runtime = snapshot.runtimeExecutions?.find(r => r.executionId === input.executionId);
      const found = events.find(e => e.data.type === 'result' && e.data.result.executionId === input.executionId && e.data.result.issueNumber === issue.number);
      let result = runtime?.result ?? (found?.data.type === 'result' ? found.data.result : undefined);
      // A run the Manager cancelled for its time limit that then ended without a committed result says so, with the phase it was in.
      const timeout = events.find(e => e.data.type === 'timeout_cancelled' && e.data.executionId === input.executionId)?.data;
      const committed = !!result && !(runtime && ['failed', 'timed_out'].includes(runtime.status) && result.status === 'failed');
      if (timeout?.type === 'timeout_cancelled' && !committed && (runtime ? runtime.status !== 'running' : run?.status === 'completed')) {
        result = { contractVersion: '1.0', executionId: input.executionId, issueNumber: issue.number, status: 'cancelled',
          summary: `Cancelled: exceeded the overall execution limit of ${timeout.limitMinutes} min after ${timeout.elapsedMinutes} min; phase at cancel time: ${timeout.phase}`,
          artifacts: run?.url ? [run.url] : [], error: executionTimeoutCode, proposedActions: [] };
      }
      if (!result && runtime && !['running'].includes(runtime.status)) result = { contractVersion: '1.0', executionId: input.executionId, issueNumber: issue.number,
        status: runtime.status === 'cancelled' ? 'cancelled' : 'failed', summary: 'Temporal execution ended without a committed worker result', artifacts: [], error: runtime.status, proposedActions: [] };
      if (!result && run?.status === 'completed') {
        result = { contractVersion: '1.0', executionId: input.executionId, issueNumber: issue.number,
          status: run.conclusion === 'cancelled' ? 'cancelled' : 'failed', summary: 'Workflow ended without a valid durable worker result',
          artifacts: [run.url], error: `Workflow conclusion: ${run.conclusion}`, proposedActions: [] };
      }
      const elapsed = now.getTime() - new Date(runtime?.createdAt ?? run?.createdAt ?? event.at).getTime();
      // A result cannot release a slot while the corresponding workflow is still running.
      const active = runtime ? runtime.status === 'running' : run ? run.status !== 'completed' : !result;
      const rejection = events.find(e => e.data.type === 'admission_rejected' && e.data.executionId === input.executionId);
      const rejected = result?.status === 'cancelled' && !runtime && !run && result.summary.startsWith(admissionRejectedSummary) ? result.error ?? 'UNKNOWN'
        // A dispatch the runtime refused before an executor run existed: only its own observation says so, never a result's text.
        : runtime?.dispatchRefused && runtime.status !== 'running' ? runtime.dispatchRefused : undefined;
      const intentIndex = events.indexOf(event);
      const nextIntent = events.findIndex((e, i) => i > intentIndex && e.data.type === 'intent');
      const during = events.slice(intentIndex + 1, nextIntent < 0 ? undefined : nextIntent);
      const dispatched = during.find(e => e.data.type === 'workflow_dispatch');
      const prHead = snapshot.prs.find(p => p.state === 'open' && p.headRefName?.startsWith(`sf/issue-${issue.number}/`))?.headSha;
      const approvals = events.slice(0, intentIndex).flatMap(e => e.data.type === 'subscription_approved' ? [e.data.approvalId] : []);
      const dependencies = new Map(declaredDependencies(issue).map(n => [n, snapshot.dependencyStates.get(n) === true] as const));
      const hasOwnResult = result !== undefined && !rejected && !infrastructureFailure(result.error);
      const diffHash = result?.artifacts.length ? hash(result.artifacts.filter(a => /\/pull\/\d+$/.test(a) || /^[0-9a-f]{40}$/.test(a))) : null;
      executions.push({ input, attempt, actionId, at: event.at, run, runtime, result, active,
        inputFingerprint: recordedInput ?? inputFingerprint({ baseCommit: dispatched?.data.type === 'workflow_dispatch' ? dispatched.data.sha : null, prHead, taskVersion: input.taskVersion,
          configHash: hash(config.execution), dependencies, approvals }),
        ...(dispatched?.data.type === 'workflow_dispatch' ? { baseCommit: dispatched.data.sha } : {}),
        ...(hasOwnResult && result ? { resultFingerprint: resultFingerprint({ result, diffHash }) } : {}),
        ...(!rejected && result?.status === 'failed' && result.error === subscriptionApprovalCode ? { subscriptionHeld: true } : {}),
        ...(!rejected && result?.status === 'failed' && result.error === providerExhaustedCode ? { exhausted: true } : {}),
        ...(rejected ? { rejected, ...(rejection?.data.type === 'admission_rejected' ? { rejectedPolicy: rejection.data.policyHash } : {}) } : {}),
        orphaned: active && !!runtime && (issue.state === 'closed' || input.taskVersion !== version),
        ambiguous: !runtime && !run && !result && elapsed > config.execution.dispatchGraceMinutes * 60000,
        timedOut: runtime?.phase !== 'awaiting-approval' && !!(run || runtime) && active && elapsed > overallLimitMinutes(input.limits.timeoutMinutes, config.execution.dispatchGraceMinutes, runtime?.validated) * 60000 });
    }
    const currentExecutions = executions.filter(e => e.input.taskVersion === version);
    currentExecutions.sort((a, b) => a.attempt - b.attempt);
    currentExecutions.filter(e => !e.rejected && e.result?.status === 'failed' && infrastructureFailure(e.result.error))
      .slice(0, freeInfrastructureFailures).forEach(e => { e.infrastructure = true; });
    const real = currentExecutions.filter(e => !e.rejected && !e.subscriptionHeld);
    const latest = real.at(-1);
    // A rework that resolves a merge conflict with the base is catching up with other merges, not a further try at the task:
    // it uses no attempt. Every merge into main can make the other open pull requests conflict, so counting it used up the
    // attempts of tasks whose work was fine (2026-12-04). maxConflictReworks bounds it; beyond that the merge pass
    // hands the pull request over and the ops agent reports it.
    // The intent keeps the review it reworks (sf-context review-changes), so the cause is bound to it and later events
    // on the old pull request cannot change it. All task versions count: a revised text does not reset the safety net.
    for (const e of executions) { if (conflictRework(e.input)) e.conflictRework = true; if (opsRework(e.input) || opsRunOfTask(e.input)) e.opsRework = true; }
    // A conflict rework uses no attempt unless it fails: its failure is the agent's and counts like any other attempt.
    const attemptsUsed = real.filter(e => !e.infrastructure && !e.exhausted && !((e.conflictRework || e.opsRework) && (!e.result || e.result.status === 'success'))).length;
    const opsReworks = currentExecutions.filter(e => e.opsRework && !e.rejected && !e.subscriptionHeld).length;
    const conflictReworks = executions.filter(e => e.conflictRework && !e.rejected && !e.subscriptionHeld).length;
    const conflictReworkAllowed = conflictReworks < maxConflictReworks;
    const nextAttempt = (currentExecutions.at(-1)?.attempt ?? -1) + 1;
    // Refused starts after the latest real attempt: the next start waits for a changed condition or the backoff.
    const refused = currentExecutions.filter(e => e.rejected && (!latest || e.attempt > latest.attempt));
    const lastRefused = refused.at(-1);
    let refusal: AdmissionRefusal | undefined;
    if (lastRefused) {
      const at = (events.find(e => e.data.type === 'result' && e.data.result.executionId === lastRefused.input.executionId) ?? { at: lastRefused.at }).at;
      const until = new Date(new Date(at).getTime() + admissionBackoffMinutes(refused.length) * 60000).toISOString();
      // The cause of the refusal is provably gone, e.g. the repository pins the runtime's release again (issue #188 step 3).
      const cleared = !!snapshot.clearedRefusals?.includes(lastRefused.rejected!);
      const changed = cleared || (!!lastRefused.rejectedPolicy && lastRefused.rejectedPolicy !== policyVersion(config)) || (!!issue.readyAt && issue.readyAt > at) || (!!issue.managedAt && issue.managedAt > at);
      refusal = { code: lastRefused.rejected!, at, refusals: refused.length, until, waiting: !changed && now.toISOString() < until };
    }
    // Loop detection (#675): two completed runs that ended the same way on an input that has not changed since the older one,
    // or runs without a result, hold the next run of every kind (first start, rework, retry).
    const completed = currentExecutions.filter(e => !e.active && !e.rejected && !e.subscriptionHeld && !e.exhausted && !!e.result);
    const currentInput = inputFingerprint({ baseCommit: snapshot.baseCommit ?? [...completed].reverse().find(e => e.baseCommit)?.baseCommit ?? null,
      prHead: snapshot.prs.find(p => p.state === 'open' && p.headRefName?.startsWith(`sf/issue-${issue.number}/`))?.headSha, taskVersion: version,
      configHash: hash(config.execution), dependencies: new Map(declaredDependencies(issue).map(n => [n, snapshot.dependencyStates.get(n) === true] as const)),
      approvals: events.flatMap(e => e.data.type === 'subscription_approved' ? [e.data.approvalId] : []) });
    const loop = issue.state === 'open' ? loopHold(completed.map(e => ({ inputFingerprint: e.inputFingerprint, resultFingerprint: e.resultFingerprint,
      endedAt: (events.find(ev => ev.data.type === 'result' && ev.data.result.executionId === e.input.executionId) ?? { at: e.at }).at })), currentInput, now) : undefined;
    // Held for approval: the last execution of this version ended on the subscription cap, and nothing started after it.
    const heldLast = currentExecutions.at(-1)?.subscriptionHeld && issue.state === 'open' ? currentExecutions.at(-1) : undefined;
    const approvedEvent = heldLast ? events.find(e => e.data.type === 'subscription_approved' && e.data.executionId === heldLast.input.executionId) : undefined;
    const usage = heldLast?.result ? subscriptionApprovalUsage(heldLast.result.summary) : null;
    const subscriptionApproval: SubscriptionHold | undefined = heldLast ? { executionId: heldLast.input.executionId, runs: usage?.runs ?? null, max: usage?.max ?? null,
      approved: !!approvedEvent, ...(approvedEvent?.data.type === 'subscription_approved' ? { approver: approvedEvent.data.approver } : {}) } : undefined;
    const criteria = acceptanceCriteria(issue.body);
    // The text goes to the harness as it is; beyond its request limits it would be rejected on every attempt.
    const requestLimits = issue.state === 'open' ? requestLimitViolation({ description: issue.body, acceptanceCriteria: acceptanceCriteriaItems(issue.body) }) : undefined;
    // The harness rejected this very text anyway: no retry repairs that, a revised text (a new version) starts again.
    const rejectedRequest = issue.state === 'open' && latest?.result?.error === harnessRejectedCode ? harnessRejectedBlockReason(latest.result.summary) : undefined;
    const nativeDeps = snapshot.nativeDependencies?.get(issue.number) ?? [];
    const deps = [...new Set([...declaredDependencies(issue), ...nativeDeps])];
    const metaProblems = issue.state === 'open' ? issueMeta(issue).problems : [];
    const unresolved = deps.filter(n => snapshot.dependencyStates.get(n) !== true);
    const unresolvedNames = [...unresolved.map(n => `#${n}`), ...snapshot.externalBlockers?.get(issue.number) ?? []];
    const automaticBlock = currentAutomaticBlock(issue, events, config.manager.trustedActors);
    const explicitBlock = issue.labels.includes('harness:blocked') && !automaticBlock;
    const semanticBlock = automaticBlock?.cause === 'planner' && automaticBlock.taskVersion === version;
    // A task asking for changes the coding worker may not make (agent files, Factory files) is never started. A documentation
    // order only names such files as observations (#1049); `validateChanges` still refuses an actual change to them.
    const protectedPaths = issue.state === 'open' && !dokuOrder(issue, config.manager.trustedActors) ? protectedPathBlockReason(issue.title, issue.body) : undefined;
    const blockReason = unresolvedNames.length ? `Unresolved dependencies: ${unresolvedNames.join(', ')}`
      : !criteria.length ? 'Missing Acceptance criteria section'
      : protectedPaths ? protectedPaths
      : requestLimits ? requestLimits
      : rejectedRequest ? rejectedRequest
      : explicitBlock ? 'Issue explicitly marked blocked; clear the blocked label to resume'
      : semanticBlock ? 'Planner marked task blocked; revise the task or clear the blocked label' : undefined;
    const automaticBlockCause: BlockCause | undefined = executions.some(e => e.ambiguous) ? 'dispatch'
      : unresolvedNames.length ? 'dependencies' : !criteria.length || protectedPaths || requestLimits || rejectedRequest ? 'specification'
      : semanticBlock ? 'planner' : latest?.result?.status === 'blocked' ? 'worker' : undefined;
    // Explicit links only (software-factory#324): the Factory's own branch, GitHub's closing references, or a trusted
    // `sf:meta` block naming the task. A mention in the text of a pull request links nothing. A branch name proves
    // nothing in a fork (anyone can name a branch sf/issue-72/…): only a branch of this repository counts.
    const ownBranch = (p: PullRequest) => !p.foreignHead ? p.headRefName : undefined;
    // The attempt published the pull request: on its own branch, or (a rework continues the pull request it reworks) on the
    // task's branch of an earlier attempt, which its result names.
    const publishedBy = (p: PullRequest, e: Execution) => ownBranch(p) === `sf/issue-${issue.number}/${e.input.executionId}` ||
      (!!ownBranch(p)?.startsWith(`sf/issue-${issue.number}/`) && !!e.result?.artifacts.some(a => /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)$/.exec(a)?.[1] === String(p.number)));
    const linked = snapshot.prs.filter(p => p.closingIssues.includes(issue.number) || p.metaTask === issue.number ||
      !!ownBranch(p)?.startsWith(`sf/issue-${issue.number}/`));
    const prProblems = issue.state === 'open' ? linked.filter(p => p.state === 'open').flatMap(p => (p.metaProblems ?? []).map(m => `pull request #${p.number}: ${m}`)) : [];
    const hasOpenPR = linked.some(p => p.state === 'open');
    const hasClosingMerge = linked.some(p => p.merged && p.closingIssues.includes(issue.number) &&
      (!issue.reopenedAt || (!!p.mergedAt && p.mergedAt > issue.reopenedAt)));
    const dokuAbandoned = issue.state === 'open' && dokuOrder(issue, config.manager.trustedActors) && !hasOpenPR && !hasClosingMerge &&
      !executions.some(e => e.active) && linked.some(p => p.state === 'closed' && !p.merged && executions.some(e => e.result?.status === 'success' && publishedBy(p, e)));
    // The only open pull requests are the ones the Factory published for this task's own attempts: a rework replaces them.
    const ownPRsOnly = linked.filter(p => p.state === 'open').every(p => executions.some(e => ownBranch(p) === `sf/issue-${issue.number}/${e.input.executionId}`));
    // A revised task without an attempt of its own continues the open pull request of the last attempt at an earlier text
    // when that one waited for a rework (issue #188 step 5, variant A): editing the issue no longer drops the rework.
    // Where ready is a person's grant, the revised text needs its own grant first; until then the task waits on its pull request.
    const carried = !latest && hasOpenPR && (!snapshot.readyIsGrant || hasReadyGrant(issue, config.manager.trustedActors)) ? executions.filter(e => e.input.taskVersion !== version && !e.rejected && !!e.result &&
      linked.some(p => p.state === 'open' && publishedBy(p, e))).sort((a, b) => b.at.localeCompare(a.at))[0] : undefined;
    // A rework the runtime lost (SF #458) does not end the rework: its source stays the attempt it reworked, so the next
    // start is that rework again (a conflict rework stays a conflict rework) instead of a retry from scratch.
    const lostReworkOf = latest?.infrastructure && latest.result?.error === lostRunCode ? reworkOf(latest.input) : null;
    const lostReworkSource = lostReworkOf ? executions.find(e => e.input.executionId === lostReworkOf && e.result?.status === 'success') : undefined;
    // The latest attempt failed (not for infrastructure) while the task's own pull request is still open: the rework
    // that pull request waits for is proposed again from the attempt that published it, instead of deadlocking.
    const failedLatest = !!latest?.result && ['failed', 'cancelled'].includes(latest.result.status) && !latest.infrastructure && !infrastructureFailure(latest.result.error);
    // An attempt at an earlier text counts when an attempt at the current text already reworked it (issue #188 step 5,
    // variant A): that rework failed, and its grant for the current text carries the next one (software-factory#355).
    const bridges = (e: Execution) => executions.some(x => x.input.taskVersion === version && reworkOf(x.input) === e.input.executionId);
    const publisher = failedLatest && hasOpenPR ? executions.filter(e => e !== latest && (e.input.taskVersion === version || bridges(e)) && !e.rejected && e.result?.status === 'success' &&
      linked.some(p => p.state === 'open' && publishedBy(p, e)) &&
      events.some(ev => ev.data.type === 'merge_changes_requested' && ev.data.executionId === e.input.executionId)).sort((a, b) => b.at.localeCompare(a.at))[0] : undefined;
    const source = lostReworkSource ?? latest ?? carried;
    const failedValidation = source?.runtime?.validation;
    // The broker's merge review asked for changes to the pull request this very attempt published (and it is still open).
    // Or its branch conflicts with the base (cause conflict): the same rework, which resolves the conflict on the current base.
    // An attempt that ended blocked by its failed validation is no review's subject, but the ops agent may order a rework of it
    // (software-factory#489): only such an order counts for it.
    const blockedByChecks = source?.result?.status === 'blocked' && failedValidation?.status === 'failed' && failedValidation.reason === 'CHECK_FAILED';
    // A merge conflict of such an attempt's pull request gets its conflict rework (software-factory#495), also when its validation
    // failed for another reason (a timeout): the runtime continues any attempt blocked by a failed validation.
    const blockedByValidation = source?.result?.status === 'blocked' && failedValidation?.status === 'failed';
    const baseRequestedFor = source?.result?.status === 'success' ? source : publisher ?? (blockedByValidation ? source : undefined);
    const baseRequestedAt = baseRequestedFor && hasOpenPR ? events.findLastIndex(e => e.data.type === 'merge_changes_requested' &&
      e.data.executionId === baseRequestedFor.input.executionId && (baseRequestedFor !== source || source?.result?.status === 'success' || e.data.cause === 'conflict' ||
        (e.data.cause === 'ops' && blockedByChecks))) : -1;
    // An order of the ops agent names the attempt that published the open pull request, whatever the latest attempt's status was
    // (software-factory#579): a failed or infrastructure-failed later attempt does not matter, the run continues that branch.
    // Only an attempt at the current text: an order for an attempt at an earlier text would carry that text's grant over to the
    // revised one; that case keeps the carried path, which needs a grant for the revised text (#188 step 5, SF #355).
    const orderedAt = hasOpenPR ? events.findLastIndex(ev => { const d = ev.data; return d.type === 'merge_changes_requested' && d.cause === 'ops' &&
      executions.some(e => e.input.executionId === d.executionId && e.input.taskVersion === version && linked.some(p => p.state === 'open' && publishedBy(p, e))); }) : -1;
    // An order is spent once a run started after it (the ops rework it ordered): from then on the latest attempt decides again.
    const opsPick = orderedAt > baseRequestedAt && orderedAt > events.findLastIndex(e => e.data.type === 'intent');
    const requestedAt = opsPick ? orderedAt : baseRequestedAt;
    const orderedEvent = events[orderedAt]?.data;
    const requestedFor = opsPick && orderedEvent?.type === 'merge_changes_requested' ? executions.find(e => e.input.executionId === orderedEvent.executionId) : baseRequestedFor;
    const opsSource = opsPick && requestedFor !== latest ? requestedFor : undefined;
    const requestedEvent = events[requestedAt]?.data;
    const requestedBy = requestedEvent?.type === 'merge_changes_requested' ? requestedEvent : undefined;
    // An order that names an attempt which is no source of the open pull request at the current text is never picked, and nothing
    // else starts it (a carried order of a successful attempt is picked as requestedAt and starts as a rework): the task would wait silently (#867). It ends with a code instead.
    const lastOpsOrderAt = hasOpenPR ? events.findLastIndex(ev => ev.data.type === 'merge_changes_requested' && ev.data.cause === 'ops') : -1;
    const lastOpsOrder = events[lastOpsOrderAt]?.data;
    const opsOrderRefused = lastOpsOrder?.type === 'merge_changes_requested' && !events.slice(lastOpsOrderAt + 1).some(ev => ev.data.type === 'merge_changes_requested') && lastOpsOrderAt !== requestedAt && lastOpsOrderAt > events.findLastIndex(ev => ev.data.type === 'intent') &&
      !events.some(ev => ev.data.type === 'ops_order_refused' && ev.data.reviewKey === lastOpsOrder.reviewKey)
      ? { reviewKey: lastOpsOrder.reviewKey, executionId: lastOpsOrder.executionId,
        code: executions.find(e => e.input.executionId === lastOpsOrder.executionId)?.input.taskVersion === version ? 'OPS_ORDER_SOURCE_UNLINKED' : 'OPS_ORDER_SOURCE_OUTDATED' } : undefined;
    const requested = requestedBy?.review;
    // An order of the ops agent starts exactly one rework (software-factory#467): once a rework it ordered started after the
    // order (and was neither refused, held nor lost by the runtime), only a newer order of the agent starts another one.
    const opsOrderSpent = requestedBy?.cause === 'ops' && executions.some(e => e.opsRework && !e.rejected && !e.subscriptionHeld && !e.infrastructure &&
      events.findIndex(ev => ev.data.type === 'intent' && ev.data.input.executionId === e.input.executionId) > requestedAt);
    const repairable = source?.result?.status === 'blocked' && failedValidation?.status === 'failed' && failedValidation.reason === 'CHECK_FAILED' || !!requested;
    // Tier 3 (issue #188 step 7): after maxRetries, one rescue attempt on retryAgents when the agent owns the failure.
    const rescue = config.execution.rescue, coding = config.workers.coding;
    const rescueUsed = real.some(e => e.input.contextReferences.includes(rescueMarker));
    // A conflict is no failure of the agent: its rework never becomes the rescue attempt (it stays on workers.coding.agents).
    const agentOwned = !!source?.result && requestedBy?.cause !== 'conflict' && requestedBy?.cause !== 'ops' && (repairable || source.result.status === 'failed' && !infrastructureFailure(source.result.error) && source.result.error !== providerExhaustedCode);
    const rescueAvailable = !rescueUsed && !!rescue?.enabled && config.execution.engine === 'temporal' && !!coding && coding.enabled && !!coding.retryAgents &&
      agentOwned && attemptsUsed === config.execution.maxRetries + 1 && rescuesToday < rescue.maxPerDay;
    const baseLimit = config.execution.maxRetries + 1 + (rescueUsed || rescueAvailable ? 1 : 0);
    // Progress: the review of each attempt (the last one it got) and its blocking findings. Attempts converge when the
    // latest review has fewer blocking findings than the one before it and repeats none of the earlier ones.
    const counted = real.filter(e => !e.infrastructure);
    const reviews = counted.flatMap(e => {
      const r = events.flatMap(x => x.data.type === 'merge_changes_requested' && x.data.executionId === e.input.executionId && (x.data.cause ?? 'review') === 'review' ? [x.data.review] : []).at(-1);
      return r ? [{ execution: e, blocking: blockingOf(r) }] : [];
    });
    const lastReview = reviews.at(-1), previousReview = reviews.at(-2);
    const converging = !!requested && (requestedBy?.cause ?? 'review') === 'review' && !!lastReview && lastReview.execution === counted.at(-1) && !!previousReview &&
      previousReview.execution === counted.at(-2) && lastReview.blocking.length < previousReview.blocking.length &&
      !lastReview.blocking.some(f => reviews.slice(0, -1).some(r => r.blocking.some(g => findingKey(g) === findingKey(f))));
    const extraUsed = Math.min(maxProgressAttempts, Math.max(0, attemptsUsed - baseLimit));
    const extraDue = converging && attemptsUsed >= baseLimit && extraUsed < maxProgressAttempts && !rescueAvailable;
    const progressExtra = extraUsed + (extraDue ? 1 : 0);
    const attemptLimit = baseLimit + progressExtra;
    // An ops order (software-factory#579) starts directly: only a person's own harness:blocked, open dependencies and a text
    // without acceptance criteria (the worker contract needs at least one) stop it. Every other block, execution.rework and the
    // attempt limit do not; a run that changes nothing ends as a dead end in the ops agent.
    const opsUnblocked = !explicitBlock && !unresolvedNames.length && criteria.length > 0;
    const reworkable = (config.execution.rework || requestedBy?.cause === 'ops') && issue.state === 'open' && !dokuAbandoned && (requestedBy?.cause === 'ops' ? opsUnblocked : !blockReason) && !hasClosingMerge && ownPRsOnly && !executions.some(e => e.active) &&
      // A conflict is mechanical (software-factory#495): its rework starts whatever attempts the task used; maxConflictReworks
      // bounds it. A failed conflict rework counts as an attempt but does not stop the next one.
      repairable && (requestedBy?.cause === 'ops' ? !opsOrderSpent : requestedBy?.cause === 'conflict' ? conflictReworkAllowed : attemptsUsed < attemptLimit);
    // The review rejected the open pull request and nothing starts a rework for it: the status says so instead of "waiting for a merge".
    // A conflict, failed checks or open threads are no rejection by the review: their states keep their own reasons.
    // An ops order for an attempt blocked by its failed validation is no rejection by the review either (software-factory#489).
    const rejectedNoRework = issue.state === 'open' && !!requested && ['review', 'ops'].includes(requestedBy?.cause ?? 'review') && requestedFor?.result?.status !== 'blocked' &&
      !reworkable && !blockReason && !executions.some(e => e.active);
    const reworkReview = reworkable && (source?.result?.status === 'success' || publisher || requestedBy?.cause === 'ops' || requestedBy?.cause === 'conflict') ? requested : undefined;
    const reworkFrom = reworkable ? opsSource ?? lostReworkSource ?? (!latest ? carried : publisher) : undefined;
    // The failed attempt at the current text that reworked an attempt at an earlier text: the next rework names it, so
    // the runtime keeps its grant for the current text instead of the earlier attempt's grant (software-factory#355).
    const reworkBridge = reworkFrom && reworkFrom === publisher && latest && reworkFrom.input.taskVersion !== version ? latest : undefined;
    // An ops run of a task without an open pull request (software-factory#579): ordered after the task's latest start, started once, on a
    // new branch from the base. Not while something runs, the task is blocked (except a harness rejection it may pass once, opsUnblocked), or a refused start or a held run waits.
    const opsRunAt = events.findLastIndex(e => e.data.type === 'ops_run_requested');
    const opsRunData = events[opsRunAt]?.data;
    const opsRunOrder = issue.state === 'open' && !hasOpenPR && !hasClosingMerge && !dokuAbandoned && opsUnblocked && !executions.some(e => e.active) && opsRunAt >= 0 &&
      opsRunAt > events.findLastIndex(e => e.data.type === 'intent') && !refusal?.waiting && !(subscriptionApproval && !subscriptionApproval.approved) &&
      config.execution.engine === 'temporal';
    // An order of the ops agent starts its one run even on a held loop: the agent decided that run with the loop in view.
    // At most one run per held loop (#676): where the latest completed run already was an ops run and the loop holds again, that run ended the
    // same way and the order is spent; the task stays held until the input changes.
    const opsOrdered = (!!opsRunOrder || (!!reworkReview && requestedBy?.cause === 'ops')) && !(loop && completed.at(-1)?.opsRework);
    // A task whose retry budget is spent gets no further run anyway: its status keeps saying so instead of naming a loop.
    const budgetSpent = !reworkable && !rescueAvailable && !!latest?.result && !infrastructureFailure(latest.result.error) && attemptsUsed >= attemptLimit;
    const held = loop && !opsOrdered && !budgetSpent ? loop : undefined;
    let desiredStatus: Status = issueStatus(issue) ?? 'backlog';
    if (issue.state === 'closed') desiredStatus = 'done';
    else if (explicitBlock) desiredStatus = 'blocked';
    else if (issueStatus(issue) === 'done') desiredStatus = 'backlog';
    else if (executions.some(e => e.active)) desiredStatus = executions.some(e => e.ambiguous) ? 'blocked' : executions.some(e => e.runtime?.phase === 'awaiting-approval') ? 'awaiting-approval' : 'running';
    else if (hasClosingMerge || dokuAbandoned) desiredStatus = 'done';
    // A task that only waits for its dependencies keeps a person's ready grant (SF #319): the label stays, the start is
    // denied while the dependencies are open, and the task starts on that grant once they are closed. Moving it to
    // blocked would take the label off and revoke the grant (READY_APPROVAL_REVOKED), although nobody withdrew it.
    else if (blockReason && unresolvedNames.length && snapshot.readyIsGrant && hasReadyGrant(issue, config.manager.trustedActors) && !hasOpenPR && !latest) desiredStatus = 'ready';
    else if (blockReason) desiredStatus = 'blocked';
    // A rework of revised text runs on a grant for that text (issue #188 step 5): the label stays until the rework started.
    // A rework from the attempt that published the open pull request (same task version) is covered by that attempt's
    // grant: it never moves the task to ready, so the Manager does not grant it itself (software-factory#355).
    else if (reworkable) desiredStatus = reworkFrom && reworkFrom !== publisher && reworkFrom !== opsSource && snapshot.readyIsGrant ? 'ready' : 'failed';
    // Where ready is a person's grant, a fresh grant on a task whose last attempt failed is what admits the retry.
    // The Manager must leave that label alone until the retry has started; replacing it with `failed` would
    // consume the grant it is waiting for.
    else if (snapshot.readyIsGrant && hasReadyGrant(issue, config.manager.trustedActors) && !hasOpenPR && latest?.result &&
      ['failed', 'cancelled'].includes(latest.result.status) && attemptsUsed < attemptLimit) desiredStatus = 'ready';
    else if (latest?.result) desiredStatus = ({ success: 'awaiting-pr', failed: 'failed', cancelled: 'failed', blocked: 'blocked', needs_approval: 'awaiting-approval' } as const)[latest.result.status];
    else if (hasOpenPR) desiredStatus = 'awaiting-pr';
    // A runnable task rests in ready. Where ready is a person's grant, the Manager leaves the label to that
    // person: the task rests in backlog until the grant is there, and a grant that is present always wins.
    else if (snapshot.readyIsGrant) { if (['backlog', 'ready', 'blocked', 'awaiting-pr'].includes(desiredStatus)) desiredStatus = hasReadyGrant(issue, config.manager.trustedActors) ? 'ready' : 'backlog'; }
    else if (['backlog', 'blocked', 'awaiting-pr'].includes(desiredStatus)) desiredStatus = 'ready';
    const openFollowups = snapshot.issues.filter(i => i.state === 'open' && followupOrigin(i.body) === issue.number).map(i => i.number);
    const ownParts = issue.state === 'open' ? [...splitPartsOf(issue.number, snapshot.issues).values()].map(i => i.number) : [];
    const split = ownParts.length ? splitComplete(issue.number, snapshot.issues) : null;
    const previousPart = issue.state === 'open' ? waitsForPart(issue, snapshot.issues) : null;
    const member = stackOf(issue);
    // The attempt whose pull request a conflict event of the merge pass is honoured for: the merge pass journals none for another.
    const conflictReworkFor = requestedFor && hasOpenPR ? requestedFor.input.executionId : undefined;
    return { issue, version, status: issueStatus(issue) ?? 'backlog', desiredStatus, events, executions, latest, attemptsUsed, conflictReworks, conflictReworkAllowed, ...(conflictReworkFor ? { conflictReworkFor } : {}), opsReworks, ...(opsOrderRefused ? { opsOrderRefused } : {}), ...(opsRunOrder ? { opsRun: { ...(opsRunData?.type === 'ops_run_requested' && opsRunData.opsContext ? { context: opsRunData.opsContext } : {}) } } : {}), ...(rejectedNoRework ? { rejectedNoRework, ...(requestedBy ? { rejectedHead: requestedBy.head } : {}) } : {}), nextAttempt, attemptLimit,
      ...(rescueAvailable ? { rescueDue: true } : {}),
      ...(reviews.length > 1 ? { progress: reviews.map(r => r.blocking.length) } : {}), ...(progressExtra ? { progressExtra } : {}),
      ...(refusal ? { refusal } : {}), ...(held ? { loop: held } : {}), ...(loop ? { loopDetected: loop } : {}), inputNow: currentInput, ...(subscriptionApproval ? { subscriptionApproval } : {}), openFollowups, ...(split ? { splitParts: split.parts.map(i => i.number) } : ownParts.length ? { splitPending: ownParts } : {}),
      ...(previousPart ? { waitsForPart: previousPart.number } : {}),
      blocked: !!blockReason, blockReason, opsUnblocked, automaticBlockCause: reworkable && automaticBlockCause === 'worker' ? undefined : automaticBlockCause, hasOpenPR, hasClosingMerge, ...(dokuAbandoned ? { dokuAbandoned } : {}), criteria, dependsOn: deps, metaProblems: [...metaProblems, ...prProblems], reworkable,
      ...(reworkReview ? { reworkReview, reworkCause: requestedBy?.cause ?? 'review', ...(requestedBy?.cause === 'ops' && requestedBy.opsContext ? { reworkContext: requestedBy.opsContext } : {}) } : {}), ...(reworkFrom ? { reworkFrom } : {}), ...(reworkBridge ? { reworkBridge } : {}),
      ...(member ? { stack: member.origin } : {}) };
  });
  // One part of a stack at a time: the stack branch never moves under a run, and each part builds on the ones before it.
  for (const task of tasks) {
    if (task.stack === undefined || task.issue.state !== 'open') continue;
    const busy = tasks.find(t => t !== task && t.stack === task.stack && t.issue.state === 'open' && (t.hasOpenPR || t.executions.some(e => e.active)));
    if (busy && !task.hasOpenPR && !task.executions.some(e => e.active)) task.stackWaits = busy.issue.number;
  }
  return tasks;
}
