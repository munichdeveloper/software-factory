import type { Config } from '../config/index.js';
import type { Snapshot } from '../types.js';
import type { MergeIntervention } from '../merge/contract.js';

export interface MergePassReport { reviewed: number; updated: number; merged: number; errors: string[] }

/**
 * Where the merge pass last left a pull request, for the queue view (software-factory-monitor): the step it reached and,
 * where it stopped, the Factory's own reason. Never model or pull request text. Kept in memory; a broker restart starts empty.
 */
export const mergeSteps = ['checks', 'checks-failed', 'conflict', 'branch-update', 'review', 'review-rejected', 'approval-required', 'gate', 'merging',
  'merged', 'handover', 'ops', 'stopped', 'waiting', 'error'] as const;
export type MergeStep = typeof mergeSteps[number];
export interface MergeProgress { pullRequest: number; step: MergeStep; detail: string | null; risk: string | null; at: string }
export type MergeObserver = (pullRequest: number, step: MergeStep, detail?: string | null, risk?: string | null) => void;
/** Progress older than this is dropped: the pull request left the merge pass (merged long ago, closed or no longer a candidate). */
const progressTtlMs = 48 * 3600000;

/**
 * The merge pass of one repository in the broker. It runs after a reconciliation, in the background: an AI review can
 * take longer than the Manager waits for a reconciliation. At most one pass runs at a time; a start during a pass is
 * made up for at most once, right after it.
 */
export class RuntimeMerge {
  private running?: Promise<void>;
  private again?: { config: Config; snapshot: Snapshot };
  /** Errors of the last completed pass (pull request numbers and status codes only), reported with the next reconciliation. */
  errors: string[] = [];
  /** Applies a click on the approval button of the check run (issue #246); set where the broker has check runs. */
  checkApproval?: (config: Config, click: { pullRequest: number; head: string; identifier: string; login: string; deliveryId: string }) => Promise<{ applied: boolean }>;
  private progressByPr = new Map<number, MergeProgress>();
  private pending: MergeIntervention[] = [];
  /** What the merge pass saw for the intervention log since the last call (in memory, at most 500). */
  takeInterventions(): MergeIntervention[] { const taken = this.pending; this.pending = []; return taken; }
  constructor(private repositoryId: number, private pass: (config: Config, snapshot: Snapshot, observe: MergeObserver, intervene: (i: MergeIntervention) => void) => Promise<MergePassReport>,
    private now: () => number = Date.now) {}
  /** Starts a pass unless merging is off or one is running; a start during a pass runs once after it. Never rejects. */
  start(config: Config, snapshot: Snapshot): Promise<void> | null {
    if (!config.merge.enabled) return null;
    if (this.running) { this.again = { config, snapshot }; return null; }
    this.running = this.pass(config, snapshot, (pullRequest, step, detail = null, risk = null) => {
      const previous = this.progressByPr.get(pullRequest);
      this.progressByPr.set(pullRequest, { pullRequest, step, detail: detail ? detail.slice(0, 400) : null,
        risk: risk ?? previous?.risk ?? null, at: new Date(this.now()).toISOString() });
    }, i => { if (this.pending.length < 500) this.pending.push(i); }).then(report => {
      this.errors = report.errors.map(e => `Merge: ${e}`);
      // Errors carry pull request numbers and HTTP status codes only.
      if (report.reviewed || report.updated || report.merged || report.errors.length) console.log(JSON.stringify({ event: 'factory-merge',
        repositoryId: this.repositoryId, reviewed: report.reviewed, updated: report.updated, merged: report.merged, errors: report.errors }));
    }, (error: unknown) => {
      const status = error && typeof error === 'object' && 'status' in error ? String(error.status) : 'unavailable';
      this.errors = [`Merge: pass failed before reading pull requests (${status})`];
      console.warn(JSON.stringify({ event: 'factory-merge-failed', repositoryId: this.repositoryId, status }));
    })
      .finally(() => {
        this.running = undefined;
        const next = this.again; this.again = undefined;
        if (next) this.start(next.config, next.snapshot);
      });
    return this.running;
  }
  /** The last step of every pull request the merge pass looked at recently. */
  progress(): ReadonlyMap<number, MergeProgress> {
    const cutoff = this.now() - progressTtlMs;
    for (const [n, p] of this.progressByPr) if (Date.parse(p.at) < cutoff) this.progressByPr.delete(n);
    return this.progressByPr;
  }
}
