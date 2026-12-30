import type { Comment, Issue, Snapshot, WorkflowRun } from '../types.js';
import type { HarnessEvent } from '../state/events.js';

export interface GitHubPort {
  readonly repository: string;
  readConfig(path: string): Promise<string>;
  /** With the trusted actors, started tasks carry their frozen text (state/frozen-text.ts), dependencies included. */
  snapshot(workflow: string | null, trustedActors?: string[]): Promise<Snapshot>;
  getIssue(number: number): Promise<Issue>;
  comments(number: number): Promise<Comment[]>;
  canApprove(login: string): Promise<boolean>;
  writeEvent(issue: number, event: HarnessEvent): Promise<void>;
  /** stateReason only with state closed: why GitHub shows the issue as closed. */
  updateIssue(issue: number, update: { labels?: string[]; state?: 'open' | 'closed'; stateReason?: 'completed' | 'not_planned' }): Promise<void>;
  /** Creates the comment, or replaces the body of comment `id`. Used for the single readable status comment only. */
  writeComment?(issue: number, body: string, id?: number): Promise<void>;
  createIssue(title: string, body: string, labels: string[]): Promise<Issue>;
  bootstrap(): Promise<string[]>;
  dispatch(workflow: string, ref: string, executionId: string, issue: number): Promise<void>;
  runs(workflow: string): Promise<WorkflowRun[]>;
  cancelRun(id: number): Promise<void>;
  /** Changed files of a pull request (the pull request files API); needed by execution.overlapCheck only. */
  pullRequestFiles?(number: number): Promise<string[]>;
  /** Paths the validation plan declares as generated output (regenerated or summarized entries); needed by execution.overlapCheck only. */
  generatedPaths?(): Promise<string[]>;
}
