import type { MergeFacts } from './contract.js';
import { needsHumanLabel } from './contract.js';
import type { MergeManager } from './manager.js';
import { blockedLabel, type Pass } from './shared.js';

/** The merge queue of one pass: the front pull request and those that waited behind it (in order). */
export interface Queue { front: number | null; waiting: number[]; alone: boolean }

/** Whether the pull request can advance without a person: not a draft, not blocked, no hand-over, no open approval. */
function advances(this: MergeManager, f: MergeFacts, byChecks: boolean): boolean {
  if (f.state !== 'open' || f.draft || !f.sameRepository || blockedLabel(f) || (f.labels.includes(needsHumanLabel) && !byChecks)) return false;
  const events = this.events(f).map(e => e.data);
  const granted = events.some(d => d.type === 'merge_approval_granted' && d.head === f.head);
  return granted || !events.some(d => d.type === 'merge_approval_required' && d.head === f.head);
}
/**
 * The merge queue: only the first pull request of the pass that can advance without a person (the front) is brought up to
 * date, checked and reviewed; the others wait on their state, because each merge invalidates their checks. Returns true
 * when this pull request is (or becomes) the front (a pull request waiting for a person is updated only when it is the only candidate); otherwise it shows its place in the queue and returns false.
 */
export function claimFront(this: MergeManager, pass: Pass, f: MergeFacts, byChecks = false): boolean {
  const queue = pass.queue;
  if (queue.front === f.number) return true;
  if (queue.front === null) { if (!advances.call(this, f, byChecks)) return pass.queue.alone; queue.front = f.number; return true; }
  if (!queue.waiting.includes(f.number)) queue.waiting.push(f.number);
  return false;
}
/** Marks a pull request that the front holds back; its place is the position among the waiting ones behind the front. */
export function queueWait(this: MergeManager, pass: Pass, f: MergeFacts): void {
  if (pass.queue.front === null || pass.queue.front === f.number) {
    this.note(f.number, 'waiting', 'Wartet auf eine Person; das Branch-Update folgt, sobald der PR ohne Person weiterkommt.'); return;
  }
  const place = pass.queue.waiting.indexOf(f.number) + 2;
  this.note(f.number, 'waiting', `Wartet in der Merge-Reihe (Platz ${place}) hinter #${pass.queue.front}: Branch-Update, Prüfungen und KI-Review folgen, sobald dieser PR vorne steht.`);
}
/** Claims the front for an up-to-date pull request that is in progress (running checks, review); does nothing if the front is taken. */
export function occupyFront(this: MergeManager, pass: Pass, f: MergeFacts): void { claimFront.call(this, pass, f); }
