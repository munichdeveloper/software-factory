import type { Config } from '../config/index.js';
import type { MergeIntervention } from '../merge/contract.js';
import { reconstruct, type Task } from '../state/reconstruct.js';
import type { Snapshot } from '../types.js';
import { analyticsLookbackDays, qualifiedAt, weekOf, type AnalyticsCall, type AnalyticsIssue } from './analytics.js';
import { attention } from './events.js';
import type { MergeProgress } from './merge.js';

/**
 * Intervention log (software-factory#437, part of #380): how often does someone from outside have to step in? The broker
 * stores every intervention as an incident and computes the intervention rate (incidents / completed tasks) from them.
 * Nothing here acts on an incident: it only measures. Definitions are in docs/operations.md.
 *
 * Detection uses what each reconciliation already reads (the snapshot, the reconstructed tasks) and what the merge pass saw
 * (foreign commits, hand-overs, approvals). It writes nothing to GitHub.
 */
export const incidentTriggers = ['foreign-commits', 'replacement-pr', 'person-reset', 'issue-edit', 'escalation', 'ops-action'] as const;
export type IncidentTrigger = typeof incidentTriggers[number];
export const incidentActors = ['factory', 'person', 'ops-agent'] as const;
export type IncidentActor = typeof incidentActors[number];
export const incidentResults = ['offen', 'gelöst', 'eskaliert', 'fehlgeschlagen'] as const;
export type IncidentResult = typeof incidentResults[number];
export const incidentModules = ['start', 'coding', 'validation', 'merge-review', 'merge-conflict', 'checks', 'deploy', 'other'] as const;
export type IncidentModule = typeof incidentModules[number];
export const approvalKinds = ['start-grant', 'merge-approval', 'monitor-approval', 'run-approval'] as const;
export type ApprovalKind = typeof approvalKinds[number];

export interface Incident {
  /** Null until stored. */
  id: number | null; repository: string; issueNumber: number; prNumber: number | null;
  trigger: IncidentTrigger; symptom: string; cause: string; measure: string; actor: IncidentActor; result: IncidentResult;
  /** Number of actions folded into this incident (effort). */
  actions: number; module: IncidentModule; escalation: boolean;
  occurredAt: string; lastActionAt: string; resolvedAt: string | null;
  /** Keys of the actions already counted: reading the same data again adds nothing. */
  keys: string[];
}
/** The view of an incident the API serves; adds the effort figures derived at read time. */
export interface IncidentView extends Omit<Incident, 'keys' | 'id'> {
  id: number | null; effort: { actions: number; durationMs: number | null; costUsd: number | null };
}
export interface IncidentApproval { key: string; kind: ApprovalKind; at: string }
export interface IncidentAction {
  key: string; at: string; repository: string; issueNumber: number; prNumber: number | null; trigger: IncidentTrigger;
  symptom: string; measure: string; actor: IncidentActor; module: IncidentModule; escalation: boolean;
}
export interface IncidentStore {
  /**
   * Runs `work` exclusively for one task of a repository (a database lock), so two reconciliations of the same repository
   * at once (schedule and nudge) cannot both create the incident for the same action. Optional: without it, `work` runs as is.
   */
  incidentLocked?<T>(repository: string, issueNumber: number, work: () => Promise<T>): Promise<T>;
  incidentsOfIssue(repository: string, issueNumber: number): Promise<Incident[]>;
  /** Incidents still `offen` or `eskaliert`. */
  openIncidents(repository: string): Promise<Incident[]>;
  saveIncident(incident: Incident): Promise<Incident>;
  incidents(since: Date, repository?: string | null): Promise<Incident[]>;
  recordApprovals(repository: string, approvals: IncidentApproval[]): Promise<void>;
  incidentApprovals(since: Date): Promise<(IncidentApproval & { repository: string })[]>;
}

const dayMs = 86400000;
/** Actions with the same trigger on the same task within this window are one incident. */
export const incidentWindowMs = dayMs;
/** Only facts this recent become incidents: no backfill of GitHub history before the log existed. */
export const incidentRecentMs = dayMs;

/** Stores one action: a new incident, an addition to an existing one, or nothing when its key is known. */
export async function recordAction(store: IncidentStore, a: IncidentAction): Promise<'created' | 'extended' | 'duplicate'> {
  return store.incidentLocked ? store.incidentLocked(a.repository, a.issueNumber, () => recordUnlocked(store, a)) : recordUnlocked(store, a);
}
async function recordUnlocked(store: IncidentStore, a: IncidentAction): Promise<'created' | 'extended' | 'duplicate'> {
  const existing = await store.incidentsOfIssue(a.repository, a.issueNumber);
  if (existing.some(i => i.keys.includes(a.key))) return 'duplicate';
  const at = Date.parse(a.at);
  const sameTrigger = existing.filter(i => i.trigger === a.trigger && Math.abs(at - Date.parse(i.lastActionAt)) <= incidentWindowMs && at >= Date.parse(i.occurredAt) - incidentWindowMs)
    .sort((x, y) => Date.parse(y.lastActionAt) - Date.parse(x.lastActionAt))[0];
  // A person's intervention after the Factory's hand-over is the resolution of that hand-over.
  const target = sameTrigger ?? (a.actor === 'person' ? existing.filter(i => i.result === 'eskaliert').sort((x, y) => Date.parse(y.occurredAt) - Date.parse(x.occurredAt))[0] : undefined);
  if (!target) {
    await store.saveIncident({ id: null, repository: a.repository, issueNumber: a.issueNumber, prNumber: a.prNumber, trigger: a.trigger, symptom: a.symptom, cause: 'unklar',
      measure: a.measure, actor: a.actor, result: a.escalation ? 'eskaliert' : 'offen', actions: 1, module: a.module, escalation: a.escalation,
      occurredAt: a.at, lastActionAt: a.at, resolvedAt: null, keys: [a.key] });
    return 'created';
  }
  const personResolves = a.actor === 'person' && target.result === 'eskaliert';
  await store.saveIncident({ ...target, actions: target.actions + 1, keys: [...target.keys, a.key], prNumber: target.prNumber ?? a.prNumber,
    escalation: target.escalation || a.escalation, lastActionAt: at > Date.parse(target.lastActionAt) ? a.at : target.lastActionAt,
    ...(a.actor === 'person' ? { measure: a.measure } : {}),
    ...(personResolves ? { result: 'gelöst' as const, resolvedAt: a.at } : {}) });
  return 'extended';
}

/** Closes the open incidents of tasks that are done: merged means `gelöst`, given up `fehlgeschlagen`. */
export async function resolveClosed(store: IncidentStore, repository: string, closed: { issueNumber: number; outcome: 'merged' | 'abandoned'; at: string }[]): Promise<number> {
  if (!closed.length) return 0;
  const byIssue = new Map(closed.map(c => [c.issueNumber, c]));
  let resolved = 0;
  const issues = new Set((await store.openIncidents(repository)).filter(i => byIssue.has(i.issueNumber)).map(i => i.issueNumber));
  for (const n of issues) {
    const c = byIssue.get(n)!;
    // Read again under the task's lock: a concurrent reconciliation may have extended the incident meanwhile.
    const close = async () => {
      for (const i of await store.incidentsOfIssue(repository, n)) {
        if (i.result !== 'offen' && i.result !== 'eskaliert') continue;
        await store.saveIncident({ ...i, result: c.outcome === 'merged' ? 'gelöst' : 'fehlgeschlagen', resolvedAt: c.at });
        resolved++;
      }
    };
    await (store.incidentLocked ? store.incidentLocked(repository, n, close) : close());
  }
  return resolved;
}

const factoryBranch = /^sf\/(?:issue-\d+\/|stack-\d+(?:\/|$))/;
/** The Factory created this pull request: its head branch is one the Factory publishes (a fork's branch name proves nothing). */
export const factoryPullRequest = (p: { headRefName?: string; foreignHead?: boolean }) => !p.foreignHead && !!p.headRefName && factoryBranch.test(p.headRefName);
const mergeModules: Record<string, IncidentModule> = { conflict: 'merge-conflict', checks: 'checks', 'checks-failed': 'checks', review: 'merge-review',
  'review-rejected': 'merge-review', 'approval-required': 'merge-review', handover: 'merge-review', ops: 'merge-review', gate: 'merge-review', merging: 'merge-review', 'branch-update': 'checks' };
/** The module of an intervention, from the last Factory state of the task before it: the merge step, then the run's state. */
export function moduleOf(task: Task | undefined, step?: string | null): IncidentModule {
  if (step && mergeModules[step]) return mergeModules[step]!;
  if (!task) return 'other';
  if (task.refusal || task.status === 'ready' && !task.latest) return 'start';
  const latest = task.latest;
  if (latest?.runtime?.validation?.status === 'failed') return 'validation';
  if (latest?.result && ['failed', 'cancelled', 'blocked'].includes(latest.result.status) || task.attemptsUsed >= task.attemptLimit && task.attemptsUsed > 0) return 'coding';
  return 'other';
}

/** What one observation of a repository yields: actions, approvals (not incidents), and the tasks that are done. */
export interface Detected { actions: IncidentAction[]; approvals: IncidentApproval[]; closed: { issueNumber: number; outcome: 'merged' | 'abandoned'; at: string }[] }
/** What the log remembers between two reconciliations of a repository (in memory: a broker restart starts over, without false detections). */
export interface IssueMark { labels: string[]; executionId: string | null; openPrs: number[] }
export const personLabels = ['harness:failed', 'sf:needs-human', 'sf:blocked'] as const;

export interface Observation {
  repository: string; snapshot: Snapshot; tasks: Task[]; trustedActors: string[]; now: Date;
  interventions: MergeIntervention[]; progress: ReadonlyMap<number, MergeProgress>; previous: ReadonlyMap<number, IssueMark>;
}
export function detect(o: Observation): Detected {
  const out: Detected = { actions: [], approvals: [], closed: [] };
  const recent = (at: string | null | undefined) => !!at && o.now.getTime() - Date.parse(at) <= incidentRecentMs;
  const trusted = (actor: string) => o.trustedActors.includes(actor);
  const taskOf = new Map(o.tasks.map(t => [t.issue.number, t]));
  const prIssue = (pr: number) => { const p = o.snapshot.prs.find(x => x.number === pr); return p ? p.closingIssues[0] ?? p.metaTask ?? p.referencedIssues[0] ?? null : null; };
  const add = (task: Task | undefined, issueNumber: number, a: Omit<IncidentAction, 'repository' | 'issueNumber' | 'module' | 'prNumber'> & { prNumber?: number | null; module?: IncidentModule }) => {
    if (!recent(a.at)) return;
    const prNumber = a.prNumber ?? o.snapshot.prs.find(p => p.closingIssues.includes(issueNumber) && p.state === 'open')?.number ?? null;
    out.actions.push({ ...a, repository: o.repository, issueNumber, prNumber, module: a.module ?? moduleOf(task, prNumber !== null ? o.progress.get(prNumber)?.step : null) });
  };
  const cleared = new Set(o.interventions.flatMap(i => i.kind === 'needs-human-cleared' ? [i.issueNumber ?? prIssue(i.pullRequest)].filter((n): n is number => n !== null) : []));

  // (a) commits of another account on a Factory branch, (d) hand-overs and approvals the merge pass saw.
  for (const i of o.interventions) {
    if (i.kind === 'approval') { out.approvals.push({ key: i.key, kind: i.approval, at: i.at }); continue; }
    const issue = prIssue(i.pullRequest);
    if (issue === null || i.kind === 'needs-human-cleared') continue;
    if (i.kind === 'foreign-commits') add(taskOf.get(issue), issue, { key: `foreign-commits:${i.pullRequest}:${i.head}`, at: i.at, prNumber: i.pullRequest, trigger: 'foreign-commits',
      symptom: 'Commits eines anderen Kontos auf dem Branch des Factory-PR', measure: `Commits von ${i.authors.join(', ')} gepusht`, actor: 'person', escalation: false });
    else {
      // Only the Factory's own pull requests: a hand-over on a pull request a person created (adopted by label) is no Factory task's escalation.
      const p = o.snapshot.prs.find(x => x.number === i.pullRequest);
      if (!p || !factoryPullRequest(p)) continue;
      const task = taskOf.get(issue);
      add(task, issue, { key: `needs-human:${i.pullRequest}:${i.at}`, at: i.at, prNumber: i.pullRequest, trigger: 'escalation',
        symptom: i.step === 'conflict' ? 'Übergabe an einen Menschen wegen eines Merge-Konflikts (sf:needs-human am PR)' : 'Übergabe an einen Menschen (sf:needs-human am PR)',
        measure: 'sf:needs-human gesetzt', actor: 'factory', escalation: true, ...(i.step ? { module: moduleOf(task, i.step) } : {}) });
    }
  }

  for (const task of o.tasks) {
    const issue = task.issue, n = issue.number, latest = task.latest;
    const prs = o.snapshot.prs.filter(p => p.closingIssues.includes(n));
    // Start-grant and run approvals: counted, no incident.
    const grant = qualifiedAt(issue, !!o.snapshot.readyIsGrant);
    if (grant && recent(grant)) out.approvals.push({ key: `grant:${n}:${grant}`, kind: 'start-grant', at: grant });
    if (task.subscriptionApproval?.approved) out.approvals.push({ key: `run-approval:${task.subscriptionApproval.executionId}`, kind: 'run-approval', at: o.now.toISOString() });

    // Completed tasks and (b) a merge of a pull request the Factory did not create.
    const merged = prs.filter(p => p.merged).sort((a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? ''))[0];
    if (issue.state === 'closed' && merged?.mergedAt) {
      out.closed.push({ issueNumber: n, outcome: 'merged', at: merged.mergedAt });
      if (!factoryPullRequest(merged)) add(task, n, { key: `replacement-pr:${n}:${merged.number}`, at: merged.mergedAt, prNumber: merged.number, trigger: 'replacement-pr',
        symptom: 'Aufgabe über einen PR abgeschlossen, den nicht die Factory erstellt hat', measure: `Ersatz-PR #${merged.number} gemergt${merged.mergedBy ? ` von ${merged.mergedBy.login}` : ''}`,
        actor: 'person', escalation: false });
    }

    // (c) a person removes a block or failure label, edits the text of a blocked or failed task, or closes the Factory's pull request.
    for (const e of issue.blockedLabelEvents ?? []) if (e.event === 'unlabeled' && !trusted(e.actor)) add(task, n, { key: `unlabel:harness:blocked:${e.id}`, at: e.createdAt,
      trigger: 'person-reset', symptom: 'Aufgabe war blockiert', measure: `harness:blocked von ${e.actor} entfernt`, actor: 'person', escalation: false });
    const failedOrBlocked = !!latest?.result && ['failed', 'cancelled', 'blocked'].includes(latest.result.status) || issue.labels.includes('harness:blocked');
    if (failedOrBlocked && issue.state === 'open') for (const e of issue.contentEdits ?? []) if (!trusted(e.actor) && (!latest || e.at > latest.at))
      add(task, n, { key: `issue-edit:${n}:${e.at}`, at: e.at, trigger: 'issue-edit', symptom: 'Aufgabe war blockiert oder fehlgeschlagen', measure: `Issue-Text von ${e.actor} geändert`, actor: 'person', escalation: false });
    const before = o.previous.get(n), executionId = latest?.input.executionId ?? null;
    if (before && issue.state === 'open') {
      for (const label of personLabels) {
        if (!before.labels.includes(label) || issue.labels.includes(label)) continue;
        // The Factory itself takes sf:needs-human off, and harness:failed off with every further attempt.
        if (label === 'sf:needs-human' && cleared.has(n) || label === 'harness:failed' && executionId !== before.executionId) continue;
        add(task, n, { key: `unlabel:${label}:${n}:${executionId ?? 'none'}`, at: o.now.toISOString(), trigger: 'person-reset',
          symptom: label === 'harness:failed' ? 'Aufgabe war fehlgeschlagen' : 'Aufgabe wartete auf einen Menschen', measure: `${label} entfernt`, actor: 'person', escalation: false });
      }
      for (const pr of before.openPrs) {
        const p = o.snapshot.prs.find(x => x.number === pr);
        if (p && p.state === 'closed' && !p.merged && factoryPullRequest(p) && !prs.some(x => x.state === 'open') && !task.executions.some(e => e.active))
          add(task, n, { key: `pr-closed:${pr}`, at: o.now.toISOString(), prNumber: pr, trigger: 'person-reset', symptom: 'Factory-PR ohne Ersatz geschlossen',
            measure: `PR #${pr} geschlossen`, actor: 'person', escalation: false });
      }
    }

    // (d) escalation: all attempts used up, worker reports blocked, a task no automatic step can move.
    // A rejection by the merge review is the ops agent's to decide on: its own incident covers it.
    const reason = attention(task);
    if (issue.state === 'open' && reason && reason !== 'review_rejected') {
      const at = (latest && (task.events.find(x => x.data.type === 'result' && x.data.result.executionId === latest.input.executionId)?.at ?? latest.at)) ?? issue.updatedAt;
      add(task, n, { key: `attention:${n}:${reason}:${task.version.slice(0, 16)}`, at, trigger: 'escalation', symptom: `Factory kommt nicht weiter (${reason})`,
        measure: 'Aufgabe endgültig als fehlgeschlagen markiert und an einen Menschen übergeben', actor: 'factory', escalation: true,
        module: reason === 'retries_exhausted' ? 'coding' : reason === 'rework_exhausted' ? 'validation' : moduleOf(task) });
    }
    if (issue.state === 'open' && latest?.result?.status === 'blocked') add(task, n, { key: `worker-blocked:${latest.input.executionId}`, at: latest.at, trigger: 'escalation',
      symptom: 'Worker meldet blocked', measure: 'Lauf als blockiert beendet', actor: 'factory', escalation: true,
      module: latest.runtime?.validation?.status === 'failed' ? 'validation' : 'coding' });
    // A task given up: closed without a merge.
    if (issue.state === 'closed' && !merged && prs.every(p => p.state === 'closed') && task.executions.length && issue.labels.includes('harness:failed'))
      out.closed.push({ issueNumber: n, outcome: 'abandoned', at: issue.updatedAt });
  }
  return out;
}

/** The marks to keep for the next reconciliation. */
export function marksOf(snapshot: Snapshot, tasks: Task[]): Map<number, IssueMark> {
  return new Map(tasks.map(t => [t.issue.number, { labels: t.issue.labels.filter(l => (personLabels as readonly string[]).includes(l)), executionId: t.latest?.input.executionId ?? null,
    openPrs: snapshot.prs.filter(p => p.state === 'open' && p.closingIssues.includes(t.issue.number)).map(p => p.number) }]));
}

/** Records the incidents of every completed reconciliation. Never throws: the log never blocks the Factory. */
export class IncidentLog {
  private marks = new Map<string, Map<number, IssueMark>>();
  /** needs-human removals the Factory made, kept for a day: the merge pass is asynchronous to the reconciliation. */
  private factoryCleared = new Map<string, MergeIntervention[]>();
  constructor(private store: IncidentStore, private now: () => Date = () => new Date()) {}
  async observed(repository: string, config: Config, snapshot: Snapshot | undefined,
    merge?: { takeInterventions(): MergeIntervention[]; progress(): ReadonlyMap<number, MergeProgress> }): Promise<void> {
    if (!snapshot) return;
    try {
      const now = this.now(), tasks = reconstruct(snapshot, config, now);
      const fresh = merge?.takeInterventions() ?? [];
      const kept = [...this.factoryCleared.get(repository) ?? [], ...fresh.filter(i => i.kind === 'needs-human-cleared')].filter(i => now.getTime() - Date.parse(i.at) <= dayMs);
      this.factoryCleared.set(repository, kept);
      const detected = detect({ repository, snapshot, tasks, trustedActors: config.manager.trustedActors, now, progress: merge?.progress() ?? new Map(),
        interventions: [...fresh.filter(i => i.kind !== 'needs-human-cleared'), ...kept], previous: this.marks.get(repository) ?? new Map() });
      this.marks.set(repository, marksOf(snapshot, tasks));
      let created = 0;
      for (const a of detected.actions) if (await recordAction(this.store, a) === 'created') created++;
      if (detected.approvals.length) await this.store.recordApprovals(repository, detected.approvals);
      const resolved = await resolveClosed(this.store, repository, detected.closed);
      if (created || resolved) console.log(JSON.stringify({ event: 'factory-incidents', repository, created, resolved }));
    } catch { console.warn(JSON.stringify({ event: 'factory-incidents', code: 'INCIDENTS_NOT_WRITTEN', repository })); }
  }
}

// ---- Reading: GET /v1/incidents and GET /v1/intervention-rate ----

const parseDays = (query: URLSearchParams, fallback: number) => Math.min(365, Math.max(1, Number.parseInt(query.get('days') ?? String(fallback), 10) || fallback));
const checkRepository = (query: URLSearchParams) => {
  const repository = query.get('repository');
  if (repository && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)) throw new Error('INVALID_REPOSITORY');
  return repository || null;
};
export interface IncidentReadStore extends IncidentStore {
  analyticsCalls(since: Date): Promise<AnalyticsCall[]>;
  analyticsIssues(): Promise<(AnalyticsIssue & { repository: string })[]>;
}

/** Incidents of the last `days` (default 7), newest first, with the effort: actions, time to resolution, known cost of the task since. */
export async function loadIncidents(store: IncidentReadStore, query: URLSearchParams, now = new Date()): Promise<{ generatedAt: string; from: string; to: string; repository: string | null; incidents: IncidentView[] }> {
  const days = parseDays(query, 7), repository = checkRepository(query), from = new Date(now.getTime() - days * dayMs);
  const incidents = await store.incidents(from, repository);
  const calls = incidents.length ? await store.analyticsCalls(from) : [];
  return { generatedAt: now.toISOString(), from: from.toISOString(), to: now.toISOString(), repository, incidents: incidents.map(({ keys: _keys, ...i }) => {
    void _keys;
    const known = calls.filter(c => c.repository.toLowerCase() === i.repository.toLowerCase() && c.issueNumber === i.issueNumber && c.at >= i.occurredAt && c.costUsd !== null);
    return { ...i, effort: { actions: i.actions, durationMs: i.resolvedAt ? Math.max(0, Date.parse(i.resolvedAt) - Date.parse(i.occurredAt)) : null,
      costUsd: known.length ? known.reduce((s, c) => s + (c.costUsd ?? 0), 0) : null } };
  }) };
}

export interface RateMetrics {
  incidents: number; escalations: number; completedTasks: number;
  /** Incidents / completed tasks; null without a completed task. */
  interventionRate: number | null;
  /** Share of the completed tasks with at least one incident; null without a completed task. */
  tasksWithIncidentShare: number | null;
  codingRuns: number; incidentsPerCodingRun: number | null; approvals: number;
  /** Incidents of the window whose task is not completed yet: they count towards the rate once the task completes. */
  openIncidents: number;
}
export interface RateSeries extends RateMetrics { modules: Record<IncidentModule, number>; series: ({ start: string } & RateMetrics)[] }
export interface InterventionRateView {
  generatedAt: string; from: string; to: string; days: number; bucket: 'day' | 'week'; repository: string | null;
  total: RateSeries; repositories: ({ repository: string } & RateSeries)[];
}
const ratio = (a: number, b: number) => b > 0 ? Math.round((a / b) * 1000) / 1000 : null;
const dayStart = (at: string | number) => new Date(at).toISOString().slice(0, 10);

/** The intervention rate (see the definitions above) per repository and in total, as a series per day or week and as the sum over the window. */
export function interventionRate(input: { incidents: Incident[]; issues: (AnalyticsIssue & { repository: string })[]; calls: AnalyticsCall[]; approvals: (IncidentApproval & { repository: string })[] },
  options: { from: Date; to: Date; bucket: 'day' | 'week'; repository?: string | null; now?: Date }): InterventionRateView {
  const repo = options.repository?.toLowerCase() ?? null, bucketOf = options.bucket === 'week' ? weekOf : dayStart;
  const inWindow = (at: string | null | undefined) => !!at && Date.parse(at) >= options.from.getTime() && Date.parse(at) < options.to.getTime();
  const mine = <T extends { repository: string }>(rows: T[]) => rows.filter(r => !repo || r.repository.toLowerCase() === repo);
  // A completed task: merged (a stack pull request into the default branch is one task however many issues it closes) or given up.
  const completed = new Map<string, { repository: string; at: string; issues: number[] }>();
  for (const i of mine(input.issues)) {
    const at = i.mergedAt ?? (i.outcome === 'abandoned' ? i.closedAt : null);
    if (!at || !inWindow(at)) continue;
    const key = i.mergedAt && i.prNumber !== null ? `${i.repository.toLowerCase()}#pr${i.prNumber}` : `${i.repository.toLowerCase()}#${i.issueNumber}`;
    const entry = completed.get(key);
    if (entry) entry.issues.push(i.issueNumber); else completed.set(key, { repository: i.repository, at, issues: [i.issueNumber] });
  }
  const withIncident = new Set(mine(input.incidents).map(i => `${i.repository.toLowerCase()}#${i.issueNumber}`));
  // An incident counts on the day its task completed (merged or given up), like the task itself, not on the day it was
  // reported: an old hang reported late lands with its task. One whose task is still open counts once the task
  // completes and is reported as open until then.
  const completedAt = new Map<string, string>();
  for (const i of mine(input.issues)) {
    const at = i.mergedAt ?? (i.outcome === 'abandoned' ? i.closedAt : null);
    if (at) completedAt.set(`${i.repository.toLowerCase()}#${i.issueNumber}`, at);
  }
  const attributed = mine(input.incidents).map(i => {
    const done = completedAt.get(`${i.repository.toLowerCase()}#${i.issueNumber}`);
    return { ...i, countedAt: done ?? null };
  });
  const incidents = attributed.filter((i): i is typeof i & { countedAt: string } => inWindow(i.countedAt));
  const open = attributed.filter(i => i.countedAt === null && inWindow(i.occurredAt));
  const coding = mine(input.calls).filter(c => c.step === 'coding' && inWindow(c.at));
  const approvals = mine(input.approvals).filter(a => inWindow(a.at));
  const repositories = [...new Set([...incidents, ...open, ...coding, ...approvals, ...completed.values()].map(r => r.repository))].sort();
  const starts: string[] = [];
  for (let t = Date.parse(dayStart(options.from.getTime())); t <= options.to.getTime(); t += dayMs) { const b = bucketOf(new Date(t).toISOString()); if (!starts.includes(b)) starts.push(b); }
  const metrics = (inc: Incident[], done: { repository: string; at: string; issues: number[] }[], runs: number, approved: number, pending: number): RateMetrics => {
    const withAny = done.filter(d => d.issues.some(n => withIncident.has(`${d.repository.toLowerCase()}#${n}`))).length;
    return { incidents: inc.length, escalations: inc.filter(i => i.escalation).length, completedTasks: done.length, interventionRate: ratio(inc.length, done.length),
      tasksWithIncidentShare: ratio(withAny, done.length), codingRuns: runs, incidentsPerCodingRun: ratio(inc.length, runs), approvals: approved, openIncidents: pending };
  };
  const series = (repository: string | null): RateSeries => {
    const pick = <T extends { repository: string }>(rows: T[]) => repository ? rows.filter(r => r.repository.toLowerCase() === repository.toLowerCase()) : rows;
    const inc = pick(incidents), done = pick([...completed.values()]), runs = pick(coding), appr = pick(approvals), pending = pick(open);
    const modules = Object.fromEntries(incidentModules.map(m => [m, inc.filter(i => i.module === m).length])) as Record<IncidentModule, number>;
    return { ...metrics(inc, done, runs.length, appr.length, pending.length), modules, series: starts.map(start => ({ start,
      ...metrics(inc.filter(i => bucketOf(i.countedAt) === start), done.filter(d => bucketOf(d.at) === start), runs.filter(c => bucketOf(c.at) === start).length,
        appr.filter(a => bucketOf(a.at) === start).length, pending.filter(i => bucketOf(i.occurredAt) === start).length) })) };
  };
  return { generatedAt: (options.now ?? new Date()).toISOString(), from: options.from.toISOString(), to: options.to.toISOString(), days: Math.round((options.to.getTime() - options.from.getTime()) / dayMs),
    bucket: options.bucket, repository: options.repository ?? null, total: series(null), repositories: repositories.map(repository => ({ repository, ...series(repository) })) };
}

/** GET /v1/intervention-rate?days=&bucket=day|week (default: 7 days, per day). */
export async function loadInterventionRate(store: IncidentReadStore, query: URLSearchParams, now = new Date()): Promise<InterventionRateView> {
  const days = parseDays(query, 7), repository = checkRepository(query), bucket = query.get('bucket') === 'week' ? 'week' : 'day';
  const from = new Date(now.getTime() - days * dayMs), to = new Date(now.getTime() + 1);
  // Incidents of tasks completed in the window may be older: read back as far as the cost analytics look.
  const incidents = await store.incidents(new Date(from.getTime() - analyticsLookbackDays * dayMs), repository);
  return interventionRate({ incidents, issues: await store.analyticsIssues(), calls: await store.analyticsCalls(from), approvals: await store.incidentApprovals(from) },
    { from, to, bucket, repository, now });
}
