import type { Snapshot } from '../types.js';
import { decodeEvent } from '../state/events.js';
import type { MergeFacts } from './contract.js';
import { reconstruct, type Execution } from '../state/reconstruct.js';
import { reworkOf } from '../runtime/coding-context.js';
import type { MergeManager } from './manager.js';
import type { Ownership } from './shared.js';

export function adoptedBy(this: MergeManager, f: MergeFacts) { return !this.options.ownedOnly && f.labels.includes(this.config.merge.adoptLabel); }
/**
 * A rework of an attempt that published this pull request publishes on its branch (publisher.ts), and its result is journaled
 * only after the run. 'running': such a rework is unfinished. 'unjournaled': one finished after the attempt the pull request's
 * status comes from, without a result that names the pull request (for example its publication failed after moving the branch),
 * so a later commit by the Factory could be its unvalidated publication. null: none.
 */
export function pendingRework(this: MergeManager, f: MergeFacts, snapshot: Snapshot, ownership: Ownership): 'running' | 'unjournaled' | null {
  const task = reconstruct(snapshot, this.config).find(t => t.issue.number === ownership.task.number);
  if (!task) return null;
  const url = `https://github.com/${this.api.repository}/pull/${f.number}`.toLowerCase();
  const names = (e: Execution) => !!e.result?.artifacts.some(a => a.toLowerCase() === url);
  const published = new Set(task.executions.filter(e => f.headBranch === `sf/issue-${task.issue.number}/${e.input.executionId}` || names(e)).map(e => e.input.executionId));
  published.add(ownership.executionId);
  const branchAttempt = f.headBranch.match(/^sf\/issue-\d+\/([a-f0-9]{32})$/)?.[1];
  if (branchAttempt) published.add(branchAttempt);
  // Executions admitted without the issue title publish on a branch of their own (publisher.ts), so they never move this one.
  const reworks = task.executions.filter(e => !!e.input.title && published.has(reworkOf(e.input) ?? '') && !names(e));
  // The merge pass sees no runtime observation, so a rework is unfinished until its result is journaled (a lost or timed-out
  // run gets one from the Manager).
  if (reworks.some(e => e.active && !e.orphaned)) return 'running';
  const since = task.executions.find(e => e.input.executionId === ownership.executionId)?.at;
  return reworks.some(e => !e.active && (!since || e.at > since)) ? 'unjournaled' : null;
}
export function reworkRunning(this: MergeManager, f: MergeFacts, snapshot: Snapshot, ownership: Ownership) { return ownership.unjournaled || this.pendingRework(f, snapshot, ownership) === 'running'; }
/** The attempt a pull request belongs to: the newest one that published it, else the one its branch is named after. */
export function attemptOf(this: MergeManager, f: MergeFacts, snapshot: Snapshot) {
  return this.ownership(f, snapshot)?.executionId ?? f.headBranch.match(/^sf\/issue-\d+\/([a-f0-9]{32})$/)?.[1];
}
export function ownership(this: MergeManager, f: MergeFacts, snapshot: Snapshot): Ownership | undefined {
  const url = `https://github.com/${this.api.repository}/pull/${f.number}`;
  for (const task of snapshot.issues) {
    const comments = snapshot.comments.get(task.number) ?? [];
    // A rework publishes on the branch of the attempt it continues, so the branch names the first attempt and the newest
    // result that names this pull request is the attempt whose status and published commit count.
    const results = comments.flatMap(c => { const e = decodeEvent(c, this.config.manager.trustedActors); return e?.data.type === 'result' ? [e.data.result] : []; });
    const branchOwners = new Set(results.map(r => `sf/issue-${task.number}/${r.executionId}`));
    const latest = results.filter(r => branchOwners.has(f.headBranch ?? '') && r.artifacts.includes(url)).at(-1);
    if (!latest) continue;
    // The publication record of the Temporal publisher names the commit it published and, in its marker, the attempt.
    const publication = comments.filter(p => this.config.manager.trustedActors.includes(p.author) && p.body.startsWith(`Draft PR: ${url}\n`)).at(-1)?.body;
    const publishedHead = publication?.match(/^Head: ([a-f0-9]{40})$/m)?.[1] ?? null;
    const publisher = publication?.match(/<!-- sf-publication:\d+:([a-f0-9]{32}):/)?.[1];
    // Status and published commit come from the same attempt: a newer publication whose result is not journaled yet (a
    // rework publishes on the ready pull request) has no status, so the pull request waits for it.
    const own = publisher ? results.filter(r => r.executionId === publisher).at(-1) : latest;
    if (!own) return { task, status: 'pending', publishedHead, executionId: latest.executionId, unjournaled: true };
    return { task, status: own.status, publishedHead, executionId: own.executionId, unjournaled: false };
  }
  return undefined;
}
export function owned(this: MergeManager, f: MergeFacts, snapshot: Snapshot) { return this.ownership(f, snapshot)?.task; }
export function eligible(this: MergeManager, f: MergeFacts, snapshot: Snapshot) {
  const owned = this.config.merge.includeFactoryPRs && !!this.ownership(f, snapshot);
  return this.options.ownedOnly ? owned : f.labels.includes(this.config.merge.adoptLabel) || owned;
}