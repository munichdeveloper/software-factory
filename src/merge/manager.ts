import type { Config } from '../config/index.js';
import type { Snapshot } from '../types.js';
import type { GitHubPort } from '../github/port.js';
import { permission } from '../policies/engine.js';
import type { MergeFacts, MergePort, MergeReviewer } from './contract.js';
import { setLlmSubject, withLlmContext } from '../llm/analytics.js';
import { checkRunName } from './check-run.js';
import { passingStates, type MergeOptions, type Pass, type Report, type Work } from './shared.js';
import { events, event, explain, changesRequested, approved, intervene, needsHuman, note, pauseReview } from './status.js';
import { adoptedBy, pendingRework, reworkRunning, attemptOf, ownership, owned, eligible } from './ownership.js';
import { heldBack, holdBack, pushHeld, heldBackStep } from './held.js';
import { handedOverForChecks, conflict, reworkOrHandOver } from './conflict.js';
import { baseRed, laterCommits, updateBranch, dispatch } from './branch-update.js';
import { postMerge, closeStackPart, onBaseReason, taskUnchanged, alreadyOnBase, closeTaskOnBase, stacks, closedPull, finishStep } from './completion.js';
import { predecessors, intake } from './intake.js';
import { checksStep } from './checks.js';
import { reviewCache, reviewAndAssess } from './review.js';
import { checkApproval, approvalOnTask, objectionCheck, approverOf, verdictStep, recheckStep, approvalStep } from './approval.js';
import { failure } from './failure.js';
import { dokuPull, dokuHold, dokuStep } from './doku.js';

export { mergeGate } from './gate.js';
export type { MergeOptions, ReviewHoldPort } from './shared.js';

export class MergeManager {
  constructor(public api: MergePort, public config: Config, public reviewer: MergeReviewer, public correlationId: string,
    public tasks?: Pick<GitHubPort, 'getIssue'> & Partial<Pick<GitHubPort, 'comments'>>, public options: MergeOptions = {}) {}
  // The steps of the merge pass live in a module each (src/merge/*.ts) and run with this manager as `this`.
  events = events;
  event = event;
  explain = explain;
  changesRequested = changesRequested;
  approved = approved;
  intervene = intervene;
  needsHuman = needsHuman;
  note = note;
  pauseReview = pauseReview;
  adoptedBy = adoptedBy;
  pendingRework = pendingRework;
  reworkRunning = reworkRunning;
  attemptOf = attemptOf;
  ownership = ownership;
  owned = owned;
  eligible = eligible;
  heldBack = heldBack;
  holdBack = holdBack;
  pushHeld = pushHeld;
  heldBackStep = heldBackStep;
  handedOverForChecks = handedOverForChecks;
  conflict = conflict;
  reworkOrHandOver = reworkOrHandOver;
  baseRed = baseRed;
  laterCommits = laterCommits;
  updateBranch = updateBranch;
  dispatch = dispatch;
  postMerge = postMerge;
  closeStackPart = closeStackPart;
  onBaseReason = onBaseReason;
  taskUnchanged = taskUnchanged;
  alreadyOnBase = alreadyOnBase;
  closeTaskOnBase = closeTaskOnBase;
  stacks = stacks;
  closedPull = closedPull;
  finishStep = finishStep;
  predecessors = predecessors;
  intake = intake;
  checksStep = checksStep;
  reviewCache = reviewCache;
  reviewAndAssess = reviewAndAssess;
  checkApproval = checkApproval;
  approvalOnTask = approvalOnTask;
  objectionCheck = objectionCheck;
  approverOf = approverOf;
  verdictStep = verdictStep;
  recheckStep = recheckStep;
  approvalStep = approvalStep;
  failure = failure;
  dokuPull = dokuPull;
  dokuHold = dokuHold;
  dokuStep = dokuStep;
  /** The head each pull request had when this pass last read it, and the risk class seen for a head (check runs). */
  heads = new Map<number, string>();
  risks = new Map<string, string>();
  /** Reads a pull request without the Factory's own check run: it shows the merge pass and must never gate it (issue #208). */
  async read(number: number) {
    const f = await this.api.facts(number);
    // A token without checks:read reads the Actions jobs only and never lists the check run of the app: the Factory knows
    // from its own writes that it set one for this head (issue #248).
    const own = f.checks.some(c => c.name === checkRunName) || (this.config.merge.checkRun !== false && !!this.options.checkRuns?.has?.(f.head));
    f.checks = f.checks.filter(c => c.name !== checkRunName);
    // GitHub counts that check run into mergeStateStatus: while it is in progress the pull request reads UNSTABLE. Every
    // review then saw the state change under it and the gate never saw CLEAN (geschaeftsideen-web#57). UNSTABLE with every
    // other check passing is the Factory's own check run alone.
    if (own && f.mergeState === 'UNSTABLE' && f.checks.every(c => passingStates.has(c.state))) f.mergeState = 'CLEAN';
    this.heads.set(number, f.head);
    return f;
  }
  /** One merge pass; its model calls are recorded for analytics under the pull request (and issue) they review. */
  run(snapshot: Snapshot) { return withLlmContext({}, () => this.pass(snapshot)); }
  /** Pull requests the last pass left for lack of review or merge budget; the next pass handles them first (#381). */
  waitedForBudget = new Set<number>();
  /** Pull requests whose step failed in the last pass; the next pass handles them after all others (#391). */
  failedLastPass = new Set<number>();
  async pass(snapshot: Snapshot) {
    const report: Report = { reviewed: 0, updated: 0, merged: 0, errors: [] };
    if (!this.config.factory.enabled || !this.config.merge.enabled || this.config.execution.dryRun || this.config.autonomy.profile === 'advisory') return report;
    if (permission(this.config, 'merge_pr') === 'deny') return report;
    await this.stacks(snapshot, report);
    // Every candidate is read in every pass (#381): branch updates, check handling and status notes are not limited, so
    // one pull request can never hold the others back. Only fresh reviews (maxReviewsPerRun) and merges (maxActionsPerRun)
    // are limited; a pull request that waited for one of them last pass comes first in this pass.
    const candidates = await this.api.candidates(), waited = this.waitedForBudget, failed = this.failedLastPass;
    this.waitedForBudget = new Set(); this.failedLastPass = new Set();
    const ordered = [...candidates.filter(n => waited.has(n) && !failed.has(n)), ...candidates.filter(n => !waited.has(n) && !failed.has(n)),
      ...candidates.filter(n => failed.has(n))];
    // Every review account answered that it is used up (SF #393): no further review or risk call in this pass. Pull
    // requests that need one wait with their order kept; everything else (checks, updates, cached verdicts) goes on.
    console.log(JSON.stringify({ event: 'factory-merge-pass', repository: this.api.repository, phase: 'start', startedAt: new Date().toISOString(), pulls: candidates.length }));
    const startedAt = Date.now(), timings: { pr: number; ms: number; phases: Record<string, number> }[] = [];
    const pass: Pass = { report, paused: false, hold: this.options.reviewHold };
    for (const number of ordered) {
      setLlmSubject({ repository: this.api.repository, prNumber: number, issueNumber: snapshot.prs.find(p => p.number === number)?.closingIssues[0] ?? null });
      let f: MergeFacts | undefined;
      const at = phaseClock('GitHub-Zustand lesen');
      try {
        f = await this.read(number);
        if (!this.eligible(f, snapshot)) continue;
        const work: Work = { f, number, snapshot, pass, at };
        if (f.state === 'closed') { await this.closedPull(work); continue; }
        // The steps of one pull request; each returns what the next one needs, or nothing when the pull request is done for this pass.
        const intake = await this.intake(work);
        if (!intake) continue;
        const held = await this.heldBackStep({ ...work, ...intake });
        if (!held) continue;
        const candidate = { ...work, ...intake, ...held };
        if (await this.checksStep(candidate)) continue;
        const keys = await this.reviewCache(candidate);
        if (!keys) continue;
        const reviewable = { ...candidate, ...keys };
        const reviewed = await this.reviewAndAssess(reviewable);
        if (!reviewed) continue;
        const judged = { ...reviewable, ...reviewed };
        const verdict = await this.verdictStep(judged);
        if (!verdict) continue;
        const verdicted = { ...judged, ...verdict };
        const live = await this.recheckStep(verdicted);
        if (!live) continue;
        const rechecked = { ...verdicted, ...live };
        if (await this.dokuStep(rechecked)) continue;
        const approved = await this.approvalStep(rechecked);
        if (!approved) continue;
        await this.finishStep({ ...rechecked, ...approved });
      } catch (error) {
        if (await this.failure({ f, number, snapshot, pass, at }, error)) break;
      } finally {
        const phases = at.durations();
        timings.push({ pr: number, ms: Object.values(phases).reduce((a, b) => a + b, 0), phases });
      }
    }
    console.log(JSON.stringify({ event: 'factory-merge-pass', repository: this.api.repository, phase: 'end', startedAt: new Date(startedAt).toISOString(), endedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt, pulls: timings }));
    return report;
  }
}

/** The step name of one pull request in a merge pass (`at.phase`), with the time spent in each name. */
function phaseClock(initial: string) {
  let current = initial, since = Date.now();
  const spent: Record<string, number> = {};
  const close = () => { const now = Date.now(); spent[current] = (spent[current] ?? 0) + now - since; since = now; };
  return { get phase() { return current; }, set phase(name: string) { close(); current = name; }, durations() { close(); return spent; } };
}
