import { monitoringChannel, monitoringSettings, type Config, type MonitoringSettings } from '../config/index.js';
import { sanityText, type SanityAlertSink } from '../notifications/sanity-alerts.js';
import type { Snapshot } from '../types.js';
import type { RunReport } from '../manager/report.js';
import { reconstruct, type Task } from '../state/reconstruct.js';
import { dependencies } from '../state/lifecycle.js';
import { queueEntries, type QueueEntry } from './queue.js';
import type { MergeProgress } from './merge.js';
import { reconciliationPlan } from '../manager/plan.js';

/**
 * What the broker's sanity check reports. Every finding names a fixed kind, at most an issue number and a detail built
 * from fixed codes and numbers only: never issue text, worker summaries or external error messages.
 */
export const findingKinds = ['run_stuck', 'approval_waiting', 'run_orphaned', 'dispatch_unresolved', 'retries_exhausted',
  'repeated_failure', 'blocked_without_pr', 'dependency_cycle', 'status_stalled', 'reconcile_failing', 'no_progress'] as const;
export type FindingKind = typeof findingKinds[number];
export interface Finding { key: string; kind: FindingKind; issueNumber: number | null; detail: string }

const code = (value: string | null | undefined) => value && /^[A-Z][A-Z0-9_]{1,40}$/.test(value) ? value : null;
const minutes = (ms: number) => Math.floor(ms / 60000);
const finding = (kind: FindingKind, issueNumber: number | null, detail: string, discriminator = ''): Finding =>
  ({ key: `${kind}:${issueNumber ?? '-'}${discriminator ? `:${discriminator}` : ''}`, kind, issueNumber, detail });

/** Findings that follow from one reconciliation's view of the repository alone. */
export function inspect(tasks: Task[], config: Config, settings: MonitoringSettings, now: Date): Finding[] {
  const found: Finding[] = [];
  const open = tasks.filter(t => t.issue.state === 'open');
  for (const task of tasks) {
    const n = task.issue.number;
    for (const execution of task.executions.filter(e => e.active)) {
      const id = execution.input.executionId, since = Date.parse(execution.runtime?.createdAt ?? execution.run?.createdAt ?? execution.at);
      const age = now.getTime() - since;
      if (execution.orphaned) found.push(finding('run_orphaned', n, `Run ${id} still active although its task was closed or revised`, id));
      if (execution.ambiguous) found.push(finding('dispatch_unresolved', n, `Start of run ${id} unconfirmed for ${minutes(age)} min`, id));
      if (execution.runtime?.phase === 'awaiting-approval') {
        if (age > settings.approvalWaitHours * 3600000) found.push(finding('approval_waiting', n, `Run ${id} waits for approval for ${Math.floor(age / 3600000)} h`, id));
      } else if (age > (execution.input.limits.timeoutMinutes + settings.stuckRunMinutes) * 60000) {
        found.push(finding('run_stuck', n, `Run ${id} active for ${minutes(age)} min in phase ${execution.runtime?.phase ?? 'unknown'} (worker timeout ${execution.input.limits.timeoutMinutes} min)`, id));
      }
    }
  }
  for (const task of open) {
    const n = task.issue.number, active = task.executions.some(e => e.active), latest = task.latest;
    if (!active && latest?.result && ['failed', 'cancelled'].includes(latest.result.status) && task.attemptsUsed >= task.attemptLimit) {
      found.push(finding('retries_exhausted', n, `Retry budget used up after ${task.attemptsUsed} attempts (${code(latest.result.error) ?? latest.result.status}); the task cannot progress without a person`));
    }
    // The same error code at the end of several attempts in a row: a retry would most likely end the same way.
    const ended = task.executions.filter(e => e.input.taskVersion === task.version && e.result && !e.active).sort((a, b) => a.attempt - b.attempt);
    const last = ended.slice(-settings.repeatedFailures), reason = code(last.at(-1)?.result?.error);
    if (reason && last.length === settings.repeatedFailures && last.every(e => e.result!.status !== 'success' && code(e.result!.error) === reason)) {
      found.push(finding('repeated_failure', n, `${last.length} attempts in a row ended with ${reason}`, reason));
    }
    // A Factory block without a pull request: no person was asked to block it and nothing waits for review.
    // Waiting for a dependency and a block a person set are not dead ends.
    const waiting = task.blockReason?.startsWith('Unresolved dependencies') || task.blockReason?.startsWith('Issue explicitly marked blocked');
    // A label this reconciliation is about to change (for example once a dependency closed) is not a dead end either.
    if (task.status === 'blocked' && task.desiredStatus === 'blocked' && !active && !task.hasOpenPR && !waiting) {
      const cause = task.automaticBlockCause ?? (task.blockReason ? 'specification' : latest?.result?.status === 'blocked' ? 'worker' : 'unknown');
      found.push(finding('blocked_without_pr', n, `Blocked without a pull request (cause: ${cause}${latest?.result ? `, last attempt ${latest.attempt}` : ''})`));
    }
  }
  for (const cycle of dependencyCycles(open)) found.push(finding('dependency_cycle', cycle[0]!, `Dependency cycle ${cycle.map(i => `#${i}`).join(' -> ')} -> #${cycle[0]}`, cycle.join('-')));
  return found;
}

/** Cycles among the open tasks' "Depends on:" lines, each reported once starting at its smallest issue number. */
export function dependencyCycles(tasks: Task[]): number[][] {
  const edges = new Map(tasks.map(t => [t.issue.number, dependencies(t.issue.body)]));
  const cycles = new Map<string, number[]>();
  const visit = (node: number, path: number[]) => {
    for (const next of edges.get(node) ?? []) {
      const at = path.indexOf(next);
      if (at >= 0) {
        const cycle = path.slice(at), start = cycle.indexOf(Math.min(...cycle));
        const normalized = [...cycle.slice(start), ...cycle.slice(0, start)];
        cycles.set(normalized.join('-'), normalized);
      } else if (edges.has(next) && path.length < 50) visit(next, [...path, next]);
    }
  };
  for (const node of edges.keys()) visit(node, [node]);
  return [...cycles.values()];
}

/** What the broker knows beyond the snapshot: the last refusals and holds of the reconciliation and the merge pass's steps. */
export interface ProgressContext { rejections?: ReadonlyMap<number, string>; holds?: ReadonlyMap<number, string>; merges?: ReadonlyMap<number, MergeProgress>;
  /** The check states the merge pass last read per pull request (`name:state`, sorted): a change is progress. */
  checks?: ReadonlyMap<number, string> }
/** A task or pull request with an open no_progress finding: since when nothing moved, and the Factory's own reason. */
export interface Stalled { since: string; reason: string }
export interface StalledView { tasks: ReadonlyMap<number, Stalled>; pullRequests: ReadonlyMap<number, Stalled> }
interface StalledMaps { tasks: Map<number, Stalled>; pullRequests: Map<number, Stalled> }
const noStalled = (): StalledMaps => ({ tasks: new Map(), pullRequests: new Map() });
/**
 * The last state of one task or pull request, since when it has not changed, the Factory's reason shown for it and the
 * start of its finding's detail (issue or pull request number, stage, reason).
 */
interface Clock { fingerprint: string; since: number; reason: string; label: string }
/** The clock behind a time-based no_progress finding (`no_progress:<n>` for a task, `no_progress:<n>:pr` for a pull request). */
const clockKey = (f: Finding) => f.kind !== 'no_progress' || f.issueNumber === null ? null
  : f.key === `no_progress:${f.issueNumber}` ? `t:${f.issueNumber}` : f.key === `no_progress:${f.issueNumber}:pr` ? `p:${f.issueNumber}` : null;
/** Waits for a person on purpose, by stage: the action (in the Factory's German) that ends the wait. */
const personActions: Partial<Record<QueueEntry['stage'], string>> = {
  'awaiting-grant': 'harness:ready setzen', 'awaiting-approval': 'Lauf im SF Manager freigeben oder abbrechen',
  'awaiting-subscription-approval': 'Abo-Freigabe im SF Monitor oder per Kommentar am Issue', 'awaiting-pr': 'PR prüfen und mergen',
  failed: 'Aufgabentext überarbeiten',
};
const stepActions: Record<string, string> = { 'approval-required': 'Freigabe am PR (/harness approve)', handover: 'PR prüfen und mergen (sf:needs-human)' };
/** Factory block reasons are the Factory's own templates; keep them to harmless characters and a short length anyway. */
const plain = (value: string) => value.replace(/[^\w .,:#()/;'-]/g, '').slice(0, 160);

interface Target { repositoryId: number; repository: string }
/** A run of passes with the same outcome: how many, and when the first of them was seen. */
interface Streak { passes: number; since: number }
interface History { clocks: Map<string, Clock>; firstPass: number | null; noProgress: StalledMaps; stalled: Map<number, { status: string } & Streak>; failures: Streak; lastFailure: string | null; errorPasses: Streak; cleanPasses: Streak }
const none = (): Streak => ({ passes: 0, since: 0 });
const extend = (streak: Streak, now: number): Streak => streak.passes ? { passes: streak.passes + 1, since: streak.since } : { passes: 1, since: now };
/**
 * Streaks are measured in time, not in passes (software-factory#197): webhooks trigger reconciliations in bursts and the
 * schedule only every 15 minutes, so a count of passes no longer says how long something lasted. `stalledPasses` keeps
 * its meaning from the 3-minute schedule it was written for: a streak decides once it lasted (stalledPasses - 1) such
 * intervals and was seen at least twice.
 */
export const STREAK_STEP_MS = 180000;
const lasted = (streak: Streak, settings: MonitoringSettings, now: number) =>
  streak.passes >= Math.min(2, settings.stalledPasses) && now - streak.since >= (settings.stalledPasses - 1) * STREAK_STEP_MS;
const streakMinutes = (streak: Streak, now: number) => Math.round((now - streak.since) / 60000);

/**
 * The fixed codes behind a reconciliation's errors, at most three: what keeps failing, without any external text.
 * Each error line is built from a fixed template; anything unknown counts as OTHER.
 */
export function errorCodes(errors: string[]): string[] {
  const codes = errors.map(e => {
    if (e.startsWith('Merge: ')) return `MERGE_${e.match(/\((\d{3}|unavailable)\)/)?.[1]?.toUpperCase() ?? 'FAILED'}`;
    const llm = e.match(/^LLM planning failed \(([A-Z][A-Z0-9_]{1,40})\)/);
    if (llm) return llm[1]!;
    if (e.startsWith('LLM planning failed')) return 'LLM_FAILED';
    const action = e.match(/^Action ([a-z_]+) on #\d+ failed \(HTTP (\d{3}|unknown)/);
    if (action) return `ACTION_${action[1]!.toUpperCase()}_HTTP_${action[2]!.toUpperCase()}`;
    if (e.startsWith('Recovery of execution')) return `RECOVERY_${e.match(/\(([A-Z][A-Z0-9_]{1,40})\)/)?.[1] ?? 'FAILED'}`;
    if (e.startsWith('Slack notification')) return 'SLACK_FAILED';
    if (e.startsWith('Status comments')) return 'STATUS_COMMENTS_FAILED';
    if (e.startsWith('Manager time budget')) return 'TIME_BUDGET';
    if (e.startsWith('Rejected malformed') || e.startsWith('Proposal references')) return 'PLAN_REJECTED';
    return 'OTHER';
  });
  return [...new Set(codes)].sort().slice(0, 3);
}
export interface SanityStore {
  /**
   * Records the current findings of the given kinds; returns what opened and what was resolved since the last call. An open
   * finding that is no longer current but for which `keep` holds stays open untouched and is returned in `kept`, with the
   * time it was last seen.
   */
  syncFindings(repositoryId: number, findings: Finding[], kinds: readonly FindingKind[], now: Date, keep?: (f: Finding) => boolean):
    Promise<{ opened: Finding[]; resolved: Finding[]; kept?: (Finding & { lastSeen: string })[] }>;
}

/**
 * Watches every reconciliation of the broker. Findings that need more than one view (a status that never settles,
 * reconciliations that keep failing) measure streaks of passes in memory (see STREAK_STEP_MS); a broker restart starts them over.
 * The check reads only what the reconciliation already fetched: it costs no GitHub request.
 */
export class SanityMonitor {
  private history = new Map<number, History>();
  private settings = new Map<number, MonitoringSettings>();
  private channels = new Map<number, string | null>();
  constructor(private store: SanityStore, private now: () => Date = () => new Date(), private alerts?: SanityAlertSink) {}
  private state(repositoryId: number): History {
    let history = this.history.get(repositoryId);
    if (!history) this.history.set(repositoryId, history = { clocks: new Map(), firstPass: null, noProgress: noStalled(), stalled: new Map(), failures: none(), lastFailure: null, errorPasses: none(), cleanPasses: none() });
    return history;
  }
  /** After a reconciliation that completed (possibly with errors). Never throws. */
  async observed(target: Target, config: Config, snapshot: Snapshot | undefined, report: RunReport, context: ProgressContext = {}): Promise<void> {
    const { repositoryId } = target;
    await this.guard(repositoryId, async () => {
      const settings = monitoringSettings(config);
      this.settings.set(repositoryId, settings); this.channels.set(repositoryId, monitoringChannel(config));
      if (!settings.enabled || !snapshot) return;
      const now = this.now(), history = this.state(repositoryId);
      const tasks = reconstruct(snapshot, config, now);
      const found = inspect(tasks, config, settings, now);
      const progress = this.noProgress(target, config, snapshot, tasks, report, context, settings, history, now);
      found.push(...progress.found);
      // A label that differs from the derived status over many passes: the Manager cannot apply it (denied, failing, deadlocked).
      const stalled = new Map<number, { status: string } & Streak>(), at = now.getTime();
      for (const task of tasks.filter(t => t.issue.state === 'open' && t.status !== t.desiredStatus)) {
        const key = `${task.status}->${task.desiredStatus}`, before = history.stalled.get(task.issue.number);
        const streak = extend(before?.status === key ? before : none(), at);
        stalled.set(task.issue.number, { status: key, ...streak });
        if (lasted(streak, settings, at)) found.push(finding('status_stalled', task.issue.number, `Status ${task.status} should be ${task.desiredStatus} but has not changed for ${streakMinutes(streak, at)} minutes (${streak.passes} reconciliations)`));
      }
      history.stalled = stalled;
      history.failures = none(); history.lastFailure = null;
      history.errorPasses = report.errors.length ? extend(history.errorPasses, at) : none();
      history.cleanPasses = report.errors.length ? none() : extend(history.cleanPasses, at);
      if (lasted(history.errorPasses, settings, at)) {
        found.push(finding('reconcile_failing', null, `Reconciliations have reported errors for ${streakMinutes(history.errorPasses, at)} minutes (${history.errorPasses.passes} in a row: ${errorCodes(report.errors).join(', ')})`));
      }
      const kept = await this.record(target, found, this.decided(history, settings, at) ? findingKinds : findingKinds.filter(k => k !== 'reconcile_failing'), now, progress.keep);
      this.restore(history, kept);
    });
  }
  /** The tasks and pull requests with an open no_progress finding, for the queue view. */
  stalled(repositoryId: number): StalledView { return this.history.get(repositoryId)?.noProgress ?? noStalled(); }
  /**
   * Anything that has not moved for `noProgressMinutes`: the clock of a task or pull request starts over whenever its
   * fingerprint (stage, status label, latest attempt and phase, pull request heads, merge step, check states) changes.
   * Clocks live in memory, so a restart starts them over and opens nothing in its first pass; a finding that is already
   * open is kept (see `keep`) and not reported as resolved. Contradictions are reported at once.
   */
  private noProgress({ repository }: Target, config: Config, snapshot: Snapshot, tasks: Task[], report: RunReport, context: ProgressContext,
    settings: MonitoringSettings, history: History, now: Date): { found: Finding[]; keep: (f: Finding) => boolean } {
    const at = now.getTime(), limit = settings.noProgressMinutes * 60000, merges = context.merges ?? new Map<number, MergeProgress>();
    const checks = context.checks ?? new Map<number, string>();
    const firstPass = history.firstPass ??= at;
    const entries = queueEntries(snapshot, config, report, repository, context.rejections, now, merges, context.holds).filter(e => e.stage !== 'closed');
    const labels = new Map(snapshot.issues.map(i => [i.number, i.labels.filter(l => l.startsWith('harness:')).sort().join(',')]));
    const head = (n: number) => snapshot.prs.find(p => p.number === n)?.headSha ?? '';
    const prNumber = (url: string) => Number(url.split('/').pop());
    const openPrs = snapshot.prs.filter(p => p.state === 'open' && !p.merged && merges.has(p.number) && merges.get(p.number)!.step !== 'merged');
    const clocks = new Map<string, Clock>();
    const clock = (key: string, fingerprint: string, reason: string, label: string): Clock => {
      const before = history.clocks.get(key), next = { fingerprint, since: before?.fingerprint === fingerprint ? before.since : at, reason, label };
      clocks.set(key, next); return next;
    };
    const tracked = new Set(openPrs.map(p => p.number));
    const taskLabel = (e: QueueEntry) => `Task #${e.issueNumber}, stage ${e.stage}${e.reason ? `, reason ${plain(e.reason)}` : ''}`;
    const taskClocks = new Map(entries.map(e => {
      const last = e.runs.at(-1), prs = e.pullRequests.map(prNumber);
      return [e.issueNumber, clock(`t:${e.issueNumber}`, JSON.stringify([e.stage, labels.get(e.issueNumber), e.runs.length, last?.executionId, last?.phase, last?.outcome, last?.validation,
        prs.map(n => [n, head(n), checks.get(n) ?? '']), e.merge?.step, e.merge?.detail]), e.reason ? plain(e.reason) : e.stage, taskLabel(e))] as const;
    }));
    const prClocks = new Map(openPrs.map(p => {
      const merge = merges.get(p.number)!;
      return [p.number, clock(`p:${p.number}`, JSON.stringify([p.headSha ?? '', merge.step, merge.detail, checks.get(p.number) ?? '']), merge.step,
        `Pull request #${p.number}, stage pull-request, reason ${merge.step}`)] as const;
    }));
    history.clocks = clocks;
    const waited = (c: Clock) => Math.floor((at - c.since) / 60000);
    // Whether the Manager would start a further attempt (retry or rework) of the task: it proposes exactly these itself.
    const byNumber = new Map(tasks.map(t => [t.issue.number, t]));
    const retryPlanned = (n: number) => { const t = byNumber.get(n); return !!t && reconciliationPlan([t]).some(a => a.kind === 'retry_worker'); };
    const started = new Set(report.decisions.filter(d => d.executed && ['start_worker', 'retry_worker'].includes(d.action.kind)).map(d => d.action.issueNumber));
    const stale = (e: QueueEntry) => at - taskClocks.get(e.issueNumber)!.since >= limit;
    const found: Finding[] = [], stalled = noStalled();
    for (const e of entries) {
      const c = taskClocks.get(e.issueNumber)!, n = e.issueNumber, label = c.label;
      // The status comment says the Factory retries (or reworks) on its own, but nothing can start: no active run, nothing
      // started in this reconciliation and the Manager proposes no further attempt, for example while the task's own
      // pull request is open after a failed attempt (#355).
      if (e.stage === 'retry' && !e.run && !started.has(n) && !retryPlanned(n)) {
        const detail = `${label}: the Factory announces a retry, but no retry is scheduled and no run is active (${waited(c)} min since the last change)`;
        found.push(finding('no_progress', n, detail, 'contradiction')); stalled.tasks.set(n, { since: new Date(c.since).toISOString(), reason: 'RETRY_NOT_SCHEDULED' });
        continue;
      }
      if (!stale(e)) continue;
      const action = personActions[e.stage] ?? (e.stage === 'blocked' && !e.reason?.startsWith('Unresolved dependencies') ? 'Blockade klären (Label harness:blocked entfernen oder Aufgabentext überarbeiten)' : null);
      if (e.stage === 'queued' && e.waitsForSlot && entries.some(o => o !== e && ['running', 'starting'].includes(o.stage) && !stale(o))) continue;
      if (e.stage === 'blocked' && e.reason?.startsWith('Unresolved dependencies')) {
        const stuck = e.dependsOn.some(d => { const o = entries.find(x => x.issueNumber === d); return o && stale(o) && !personActions[o.stage]; });
        if (!stuck) continue;
      }
      // The pull request's own clock reports a waiting pull request.
      if (e.stage === 'awaiting-pr' && e.pullRequests.some(u => tracked.has(prNumber(u)))) continue;
      found.push(finding('no_progress', n, `${label}: no progress for ${waited(c)} min${action ? `; waiting for a person: ${action}` : ''}`));
      stalled.tasks.set(n, { since: new Date(c.since).toISOString(), reason: c.reason });
    }
    for (const p of openPrs) {
      const c = prClocks.get(p.number)!, step = merges.get(p.number)!.step, action = stepActions[step];
      if (at - c.since < limit) continue;
      found.push(finding('no_progress', p.number, `${c.label}: no progress for ${waited(c)} min${action ? `; waiting for a person: ${action}` : ''}`, 'pr'));
      stalled.pullRequests.set(p.number, { since: new Date(c.since).toISOString(), reason: c.reason });
    }
    history.noProgress = stalled;
    // After a restart the clocks know only the time since the first pass: until they could have reached the limit, an open
    // finding whose task or pull request is still there, in the same stage with the same reason, and has not moved since the
    // first pass is kept, neither resolved nor posted again.
    const contradicted = new Set(found.filter(f => f.key.endsWith(':contradiction')).map(f => f.issueNumber));
    const keep = (f: Finding) => {
      const key = clockKey(f), c = key ? clocks.get(key) : undefined;
      return at - firstPass < limit && !!c && c.since <= firstPass && f.detail.startsWith(`${c.label}: no progress for `) && !contradicted.has(f.issueNumber);
    };
    return { found, keep };
  }
  /**
   * Restores the clocks of findings kept after a restart from the store: the finding says how long its task or pull
   * request had waited when it was last seen, so the next passes report it on as before and the queue keeps its `stalledSince`.
   */
  private restore(history: History, kept: readonly (Finding & { lastSeen: string })[]) {
    for (const f of kept) {
      const key = clockKey(f), c = key ? history.clocks.get(key) : undefined, minutes = f.detail.match(/no progress for (\d+) min/)?.[1];
      const seen = Date.parse(f.lastSeen);
      if (!c || !minutes || Number.isNaN(seen)) continue;
      c.since = Math.min(c.since, seen - Number(minutes) * 60000);
      (key!.startsWith('p:') ? history.noProgress.pullRequests : history.noProgress.tasks).set(f.issueNumber!, { since: new Date(c.since).toISOString(), reason: c.reason });
    }
  }
  /** After a reconciliation that failed with a fixed code (BUSY and disabled repositories are not failures). Never throws. */
  async failed(target: Target, reason: string): Promise<void> {
    const { repositoryId } = target;
    await this.guard(repositoryId, async () => {
      const settings = this.settings.get(repositoryId) ?? monitoringSettings({} as Config);
      if (!settings.enabled) return;
      const history = this.state(repositoryId), now = this.now(), at = now.getTime();
      history.failures = extend(history.failures, at); history.lastFailure = code(reason) ?? 'OPERATION_FAILED'; history.cleanPasses = none();
      // Without a view of the repository only this finding can change; the others stay as last seen.
      // Below the threshold the pass decides nothing: an open finding is not resolved by a further failure.
      if (!lasted(history.failures, settings, at)) return;
      await this.record(target, [finding('reconcile_failing', null, `Reconciliations have failed for ${streakMinutes(history.failures, at)} minutes (${history.failures.passes} in a row: ${history.lastFailure})`)], ['reconcile_failing'], now);
    });
  }
  /**
   * Whether this pass opens or resolves `reconcile_failing`. It opens after a streak of passes with errors and resolves
   * only after an equally long streak of clean passes: a pass without errors in between (for example one where no task needed
   * planning) or a broker restart, which starts the counters over, must not report the problem as solved and new again.
   */
  private decided(history: History, settings: MonitoringSettings, at: number): boolean {
    return lasted(history.errorPasses, settings, at) || lasted(history.cleanPasses, settings, at);
  }
  private async record({ repositoryId, repository }: Target, found: Finding[], kinds: readonly FindingKind[], now: Date,
    keep?: (f: Finding) => boolean): Promise<readonly (Finding & { lastSeen: string })[]> {
    const unique = [...new Map(found.map(f => [f.key, f])).values()];
    const { opened, resolved, kept = [] } = await this.store.syncFindings(repositoryId, unique, kinds, now, keep);
    if (opened.length || resolved.length) console.log(JSON.stringify({ event: 'factory-sanity', repositoryId, active: unique.length,
      opened: opened.map(f => ({ kind: f.kind, issue: f.issueNumber, detail: f.detail })), resolved: resolved.map(f => ({ kind: f.kind, issue: f.issueNumber })) }));
    const channel = this.channels.get(repositoryId);
    if (!channel || !this.alerts || (!opened.length && !resolved.length)) return kept;
    // At most once: a message lost to Slack is not repeated, the finding stays visible in the store and the log.
    try { await this.alerts.post(channel, sanityText(repository, opened, resolved)); }
    catch { console.warn(JSON.stringify({ event: 'factory-sanity-alert-failed', repositoryId })); }
    return kept;
  }
  private async guard(repositoryId: number, work: () => Promise<void>) {
    try { await work(); }
    catch { console.warn(JSON.stringify({ event: 'factory-sanity-failed', repositoryId })); }
  }
}
