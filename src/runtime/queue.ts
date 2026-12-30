import type { Config } from '../config/index.js';
import { openFactoryPullRequests, openPullRequestsReason } from '../policies/engine.js';
import { overlapReasonPrefix } from '../policies/overlap.js';
import type { RunReport } from '../manager/report.js';
import { prLimitText, statusView, type QueueStage } from '../manager/status.js';
import { subscriptionApprovalCode, subscriptionApprovalId, subscriptionApprovalLine } from '../state/subscription-approval.js';
import { reconstruct, type Task } from '../state/reconstruct.js';
import { priorityLabels } from '../state/lifecycle.js';
import type { Snapshot, Status } from '../types.js';
import type { Execution } from '../state/reconstruct.js';
import type { LoopHold } from '../state/loop.js';
import { reworkOf, retryOf } from './coding-context.js';
import type { MergeProgress } from './merge.js';
import { chatgptBusyCode, chatgptBusyReason, providerHoldCode, type AccountLimitView, type ProviderHoldView } from './provider-hold.js';
import { opsRefusalOf, waitingRefusal } from './ops-refusal.js';

/**
 * The Factory's job queue as the broker last saw it: every open managed task of every bound repository, with where it
 * stands, why it waits and what it waits for. It is read from the state each reconciliation already fetched, so serving
 * it costs no GitHub request. A broker restart starts empty; each repository appears again after its next pass.
 *
 * Unlike the sanity check's findings, entries carry the issue title: the view is for authenticated operators only
 * (the monitor token or the manager token), never for Slack or logs.
 */
export interface QueueEntry {
  issueNumber: number; title: string; url: string; stage: QueueStage;
  /** The code of the task's latest ops order where it was refused and no newer one followed (#1167). */
  refusedOrder?: string;
  /** The lifecycle label the Factory keeps on the issue. */
  status: Status;
  /** The labels the issue carries (the ops agent reads sf:needs-human, harness:failed and harness:blocked from them). */
  labels: string[];
  priority: 'high' | 'normal' | 'low' | null;
  attempts: { used: number; max: number };
  /** Since when the task is in its current position: the active run's start, the grant, or the last issue change. */
  since: string;
  /** The active run, where one exists. */
  run: { executionId: string; phase: string | null; startedAt: string } | null;
  /** A fixed code or the Factory's own block reason (never worker or issue text). */
  reason: string | null;
  /** A refused start is offered again at the latest at this time. */
  retryAt: string | null;
  /** Queued only because all worker slots of the repository are taken. */
  waitsForSlot: boolean;
  dependsOn: number[];
  pullRequests: string[];
  /** The Manager's loop check for the task, also where an ops order or a spent retry budget leaves the hold out (#1011). */
  loopDetected?: LoopHold;
  /**
   * The coding attempts of the current task version, oldest first (at most 10): what each one was for, how far it got
   * and how its independent validation ended. Refused starts are no attempt and are left out.
   */
  runs: QueueRun[];
  /** Where the broker's merge pass last left the task's pull request; null without a pull request or merge pass. */
  merge: MergeProgress | null;
  /** When the task's pull request was merged, from the reconciliation's own pull request list. */
  mergedAt: string | null;
  /**
   * Only at stage awaiting-subscription-approval (SF #330): the run waits for a person's approval beyond the Claude subscription's
   * daily cap. What the monitor needs for its approve button: the line to post as a comment on the issue equals `line`.
   */
  subscriptionApproval?: { repository: string; issueNumber: number; taskVersion: string; approvalId: string; line: string; runs: number | null; max: number | null };
}
/**
 * One coding attempt. kind: first, retry (after a failed run), rework (after a failed validation), review (after the
 * merge review asked for changes) or conflict (after the branch conflicted with its base).
 */
export interface QueueRun {
  executionId: string; kind: 'first' | 'retry' | 'rework' | 'review' | 'conflict'; startedAt: string;
  /** The runtime phase while it runs, else null. */
  phase: string | null; active: boolean;
  outcome: 'success' | 'blocked' | 'failed' | 'cancelled' | 'needs_approval' | null;
  /** The independent validation: passed for a published success, else the broker's bound report of a blocked run. */
  validation: 'passed' | 'failed' | 'unsupported' | 'invalid' | null;
  /** A fixed error code of a failed run. */
  error: string | null;
  /** Failed while setting up the runner, before any agent started (costs no attempt). */
  infrastructure: boolean;
  /** The agent model the run used, where the broker recorded it. */
  model: string | null;
}
export interface QueueRepository {
  repositoryId: number; repository: string;
  /** End of the last reconciliation that completed, or null before the first one. */
  observedAt: string | null;
  outcome: RunReport['outcome'] | null;
  /** The fixed code of the last reconciliation that failed, cleared by the next one that completes. */
  failure: { reason: string; at: string } | null;
  /** Since when a reconciliation of the repository is running, else null; the view is then the one of the pass before or an interim view. */
  reconcilingSince: string | null;
  slots: { active: number; max: number } | null;
  entries: QueueEntry[];
  /**
   * Pull requests the merge pass worked on recently that belong to no entry: chiefly pull requests a person or another
   * agent opened and handed over with the adopt label (merge.adoptLabel, sf:automerge). Newest progress first.
   */
  pullRequests: QueuePullRequest[];
  /**
   * The repository's active provider holds (SF #393): coding runs or merge reviews held because every configured account
   * is used up, with since when, the reason, the exhausted accounts and the next probe. Absent without a hold.
   */
  providerHolds?: ProviderHoldView[];
}
/** A pull request without a managed task in the view, with the step the merge pass last left it at. */
export interface QueuePullRequest {
  number: number; url: string;
  /** From the reconciliation's own pull request list, where it holds the pull request. */
  title: string | null;
  state: 'open' | 'closed' | null; mergedAt: string | null;
  merge: MergeProgress;
}
/**
 * When the schedule reconciles next (software-factory#197). A pass reconciles the repositories one after another and the
 * next pass starts an interval after the last one ended, so `observedAt + interval` of one repository is not its next
 * reconciliation. While a pass runs `passStartedAt` is set and `nextPassAt` is null; webhooks reconcile in between.
 */
export interface QueueSchedule { passStartedAt: string | null; nextPassAt: string | null }
export interface QueueView extends QueueSchedule { generatedAt: string; reconcileIntervalSeconds: number | null; repositories: QueueRepository[];
  /** The global account limits (SF #590): exhausted subscriptions and deactivated API accounts, with when the pause is expected to end. */
  accountLimits: AccountLimitView[];
  /** While GitHub's request quota is used up (software-factory#588): when GitHub work resumes; null otherwise. */
  githubPausedUntil: string | null }
interface Target { repositoryId: number; repository: string }

/** The order of the queue: what runs first, then what the Factory will most likely start next. */
const stageOrder: Record<QueueStage, number> = { starting: 0, running: 1, 'awaiting-approval': 2, 'awaiting-subscription-approval': 3, retry: 3, queued: 4, 'awaiting-grant': 5,
  refused: 6, blocked: 7, 'awaiting-pr': 8, failed: 9, closed: 10 };
const priorityOrder = { high: 0, normal: 1, low: 2 } as const;
const fixedCode = (value: string | null | undefined) => value && /^[A-Z][A-Z0-9_]{1,63}$/.test(value) ? value : null;
/** A closed task stays in the view this long, so a merged run can be seen at its end. */
const closedWindowMs = 24 * 3600000;
const pullNumber = (url: string) => Number(url.split('/').pop());

function runKind(task: Task, execution: Execution): QueueRun['kind'] {
  if (retryOf(execution.input)) return 'retry';
  const previous = reworkOf(execution.input);
  if (!previous) return 'first';
  const source = task.executions.find(e => e.input.executionId === previous);
  if (source?.result?.status !== 'success') return 'rework';
  const requested = task.events.flatMap(e => e.data.type === 'merge_changes_requested' && e.data.executionId === previous ? [e.data] : []).at(-1);
  return requested?.cause === 'conflict' ? 'conflict' : 'review';
}
function runs(task: Task): QueueRun[] {
  return task.executions.filter(e => e.input.taskVersion === task.version && !e.rejected).sort((a, b) => a.attempt - b.attempt).slice(-10).map(e => {
    const result = e.result, validated = result?.artifacts.some(a => a.startsWith('urn:sf-validation:'));
    return {
      executionId: e.input.executionId, kind: runKind(task, e), startedAt: e.runtime?.createdAt ?? e.run?.createdAt ?? e.at,
      phase: e.active ? e.runtime?.phase ?? null : null, active: e.active, outcome: result?.status ?? null,
      validation: e.runtime?.validation?.status ?? (result?.status === 'success' && validated ? 'passed' : null),
      error: result && ['failed', 'cancelled'].includes(result.status) ? fixedCode(result.error) : null,
      infrastructure: !!e.infrastructure, model: e.runtime?.usage?.model ?? e.runtime?.route?.agent?.model ?? null,
    };
  });
}

function entry(task: Task, config: Config, snapshot: Snapshot, repository: string, rejection: string | undefined, waitsForSlot: boolean,
  merges: ReadonlyMap<number, MergeProgress>, hold?: string, providerHold?: string, prLimit?: { open: number; max: number }, overlapHold?: string): QueueEntry {
  const { stage: viewStage, reason: viewReason } = statusView(task, config, { repository, readyIsGrant: !!snapshot.readyIsGrant, rejection, queued: waitsForSlot, hold, prLimit, overlapHold });
  const active = task.executions.find(e => e.active), result = task.latest?.result;
  const refusal = task.issue.state === 'open' && !active ? opsRefusalOf(task.events, task.version) : undefined;
  const refusedOrder = refusal?.latest && !waitingRefusal(refusal.code) ? refusal.code : undefined;
  const label = task.issue.labels.find(l => priorityLabels.includes(l));
  const startedAt = active ? active.runtime?.createdAt ?? active.run?.createdAt ?? active.at : null;
  const fromResult = (result?.artifacts ?? []).filter(a => /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+$/.test(a));
  // Every open pull request on the task's own branches (sf/issue-<n>/<executionId>, any attempt), also after an attempt
  // that failed without artifacts.
  const ownOpen = snapshot.prs.filter(p => p.state === 'open' && !p.foreignHead && task.executions.some(e => p.headRefName === `sf/issue-${task.issue.number}/${e.input.executionId}`))
    .filter(p => !fromResult.some(u => pullNumber(u) === p.number)).sort((a, b) => a.number - b.number)
    .map(p => `https://github.com/${repository}/pull/${p.number}`);
  // An open pull request that closes the task belongs to it on any branch and without the adopt label (a replacement pull
  // request, e.g. from a Claude thread).
  const known = new Set([...fromResult, ...ownOpen].map(pullNumber));
  const replacements = snapshot.prs.filter(p => p.state === 'open' && !p.foreignHead && p.closingIssues.includes(task.issue.number) && !known.has(p.number))
    .sort((a, b) => a.number - b.number).map(p => `https://github.com/${repository}/pull/${p.number}`);
  let pullRequests = [...fromResult, ...ownOpen, ...replacements];
  // Closed, unmerged pull requests are replaced once an open or merged pull request closes the task: they are not shown.
  const closes = snapshot.prs.filter(p => p.closingIssues.includes(task.issue.number) && (p.merged || (p.state === 'open' && !p.foreignHead)));
  const replaced = closes.length ? snapshot.prs.filter(p => p.state === 'closed' && !p.merged && pullRequests.some(u => pullNumber(u) === p.number)) : [];
  if (replaced.length) {
    const dropped = new Set(replaced.map(p => p.number));
    pullRequests = pullRequests.filter(u => !dropped.has(pullNumber(u)));
    // A merged replacement stays visible at the task, so the list is not left without the pull request that finished it.
    for (const p of closes.filter(c => c.merged).sort((a, b) => a.number - b.number)) {
      const url = `https://github.com/${repository}/pull/${p.number}`;
      if (!pullRequests.includes(url)) pullRequests.push(url);
    }
  }
  // The pull request of the latest attempt, else a merged one that closes the task (a person may have merged it).
  const prs = snapshot.prs.filter(p => pullRequests.some(u => pullNumber(u) === p.number) || (p.merged && p.closingIssues.includes(task.issue.number)));
  const merged = prs.filter(p => p.merged && p.mergedAt).sort((a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? ''))[0];
  const tracked = [...pullRequests.map(pullNumber), ...prs.map(p => p.number)].flatMap(n => merges.get(n) ?? [])
    .sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
  // A replacement pull request is open and no run is active: the task awaits that pull request, whatever else the lifecycle says
  // (the view only; desiredStatus and labels stay).
  const stage = replacements.length && !active && !['starting', 'running', 'awaiting-approval', 'closed'].includes(viewStage) ? 'awaiting-pr' as const : viewStage;
  const reason = viewReason && stage === 'failed' ? viewReason : stage === 'blocked' && task.blockReason ? task.blockReason
    : stage === 'refused' || stage === 'awaiting-grant' ? fixedCode(rejection ?? (task.refusal?.waiting ? task.refusal.code : null))
    // A retry the open pull request limit holds names that wait rather than the last run's error.
    : stage === 'retry' && prLimit ? prLimitText(prLimit)
    : ['retry', 'failed', 'blocked'].includes(stage) ? fixedCode(task.latest?.runtime?.validation?.reason) ?? fixedCode(result?.error) ?? (result ? result.status.toUpperCase() : null)
    // A startable task the last reconciliation did not start, and why (software-factory#313).
    : stage === 'awaiting-subscription-approval' ? subscriptionApprovalCode
    // Held by the provider hold (SF #393): the Factory's own reason naming the exhausted accounts.
    : stage === 'queued' && rejection === providerHoldCode ? providerHold ?? providerHoldCode
    : stage === 'queued' && rejection === chatgptBusyCode ? chatgptBusyReason
    : stage === 'queued' && prLimit ? prLimitText(prLimit)
    : stage === 'queued' && overlapHold ? overlapHold
    : stage === 'queued' && !waitsForSlot ? fixedCode(hold)
    : null;
  return {
    issueNumber: task.issue.number, title: task.issue.title, url: `https://github.com/${repository}/issues/${task.issue.number}`, stage,
    status: task.desiredStatus, labels: task.issue.labels, priority: label ? label.replace('harness:priority-', '') as QueueEntry['priority'] : null,
    attempts: { used: task.attemptsUsed, max: task.attemptLimit },
    ...(task.loopDetected ? { loopDetected: task.loopDetected } : {}),
    ...(refusedOrder ? { refusedOrder } : {}),
    since: startedAt ?? (stage === 'closed' ? merged?.mergedAt ?? task.issue.updatedAt : stage === 'queued' || stage === 'awaiting-grant' ? task.issue.readyAt ?? task.issue.updatedAt : task.latest?.at ?? task.issue.updatedAt),
    run: active && startedAt ? { executionId: active.input.executionId, phase: active.runtime?.phase ?? null, startedAt } : null,
    reason, retryAt: stage === 'refused' && task.refusal?.waiting ? task.refusal.until : null, waitsForSlot: stage === 'queued' && waitsForSlot,
    dependsOn: task.dependsOn,
    pullRequests, runs: runs(task), merge: tracked, mergedAt: merged?.mergedAt ?? null,
    ...(stage === 'awaiting-subscription-approval' && task.subscriptionApproval ? { subscriptionApproval: (() => {
      const id = subscriptionApprovalId(repository, task.issue.number, task.version, task.subscriptionApproval.executionId);
      return { repository, issueNumber: task.issue.number, taskVersion: task.version, approvalId: id, line: subscriptionApprovalLine(id),
        runs: task.subscriptionApproval.runs, max: task.subscriptionApproval.max };
    })() } : {}),
  };
}

/**
 * The open managed tasks of one reconciliation, in queue order, followed by the tasks closed within the last day that
 * ran at least once (so a finished run can be seen with its merge).
 */
export function queueEntries(snapshot: Snapshot, config: Config, report: RunReport, repository: string, rejections: ReadonlyMap<number, string> = new Map(), now = new Date(),
  merges: ReadonlyMap<number, MergeProgress> = new Map(), holds: ReadonlyMap<number, string> = new Map(), providerHold?: string): QueueEntry[] {
  const slotWaits = new Set(report.decisions.filter(d => d.decision.reason === 'Maximum parallel workers reached').map(d => d.action.issueNumber));
  const prWaits = new Set(config.execution.maxOpenPullRequests === undefined ? [] : report.decisions.filter(d => d.decision.reason === openPullRequestsReason).map(d => d.action.issueNumber));
  const overlapWaits = new Map(report.decisions.filter(d => d.decision.reason.startsWith(overlapReasonPrefix)).map(d => [d.action.issueNumber, d.decision.reason]));
  const recent = (t: Task) => t.issue.state === 'open' || (now.getTime() - Date.parse(t.issue.updatedAt) < closedWindowMs && t.executions.some(e => !e.rejected));
  const all = reconstruct(snapshot, config, now);
  const prLimit = prWaits.size && config.execution.maxOpenPullRequests !== undefined ? { open: openFactoryPullRequests(all, snapshot.prs), max: config.execution.maxOpenPullRequests } : undefined;
  return all.filter(recent)
    .map(t => entry(t, config, snapshot, repository, rejections.get(t.issue.number), slotWaits.has(t.issue.number), merges, holds.get(t.issue.number), providerHold, prWaits.has(t.issue.number) ? prLimit : undefined, overlapWaits.get(t.issue.number)))
    .sort((a, b) => stageOrder[a.stage] - stageOrder[b.stage] || (priorityOrder[a.priority ?? 'normal'] - priorityOrder[b.priority ?? 'normal'])
      || a.since.localeCompare(b.since) || a.issueNumber - b.issueNumber);
}

/** Merge progress of pull requests no entry shows (adopted pull requests), newest first, at most 50. */
export function otherPullRequests(entries: QueueEntry[], snapshot: Snapshot, repository: string,
  merges: ReadonlyMap<number, MergeProgress> = new Map()): QueuePullRequest[] {
  const shown = new Set(entries.flatMap(e => [...e.pullRequests.map(pullNumber), ...(e.merge ? [e.merge.pullRequest] : [])]));
  // The Factory's own branches (sf/issue-<n>/…) belong to their task, also an earlier attempt's pull request.
  const factory = new Set(snapshot.prs.filter(p => /^sf\/issue-\d+\//.test(p.headRefName ?? '')).map(p => p.number));
  return [...merges.values()].filter(m => !shown.has(m.pullRequest) && !factory.has(m.pullRequest)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50).map(merge => {
    const pr = snapshot.prs.find(p => p.number === merge.pullRequest);
    return { number: merge.pullRequest, url: `https://github.com/${repository}/pull/${merge.pullRequest}`, title: pr?.title?.slice(0, 300) ?? null,
      state: pr?.state ?? null, mergedAt: pr?.mergedAt ?? null, merge };
  });
}

/** Keeps the last queue view of every repository in memory. */
export class QueueBoard {
  private repositories = new Map<number, QueueRepository>();
  private plan: QueueSchedule = { passStartedAt: null, nextPassAt: null };
  /** The provider holds of a repository (SF #393); set by the broker, without it none are shown. */
  providerHolds?: (repositoryId: number) => ProviderHoldView[];
  /** The global account limits; set by the broker, without it none are shown. */
  accountLimits?: () => AccountLimitView[];
  /** When GitHub work is paused until (epoch milliseconds), or null; set by the broker. */
  githubPausedUntil?: () => number | null;
  /** Tasks whose ops run waits for the daily budget (software-factory#594), by repository; their reason in the view names the wait. */
  private opsWaits = new Map<number, ReadonlyMap<number, string>>();
  setOpsWaits(repositoryId: number, waits: ReadonlyMap<number, string>) { if (waits.size) this.opsWaits.set(repositoryId, new Map(waits)); else this.opsWaits.delete(repositoryId); }
  private holdsOf(repositoryId: number) { try { return this.providerHolds?.(repositoryId) ?? []; } catch { return []; } }
  constructor(private now: () => Date = () => new Date(), private reconcileIntervalSeconds: number | null = null) {}
  private current(target: Target): QueueRepository {
    return this.repositories.get(target.repositoryId) ?? { repositoryId: target.repositoryId, repository: target.repository, observedAt: null,
      outcome: null, failure: null, reconcilingSince: null, slots: null, entries: [], pullRequests: [] };
  }
  /** After a reconciliation that completed. Never throws: the queue view must not fail a reconciliation. */
  observed(target: Target, config: Config, snapshot: Snapshot | undefined, report: RunReport, rejections?: ReadonlyMap<number, string>,
    merges?: ReadonlyMap<number, MergeProgress>, holds?: ReadonlyMap<number, string>) {
    try {
      const now = this.now();
      const providerHold = this.holdsOf(target.repositoryId).find(h => h.purpose === 'coding')?.reason;
      const entries = snapshot ? queueEntries(snapshot, config, report, target.repository, rejections, now, merges, holds, providerHold) : [];
      const active = snapshot ? reconstruct(snapshot, config, now).reduce((n, t) => n + t.executions.filter(e => e.active).length, 0) : 0;
      this.repositories.set(target.repositoryId, { repositoryId: target.repositoryId, repository: target.repository, observedAt: now.toISOString(),
        outcome: report.outcome, failure: null, reconcilingSince: null, slots: snapshot ? { active, max: config.execution.maxParallelWorkers } : null, entries,
        pullRequests: snapshot ? otherPullRequests(entries, snapshot, target.repository, merges) : [] });
    } catch { this.failed(target, 'QUEUE_VIEW_FAILED'); }
  }
  /** A reconciliation of the repository starts. */
  reconciling(target: Target) {
    const current = this.current(target);
    this.repositories.set(target.repositoryId, { ...current, reconcilingSince: current.reconcilingSince ?? this.now().toISOString() });
  }
  /** A reconciliation ended without a view (it threw). */
  reconcileEnded(target: Target) { this.repositories.set(target.repositoryId, { ...this.current(target), reconcilingSince: null }); }
  /**
   * An interim view while a reconciliation still runs: the entries of its snapshot, the starts it decided on as
   * `starting`. The view after the reconciliation replaces it. Never throws.
   */
  planned(target: Target, config: Config, snapshot: Snapshot, starts: readonly number[], merges?: ReadonlyMap<number, MergeProgress>) {
    try {
      const now = this.now(), current = this.current(target);
      const report: RunReport = { correlationId: '', startedAt: now.toISOString(), durationMs: 0, outcome: 'success', tasks: 0, decisions: [], errors: [], blockers: [], nextSteps: [] };
      const entries = queueEntries(snapshot, config, report, target.repository, undefined, now, merges).map(e => starts.includes(e.issueNumber) && !e.run
        ? { ...e, stage: 'starting' as const, since: now.toISOString(), reason: null, retryAt: null, waitsForSlot: false } : e)
        .sort((a, b) => stageOrder[a.stage] - stageOrder[b.stage] || (priorityOrder[a.priority ?? 'normal'] - priorityOrder[b.priority ?? 'normal'])
          || a.since.localeCompare(b.since) || a.issueNumber - b.issueNumber);
      const active = reconstruct(snapshot, config, now).reduce((n, t) => n + t.executions.filter(e => e.active).length, 0);
      this.repositories.set(target.repositoryId, { ...current, reconcilingSince: current.reconcilingSince ?? now.toISOString(),
        slots: { active, max: config.execution.maxParallelWorkers }, entries, pullRequests: otherPullRequests(entries, snapshot, target.repository, merges) });
    } catch { this.failed(target, 'QUEUE_VIEW_FAILED'); }
  }
  /** After a reconciliation that failed: the last view stays, marked with the fixed reason. */
  failed(target: Target, reason: string) {
    this.repositories.set(target.repositoryId, { ...this.current(target), reconcilingSince: null, failure: { reason: fixedCode(reason) ?? 'OPERATION_FAILED', at: this.now().toISOString() } });
  }
  /** Told by the schedule when a pass starts and when the next one is due. */
  schedule(plan: QueueSchedule) { this.plan = { ...plan }; }
  /** Every bound repository, also those not reconciled since the broker started. */
  view(targets: Target[]): QueueView {
    let accountLimits: AccountLimitView[] = [];
    try { accountLimits = this.accountLimits?.() ?? []; } catch { /* the limits never fail the view */ }
    return { generatedAt: this.now().toISOString(), reconcileIntervalSeconds: this.reconcileIntervalSeconds, ...this.plan, accountLimits,
      githubPausedUntil: (() => { try { const until = this.githubPausedUntil?.() ?? null; return until === null ? null : new Date(until).toISOString(); } catch { return null; } })(),
      repositories: targets.map(t => { const holds = this.holdsOf(t.repositoryId);
        const current = this.current(t), waits = this.opsWaits.get(t.repositoryId);
        const entries = waits ? current.entries.map(e => waits.has(e.issueNumber) && !e.run ? { ...e, reason: waits.get(e.issueNumber)! } : e) : current.entries;
        return { ...current, entries, repository: t.repository, ...(holds.length ? { providerHolds: holds } : {}) }; }).sort((a, b) => a.repository.localeCompare(b.repository)) };
  }
}
