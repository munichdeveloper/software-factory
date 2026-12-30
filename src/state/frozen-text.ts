/**
 * What was ordered is ordered (software-factory#1166): from its first run on, a task is worked on, reviewed and merged with
 * the text it was started with. This is the one place where an issue is combined with its journal for that; everything
 * that reads the issue afterwards sees the same title, description and version. Later edits have no effect.
 */
import type { Comment, Issue, Snapshot } from '../types.js';
import { decodeEvent, type HarnessEvent } from './events.js';
import { hash } from './identity.js';
import { admissionRejectedSummary, harnessRejectedCode } from './reconstruct.js';
import { subscriptionApprovalCode } from './subscription-approval.js';
import { opsRunMarker, opsReworkMarker } from '../runtime/coding-context.js';

/** The separator `opsRunDescription` puts between the task text and the hang context of an ops run. */
const contextSeparator = '\n\n---\n\n';

/**
 * The text of the latest attempt that really started: a start the runtime refused or held for the subscription approval and a
 * request the harness rejected are no run. A run that failed in the infrastructure or met used-up providers was started.
 */
function startedText(issue: Issue, events: HarnessEvent[]) {
  const intents = events.flatMap(e => e.data.type === 'intent' && e.data.input.issueNumber === issue.number ? [e.data.input] : []);
  const noRun = (id: string) => events.some(e => (e.data.type === 'admission_rejected' || e.data.type === 'dispatch_refused') && e.data.executionId === id ||
    e.data.type === 'result' && e.data.result.executionId === id && e.data.result.issueNumber === issue.number &&
    (e.data.result.error === harnessRejectedCode || e.data.result.status === 'failed' && e.data.result.error === subscriptionApprovalCode ||
      e.data.result.status === 'cancelled' && e.data.result.summary.startsWith(admissionRejectedSummary)));
  const version = intents.filter(i => !noRun(i.executionId)).at(-1)?.taskVersion;
  if (!version) return undefined;
  // The description of an ops run is the task text plus the hang context: only what hashes to the version is the task text.
  for (const input of intents.filter(i => i.taskVersion === version).reverse()) {
    const title = input.title ?? issue.title;
    for (let end = input.description.length; end >= 0; end = end ? input.description.lastIndexOf(contextSeparator, end - 1) : -1) {
      const body = input.description.slice(0, end);
      if (hash({ title, body }) === version) return { version, title, body };
    }
    // An intent without a title whose issue title changed cannot be verified; outside an ops run its description is the task text.
    if (input.title === undefined && !input.contextReferences.some(r => r === opsRunMarker || r === opsReworkMarker))
      return { version, title, body: input.description };
  }
  return { version, title: issue.title, body: issue.body };
}

/** The issue as its task was started; unchanged before the first run. Applying it twice changes nothing. */
export function frozenIssue(issue: Issue, events: HarnessEvent[]): Issue {
  if (issue.taskVersion !== undefined) return issue;
  const started = startedText(issue, events);
  if (!started) return issue;
  return { ...issue, title: started.title, body: started.body, taskVersion: started.version,
    ...(hash({ title: issue.title, body: issue.body }) !== started.version ? { textRevised: true } : {}) };
}

/** The journal of a task: only events of the trusted actors count. */
const journal = (comments: Comment[], trustedActors: string[]) => comments.flatMap(c => decodeEvent(c, trustedActors) ?? []);

export function frozenSnapshot(snapshot: Snapshot, trustedActors: string[]): Snapshot {
  return { ...snapshot, issues: snapshot.issues.map(i => frozenIssue(i, journal(snapshot.comments.get(i.number) ?? [], trustedActors))) };
}

/** A live read of an issue, seen like the snapshot sees it. */
export async function readFrozenIssue(source: { getIssue(number: number): Promise<Issue>; comments?(number: number): Promise<Comment[]> },
  trustedActors: string[], number: number): Promise<Issue> {
  const issue = await source.getIssue(number);
  return source.comments ? frozenIssue(issue, journal(await source.comments(number), trustedActors)) : issue;
}
