import type { Snapshot } from '../types.js';
import { decodeEvent, encodeEvent, type HarnessEvent } from '../state/events.js';
import { hash } from '../state/identity.js';
import { needsHumanLabel, type MergeFacts, type MergeIntervention, type MergeReview } from './contract.js';
import type { MergeObserver } from '../runtime/merge.js';
import { reviewPausedText } from '../runtime/provider-hold.js';
import { checkRunView } from './check-run.js';
import type { MergeManager } from './manager.js';
import { safe, type Pass } from './shared.js';

/** Journal, status notes and hand-over labels of the merge pass. */
export function events(this: MergeManager, f: MergeFacts) { return f.comments.flatMap(c => { const e = decodeEvent(c, this.config.manager.trustedActors); return e ? [e] : []; }); }
export async function event(this: MergeManager, f: MergeFacts, key: string, data: HarnessEvent['data'], text = '') {
  if (this.events(f).some(e => e.key === key)) return;
  const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId, data });
  const summary = text ? Buffer.from(`\n\n### Software Factory – Mergeprüfung\n\n${safe(text)}`) : Buffer.alloc(0);
  // Keep the full durable decision; bound the extra human-readable presentation.
  await this.api.comment(f.number, journal + summary.subarray(0, Math.max(0, 60000 - Buffer.byteLength(journal) - 4)).toString('utf8'));
}
export async function explain(this: MergeManager, f: MergeFacts, reason: string) {
  await this.event(f, `merge-status:${hash({ head: f.head, base: f.base, reason })}`,
    { type: 'merge_status', head: f.head, base: f.base, reason }, `${f.mergeSha ? '**Merge bestätigt – Nacharbeit offen.**' : '**Noch kein Merge.**'} ${reason}\n\nGeprüfter Head: \`${f.head}\`; Basis: \`${f.base}\`.`);
}
/**
 * The review asked for changes to a pull request the Factory published for a task: journal that on the task, once per
 * review. It is the source a rework answers (with execution.rework), so the pull request does not wait for nobody.
 */
export async function changesRequested(this: MergeManager, f: MergeFacts, task: Snapshot['issues'][number], snapshot: Snapshot, reviewKey: string, review: MergeReview) {
  const executionId = this.attemptOf(f, snapshot);
  if (!executionId) return;
  const key = `merge-changes-requested:${reviewKey}`;
  if ((snapshot.comments.get(task.number) ?? []).some(c => decodeEvent(c, this.config.manager.trustedActors)?.key === key)) return;
  const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId,
    data: { type: 'merge_changes_requested', prNumber: f.number, head: f.head, executionId, reviewKey, review } });
  const next = this.config.execution.rework ? 'Die Factory startet selbst einen weiteren Versuch, der die Änderungen des PR fortsetzt und die Befunde des Reviews erhält (bis zur Grenze von `execution.maxRetries`).'
    : 'Automatische Nacharbeit ist in diesem Repository aus (`execution.rework`); bitte selbst nacharbeiten oder entscheiden.';
  const summary = Buffer.from(`\n\n### Software Factory – Review verlangt Änderungen\n\n${safe(`Das unabhängige KI-Review von #${f.number} verlangt Änderungen. ${next}`)}`);
  await this.api.comment(task.number, journal + summary.subarray(0, Math.max(0, 60000 - Buffer.byteLength(journal) - 4)).toString('utf8'));
}
/** A person's approval, counted once per comment (the log's key); it is no intervention. */
export function approved(this: MergeManager, pr: number, c: MergeFacts['comments'][number], id: string, approval: 'merge-approval' | 'monitor-approval') {
  this.intervene({ kind: 'approval', pullRequest: pr, key: `${approval}:${c.id}:${id.slice(0, 16)}`, approval, at: c.createdAt });
}
export function intervene(this: MergeManager, i: MergeIntervention) { try { this.options.intervention?.(i); } catch { /* the log never fails the pass */ } }
/**
 * Sets or removes `sf:needs-human` on the pull request and, when given, on its task. Only changes what differs, so a
 * pass that finds the same state touches nothing. Setting it for a hand-over is an escalation for the intervention log;
 * setting it to ask for a merge approval (`approval`) is not, approvals are their own category. `conflict` is a hand-over
 * of a merge conflict, so the log names that module.
 */
export async function needsHuman(this: MergeManager, f: MergeFacts, on: boolean, task?: Snapshot['issues'][number], reason: 'handover' | 'conflict' | 'approval' = 'handover') {
  if (!this.api.needsHuman) return;
  let changed = false;
  if (on !== f.labels.includes(needsHumanLabel)) {
    await this.api.needsHuman(f.number, on);
    if (on && reason !== 'approval') this.intervene({ kind: 'escalation', pullRequest: f.number, at: new Date().toISOString(), ...(reason === 'conflict' ? { step: 'conflict' } : {}) });
    f.labels = on ? [...f.labels, needsHumanLabel] : f.labels.filter(l => l !== needsHumanLabel);
    changed = true;
  }
  if (task && on !== task.labels.includes(needsHumanLabel)) {
    await this.api.needsHuman(task.number, on);
    task.labels = on ? [...task.labels, needsHumanLabel] : task.labels.filter(l => l !== needsHumanLabel);
    changed = true;
  }
  // The Factory's own removal (on the pull request or only on the task) is no person's reset.
  if (!on && changed) this.intervene({ kind: 'needs-human-cleared', pullRequest: f.number, issueNumber: task?.number ?? null, at: new Date().toISOString() });
}
export function note(this: MergeManager, n: number, step: Parameters<MergeObserver>[1], detail?: string | null, risk?: string | null, button?: { id: string; overrule: boolean }, deferred?: boolean) {
  try { this.options.observe?.(n, step, detail, risk); } catch { /* display only: never fails the pass */ }
  const head = this.heads.get(n);
  // The button of the check run stands for exactly this approval id of this head, never for anything older.
  if (button && head) this.options.approvals?.set(n, head, button.id); else this.options.approvals?.clear(n);
  if (!head || this.config.merge.checkRun === false) return;
  if (risk) this.risks.set(head, risk);
  try { this.options.checkRuns?.show(n, head, checkRunView(step, detail, risk ?? this.risks.get(head), button && this.options.approvals ? button : null, deferred)); } catch { /* display only */ }
}
/** The review accounts are used up (SF #393): this pull request waits with its order kept, and the pass makes no further review call. */
export function pauseReview(this: MergeManager, pass: Pass, number: number): void {
  pass.paused = true; this.waitedForBudget.add(number); this.note(number, 'waiting', `${reviewPausedText}.`);
}