import { z } from 'zod';
import type { Comment } from '../types.js';

/** A Factory pull request the review sent back to a person (no automatic rework, or a decision that needs a human). */
export const needsHumanLabel = 'sf:needs-human';
export const mergeReviewSchema = z.strictObject({ decision: z.enum(['merge', 'update_branch', 'request_changes', 'defer']),
  reason: z.string().min(1).max(3000), findings: z.array(z.strictObject({
    path: z.string().max(500), severity: z.enum(['blocking', 'warning']), explanation: z.string().min(1).max(2000)
  })).max(15) });
export type MergeReview = z.infer<typeof mergeReviewSchema>;
export interface MergeFacts {
  number: number; title: string; body: string; head: string; base: string; headBranch: string; baseBranch: string;
  state: string; draft: boolean; sameRepository: boolean; labels: string[]; mergeState: string; reviewDecision: string | null;
  unresolvedThreads: string[]; /** `summary`: what the check reports about a failure (title and summary of a check run, the failed steps of an Actions job). */
  checks: { name: string; state: string; summary?: string }[];
  mergeSha: string | null; mergeActorType: string | null;
  strictChecks: boolean; nativeRequiredChecks: string[]; comments: Comment[];
  /** Commits of the current base that the head does not contain; null when unknown. */
  behindBy?: number | null;
}
/**
 * One changed file. `contentScope` 'excerpt': the file alone exceeds a review part, so `content` holds the lines around
 * every hunk (see merge/parts.ts) instead of the whole file; every changed line is still included. 'lockfile': a generated
 * npm lockfile; `patch` lists the packages it adds, changes and removes (merge/lockfile.ts) and `content` is null.
 */
export interface ReviewChange { path: string; status: string; patch: string; content: string | null;
  /** Base version of a modified workflow file, for the content rules of the risk classification (merge/workflow-risk.ts). */
  baseContent?: string | null; contentScope?: 'excerpt' | 'lockfile' }
export interface ReviewInput { facts: MergeFacts; trustedScope: string; trustedInstructions: string;
  sourceTask?: { number: number; title: string; body: string };
  changes: ReviewChange[];
  /** Trusted note from the broker about the validation the PR text describes (a repaired blocked run, issue #188). */
  validationNote?: string;
  /** Set when a large change set is reviewed in parts: which part this is and the pull request's other changed files. */
  part?: { index: number; total: number; otherFiles: { path: string; status: string; lines: number; patch?: string }[] } }
export interface MergeReviewer { review(input: ReviewInput): Promise<MergeReview> }
/** A predecessor named by `Depends on:` in a pull request text: a pull request or an issue of the repository. */
export interface Predecessor { kind: 'pr' | 'issue'; state: 'open' | 'closed'; merged: boolean; body: string }
export interface MergePort {
  readonly repository: string;
  /** Looks up a number named by `Depends on:` (pull request or issue); null when it does not exist. */
  predecessor?(number: number): Promise<Predecessor | null>;
  candidates(): Promise<number[]>;
  facts(number: number): Promise<MergeFacts>;
  context(facts: MergeFacts, maxFiles: number, maxBytes: number): Promise<ReviewInput>;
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
   * Re-runs, once, the failed jobs of first-attempt pull-request workflow runs on `head` that contain one of `checks`.
   * Returns how many runs were re-run.
   */
  rerunFailed?(number: number, head: string, checks: string[]): Promise<number>;
  /**
   * Logins of the authors of the commits `head` adds on top of `from` (the committer where GitHub knows no author account,
   * '' where it knows neither); null when `head` does not contain `from`.
   */
  pushedSince?(from: string, head: string): Promise<string[] | null>;
  /**
   * Adds (`on`) or removes the `sf:needs-human` label of a pull request or of its task (display and filter only; never
   * read as authorization).
   */
  needsHuman?(number: number, on: boolean): Promise<void>;
  /**
   * The open pull request from the stack branch of `origin` to the default branch, created (with the adopt label) where
   * the branch exists, is ahead of the default branch and has none; null when there is nothing to propose.
   */
  stackPullRequest?(origin: number, title: string, body: string): Promise<number | null>;
  /** Comments on the issue and closes it as completed (a stack part merged into its stack branch). */
  closeIssue?(number: number, body: string): Promise<void>;
}
