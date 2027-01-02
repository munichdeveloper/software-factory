import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { attemptAgents, type Config } from '../config/index.js';
import type { GitHubPort } from '../github/port.js';
import { hash } from '../state/identity.js';
import { policyVersion } from '../policies/engine.js';
import { authorizeDelegation } from '../workers/execute-delegation.js';
import { decodeEvent } from '../state/events.js';
import { readFrozenIssue } from '../state/frozen-text.js';
import { workerResultSchema, type WorkerInput, type WorkerResult } from '../workers/contract.js';
import { RuntimeStore, type StoredRun } from './store.js';
import { NoChangesOnContinuation, type PublicationGate } from './publisher.js';
import { decisionRefusedArtifact, decisionRefusedSummary, decisionReport, opsDecisionOf, writeOpsDecision, type OpsDecisionBlock, type OpsDecisionProblem } from './ops-decision.js';
import { admissionCode, admissionSchema, codingRouteSchema, RuntimeAdmissionRejected, snapshotSchema, workflowId, type Admission, type RunSnapshot, type RuntimeObservation, type RuntimeRelease, type RuntimeState, type WorkerRuntimePort } from './contract.js';
import { executorWrapperMatches, type CodingExecutionPort } from './coding-executor.js';
import type { CodingArtifact } from '../workers/coding.js';
import type { ReadyApproval } from './contract.js';
import { bindValidation, type ValidationPlan, type ValidationReport } from './validation-contract.js';
import { opsOrdered, opsRework, opsReworkMarker, opsRunMarker, opsRunOfTask, retryOf, reworkOf } from './coding-context.js';
import { recordOpsAudit, untrustedSummary } from './ops-audit.js';
import { subscriptionApprovalCode, subscriptionApprovalSummary } from '../state/subscription-approval.js';
import { dependenciesFailureCode, dependenciesFailureSummary, harnessRejectedCode, harnessRejectedSummary, infrastructureFailureCode, infrastructureFailureSummary, lostRunCode, providerExhaustedCode, providerExhaustedSummary } from '../state/reconstruct.js';
import { blockedOnProtectedPath } from '../state/protected-paths.js';
import { stackBranch, stackBranchOrigin, stackOf } from '../state/stack.js';
import { accountOf, chatgptBusyCode, chatgptBusyReason, providerHoldCode, waitsForChatgpt, type AccountMark, type HoldDecision } from './provider-hold.js';
import type { ChatgptPort } from './codex-wiring.js';

export interface RuntimeRepository {
  repositoryId: number; repository: string; release: RuntimeRelease; retainedReleases?: RuntimeRelease[]; requireHumanGate: boolean;
  /** How long a run of a retained release may stay open before the broker ends it (software-factory#102). */
  retainedRunMs?: number;
  baseRef?: string; executorWorkflow?: string; issueNumbers?: number[]; allowedPaths?: string[];
  readyApproval?(issueNumber: number, expected?: ReadyApproval, rework?: ReadyApproval): Promise<ReadyApproval>;
  /** The `managed-label` grant of a task (autonomy.startGrant); used instead of readyApproval where configured. */
  managedApproval?(issueNumber: number): Promise<ReadyApproval>;
  validationPlan?(): Promise<ValidationPlan>;
  github: GitHubPort; config(): Promise<Config>; baseSha(): Promise<string>;
  /**
   * The head of the stack branch `branch` (sf/stack-<origin>), created from the default branch where it is missing.
   * Without it stack parts run on the default branch as before (an older broker binding).
   */
  stackRef?(branch: string): Promise<string>;
  /** The executor workflow file at the current base, or null where it is missing. */
  executorWrapper?(): Promise<string | null>;
  /** Whether the current base still contains `sha`, i.e. the base only moved forward. Without it any move is stale. */
  baseContains?(sha: string): Promise<boolean>;
  /**
   * The provider hold of coding runs (SF #393): whether every account of a start's agents is used up. Without it no start
   * is held for its providers.
   */
  providerHold?(accounts: AccountMark[]): Promise<HoldDecision>;
  /** The lease of the ChatGPT subscription; without it (no ChatGPT login) no start waits for it. */
  chatgpt?: ChatgptPort;
  /** Whether the Factory's own daily cap of subscription runs is reached (FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY). */
  subscriptionCapped?(): Promise<boolean>;
  coding?: { executor: CodingExecutionPort; publish(snapshot: RunSnapshot, binding: string, artifact: CodingArtifact, createdAt: string, validation?: ValidationReport, gate?: PublicationGate): Promise<{ url: string; number?: number; head?: string; audit?: PublicationAudit }> };
}
/** How a publication went, for the ops audit log: the branch and whether it continued the pull request, opened a new one or replaced another. */
export interface PublicationAudit { branch: string; mode: 'continued' | 'opened' | 'replaced'; replacedPullRequest: number | null }
/** The publication gate's refusal: the ops run's change stays unpublished. */
class DecisionRefused extends Error { constructor(readonly problem: OpsDecisionProblem) { super('OPS_DECISION_REFUSED'); } }
export const retainedExpired = 'RETAINED_RELEASE_EXPIRED';
/**
 * Worker releases whose strict input schema predates the issue title (software-factory#484): 0.34.0 (pinned) and 0.33.0
 * (previous). The broker builds from main, so it admitted titles these workers refuse at their first activity
 * (`Unrecognized key: "title"`), and every start failed. Their snapshot leaves the title out: the run starts, and its
 * pull request keeps the earlier naming (the publisher's legacy path). A release that knows the title is not listed.
 */
const releasesWithoutTitle: ReadonlySet<string> = new Set(['0c4558e9641369ed4ea9ac89abd1ced2d4ecc021', '4762da1e0a4598196ac764d002d91e745a93bece']);
/** The worker input as the bound release's worker accepts it. */
export function inputFor(release: RuntimeRelease, input: WorkerInput): WorkerInput {
  if (!releasesWithoutTitle.has(release.factorySha) || input.title === undefined) return input;
  const rest = { ...input }; delete rest.title;
  return rest;
}
/** The admission as the bound release's worker accepts it. */
export function admissionFor(release: RuntimeRelease, admission: Admission): Admission {
  const input = inputFor(release, admission.input);
  return input === admission.input ? admission : { ...admission, input };
}
/** Codes raised before the executor run was dispatched: nothing ran in the repository. */
const notDispatched = ['EXECUTOR_WRAPPER_RELEASE_MISMATCH', 'CODING_NOT_AUTHORIZED', 'REPOSITORY_ID_MISMATCH', 'EXECUTOR_REF_CONFLICT',
  'EXECUTOR_REQUEST_LIMIT', 'EXECUTOR_RUN_SCAN_LIMIT', 'MULTIPLE_EXECUTOR_RUNS', 'EXECUTOR_RUN_CONFLICT', 'CODING_EXECUTOR_UNAVAILABLE'];
/**
 * The fixed list of dispatch refusals: codes `poll` raises before it reaches any executor run of this execution (the
 * wrapper check and the checks before it). Codes that only arise once runs exist (MULTIPLE_EXECUTOR_RUNS,
 * EXECUTOR_RUN_CONFLICT, EXECUTOR_RUN_SCAN_LIMIT) and limits of the task itself are not refusals.
 */
const dispatchRefusals = ['EXECUTOR_WRAPPER_RELEASE_MISMATCH', 'CODING_NOT_AUTHORIZED', 'REPOSITORY_ID_MISMATCH', 'CODING_EXECUTOR_UNAVAILABLE'];
const hints: Record<string, string> = {
  EXECUTOR_WRAPPER_RELEASE_MISMATCH: 'The executor workflow in the repository pins a different Factory release than the runtime; roll the repository out to the runtime release through the SF Manager.',
  STALE_SNAPSHOT: 'The configuration, policy, base branch or runtime release changed while the run was in progress.',
  DELEGATION_REVOKED: 'The task or its delegation changed while the run was in progress.',
  READY_APPROVAL_CHANGED: 'The ready grant changed while the run was in progress.',
  BROKER_REJECTED_OR_UNAVAILABLE: 'The runtime broker was unreachable or refused the call without a reason.',
  CODING_EXECUTOR_DEADLINE: 'The executor run did not deliver a result before the deadline.',
  RETAINED_RELEASE_EXPIRED: 'The run was admitted on the previous runtime release and outlived its retention after a host rollout; a retry runs on the current release.',
};
/** The fixed code a failed workflow ended with: the innermost error code of its failure, or the Temporal status. */
export async function workflowFailure(handle: { result(): Promise<unknown> }, status: 'failed' | 'timed_out'): Promise<string> {
  if (status === 'timed_out') return 'WORKFLOW_TIMED_OUT';
  try { await handle.result(); } catch (error) {
    let code: string | undefined, current: unknown = error;
    for (let depth = 0; current && depth < 8; depth++) {
      if (current instanceof Error && /^[A-Z][A-Z0-9_]{1,63}$/.test(current.message)) code = current.message;
      if (current && typeof current === 'object' && 'type' in current && current.type === 'TIMEOUT_TYPE_HEARTBEAT') code ??= 'ACTIVITY_HEARTBEAT_TIMEOUT';
      current = current instanceof Error ? current.cause : undefined;
    }
    if (code) return code;
  }
  return lostRunCode;
}
function failedResult(snapshot: RunSnapshot, code: string): WorkerResult {
  const input = snapshot.admission.input, before = notDispatched.includes(code);
  const summary = `${before ? 'dispatch_failed: the executor run was not dispatched' : 'The run stopped before a result was committed'} (${code}).${hints[code] ? ` ${hints[code]}` : ''}`;
  return workerResultSchema.parse({ contractVersion: '1.0', executionId: input.executionId, issueNumber: input.issueNumber, status: 'failed',
    summary, artifacts: [], error: code, proposedActions: [] });
}
export class RuntimeController implements WorkerRuntimePort {
  constructor(private repo: RuntimeRepository, private store: RuntimeStore, private temporal: Client) {}
  get issueTitles() { return !releasesWithoutTitle.has(this.repo.release.factorySha); }
  async deployment() {
    const release = this.repo.release;
    const result = await this.temporal.workflow.execute('factoryHealth', {
      workflowId: `sf-health-${this.repo.repositoryId}-${randomUUID()}`, taskQueue: release.taskQueue,
      args: [], workflowExecutionTimeout: '10 seconds',
      versioningOverride: { pinnedTo: { deploymentName: release.deploymentName, buildId: release.buildId } },
    });
    if (result !== 'sf-runtime-ready-v1') throw new Error('WORKER_READINESS_FAILED');
    return { version: 1, repositoryId: this.repo.repositoryId, repository: this.repo.repository, release,
      executorWorkflow: this.repo.executorWorkflow ?? 'factory-temporal-executor.yml',
      baseRef: this.repo.baseRef ?? null, issueNumbers: this.repo.issueNumbers ?? null,
      approvalMode: this.repo.readyApproval ? 'ready-label' : 'manual', requireHumanGate: this.repo.requireHumanGate,
      validationEnabled: !!this.repo.validationPlan, workerReady: true as const, checkedAt: new Date().toISOString() };
  }
  /**
   * The attempt a rework continues, from the broker's own records: same task and version, ended blocked by a failed
   * validation, or published as a success whose pull request the merge review asked to change (journaled on the task). Its ready grant, where one admitted it, carries over to the rework.
   */
  private async reworked(input: { issueNumber: number; taskVersion: string; contextReferences: string[] }, previousId = reworkOf(input)): Promise<StoredRun | null> {
    if (!previousId) return this.retried(input);
    const previous = await this.store.get(this.repo.repositoryId, previousId);
    if (!previous || previous.snapshot.admission.input.issueNumber !== input.issueNumber) throw new Error('REWORK_SOURCE_INVALID');
    const validation = (await this.store.validation(this.repo.repositoryId, previousId))?.status;
    const failedValidation = previous.result?.status === 'blocked' && validation === 'failed';
    const reviewed = !failedValidation && previous.result?.status === 'success' && validation !== 'failed' && await this.changesRequested(input.issueNumber, previousId);
    // An ops run (#855) continues any ended attempt of the task, however it ended (failed, cancelled): the Manager continues the open pull
    // request of the attempt where there is one, else the run starts from the base. Other causes keep the check above.
    const opsContinued = opsRework(input) && previous.terminal && previous.snapshot.admission.input.taskVersion === input.taskVersion;
    if (!failedValidation && !reviewed && !opsContinued) throw new Error('REWORK_SOURCE_INVALID');
    // A rework continues an attempt at the same text: a task keeps the text it was started with (state/frozen-text.ts).
    if (previous.snapshot.admission.input.taskVersion !== input.taskVersion) throw new Error('REWORK_SOURCE_INVALID');
    return previous;
  }
  /** The Manager journaled on the task that it cancelled exactly this attempt for its time limit. */
  private async timeoutCancelled(issueNumber: number, executionId: string) {
    const trusted = (await this.repo.config()).manager.trustedActors;
    return (await this.repo.github.comments(issueNumber)).some(c => { const e = decodeEvent(c, trusted); return e?.data.type === 'timeout_cancelled' && e.data.executionId === executionId; });
  }
  /** The merge review journaled on the task that it asked for changes to exactly this attempt's pull request. */
  private async changesRequested(issueNumber: number, executionId: string) {
    const trusted = (await this.repo.config()).manager.trustedActors;
    return (await this.repo.github.comments(issueNumber)).some(c => { const e = decodeEvent(c, trusted); return e?.data.type === 'merge_changes_requested' && e.data.executionId === executionId; });
  }
  /**
   * The attempt a retry repeats: same task and version, ended without a cancellation, either failed or stopped before it
   * committed a result. Its ready grant, where one admitted it, carries over, so an infrastructure failure needs no new
   * label (software-factory#93). A person's cancellation, unlabel or new grant still ends that grant.
   */
  private async retried(input: { issueNumber: number; taskVersion: string; contextReferences: string[] }): Promise<StoredRun | null> {
    const previousId = retryOf(input);
    if (!previousId) return null;
    const previous = await this.store.get(this.repo.repositoryId, previousId);
    const ops = opsRunOfTask(input);
    if (!previous || previous.snapshot.admission.input.issueNumber !== input.issueNumber || previous.snapshot.admission.input.taskVersion !== input.taskVersion ||
      !previous.terminal && !(ops && previous.cancelled) || previous.result && previous.result.status !== 'failed' && !ops) throw new Error('RETRY_SOURCE_INVALID');
    // A cancelled attempt keeps no grant (a person's cancellation ends it). An ops run (software-factory#579) may continue one the
    // Manager cancelled for its time limit, as journaled on the task: that cancellation is the Factory's, not a person's.
    if (previous.cancelled && !(ops && await this.timeoutCancelled(input.issueNumber, previousId))) throw new Error('RETRY_SOURCE_INVALID');
    return previous;
  }
  private scope(number: number) { if (this.repo.issueNumbers && !this.repo.issueNumbers.includes(number)) throw new Error('ISSUE_OUTSIDE_RUNTIME_SCOPE'); }
  private async current(snapshot: RunSnapshot) {
    const config = await this.repo.config();
    if (snapshot.validationPlan && !this.repo.validationPlan) throw new Error('VALIDATION_MODE_CHANGED');
    const ready = await this.readyGrant(config);
    if (Boolean(ready) !== Boolean(snapshot.readyApproval)) throw new Error('APPROVAL_MODE_CHANGED');
    if (snapshot.readyApproval) {
      if (snapshot.requireHumanGate || !ready || hash(await ready(snapshot.admission.input.issueNumber, snapshot.readyApproval, (await this.reworked(snapshot.admission.input))?.snapshot.readyApproval)) !== hash(snapshot.readyApproval)) throw new Error('READY_APPROVAL_CHANGED');
    }
    if (this.repo.repositoryId !== snapshot.repositoryId || this.repo.repository !== snapshot.repository || (await this.base(snapshot.admission.input.issueNumber, config)) !== snapshot.baseRef || this.repo.executorWorkflow !== snapshot.executorWorkflow || hash(this.repo.allowedPaths ?? null) !== hash(snapshot.allowedPaths ?? null) ||
      ![this.repo.release, ...(this.repo.retainedReleases ?? [])].some(r => hash(r) === hash(snapshot.release)) || config.execution.engine !== 'temporal' ||
      hash(config) !== snapshot.configHash || policyVersion(config) !== snapshot.admission.policyHash || !await this.baseCurrent(snapshot)) throw new Error('STALE_SNAPSHOT');
    const auth = await authorizeDelegation(this.repo.github, config, snapshot.admission.input.issueNumber, snapshot.admission.input.executionId);
    if (auth.cancelled || hash(inputFor(snapshot.release, auth.input)) !== hash(snapshot.admission.input)) throw new Error('DELEGATION_REVOKED');
    return config;
  }
  // Work merged into the default branch while a run waits or works does not invalidate it: the pull request is built on
  // the frozen base and its checks run against the current branch. A rewritten base, or any move of an explicitly
  // frozen base ref, still does. Config and policy changes are caught separately through their hashes.
  private async baseCurrent(snapshot: RunSnapshot) {
    // A stack branch moves only when a part of the stack merges, and parts run one at a time: any move invalidates.
    if (snapshot.baseRef && stackBranchOrigin(snapshot.baseRef) !== null && this.repo.stackRef) return await this.repo.stackRef(snapshot.baseRef) === snapshot.baseSha;
    if (await this.repo.baseSha() === snapshot.baseSha) return true;
    return !snapshot.baseRef && !!this.repo.baseContains && await this.repo.baseContains(snapshot.baseSha);
  }
  /**
   * The branch a task's runs build on: the repository's fixed base ref where one is configured, else the stack branch
   * of a stack part (state/stack.ts), else the default branch (undefined).
   */
  private async base(issueNumber: number, config?: Config): Promise<string | undefined> {
    if (this.repo.baseRef || !this.repo.stackRef) return this.repo.baseRef;
    const member = stackOf(await readFrozenIssue(this.repo.github, (config ?? await this.repo.config()).manager.trustedActors, issueNumber));
    return member ? stackBranch(member.origin) : undefined;
  }
  get readyIsGrant() { return !!this.repo.readyApproval; }
  /** The grant check, where this repository is registered with the ready label as grant: per its configuration the ready label, the managed label or none. */
  private async readyGrant(config?: Config) {
    if (!this.repo.readyApproval) return undefined;
    const mode = (config ?? await this.repo.config()).autonomy.startGrant;
    if (mode === 'none') return undefined;
    if (mode === 'managed-label') {
      const managed = this.repo.managedApproval;
      if (!managed) throw new Error('MANAGED_GRANT_UNSUPPORTED');
      return (issueNumber: number) => managed.call(this.repo, issueNumber);
    }
    return this.repo.readyApproval.bind(this.repo);
  }
  async refusalCleared(code: string): Promise<boolean> {
    if (code === 'EXECUTOR_WRAPPER_RELEASE_MISMATCH') return this.executorWrapperCurrent();
    if (code !== 'UNKNOWN_WORKER_DEPLOYMENT_VERSION') return false;
    const { deploymentName, buildId } = this.repo.release;
    const info = (await this.temporal.workflowService.describeWorkerDeploymentVersion({ namespace: this.temporal.options.namespace,
      deploymentVersion: { deploymentName, buildId } })).workerDeploymentVersionInfo;
    return info?.deploymentVersion?.deploymentName === deploymentName && info.deploymentVersion.buildId === buildId;
  }
  /**
   * The release a new start runs on: the current one when the repository's executor wrapper pins it, else a retained
   * (previous) release the wrapper pins, so a host pin does not refuse starts until the repository is rolled out
   * (software-factory#894). Null when the wrapper matches none of them.
   */
  async startRelease(): Promise<RuntimeRelease | null> {
    const coding = this.repo.coding && this.repo.executorWrapper ? (await this.repo.config()).workers.coding : false;
    if (!(coding && coding.enabled && this.repo.executorWrapper)) return this.repo.release;
    const wrapper = await this.repo.executorWrapper(), validated = !!this.repo.validationPlan;
    return [this.repo.release, ...(this.repo.retainedReleases ?? [])].find(r => executorWrapperMatches(wrapper, r.factorySha, r.harnessSha, validated)) ?? null;
  }
  async executorWrapperCurrent(): Promise<boolean> {
    return await this.startRelease() !== null;
  }
  /**
   * The provider hold (SF #393): when every account of the agents this start would use (workers.coding.agents, or
   * retryAgents for an escalated attempt, and the router's candidates) is used up or capped, the start is refused before
   * an intent exists, so it costs no attempt; once per interval one start runs as the probe.
   */
  private async providerHeld(start: { escalate?: boolean; released?: boolean }) {
    if (!this.repo.providerHold || !this.repo.coding) return;
    const config = await this.repo.config(), coding = config.workers.coding;
    if (!coding || !coding.enabled) return;
    const listed = attemptAgents(coding, !!start.escalate);
    const routed = !start.escalate && config.router?.enabled ? config.router.coding?.candidates ?? [] : [];
    // An approved run beyond the daily cap takes the subscription although the cap is reached.
    const capped = !start.released && listed.some(a => a.credential && a.agent === 'claude') && await this.repo.subscriptionCapped?.().catch(() => false) === true;
    const marks = listed.map(a => ({ account: accountOf(a), ...(a.credential && a.agent === 'claude' && capped ? { capped: true } : {}) }));
    const decision = await this.repo.providerHold([...marks, ...routed.map(c => ({ account: accountOf(c) }))]);
    if (decision.held && !decision.probe) throw new RuntimeAdmissionRejected(providerHoldCode, decision.reason);
    // Only the listed agents reach the request, so only they can take over from a busy ChatGPT subscription.
    const chatgpt = this.repo.chatgpt;
    if (chatgpt && waitsForChatgpt(marks, account => chatgpt.skipped(account)) && await chatgpt.inUse()) {
      chatgpt.waiting();
      throw new RuntimeAdmissionRejected(chatgptBusyCode, chatgptBusyReason);
    }
  }
  async preflight(issueNumber: number, previousExecutionId?: string, start: { escalate?: boolean; released?: boolean } = {}): Promise<void> {
    try {
      this.scope(issueNumber);
      // The broker dispatches only an executor workflow that pins its own release. Refused here, before an intent
      // exists, a release skew between runtime host and repository costs no attempt (software-factory#93).
      if (!await this.executorWrapperCurrent()) throw new Error('EXECUTOR_WRAPPER_RELEASE_MISMATCH');
      const ready = await this.readyGrant();
      if (ready) {
        const previous = previousExecutionId ? await this.store.get(this.repo.repositoryId, previousExecutionId) : null;
        await ready(issueNumber, undefined, previous?.snapshot.admission.input.issueNumber === issueNumber ? previous.snapshot.readyApproval : undefined);
      }
    } catch (error) { const code = admissionCode(error); throw code ? new RuntimeAdmissionRejected(code) : error; }
    await this.providerHeld(start);
  }
  async start(value: Admission): Promise<RuntimeObservation> {
    const admission = admissionSchema.parse(value), id = admission.input.executionId;
    this.scope(admission.input.issueNumber);
    if (admission.input.repository !== this.repo.repository) throw new Error('REPOSITORY_MISMATCH');
    await this.store.locked(this.repo.repositoryId, id, async () => {
      let stored = await this.store.get(this.repo.repositoryId, id);
      const fitted = admissionFor(stored?.snapshot.release ?? this.repo.release, admission);
      if (stored) {
        // A run stored before the title was left out still matches its own admission.
        if (hash(stored.snapshot.admission) !== hash(fitted) && hash(stored.snapshot.admission) !== hash(admission)) throw new Error('ADMISSION_CONFLICT');
      } else try {
        const config = await this.repo.config();
        if (policyVersion(config) !== admission.policyHash || config.execution.engine !== 'temporal') throw new Error('POLICY_MISMATCH');
        const ready = await this.readyGrant(config);
        const comments = await this.repo.github.comments(admission.input.issueNumber);
        const intent = comments.map(c => decodeEvent(c, config.manager.trustedActors)).find(e => e?.data.type === 'intent' && e.data.input.executionId === id);
        if (intent?.data.type !== 'intent' || intent.data.actionId !== admission.actionId) throw new Error('NO_MATCHING_INTENT');
        await this.reworked(admission.input);
        const release = await this.startRelease();
        if (!release) throw new Error('EXECUTOR_WRAPPER_RELEASE_MISMATCH');
        const admitted = admissionFor(release, admission);
        const baseRef = await this.base(admission.input.issueNumber, config);
        const stacked = !!baseRef && baseRef !== this.repo.baseRef && !!this.repo.stackRef;
        const snapshot = snapshotSchema.parse({ version: 1, repositoryId: this.repo.repositoryId, repository: this.repo.repository,
          release, admission: admitted, baseSha: stacked ? await this.repo.stackRef!(baseRef) : await this.repo.baseSha(), specHash: admission.input.taskVersion,
          ...(baseRef ? { baseRef } : {}), ...(this.repo.executorWorkflow ? { executorWorkflow: this.repo.executorWorkflow } : {}),
          ...(this.repo.allowedPaths ? { allowedPaths: this.repo.allowedPaths } : {}),
          ...(ready ? { readyApproval: await ready(admission.input.issueNumber, undefined, (await this.reworked(admission.input))?.snapshot.readyApproval) } : {}),
          ...(admission.input.worker === 'codex' && this.repo.validationPlan ? { validationPlan: await this.repo.validationPlan() } : {}),
          configHash: hash(config), requireHumanGate: this.repo.requireHumanGate });
        await this.current(snapshot);
        const info = (await this.temporal.workflowService.describeWorkerDeploymentVersion({ namespace: this.temporal.options.namespace,
          deploymentVersion: { deploymentName: snapshot.release.deploymentName, buildId: snapshot.release.buildId } })).workerDeploymentVersionInfo;
        if (info?.deploymentVersion?.deploymentName !== snapshot.release.deploymentName || info.deploymentVersion.buildId !== snapshot.release.buildId) {
          throw new Error('UNKNOWN_WORKER_DEPLOYMENT_VERSION');
        }
        stored = await this.store.insert(snapshot, hash(snapshot), workflowId(this.repo.repositoryId, id));
      } catch (error) {
        // Nothing is persisted or started before the insert: a policy code here is a definite rejection.
        const code = admissionCode(error); throw code ? new RuntimeAdmissionRejected(code) : error;
      }
      if (!stored.runId) {
        if (stored.cancelled) throw new Error('ADMISSION_CANCELLED');
        await this.current(stored.snapshot);
        try {
          const handle = await this.temporal.workflow.start('factoryExecution', { workflowId: stored.workflowId,
            taskQueue: stored.snapshot.release.taskQueue, args: [stored.snapshot, stored.binding],
            versioningOverride: { pinnedTo: { deploymentName: stored.snapshot.release.deploymentName, buildId: stored.snapshot.release.buildId } },
            workflowIdReusePolicy: 'REJECT_DUPLICATE', workflowExecutionTimeout: '30 days' });
          await this.store.started(this.repo.repositoryId, id, handle.firstExecutionRunId);
        } catch (error) {
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
          // A lost start response is reconciled with immutable workflow input, not just a matching name.
          const handle = this.temporal.workflow.getHandle(stored.workflowId), history = await handle.fetchHistory();
          const first = history.events?.find(e => e.workflowExecutionStartedEventAttributes)?.workflowExecutionStartedEventAttributes;
          const payload = first?.input?.payloads?.[1];
          if (!payload?.data || JSON.parse(Buffer.from(payload.data).toString('utf8')) !== stored.binding) throw new Error('WORKFLOW_BINDING_CONFLICT', { cause: error });
          await this.store.started(this.repo.repositoryId, id, (await handle.describe()).runId);
        }
      }
    });
    return (await this.observations([id]))[0]!;
  }
  async observations(ids: string[]): Promise<RuntimeObservation[]> {
    const result: RuntimeObservation[] = [];
    for (const id of ids) {
      const row = await this.store.get(this.repo.repositoryId, id);
      if (!row) continue;
      this.scope(row.snapshot.admission.input.issueNumber);
      if (!row.runId) { if (!row.cancelled) result.push(await this.start(row.snapshot.admission)); continue; }
      const handle = this.temporal.workflow.getHandle(row.workflowId, row.runId), description = await handle.describe();
      const status: RuntimeObservation['status'] = description.status.name === 'RUNNING' ? 'running' : description.status.name === 'COMPLETED' ? (row.cancelled ? 'cancelled' : 'completed')
        : description.status.name === 'CANCELLED' ? 'cancelled' : description.status.name === 'TIMED_OUT' ? 'timed_out' : 'failed';
      let state: RuntimeState = { phase: row.cancelled ? 'cancelled' : row.result ? 'completed' : 'starting', binding: row.binding, result: row.result };
      if (status === 'running') state = await handle.query<RuntimeState>('factoryState');
      if (state.binding !== row.binding) throw new Error('WORKFLOW_BINDING_CONFLICT');
      if (status !== 'running') await this.store.terminal(this.repo.repositoryId, id);
      // Only a blocked result needs explaining; its small validation report says which checks failed.
      const report = row.result?.status === 'blocked' && row.snapshot.validationPlan ? await this.store.validation(this.repo.repositoryId, id) : null;
      // A run that failed without committing a result says why, instead of the Manager's generic failure (software-factory#93).
      const stopped = !row.result && (status === 'failed' || status === 'timed_out') ? failedResult(row.snapshot, await workflowFailure(handle, status)) : null;
      // Facts only the runtime has: the workflow ended without any stored worker result, with a code of the fixed list of
      // dispatch refusals, and no dispatch was ever claimed (not even one without a receipt). Nothing ran, so the Manager
      // does not count an attempt.
      // A run the ops agent ordered that ended without a result (lost, timed out, cancelled): its entry in the ops audit log, with the reason.
      if (status !== 'running' && status !== 'completed' && !row.result && opsOrdered(row.snapshot.admission.input))
        await this.auditOpsResult(row.snapshot, row.createdAt, { status: status === 'timed_out' ? 'timed_out' : status === 'cancelled' ? 'cancelled' : 'lost', summary: null,
          ...(stopped ? { error: { code: stopped.error ?? lostRunCode, summary: stopped.summary } } : {}) });
      const refused = stopped && dispatchRefusals.includes(stopped.error ?? '') && !await this.store.effectClaimed(this.repo.repositoryId, id, 'coding-dispatch') ? stopped.error! : undefined;
      const route = await this.route(id), usage = await this.usage(id);
      result.push({ issueNumber: row.snapshot.admission.input.issueNumber, executionId: id, workflowId: row.workflowId, runId: row.runId, status, phase: state.phase, binding: row.binding, createdAt: row.createdAt, result: row.result ?? stopped,
        ...(refused ? { dispatchRefused: refused } : {}), ...(row.snapshot.validationPlan ? { validated: true } : {}),
        ...(report ? { validation: { status: report.status, reason: report.reason, runId: report.workflowRunId,
          failed: report.checks.filter(c => c.status === 'failed').map(c => ({ name: c.name, exitCode: c.exitCode })),
          ...(report.checks.some(c => c.status === 'failed' && c.output) ? { outputs: report.checks.flatMap(c => c.status === 'failed' && c.output ? [{ name: c.name, output: c.output }] : []).slice(0, 10) } : {}) } } : {}),
        ...(route ? { route } : {}), ...(usage ? { usage: usage.record, billing: usage.billing } : {}) });
    }
    return result;
  }
  /** The model router's stored decision for a coding execution; informational, so an unreadable one is left out. */
  private async route(executionId: string): Promise<RuntimeObservation['route']> {
    try {
      const receipt = await this.store.effectReceipt(this.repo.repositoryId, executionId, 'coding-route');
      const stored = receipt === null ? null : codingRouteSchema.parse(receipt);
      return stored?.route ? { record: stored.route, agent: stored.agent, ...(stored.accounts ? { accounts: stored.accounts } : {}) } : undefined;
    } catch { return undefined; }
  }
  /** The recorded token usage of an execution's agent run, with its billing; informational, so an unreadable one is left out. */
  private async usage(executionId: string): Promise<{ record: NonNullable<RuntimeObservation['usage']>; billing: NonNullable<RuntimeObservation['billing']> } | undefined> {
    try { return (await this.store.usage(this.repo.repositoryId, executionId)) ?? undefined; } catch { return undefined; }
  }
  async authorize(snapshot: RunSnapshot, binding: string): Promise<StoredRun> { return (await this.authorized(snapshot, binding)).stored; }
  /** One complete authorization, with the configuration it found current. */
  private async authorized(snapshot: RunSnapshot, binding: string): Promise<{ stored: StoredRun; config: Config }> {
    // A worker request its caller gave up on (timeout) must not start anything: the retry decides again (software-factory#663).
    const call = this.calls.getStore();
    if (call?.signal.aborted) throw new Error('WORKER_REQUEST_ABORTED');
    this.scope(snapshot.admission.input.issueNumber);
    const stored = await this.store.get(this.repo.repositoryId, snapshot.admission.input.executionId);
    if (!stored || stored.binding !== binding || hash(snapshot) !== binding || stored.cancelled) throw new Error('UNKNOWN_OR_CANCELLED_RUN');
    if (snapshot.requireHumanGate && !stored.approved) throw new Error('APPROVAL_REQUIRED');
    // Within one worker call every effect authorizes again; the GitHub reads behind it (timeline, comments, grants: hundreds of
    // requests for a long task) are done once per call. The stored run above stays fresh, so a cancellation still ends it at once.
    if (!call) return { stored, config: await this.current(snapshot) };
    let config = call.currents.get(binding);
    if (!config) { config = this.current(snapshot); call.currents.set(binding, config); config.catch(() => call.currents.delete(binding)); }
    const value = await config;
    if (call.signal.aborted) throw new Error('WORKER_REQUEST_ABORTED');
    return { stored, config: value };
  }
  private readonly calls = new AsyncLocalStorage<{ signal: AbortSignal; currents: Map<string, Promise<Config>> }>();
  async gateApproved(snapshot: RunSnapshot, binding: string) {
    this.scope(snapshot.admission.input.issueNumber);
    const row = await this.store.get(this.repo.repositoryId, snapshot.admission.input.executionId);
    if (!row || row.binding !== binding || row.cancelled || hash(snapshot) !== binding) throw new Error('UNKNOWN_OR_CANCELLED_RUN');
    return row.approved;
  }
  async gate(id: string, binding: string, actor: string, approved: boolean) {
    if (!await this.repo.github.canApprove(actor)) throw new Error('ACTOR_NOT_AUTHORIZED');
    const row = await this.store.get(this.repo.repositoryId, id);
    if (!row || row.binding !== binding) throw new Error('STALE_APPROVAL');
    this.scope(row.snapshot.admission.input.issueNumber);
    await this.current(row.snapshot);
    await this.store.gate(this.repo.repositoryId, id, binding, actor, approved);
    if (row.runId) await this.temporal.workflow.getHandle(row.workflowId, row.runId).signal('approvalChanged');
  }
  /**
   * Ends runs of a retained (previous) release that are older than the retention bound, so a host rollout never waits
   * on them. Terminated with a fixed reason, not cancelled: the run counts as failed, and its retry keeps the ready
   * grant and starts on the current release. Returns the execution IDs it ended.
   */
  async expireRetained(now = Date.now()): Promise<string[]> {
    const limit = this.repo.retainedRunMs, current = hash(this.repo.release), expired: string[] = [];
    if (!limit) return expired;
    for await (const row of this.store.inFlight(this.repo.repositoryId)) {
      if (hash(row.snapshot.release) === current || row.cancelled || row.result || !row.runId || now - Date.parse(row.createdAt) < limit) continue;
      const handle = this.temporal.workflow.getHandle(row.workflowId, row.runId);
      if ((await handle.describe()).status.name !== 'RUNNING') continue;
      // The executor run of that release cannot deliver any more; a conflict there must not keep the workflow alive.
      if (row.snapshot.admission.input.worker === 'codex' && this.repo.coding) await this.repo.coding.executor.cancel(row.snapshot, row.binding).catch(() => undefined);
      await handle.terminate(retainedExpired);
      expired.push(row.snapshot.admission.input.executionId);
    }
    return expired;
  }
  async stage(id: string) {
    const row = await this.store.get(this.repo.repositoryId, id);
    if (!row) return null;
    this.scope(row.snapshot.admission.input.issueNumber);
    // Without the coding executor the worker runs the harness itself: no executor run and no separate validation.
    if (row.snapshot.admission.input.worker !== 'codex') return 'coding' as const;
    return await this.repo.coding?.executor.stage?.(row.snapshot, row.binding).catch(() => null) ?? null;
  }
  async cancel(id: string) {
    const row = await this.store.get(this.repo.repositoryId, id);
    if (!row) throw new Error('UNKNOWN_RUN');
    this.scope(row.snapshot.admission.input.issueNumber);
    await this.store.locked(this.repo.repositoryId, id, () => this.store.cancel(this.repo.repositoryId, id));
    if (row.snapshot.admission.input.worker === 'codex' && this.repo.coding) await this.repo.coding.executor.cancel(row.snapshot, row.binding);
    if (row.runId) await this.temporal.workflow.getHandle(row.workflowId, row.runId).signal('cancelRequested');
  }
  private codingResult(snapshot: RunSnapshot, artifact: CodingArtifact, validation?: ValidationReport | null): WorkerResult {
    if (snapshot.allowedPaths && artifact.changes.some(c => !snapshot.allowedPaths!.includes(c.path))) throw new Error('ARTIFACT_OUTSIDE_RUNTIME_SCOPE');
    const input = snapshot.admission.input;
    if (artifact.baseSha !== snapshot.baseSha || artifact.result.executionId !== input.executionId || artifact.result.taskVersion !== snapshot.specHash ||
      artifact.result.taskId !== `github:${snapshot.repository}#${input.issueNumber}`) throw new Error('UNRELATED_EXECUTOR_ARTIFACT');
    if (snapshot.validationPlan) {
      if (!validation) throw new Error('VALIDATION_REPORT_REQUIRED');
      bindValidation(validation, artifact, snapshot.validationPlan);
    }
    const validationBlocked = validation && validation.status !== 'passed';
    // The sandbox is offline, so a worker that could not run checks locally reports `blocked` although its change is
    // complete. A passed independent validation of that exact change is the evidence it lacked: such a run counts as
    // successful. The model's own status stays in the summary and in the pull request body.
    // Not so a worker that stopped because the change needs a protected path (a CI workflow, say): the checks pass
    // because the part it could not make is missing (controla#123).
    const validated = !!validation && validation.status === 'passed' && artifact.changes.length > 0 && !blockedOnProtectedPath(artifact.result);
    const summary = validation ? `${artifact.result.summary.slice(0, 1650)}\nOriginal model status: ${artifact.result.status}. Independent automated validation: ${validation.status}. Manual acceptance is not implied.` : artifact.result.summary;
    return workerResultSchema.parse({ contractVersion: '1.0', executionId: input.executionId, issueNumber: input.issueNumber,
      status: artifact.result.status === 'timed_out' ? 'failed' : artifact.result.status === 'blocked' && validated ? 'success'
        : artifact.result.status === 'success' && (!artifact.changes.length || validationBlocked) ? 'blocked' : artifact.result.status,
      summary, error: artifact.result.error, artifacts: [`urn:sf-artifact:${hash(artifact)}`, ...(validation ? [`urn:sf-validation:${hash(validation)}`] : [])], proposedActions: [] });
  }
  /** `signal` ends when the worker gave up on the request: nothing is dispatched from then on. */
  async executeCoding(snapshot: RunSnapshot, binding: string, signal: AbortSignal = new AbortController().signal): Promise<WorkerResult | null> {
    return this.calls.run({ signal, currents: new Map() }, () => this.executeCodingOnce(snapshot, binding));
  }
  private async executeCodingOnce(snapshot: RunSnapshot, binding: string): Promise<WorkerResult | null> {
    // Authorized once per poll. Each poll used to check three times (about 30 GitHub requests every 15 seconds),
    // which alone exceeds an App installation's hourly budget during a run (software-factory#93).
    const { config } = await this.authorized(snapshot, binding);
    if (snapshot.admission.input.worker !== 'codex' || !this.repo.coding) throw new Error('CODING_EXECUTOR_UNAVAILABLE');
    const id = snapshot.admission.input.executionId, previous = await this.store.artifact(this.repo.repositoryId, id);
    const validation = snapshot.validationPlan ? await this.store.validation(this.repo.repositoryId, id) : null;
    if (previous && (!snapshot.validationPlan || validation)) return this.codingResult(snapshot, previous, validation);
    const outcome = await this.repo.coding.executor.poll(snapshot, binding, config);
    if (!outcome) return null;
    if ('failed' in outcome && outcome.subscriptionApproval) return workerResultSchema.parse({ contractVersion: '1.0', executionId: id, issueNumber: snapshot.admission.input.issueNumber,
      status: 'failed', summary: subscriptionApprovalSummary(outcome.subscriptionApproval.runs, outcome.subscriptionApproval.max), error: subscriptionApprovalCode, artifacts: [], proposedActions: [] });
    // The harness refused the request itself (letterflow#101): not an infrastructure failure to retry, but a block with
    // its text until the task text changes; reconstruct turns it into the task's block reason.
    if ('failed' in outcome && outcome.rejected) return workerResultSchema.parse({ contractVersion: '1.0', executionId: id, issueNumber: snapshot.admission.input.issueNumber,
      status: 'blocked', summary: `${harnessRejectedSummary}: ${outcome.rejected}`.slice(0, 2000), error: harnessRejectedCode, artifacts: [], proposedActions: [] });
    // Every agent met a used-up provider account (SF #393): nothing was done and no attempt is spent.
    if ('failed' in outcome && outcome.exhausted) return workerResultSchema.parse({ contractVersion: '1.0', executionId: id, issueNumber: snapshot.admission.input.issueNumber,
      status: 'failed', summary: outcome.busy ? chatgptBusyReason : providerExhaustedSummary, error: providerExhaustedCode, artifacts: [], proposedActions: [] });
    if ('failed' in outcome) return workerResultSchema.parse({ contractVersion: '1.0', executionId: id, issueNumber: snapshot.admission.input.issueNumber,
      status: 'failed', summary: outcome.dependencies ? dependenciesFailureSummary : outcome.beforeAgent ? infrastructureFailureSummary : 'Isolated coding executor failed',
      error: outcome.dependencies ? dependenciesFailureCode : outcome.beforeAgent ? infrastructureFailureCode : 'Inspect the scoped executor run', artifacts: [], proposedActions: [] });
    const result = this.codingResult(snapshot, outcome.artifact, outcome.validation);
    await this.store.saveArtifact(this.repo.repositoryId, id, outcome.artifact);
    if (outcome.validation) await this.store.saveValidation(this.repo.repositoryId, id, outcome.validation);
    return result;
  }
  async publish(snapshot: RunSnapshot, binding: string, value: WorkerResult): Promise<WorkerResult> {
    let result = workerResultSchema.parse(value); const id = snapshot.admission.input.executionId;
    this.scope(snapshot.admission.input.issueNumber);
    if (result.executionId !== id || result.issueNumber !== snapshot.admission.input.issueNumber) throw new Error('RESULT_MISMATCH');
    return this.store.locked(this.repo.repositoryId, id, async client => {
      let publication: { pr: { url: string; number?: number; head?: string; audit?: PublicationAudit }; files: string[] } | null = null;
      const row = await this.store.get(this.repo.repositoryId, id);
      if (!row || row.binding !== binding || hash(snapshot) !== binding) throw new Error('UNKNOWN_RUN');
      const artifact = snapshot.admission.input.worker === 'codex' ? await this.store.artifact(this.repo.repositoryId, id) : null;
      const validation = snapshot.validationPlan ? await this.store.validation(this.repo.repositoryId, id) : null;
      if (artifact && hash(this.codingResult(snapshot, artifact, validation)) !== hash(result)) throw new Error('RESULT_CONFLICT');
      if (row.result) { if (!artifact && hash(row.result) !== hash(result)) throw new Error('RESULT_CONFLICT'); return row.result; }
      await this.authorize(snapshot, binding);
      // A change of an ops run is published only with a valid decision entry (software-factory#1216).
      let decision: OpsDecisionBlock | null = null, refused: OpsDecisionProblem | null = null;
      if (snapshot.admission.input.worker === 'codex' && (result.status === 'success' || snapshot.validationPlan && artifact?.changes.length && ['success', 'blocked'].includes(artifact.result.status))) {
        if (!artifact || !this.repo.coding) throw new Error('MISSING_CODING_ARTIFACT');
        // A run that left the continued pull request unchanged publishes nothing; its own result is journaled as it is (#974).
        const gate: PublicationGate | undefined = opsOrdered(snapshot.admission.input) ? async change => {
          const check = opsDecisionOf(artifact.result.summary);
          if (!check.ok) throw new DecisionRefused(check.problem);
          if (change.newPackages.length) throw new DecisionRefused('package');
          await writeOpsDecision(this.store, { ...check.block, at: new Date().toISOString(), repository: snapshot.repository, issueNumber: result.issueNumber, prNumber: change.pullRequest,
            itemKey: null, executionId: id, decisionKey: id });
          decision = check.block;
        } : undefined;
        const pr = await this.repo.coding.publish(snapshot, binding, artifact, row.createdAt, validation ?? undefined, ...(gate ? [gate] as const : []))
          .catch(error => {
            if (error instanceof NoChangesOnContinuation) return null;
            if (error instanceof DecisionRefused) { refused = error.problem; return null; }
            throw error;
          });
        if (pr) {
          publication = { pr, files: artifact.changes.map(c => c.path).slice(0, 200) };
          result = { ...result, artifacts: [pr.url, ...(validation ? [`urn:sf-validation:${hash(validation)}`] : [])] };
        }
      }
      const problem = refused as OpsDecisionProblem | null;
      if (problem) {
        result = { ...result, status: 'blocked', artifacts: [...result.artifacts, `${decisionRefusedArtifact}${problem}`] };
        if (await this.store.opsClaim({ repository: snapshot.repository, kind: 'ops-decision-refused', key: id, pullRequest: null, at: new Date().toISOString() }))
          await recordOpsAudit(this.store, { at: new Date().toISOString(), repository: snapshot.repository, issueNumber: result.issueNumber, prNumber: null, action: 'order-failed', itemKey: null, executionId: id,
            summary: decisionRefusedSummary(id, problem), details: { kind: 'decision', problem } });
      }
      const config = await this.repo.config(), digest = hash(result);
      const events = (await this.repo.github.comments(result.issueNumber)).map(c => decodeEvent(c, config.manager.trustedActors));
      const published = events.find(e => e?.data.type === 'result' && e.data.result.executionId === id);
      if (published?.data.type === 'result') {
        if (hash(published.data.result) !== digest) throw new Error('RESULT_CONFLICT');
      } else {
        const prior = await client.query<{ payload_hash: string; phase: string }>('SELECT * FROM factory_runtime_effects WHERE repository_id=$1 AND execution_id=$2 AND effect=$3', [this.repo.repositoryId, id, 'result-journal']);
        if (prior.rows[0]) throw new Error('PUBLICATION_UNCERTAIN_RECONCILIATION_REQUIRED');
        // Durable claim BEFORE GitHub. An unknown outcome remains fail-closed until actual journal evidence exists.
        await client.query('INSERT INTO factory_runtime_effects(repository_id,execution_id,effect,payload_hash,phase) VALUES($1,$2,$3,$4,$5)', [this.repo.repositoryId, id, 'result-journal', digest, 'attempted']);
        await this.repo.github.writeEvent(result.issueNumber, { version: 1, key: `result:${id}`, at: new Date().toISOString(), correlationId: row.workflowId, data: { type: 'result', result } });
      }
      await client.query('UPDATE factory_runtime_effects SET phase=$3 WHERE repository_id=$1 AND execution_id=$2 AND effect=$4', [this.repo.repositoryId, id, 'confirmed', 'result-journal']);
      await this.store.complete(this.repo.repositoryId, id, result);
      if (decision && publication?.pr.number) await this.reportDecision(snapshot, decision, { url: publication.pr.url, number: publication.pr.number });
      if (opsOrdered(snapshot.admission.input)) await this.auditOpsResult(snapshot, row.createdAt, { status: publication ? 'published' : result.status, summary: result.summary, publication,
        ...(result.status === 'failed' && result.error ? { error: { code: result.error, summary: result.summary } } : {}) });
      return result;
    });
  }
  /** After the publication of a solution: one report on the task issue, and the pull request is watched for the decision's outcome. Never fails the publication. */
  private async reportDecision(snapshot: RunSnapshot, decision: OpsDecisionBlock, pr: { url: string; number: number }) {
    const { issueNumber, executionId } = snapshot.admission.input, repository = snapshot.repository, at = new Date().toISOString();
    try {
      await this.store.opsClaim({ repository, kind: 'ops-decision-pr', key: `${executionId}:${issueNumber}`, pullRequest: pr.number, at });
      if (await this.store.opsClaim({ repository, kind: 'ops-decision-report', key: executionId, pullRequest: pr.number, at }))
        await this.repo.github.writeComment!(issueNumber, decisionReport(decision, pr.url));
    } catch { console.log(JSON.stringify({ event: 'factory-ops-agent-failed', repository, code: 'DECISION_NOT_REPORTED' })); }
  }
  /**
   * The result of a run the ops agent ordered (marker urn:sf-ops-run or urn:sf-ops-rework) for the ops audit log: once per execution,
   * never failing the publication. The run's summary is untrusted text.
   */
  private async auditOpsResult(snapshot: RunSnapshot, createdAt: string, ended: { status: string; summary: string | null; error?: { code: string; summary: string }; publication?: { pr: { url: string; number?: number; head?: string; audit?: PublicationAudit }; files: string[] } | null }) {
    const input = snapshot.admission.input, id = input.executionId, log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));
    try {
      const usage = await this.usage(id), publication = ended.publication ?? null, a = publication?.pr.audit;
      const minutes = Math.max(0, Math.round((Date.now() - Date.parse(createdAt)) / 6000) / 10);
      await recordOpsAudit(this.store, { at: new Date().toISOString(), repository: snapshot.repository, issueNumber: input.issueNumber, prNumber: publication?.pr.number ?? null,
        action: 'ops-run-result', itemKey: null, executionId: id,
        summary: publication ? (a?.mode === 'replaced' ? `Ops-Lauf hat PR #${publication.pr.number ?? '?'} als Ersatz für PR #${a.replacedPullRequest ?? '?'} veröffentlicht.` : a?.mode === 'continued' ? `Ops-Lauf hat neue Commits in PR #${publication.pr.number ?? '?'} geschoben.` : `Ops-Lauf hat PR #${publication.pr.number ?? '?'} neu geöffnet.`)
          : ended.status === 'lost' && ended.error ? `Ops-Lauf endete ohne Ergebnis (${ended.error.code}).`
          : `Ops-Lauf endete mit Status ${ended.status}${ended.error ? ` (${ended.error.code})` : ''}.`,
        details: { status: ended.status, error: ended.error ? { code: ended.error.code, summary: untrustedSummary(ended.error.summary) } : null, marker: input.contextReferences.includes(opsReworkMarker) ? opsReworkMarker : opsRunMarker, runSummary: ended.summary === null ? null : untrustedSummary(ended.summary),
          newHead: publication?.pr.head ?? null, files: publication?.files ?? [], branch: a?.branch ?? null, pullRequest: publication ? { mode: a?.mode ?? null, number: publication.pr.number ?? null, url: publication.pr.url,
            replacedNumber: a?.replacedPullRequest ?? null } : null, minutes, model: usage?.record.model ?? null, costUsd: usage?.record.costUsd ?? null, billing: usage?.billing ?? null } }, log);
    } catch { try { console.log(JSON.stringify({ event: 'factory-ops-audit-failed', code: 'AUDIT_NOT_WRITTEN', repository: snapshot.repository, action: 'ops-run-result' })); } catch { /* the audit log must not fail the run */ } }
  }
}
