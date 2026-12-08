import type { AnalyticsCall, AnalyticsIssue } from './analytics.js';
import type { StoredRuntimeEvent } from './events.js';

/**
 * Conflict metrics (software-factory#516, measure M8): how many Factory pull requests had a merge conflict, how it was
 * resolved, what the conflict reworks cost and how often a start waited for the open pull request limit or the file overlap
 * check. Nothing here reads GitHub: it aggregates what the broker stores.
 *
 * - pull requests: issues with a pull request merged (mergedAt) in the period, and abandoned issues (outcome `abandoned`, closedAt in
 *   the period) that had a Factory pull request: the stored issue only names a merged pull request, so a closed one is known from a
 *   recorded call or conflict with a pull request number, or a hand-over;
 * - conflicts: runtime events `pr_conflict` (from `merge_handover` with decision `conflict` = a person, and
 *   `merge_changes_requested` with cause `conflict` = conflict rework; resolution `regenerate` for a conflict in generated files
 *   the broker regenerated), `conflict_rework_run` (the rework's execution, for its cost from the usage records) and
 *   `start_wait_ended` (a start held by the open pull request limit or the overlap check, with its waiting time).
 */
/** The only event types the conflict metrics read: asked for by type so the row limit is not spent on other events. */
export const conflictEventTypes = ['pr_conflict', 'conflict_rework_run', 'start_wait_ended'] as const;
export const conflictTargetShare = 0.1;
export interface StartWaits { count: number; waitedMs: number }
export interface ConflictRepository {
  repository: string;
  /** Factory pull requests merged or closed in the period. */
  pullRequests: { merged: number; closed: number; total: number };
  /** Of those, the ones with at least one conflict, and their share (null without pull requests). */
  withConflict: number; conflictShare: number | null;
  /** Conflicts of the period by how they were resolved. */
  resolved: { regenerated: number; rework: number; person: number };
  /** Conflict rework runs of the period and what they cost (usage records). */
  conflictRework: { runs: number; costUsd: number };
  startWaits: { prLimit: StartWaits; overlap: StartWaits; total: StartWaits };
}
export interface ConflictMetrics {
  from: string; to: string;
  /** Target of the Factory: no conflicts in generated files, and under this share of the pull requests with a conflict. */
  target: { conflictShare: number; generatedFileConflicts: 0 };
  total: Omit<ConflictRepository, 'repository'>;
  repositories: ConflictRepository[];
}
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;
const blank = (): Omit<ConflictRepository, 'repository'> => ({ pullRequests: { merged: 0, closed: 0, total: 0 }, withConflict: 0, conflictShare: null,
  resolved: { regenerated: 0, rework: 0, person: 0 }, conflictRework: { runs: 0, costUsd: 0 },
  startWaits: { prLimit: { count: 0, waitedMs: 0 }, overlap: { count: 0, waitedMs: 0 }, total: { count: 0, waitedMs: 0 } } });

export function conflictMetrics(events: StoredRuntimeEvent[], calls: AnalyticsCall[], issues: (AnalyticsIssue & { repository: string })[],
  options: { from: Date; to: Date; repository?: string | null }): ConflictMetrics {
  const repo = options.repository?.toLowerCase() ?? null, rows = new Map<string, Omit<ConflictRepository, 'repository'>>();
  const row = (repository: string) => { const k = repository.toLowerCase(); if (!rows.has(k)) rows.set(k, blank()); return rows.get(k)!; };
  const inRange = (at: string | null | undefined) => { if (!at) return false; const t = Date.parse(at); return t >= options.from.getTime() && t < options.to.getTime(); };
  const mine = <T extends { repository: string }>(list: T[]) => list.filter(x => !repo || x.repository.toLowerCase() === repo);
  const conflicted = new Set(mine(events).filter(e => e.type === 'pr_conflict').map(e => `${e.repository.toLowerCase()}#${e.issueNumber}`));

  // Issues known to have had a pull request that was not merged: calls and conflicts name the pull request number.
  const hadPr = new Set([...mine(calls).filter(c => c.issueNumber !== null && c.prNumber !== null).map(c => `${c.repository.toLowerCase()}#${c.issueNumber}`),
    ...mine(events).filter(e => e.type === 'pr_conflict').map(e => `${e.repository.toLowerCase()}#${e.issueNumber}`)]);
  for (const i of mine(issues)) {
    const merged = !!i.mergedAt && inRange(i.mergedAt);
    const closed = !merged && i.outcome === 'abandoned' && inRange(i.closedAt) && (i.prNumber !== null || !!i.handoverAt || hadPr.has(`${i.repository.toLowerCase()}#${i.issueNumber}`));
    if (!merged && !closed) continue;
    const r = row(i.repository);
    r.pullRequests[merged ? 'merged' : 'closed']++; r.pullRequests.total++;
    if (conflicted.has(`${i.repository.toLowerCase()}#${i.issueNumber}`)) r.withConflict++;
  }
  const reworkRuns = new Map<string, string>();
  for (const e of mine(events)) {
    if (e.type === 'conflict_rework_run' && e.executionId) { reworkRuns.set(e.executionId, e.repository); if (inRange(e.at)) row(e.repository).conflictRework.runs++; continue; }
    if (e.type === 'pr_conflict' && inRange(e.at)) {
      const r = row(e.repository), how = e.data.resolution;
      if (how === 'regenerate') r.resolved.regenerated++; else if (how === 'rework') r.resolved.rework++; else if (how === 'person') r.resolved.person++;
    }
    if (e.type === 'start_wait_ended' && inRange(e.at)) {
      const w = row(e.repository).startWaits, ms = typeof e.data.waitedMs === 'number' ? e.data.waitedMs : 0;
      const kind = e.data.code === 'WAITS_FOR_PR_LIMIT' ? w.prLimit : e.data.code === 'WAITS_FOR_OVERLAP' ? w.overlap : null;
      if (kind) { kind.count++; kind.waitedMs += ms; w.total.count++; w.total.waitedMs += ms; }
    }
  }
  for (const c of mine(calls)) if (c.executionId && reworkRuns.get(c.executionId)?.toLowerCase() === c.repository.toLowerCase() && inRange(c.at)) row(c.repository).conflictRework.costUsd += c.costUsd ?? 0;

  const total = blank();
  const finish = (r: Omit<ConflictRepository, 'repository'>) => { r.conflictShare = r.pullRequests.total ? round(r.withConflict / r.pullRequests.total, 3) : null; r.conflictRework.costUsd = round(r.conflictRework.costUsd, 4); return r; };
  for (const r of rows.values()) {
    for (const k of ['merged', 'closed', 'total'] as const) total.pullRequests[k] += r.pullRequests[k];
    total.withConflict += r.withConflict;
    for (const k of ['regenerated', 'rework', 'person'] as const) total.resolved[k] += r.resolved[k];
    total.conflictRework.runs += r.conflictRework.runs; total.conflictRework.costUsd += r.conflictRework.costUsd;
    for (const k of ['prLimit', 'overlap', 'total'] as const) { total.startWaits[k].count += r.startWaits[k].count; total.startWaits[k].waitedMs += r.startWaits[k].waitedMs; }
  }
  const names = [...events.map(e => e.repository), ...issues.map(i => i.repository)];
  return { from: options.from.toISOString(), to: options.to.toISOString(), target: { conflictShare: conflictTargetShare, generatedFileConflicts: 0 }, total: finish(total),
    repositories: [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, r]) => ({ repository: names.find(x => x.toLowerCase() === k) ?? k, ...finish(r) })) };
}
