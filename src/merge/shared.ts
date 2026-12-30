import type { Config } from '../config/index.js';
import type { Snapshot } from '../types.js';
import { decodeEvent, type HarnessEvent } from '../state/events.js';
import { needsHumanLabel, type LocatedReview, type MergeFacts, type MergeIntervention, type MergeReview, type ReviewInput } from './contract.js';
import type { RiskAssessor, RiskRecord } from './risk.js';
import type { MergeObserver } from '../runtime/merge.js';
import type { HeldBackData } from './held-back.js';
import type { Exhaustion } from '../llm/exhaustion.js';
import type { ObjectionChecker } from './objection.js';
import type { CheckApprovals, MergeCheckRuns } from './check-run.js';

/** Escapes mentions and markup of text that goes into a comment. */
export const safe = (s: string) => s.replaceAll('@', '@\u200b').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
// The broker's own display-only risk and hand-over labels are no input of a review: setting them must not invalidate it.
export const factsKey = (f: MergeFacts) => ({ ...f, comments: [], labels: f.labels.filter(l => !l.startsWith('sf:risk-') && l !== needsHumanLabel).sort(),
  nativeRequiredChecks: [...f.nativeRequiredChecks].sort(),
  // An external check that is not red counts the same whether it runs or passes: only a red one changes what the review judges.
  checks: f.checks.map(c => c.external && !failedCheck(c.state) ? { ...c, state: 'nicht-rot', summary: undefined, detail: undefined } : c).sort((a, b) => `${a.name}:${a.state}`.localeCompare(`${b.name}:${b.state}`)) });
/** A review that stops the merge of its head: changes requested, deferred to a person, or a blocking finding. */
export const rejects = (review: MergeReview | LocatedReview) => review.findings.some(x => x.severity === 'blocking') || ['request_changes', 'defer'].includes(review.decision);
export const failedCheck = (state: string) => ['failure', 'timed_out', 'cancelled', 'startup_failure', 'error'].includes(state);
export const blockedLabel = (f: MergeFacts) => f.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l));
export const clip = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1)}…` : s;
/** Check and commit status states that do not hold a merge back. */
export const passingStates = new Set(['success', 'neutral', 'skipped']);
export const baseChanged = 'Basis hat sich geändert; Branch wird aktualisiert und neu geprüft';
export const behind = (f: MergeFacts, config: Config) => config.merge.protection === 'factory' ? !!f.behindBy : f.mergeState === 'BEHIND';
export interface MergeOptions {
  /** Only pull requests the Factory published for its own tasks; no adoption by label (an issue-scoped broker). */
  ownedOnly?: boolean;
  /**
   * The repository's Factory config file. Set only where the config of the pass is the one of the default branch: it lets
   * the pass merge the SF Manager's config pull requests (merge/config-change.ts).
   */
  configPath?: string;
  /** Assesses the risk class of a head when merge.risk is enabled; without it every assessment fails closed (critical). */
  assessor?: RiskAssessor;
  /** The objection check (#466) for merge.risk.objectionCheckFrom; without it every PR above the threshold waits for a person. */
  objection?: ObjectionChecker;
  /** Told where each pull request stands after this pass looked at it (the queue view's merge step); display only. */
  observe?: MergeObserver;
  /** Shows the same steps as a check run on the head of each pull request (issue #208); display only. */
  checkRuns?: MergeCheckRuns;
  /** The approvals the check-run buttons stand for (issue #246); without it the check run has no button. */
  approvals?: CheckApprovals;
  /** The provider hold of review and risk calls (SF #393), kept across passes; without it every pass asks the chain. */
  reviewHold?: ReviewHoldPort;
  /** Told what counts for the intervention log (foreign commits, hand-overs, approvals); never fails the pass. */
  intervention?: (i: MergeIntervention) => void;
}
/** The broker's review hold (runtime/provider-hold.ts) for one repository. */
export interface ReviewHoldPort {
  /** True while every review account is used up: no review or risk call (a due probe runs inside). */
  held(): Promise<boolean>;
  /** The reviewer or risk chain answered only with exhaustion. */
  exhausted(accounts: Exhaustion[]): Promise<void>;
  /** A review or risk call succeeded. */
  succeeded(): Promise<void>;
}
/** The journaled decision that a pull request's change is already on its base (software-factory#384). */
export type AlreadyOnBase = Extract<HarnessEvent['data'], { type: 'merge_already_on_base' }>;
/** A pull request the Factory published for a task, with the outcome it was published with. */
/** `executionId`: the newest attempt that published this pull request (a rework publishes on the branch of the first attempt). */
/** `unjournaled`: the newest publication's attempt has no journaled result yet, so it has no status. */
export interface Ownership { task: Snapshot['issues'][number]; status: string; publishedHead: string | null; executionId: string; unjournaled: boolean }
export type Task = Snapshot['issues'][number];
export interface Report { reviewed: number; updated: number; merged: number; errors: string[] }
/** State of one merge pass that every candidate shares. */
export interface Pass { report: Report; paused: boolean; hold: ReviewHoldPort | undefined; queue: { front: number | null; waiting: number[]; alone: boolean } }
/** What the steps of the pass know about the candidate they work on; `at.phase` names the step for an error message. */
export interface Work { f: MergeFacts; number: number; snapshot: Snapshot; pass: Pass; at: { phase: string } }
/** Ownership of the pull request and the facts that follow from it. */
export interface Intake { ownership: Ownership | undefined; owner: Task | undefined; adopted: boolean; revalidated: string | null; stackOrigin: number | null }
/** Held-back GitHub folder files of the pull request (#320). */
export interface Held { held: { id: string; data: HeldBackData | null } | null; heldPushed: Extract<HarnessEvent['data'], { type: 'held_back_pushed' }> | undefined; heldGate: boolean; heldCheck: boolean }
export type Candidate = Work & Intake & Held;
/** The keys of the review and its cache. */
export interface ReviewKeys { sourceTask: { number: number; title: string; body: string } | null; earlierRequest: Extract<HarnessEvent['data'], { type: 'merge_changes_requested' }> | undefined;
  reviewKey: string; verdictKey: string; cached: ReturnType<typeof decodeEvent>; ownKeyOf: (fingerprint: string) => string;
  /** The verdict is an earlier one of the same own change (#728): it is not journaled again. */ reusedOwn?: boolean;
  /** Fingerprint of the pull request's own change, when the journal made the pass compute it. */ fingerprint?: string }
export type Reviewable = Candidate & ReviewKeys;
/** The review verdict and the risk assessment of the head. */
export interface Reviewed { review: MergeReview; riskRecord: RiskRecord | null; riskKey: string | null; risk: Config['merge']['risk'];
  load: () => Promise<ReviewInput>; plan: () => Promise<ReviewInput[]> }
export type Judged = Reviewable & Reviewed;
/** What the verdict means for the merge: hand-over, deferral, risk gate and a person's approval. */
export interface Verdict { blocked: boolean; deferred: boolean; riskGate: boolean; overridable: boolean; approvalFor: () => string;
  approverIn: (comments: MergeFacts['comments']) => Promise<string | null>; overruledBy: string | null }
export type Verdicted = Judged & Verdict;
/** The pull request and its task read again after the review. */
export interface Live { live: MergeFacts; liveOwner: Task | undefined }
export type Rechecked = Verdicted & Live;
export type Finishing = Rechecked & { objectionWarnings: string[] };
