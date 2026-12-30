import { z } from 'zod';
import { actionKinds } from './config/index.js';

export const statuses = ['backlog', 'ready', 'running', 'awaiting-pr', 'awaiting-approval', 'blocked', 'failed', 'done'] as const;
export const statusSchema = z.enum(statuses);
export type Status = z.infer<typeof statusSchema>;
/** Prefix of the follow-up keys of a risk split (SF #210); the policy admits these before a run. */
export const riskSplitKeyPrefix = 'risk-split.';
/** Marks the issues of a risk split (SF #210): never split again, and under the ready-label grant they inherit their origin's. */
export const riskSplitPartMarker = '<!-- harness:risk-split-part -->';
/** Prefix of the follow-up keys of a size split (SF #315); the policy admits these before a run. */
export const sizeSplitKeyPrefix = 'size-split.';
export const followupSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,99}$/), title: z.string().min(3).max(200),
  context: z.string().min(1).max(4000), goal: z.string().min(1).max(2000),
  acceptanceCriteria: z.array(z.string().min(1).max(1000)).min(1).max(20),
  dependencies: z.array(z.number().int().positive()).max(20), expandsScope: z.boolean()
});
// All fields are required and nullable where inapplicable, including for OpenAI strict output.
export const actionSchema = z.strictObject({
  kind: z.enum(actionKinds), issueNumber: z.number().int().positive(), taskVersion: z.string().regex(/^[a-f0-9]{64}$/),
  status: statusSchema.nullable(), priority: z.enum(['high', 'normal', 'low']).nullable(), attempt: z.number().int().min(0).nullable(),
  followup: followupSchema.nullable(), reason: z.string().min(1).max(2000)
});
export const planSchema = z.strictObject({ version: z.literal(1), actions: z.array(actionSchema).max(100) });
export type Action = z.infer<typeof actionSchema>;
export type Plan = z.infer<typeof planSchema>;
export interface BlockLabelEvent { id: number; event: 'labeled' | 'unlabeled'; actor: string; createdAt: string }
/** A change of an issue's title or body after its creation; `trusted` when the editor has write access. */
export interface ContentEdit { actor: string; at: string; trusted: boolean }
export interface Issue { number: number; title: string; body: string; state: 'open' | 'closed'; labels: string[]; updatedAt: string; createdAt?: string; authorType?: string; authorLogin?: string; reopenedAt?: string; blockedLabelEvents?: BlockLabelEvent[];
  /** When `harness:managed` was last applied, from the native timeline. */
  managedAt?: string;
  /** Who applied `sf:doku`, from the native timeline; absent where nothing was read. */
  dokuLabelActors?: string[];
  /** When `harness:ready` was last applied, from the native timeline. */
  readyAt?: string;
  /** Set once a run of the task started (state/frozen-text.ts): title and body are the text of that run, and this is its version. */
  taskVersion?: string;
  /** The issue's current title or description differ from the text its run was started with. */
  textRevised?: boolean;
  /** Title and body changes, read for managed issues; absent only where nothing was read. */
  contentEdits?: ContentEdit[] }
export interface Comment { id: number; body: string; author: string; createdAt: string }
export interface PullRequest { number: number; state: 'open' | 'closed'; merged: boolean; mergedAt?: string; closingIssues: number[]; referencedIssues: number[];
  /** The task a trusted `sf:meta` block in the body names (`task: <n>`); mentions in prose never link. */
  metaTask?: number;
  /** Problems of the body's `sf:meta` block (malformed, unknown key), for the status comment of the task it names. */
  metaProblems?: string[];
  title?: string; headRefName?: string; headSha?: string;
  /** The branch the pull request targets; absent where the source does not report it. */
  baseRefName?: string;
  /** The head branch lives in another repository (a fork) or its repository is gone: its name proves no Factory origin. */
  foreignHead?: boolean; mergedBy?: { login: string; type: string } }
export interface WorkflowRun { id: number; title: string; status: string; conclusion: string | null; createdAt: string; url: string }
export interface Snapshot { issues: Issue[]; comments: Map<number, Comment[]>; prs: PullRequest[]; runs: WorkflowRun[]; defaultBranch: string; dependencyStates: Map<number, boolean>;
  /** GitHub's native "blocked by" relations: task number to the issue numbers blocking it. */
  nativeDependencies?: Map<number, number[]>;
  /** Open native "blocked by" relations to issues of other repositories, per task, as `owner/repo#n`. */
  externalBlockers?: Map<number, string[]>;
  runtimeExecutions?: import('./runtime/contract.js').RuntimeObservation[];
  /** harness:ready is a person's grant in this repository; the Manager must never apply it itself. */
  readyIsGrant?: boolean;
  /** Refusal codes whose cause is gone; asked only for codes the journal holds (issue #188 step 3). */
  clearedRefusals?: string[];
  /** The current commit of the default branch, where known: part of the input fingerprint of a run (#675). */
  baseCommit?: string }
export type Decision = { outcome: 'allow' | 'deny' | 'approval'; reason: string; actionId: string };
