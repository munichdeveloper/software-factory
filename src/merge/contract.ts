import type { HeldBackData } from './held-back.js';
import { z } from 'zod';
import type { Comment } from '../types.js';

/** The start of the review reason a conflict rework hands the worker. Text only: urn:sf-conflict-rework, never this wording, marks a conflict rework. */
export const conflictReasonPrefix = 'Merge-Konflikt:';

/** A Factory pull request the review sent back to a person (no automatic rework, or a decision that needs a human). */
export const needsHumanLabel = 'sf:needs-human';
export const mergeReviewSchema = z.strictObject({ decision: z.enum(['merge', 'update_branch', 'request_changes', 'defer']),
  reason: z.string().min(1).max(3000), findings: z.array(z.strictObject({
    path: z.string().max(500), severity: z.enum(['blocking', 'warning']), explanation: z.string().min(1).max(2000)
  })).max(15) });
export type MergeReview = z.infer<typeof mergeReviewSchema>;
/**
 * Where a finding points to in the head version (issue: inline review comments). Only the review's own output carries it;
 * the journaled review (mergeReviewSchema) stays unchanged, so older releases keep reading the journal. `line`: line number
 * in the head version of the file, `excerpt`: a short exact copy of that line; both null when the finding has no line.
 */
const findingLocation = { line: z.number().int().min(1).max(1000000).nullable(), excerpt: z.string().max(300).nullable() };
/** Most unchanged base files a review may ask for. */
export const maxNeedsFiles = 10;
/** Rounds per head in which a review may ask for further unchanged base files. */
export const maxReloadRounds = 3;
/** Starts the reason of a technical deferral: the review lacked files and found nothing blocking (monitor, ops agent). */
export const reviewIncompleteReason = 'review-incomplete:';
/** What the model returns: the journaled review plus the location of every finding (all keys required for strict output). */
export const reviewOutputSchema = z.strictObject({ ...mergeReviewSchema.shape,
  /** Up to 10 repository paths of unchanged base files the review needs to read before it can decide (empty: none). */
  needsFiles: z.array(z.string().min(1).max(500)).max(maxNeedsFiles).default([]),
  findings: z.array(z.strictObject({ ...mergeReviewSchema.shape.findings.element.shape, ...findingLocation })).max(15) });
/** A review with or without locations: what a reviewer may return and what the merge manager reads. */
export const locatedReviewSchema = z.strictObject({ ...mergeReviewSchema.shape,
  needsFiles: z.array(z.string().min(1).max(500)).max(maxNeedsFiles).optional(),
  findings: z.array(z.strictObject({ ...mergeReviewSchema.shape.findings.element.shape,
    line: findingLocation.line.optional(), excerpt: findingLocation.excerpt.optional() })).max(15) });
export type LocatedReview = z.infer<typeof locatedReviewSchema>;
/** The review as journaled: the locations are dropped (they only place the GitHub review's inline comments). */
export const plainReview = (review: LocatedReview): MergeReview => ({ decision: review.decision, reason: review.reason,
  findings: review.findings.map(({ path, severity, explanation }) => ({ path, severity, explanation })) });
/** One inline comment of the GitHub pull request review, on a line of the head version that the diff shows. */
export interface ReviewComment { path: string; line: number; body: string }
/** The branch of a config change the SF Manager prepared (merge/config-change.ts). */
export const configBranch = /^sf-manager\/config\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What only a config pull request is judged by; `commits` are those on top of the base, in the order GitHub lists them. */
export interface ConfigPullRequest { author: string; head: string; defaultBranch: string; files: { path: string; status: string }[];
  commits: { sha: string; parents: string[]; author: string }[];
  /** The config file around a base update, only when the head is not the oldest commit: at that commit's parent, at that
   * commit, at the merge base of head and base, and at the head. */
  contents?: { before: string; first: string; base: string; head: string };
  /** Changes of the branch ref: the commit it pointed to afterwards and the account GitHub authenticated for it. */
  pushes: { after: string; actor: string }[] }
/** `context` error: the head adds nothing to the base. Not a limit: the pull request is closed, not handed to a person. */
export const emptyChangeError = 'Change set is empty';
export interface MergeFacts {
  number: number; title: string; body: string; head: string; base: string; headBranch: string; baseBranch: string;
  state: string; draft: boolean; sameRepository: boolean; labels: string[]; mergeState: string; reviewDecision: string | null;
  unresolvedThreads: string[]; /** `summary`: what the check reports about a failure (title and summary of a check run, the failed steps of an Actions job). */
  checks: { name: string; state: string; summary?: string;
    /** A check run of an external app (not GitHub Actions, not the Factory's own): judged by the review, never a gate unless required. */
    external?: boolean; detail?: { title: string; summary: string; text: string } }[];
  mergeSha: string | null; mergeActorType: string | null;
  strictChecks: boolean; nativeRequiredChecks: string[]; comments: Comment[];
  /** Commits of the current base that the head does not contain; null when unknown. */
  behindBy?: number | null;
}
/**
 * One changed file. `contentScope` 'excerpt': the file alone exceeds a review part, so `content` holds the lines around
 * every hunk (see merge/parts.ts) instead of the whole file; every changed line is still included. 'lockfile': a generated
 * npm lockfile; `patch` lists the packages it adds, changes and removes (merge/lockfile.ts) and `content` is null.
 * 'generated': a file the validation plan regenerates; `patch` is a short summary (command, changed lines), `content` is null.
 */
export interface ReviewChange { path: string; status: string; patch: string; content: string | null;
  /** Base version of a modified workflow file, for the content rules of the risk classification (merge/workflow-risk.ts). */
  baseContent?: string | null; contentScope?: 'excerpt' | 'lockfile' | 'generated';
  /** The path a renamed file had before (status 'renamed'); part of the fingerprint of the pull request's own change (#378). */
  previousPath?: string }
/** The diff from an earlier reviewed head to the current one; `incomplete` lists files whose patch is cut off or missing. */
export interface ChangesSince { files: { path: string; status: string; patch: string }[]; incomplete: string[] }
export interface ReviewInput { facts: MergeFacts; trustedScope: string; trustedInstructions: string;
  sourceTask?: { number: number; title: string; body: string };
  changes: ReviewChange[];
  /** Trusted note from the broker about the validation the PR text describes (a repaired blocked run, issue #188). */
  validationNote?: string;
  /** Trusted note: held-back GitHub folder files are part of the change but deliberately not on the branch until a person approves (#807). */
  heldBackNote?: string;
  /**
   * Set for the review of a rework attempt: the findings of the task's earlier `merge_changes_requested` review and the diff
   * from the head that review judged to the current head (null where GitHub cannot compare the two).
   */
  rework?: { reviewedHead: string; findings: MergeReview['findings']; changesSince: ChangesSince | null };
  /** Unchanged files of the base commit a review asked for (`needsFiles`); `refused` names why one is not shown. Untrusted data. */
  baseFiles?: { path: string; content: string | null; refused?: string }[];
  /** The file paths (no contents) of the base commit, so `needsFiles` names existing files; only set when it fits. Untrusted data. */
  basePaths?: string[];
  /** Set when a large change set is reviewed in parts: which part this is and the pull request's other changed files. */
  part?: { index: number; total: number; otherFiles: { path: string; status: string; lines: number; patch?: string }[] } }
export interface MergeReviewer { review(input: ReviewInput): Promise<MergeReview | LocatedReview> }
/** A predecessor named by `Depends on:` in a pull request text: a pull request or an issue of the repository. */
export interface Predecessor { kind: 'pr' | 'issue'; state: 'open' | 'closed'; merged: boolean; body: string }
export interface MergePort {
  readonly repository: string;
  /** Looks up a number named by `Depends on:` (pull request or issue); null when it does not exist. */
  predecessor?(number: number): Promise<Predecessor | null>;
  candidates(): Promise<number[]>;
  facts(number: number): Promise<MergeFacts>;
  /** Author, changed files, commits and pushes of a pull request on a config branch; lists longer than 100 entries are cut off. */
  configPullRequest?(facts: MergeFacts, path: string): Promise<ConfigPullRequest>;
  /** Throws `emptyChangeError` for an empty comparison, unless `allowEmpty`: held-back files are then the whole change (#1083). */
  context(facts: MergeFacts, maxFiles: number, maxBytes: number, allowEmpty?: boolean): Promise<ReviewInput>;
  /** The files changed from commit `from` to commit `to` (patches clipped; `incomplete` names files cut off or without patch); null when `from` is no ancestor of `to` or GitHub cannot compare. */
  changesSince?(from: string, to: string): Promise<ChangesSince | null>;
  /** The paths of all files of the base commit; null when GitHub cuts the list off. */
  basePaths?(facts: MergeFacts): Promise<string[] | null>;
  /**
   * Unchanged files of the base commit a review asked for. Paths outside the repository, ignored by the context rules
   * (generated files, binary or too large files, missing files) come back with `refused` instead of content.
   */
  baseFiles?(facts: MergeFacts, paths: string[], maxBytes: number): Promise<NonNullable<ReviewInput['baseFiles']>>;
  comment(number: number, body: string): Promise<void>;
  /** Merges the base into the branch while its head is `head`; throws MERGE_CONFLICT when the two conflict. */
  update(number: number, head: string): Promise<string>;
  merge(number: number, head: string, method: 'squash' | 'merge' | 'rebase'): Promise<string>;
  dispatch(workflow: string, ref: string): Promise<void>;
  /**
   * Whether `workflow` exists and can be started with workflow_dispatch from `ref` (default: the default branch), i.e. its
   * file there declares a workflow_dispatch trigger. GitHub refuses any other dispatch with 422 (issue #195).
   */
  workflowAvailable(workflow: string, ref?: string): Promise<boolean>;
  canApprove(login: string): Promise<boolean>;
  /** Sets `label` as the pull request's only `sf:risk-*` label (display only; never read as authorization). */
  riskLabel?(number: number, label: string): Promise<void>;
  /** Marks a draft pull request ready for review, only while its head is still `head`. */
  ready?(number: number, head: string): Promise<void>;
  /**
   * Logins of the authors of the commits `head` adds on top of `from` (the committer where GitHub knows no author account,
   * '' where it knows neither); null when `head` does not contain `from`.
   */
  pushedSince?(from: string, head: string): Promise<string[] | null>;
  /** Login of the account that pushed `head` to `branch` (repository activity); null where it is not recorded. */
  pusherOf?(branch: string, head: string): Promise<string | null>;
  /**
   * Adds (`on`) or removes the `sf:needs-human` label of a pull request or of its task (display and filter only; never
   * read as authorization).
   */
  needsHuman?(number: number, on: boolean): Promise<void>;
  /** Adds a label to the pull request (`sf:doku` on a documentation order's pull request). */
  addLabel?(number: number, label: string): Promise<void>;
  /** The checks of the base commit `base` (only runs on the base branch `branch` when given; the manager caches it briefly); empty or absent when unknown. */
  baseChecks?(base: string, branch?: string): Promise<{ name: string; state: string }[]>;
  /**
   * The open pull request from the stack branch of `origin` to the default branch, created (with the adopt label) where
   * the branch exists, is ahead of the default branch and has none; null when there is nothing to propose.
   */
  stackPullRequest?(origin: number, title: string, body: string): Promise<number | null>;
  /**
   * Pushes held-back GitHub folder files (merge/held-back.ts) as one commit on top of the pull request head `facts.head`,
   * with a token that may write workflow files. `facts.head` must contain `data.head`, and each held path must still have
   * its content of `data.head` there (else HELD_BACK_STALE). A head whose commit already carries the trailer of `data.id`
   * is returned as it is. Returns the new head.
   */
  pushHeldBack?(facts: MergeFacts, data: HeldBackData, approver: string): Promise<string>;
  /** Closes the pull request without merging (its changes are already on the base; the reason is journaled before). */
  closePullRequest?(number: number): Promise<void>;
  /** Comments on the issue and closes it as completed (a stack part merged into its stack branch, or a change already on the base). */
  closeIssue?(number: number, body: string): Promise<void>;
  /**
   * Publishes a fresh AI review as a GitHub pull request review of `head` with event COMMENT (display only; the journal
   * comment stays the record). `comments` are inline comments on lines the diff shows; when GitHub refuses one of them,
   * the whole review is posted again with `fallbackBody` (every finding in the text). Without a facts() read of the pull
   * request, or where a ruleset requires resolved conversations, no inline comment is posted at all (`fallbackBody` only).
   */
  review?(number: number, head: string, body: string, comments: ReviewComment[], fallbackBody: string): Promise<void>;
}

/**
 * What the merge pass saw that counts for the intervention log (runtime/incidents.ts): commits of other accounts on a Factory
 * branch, the Factory's own hand-over, and the approvals a person gave. Facts only; the broker decides what they mean.
 */
export type MergeIntervention =
  | { kind: 'foreign-commits'; pullRequest: number; head: string; authors: string[]; at: string }
  /** `step`: the merge step the hand-over belongs to when the pass knows it better than its progress (a merge conflict). */
  | { kind: 'escalation'; pullRequest: number; at: string; step?: string }
  | { kind: 'needs-human-cleared'; pullRequest: number; issueNumber: number | null; at: string }
  | { kind: 'approval'; pullRequest: number; key: string; approval: 'merge-approval' | 'monitor-approval'; at: string };
