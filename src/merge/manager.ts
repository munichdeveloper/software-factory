import { judgedOnly, requiredNames } from './external-checks.js';
import { frozenSnapshot, readFrozenIssue } from '../state/frozen-text.js';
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
import { claimFront, queueWait, occupyFront } from './queue.js';
import { checksStep } from './checks.js';
import { reviewCache, reviewAndAssess } from './review.js';
import { checkApproval, approvalOnTask, objectionCheck, approverOf, verdictStep, recheckStep, approvalStep } from './approval.js';
import { failure } from './failure.js';
import { dokuMark } from './doku.js';
import { configStep } from './config-change.js';

export { mergeGate } from './gate.js';
export type { MergeOptions, ReviewHoldPort } from './shared.js';

export class MergeManager {
  constructor(public api: MergePort, public config: Config, public reviewer: MergeReviewer, public correlationId: string,
    public tasks?: Pick<GitHubPort, 'getIssue'> & Partial<Pick<GitHubPort, 'comments' | 'snapshot'>>, public options: MergeOptions = {}) {
    // Every read of a task sees the text it was started with (state/frozen-text.ts).
    if (tasks) this.tasks = { getIssue: number => readFrozenIssue(tasks, config.manager.trustedActors, number),
      ...(tasks.comments ? { comments: (number: number) => tasks.comments!(number) } : {}),
      ...(tasks.snapshot ? { snapshot: async (workflow: string | null) => frozenSnapshot(await tasks.snapshot!(workflow, config.manager.trustedActors), config.manager.trustedActors) } : {}) };
  }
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
  claimFront = claimFront;
  queueWait = queueWait;
  occupyFront = occupyFront;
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
  dokuMark = dokuMark;
  configStep = configStep;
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
    const required = requiredNames(f, this.config);
    if (own && f.mergeState === 'UNSTABLE' && f.checks.filter(c => !judgedOnly(c, required)).every(c => passingStates.has(c.state))) f.mergeState = 'CLEAN';
    this.heads.set(number, f.head);
    return f;
  }
  /** One merge pass; its model calls are recorded for analytics under the pull request (and issue) they review. */
  run(snapshot: Snapshot) { return withLlmContext({}, () => this.pass(frozenSnapshot(snapshot, this.config.manager.trustedActors))); }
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
    const startedAt = Date.now(), timeline: { pullRequest: number; phases: { phase: string; ms: number }[] }[] = [];
    const pass: Pass = { report, paused: false, hold: this.options.reviewHold, queue: { front: null, waiting: [], alone: ordered.length === 1 } };
    for (const number of ordered) {
      setLlmSubject({ repository: this.api.repository, prNumber: number, issueNumber: snapshot.prs.find(p => p.number === number)?.closingIssues[0] ?? null });
      let f: MergeFacts | undefined;
      // Every phase change is timed, so a pull request's wait can be assigned to a phase (#919).
      const phases: { phase: string; ms: number }[] = []; let current = 'GitHub-Zustand lesen', since = Date.now();
      const at = { get phase() { return current; }, set phase(value: string) { const t = Date.now(); phases.push({ phase: current, ms: t - since }); current = value; since = t; } };
      timeline.push({ pullRequest: number, phases });
      try {
        f = await this.read(number);
        if (await this.configStep({ f, number, snapshot, pass, at })) continue;
        if (!this.eligible(f, snapshot)) continue;
        const work: Work = { f, number, snapshot, pass, at };
        if (f.state === 'closed') { await this.closedPull(work); continue; }
        // The steps of one pull request; each returns what the next one needs, or nothing when the pull request is done for this pass.
        const intake = await this.intake(work);
        if (!intake) continue;
        await this.dokuMark(f, number, intake.owner);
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
        // Up to date and without a person to wait for: this pull request is in the merge queue's front (nobody else is updated).
        this.occupyFront(pass, f);
        const verdicted = { ...judged, ...verdict };
        const live = await this.recheckStep(verdicted);
        if (!live) continue;
        const rechecked = { ...verdicted, ...live };
        const approved = await this.approvalStep(rechecked);
        if (!approved) continue;
        await this.finishStep({ ...rechecked, ...approved });
      } catch (error) {
        if (await this.failure({ f, number, snapshot, pass, at }, error)) break;
      } finally { phases.push({ phase: current, ms: Date.now() - since }); }
    }
    const endedAt = Date.now();
    console.log(JSON.stringify({ event: 'factory-merge-pass', repository: this.api.repository, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(),
      durationMs: endedAt - startedAt, pullRequests: timeline.map(t => ({ pullRequest: t.pullRequest, phases: t.phases.filter(p => p.ms > 0) })) }));
    return report;
  }
}
