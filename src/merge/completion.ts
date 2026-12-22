import type { Snapshot } from '../types.js';
import { untrustedEdit } from '../state/content-trust.js';
import { taskVersion } from '../state/identity.js';
import { stackBranch, stackBranchOrigin, stackComplete, stackOf } from '../state/stack.js';
import type { MergeFacts } from './contract.js';
import type { MergeManager } from './manager.js';
import { followUps } from './review.js';
import { externalFailures } from './external-checks.js';
import { mergeGate } from './gate.js';
import { dokuLow } from './doku.js';
import { safe, blockedLabel, behind, type AlreadyOnBase, type Work, type Finishing } from './shared.js';

export async function postMerge(this: MergeManager, f: MergeFacts, sha: string) {
  // Nothing of a stack is deployed before its pull request to the default branch merged.
  if (stackBranchOrigin(f.baseBranch) !== null) return;
  for (const workflow of new Set(this.config.merge.postMergeWorkflows)) await this.dispatch(f, workflow, f.baseBranch, sha);
}
/** Closes the task of a part merged into its stack branch, once, with a note where its change is now. */
export async function closeStackPart(this: MergeManager, f: MergeFacts, snapshot: Snapshot) {
  const task = this.owned(f, snapshot), origin = stackBranchOrigin(f.baseBranch);
  if (!task || origin === null || !this.api.closeIssue) return;
  const live = this.tasks ? await this.tasks.getIssue(task.number) : task;
  if (live.state !== 'open' || stackOf(live)?.origin !== origin) return;
  await this.api.closeIssue(task.number, `### Software Factory – Stack\n\n${safe(`Dieser Teil ist mit #${f.number} in den Stack-Branch \`${f.baseBranch}\` gemergt, noch nicht nach ${snapshot.defaultBranch || 'main'}. Er geht zusammen mit den übrigen Teilen des Stacks von #${origin} über einen gemeinsamen PR nach ${snapshot.defaultBranch || 'main'}, sobald alle Teile erledigt sind.`)}`);
}
/** Why a pull request whose head adds nothing to its base is closed (software-factory#384), naming the base commit. */
export function onBaseReason(this: MergeManager, d: AlreadyOnBase, baseBranch: string) {
  return `Die Änderungen dieses PR sind bereits auf der Basis (\`${baseBranch}\`, Commit \`${d.base}\`): der Head \`${d.head}\` fügt nichts hinzu. ` +
    `Die Factory schließt den PR ohne Merge.${d.task !== null ? ` Die Aufgabe #${d.task} ist damit wie nach einem Merge erledigt: keine Nacharbeit, kein neuer Versuch.` : ''}`;
}
/** The checks of the merge path before a task counts as done: still open, managed, not blocked, unrevised, no untrusted edit. */
export function taskUnchanged(this: MergeManager, task: Snapshot['issues'][number], version: string | null) {
  return task.state === 'open' && !task.labels.includes('harness:blocked') && task.labels.includes('harness:managed') &&
    taskVersion(task) === version && !untrustedEdit(task);
}
/**
 * The comparison of head and base was empty (software-factory#384): the change is already on the base, e.g. the same
 * commit reached it through another pull request. Nothing is left to review or merge, and no limit applies. The decision
 * holds only for that head and base: the pull request and its task are read again right before closing, and any change
 * (new commit, new base, adoption withdrawn, blocked, task closed, blocked, unmanaged or revised) leaves both open for a
 * new evaluation. The decision is journaled before the pull request is closed, so a later pass completes the task.
 */
export async function alreadyOnBase(this: MergeManager, f: MergeFacts, snapshot: Snapshot) {
  const live = await this.read(f.number);
  if (live.head !== f.head || live.base !== f.base || !this.eligible(live, snapshot) || live.state !== 'open' || live.draft || !live.sameRepository || blockedLabel(live)) {
    this.note(f.number, 'review', 'Stand hat sich während der Prüfung geändert; erneute Prüfung folgt.');
    await this.explain(live, 'PR, Head, Basis oder Übernahme hat sich während der Prüfung geändert; erneute Prüfung erforderlich.'); return;
  }
  const owner = this.owned(live, snapshot);
  const task = owner && this.tasks ? await this.tasks.getIssue(owner.number) : owner;
  if (owner && task && !this.taskUnchanged(task, taskVersion(owner))) {
    this.note(f.number, 'stopped', 'Die zugehörige Aufgabe wurde während der Prüfung verändert.');
    await this.explain(live, 'Die zugehörige Aufgabe wurde während der Prüfung geschlossen, blockiert, abgemeldet oder fachlich verändert; erneute Prüfung erforderlich.'); return;
  }
  const key = `merge-already-on-base:${live.head}`;
  // A decision journaled by an earlier pass whose closing failed stays the record (its base and task version).
  const earlier = this.events(live).find(e => e.key === key)?.data;
  const record: AlreadyOnBase = earlier?.type === 'merge_already_on_base' ? earlier
    : { type: 'merge_already_on_base', prNumber: live.number, head: live.head, base: live.base, task: task?.number ?? null, taskVersion: task ? taskVersion(task) : null };
  const why = this.onBaseReason(record, live.baseBranch);
  await this.event(live, key, record, why);
  await this.api.closePullRequest!(live.number);
  live.state = 'closed';
  this.note(f.number, 'stopped', why);
  await this.closeTaskOnBase(live, record, snapshot);
  await this.needsHuman(live, false, task);
}
/** Closes the task of a pull request whose change was already on the base, once, if it is still the task checked then. */
export async function closeTaskOnBase(this: MergeManager, f: MergeFacts, record: AlreadyOnBase, snapshot: Snapshot) {
  if (record.task === null || !this.api.closeIssue) return;
  const task = this.tasks ? await this.tasks.getIssue(record.task) : snapshot.issues.find(i => i.number === record.task);
  if (!task || task.state !== 'open') return;
  if (!this.taskUnchanged(task, record.taskVersion)) {
    await this.explain(f, `Die Aufgabe #${record.task} wurde verändert, blockiert oder abgemeldet, nachdem die Änderung auf der Basis festgestellt wurde; die Factory schließt sie nicht.`); return;
  }
  await this.api.closeIssue(record.task, `### Software Factory – Erledigt\n\n${safe(`Die Änderung ist bereits auf der Basis (\`${f.baseBranch}\`, Commit \`${record.base}\`); #${f.number} wurde ohne Merge geschlossen.`)}`);
}
/**
 * Opens the pull request of every complete stack (all parts done) from its stack branch to the default branch, with the
 * adopt label: from there it is reviewed, risk-assessed and merged like any adopted pull request, all parts at once.
 */
export async function stacks(this: MergeManager, snapshot: Snapshot, report: { errors: string[] }) {
  if (!this.api.stackPullRequest) return;
  const origins = new Set(snapshot.issues.flatMap(i => { const m = stackOf(i); return m ? [m.origin] : []; }));
  for (const origin of origins) {
    const parts = stackComplete(origin, snapshot.issues);
    if (!parts) continue;
    const originIssue = snapshot.issues.find(i => i.number === origin);
    const base = snapshot.defaultBranch || 'main';
    const title = `Stack #${origin}: ${(originIssue?.title ?? parts[0]!.title).slice(0, 180)}`;
    const body = [`Alle Teile des Stacks von #${origin} sind erledigt und liegen im Stack-Branch \`${stackBranch(origin)}\`. Dieser PR bringt sie gemeinsam nach ${base}; erst sein Merge liefert sie aus.`,
      '', 'Teile:', ...parts.map(p => `- #${p.number} ${p.title.slice(0, 200)}`), '',
      'Review, Risikobewertung und gegebenenfalls die menschliche Freigabe gelten für die gesamte Änderung.'].join('\n');
    try { await this.api.stackPullRequest(origin, title, body); }
    catch (error) { report.errors.push(`Stack #${origin}: pull request not created (${error instanceof Error && 'status' in error ? String(error.status) : 'unavailable'})`); }
  }
}
/** A pull request that is closed: what the Factory still has to complete (task, label, stack part, post-merge workflows). */
export async function closedPull(this: MergeManager, c: Work): Promise<void> {
  const { f, number, snapshot, at } = c;
    // Closed by the Factory because its change was already on the base: the task closure is completed if it failed.
    const onBase = f.mergeSha ? undefined : this.events(f).flatMap(e => e.data.type === 'merge_already_on_base' && e.data.head === f.head ? [e.data] : [])[0];
    this.note(number, f.mergeSha ? 'merged' : 'stopped', f.mergeSha ? null : onBase ? this.onBaseReason(onBase, f.baseBranch) : 'PR wurde ohne Merge geschlossen.');
    if (onBase) { at.phase = 'Aufgabe abschließen (Änderung bereits auf der Basis)'; await this.closeTaskOnBase(f, onBase, snapshot); }
    // Nobody waits for an approval any more, also when a person merged or closed the pull request themselves.
    at.phase = 'Übergabe-Label entfernen';
    await this.needsHuman(f, false, this.owned(f, snapshot));
    // A part merged into its stack branch (by the Factory or a person) is done; GitHub closes issues only on the default branch.
    if (f.mergeSha && stackBranchOrigin(f.baseBranch) !== null) { at.phase = 'Stack-Teil abschließen'; await this.closeStackPart(f, snapshot); }
    if (f.mergeSha && f.mergeActorType === 'Bot' && this.events(f).some(e => e.data.type === 'merge_intent' && e.data.head === f.head)) {
      await this.event(f, `merge-completed:${f.head}`, { type: 'merge_completed', prNumber: number, head: f.head, mergeSha: f.mergeSha });
      await this.postMerge(f, f.mergeSha);
    }
}
/** The merge itself: the review lets the change through and no approval is missing; then the stack part and post-merge workflows. */
export async function finishStep(this: MergeManager, c: Finishing): Promise<void> {
  const { f, number, snapshot, at, ownership, adopted, stackOrigin, earlierRequest, reviewKey, review, live, liveOwner, objectionWarnings } = c;
  const { report } = c.pass;
  // Nothing waits for a person any more: the review lets the change through and no approval is (still) missing.
  at.phase = 'Übergabe-Label setzen';
  await this.needsHuman(live, false, liveOwner);
  if (review.decision === 'update_branch') {
    if (!this.config.merge.updateBranch || !behind(live, this.config) || live.unresolvedThreads.length ||
      ['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(live.reviewDecision ?? '')) { this.note(number, 'gate', 'Branch-Aktualisierung ist nicht erlaubt oder durch offene Reviews blockiert.'); await this.explain(live, 'Branch-Aktualisierung ist nicht erlaubt oder durch offene Reviews blockiert.'); return; }
    at.phase = 'Branch-Aktualisierung';
    this.note(number, 'branch-update', 'KI hat eine Branch-Aktualisierung veranlasst.');
    if (await this.updateBranch(live, snapshot, ownership, adopted, 'KI hat eine Branch-Aktualisierung veranlasst. Neue Tests und eine neue KI-Entscheidung sind vor dem Merge erforderlich.')) report.updated++;
    return;
  }
  // Whatever got here (a branch update was the only action left), a documentation pull request above `low` (or without a risk class) is never merged by the Factory.
  if (this.dokuPull(live, liveOwner) && !dokuLow(c.riskRecord)) { await this.dokuHold(live, number); return; }
  // An external check that turned red on this head after the review was made: nobody judged it, so the pass reviews again before any merge.
  const judged = new Set(externalFailures(f, this.config).map(x => JSON.stringify([x.name, x.state, x.detail ?? null])));
  const late = externalFailures(live, this.config).filter(x => !judged.has(JSON.stringify([x.name, x.state, x.detail ?? null])));
  if (late.length) {
    const why = `Die externe Prüfung ${late.map(x => x.name).join(', ')} ist nach dem Review fehlgeschlagen; vor dem Merge folgt ein neues Review.`;
    this.note(number, 'checks', why); await this.explain(live, why); return;
  }
  const gate = mergeGate(live, this.config);
  if (gate) { this.note(number, 'gate', gate); await this.explain(live, gate); return; }
  // One merge moves the base: further merges wait for the next pass, which checks them against the new base (#381).
  if (report.merged >= this.config.merge.maxActionsPerRun) {
    this.waitedForBudget.add(number);
    this.note(number, 'waiting', 'Merge folgt im nächsten Durchlauf gegen die neue Basis (Merge-Kontingent dieses Durchlaufs ausgeschöpft).'); return;
  }
  await this.event(live, `merge-intent:${reviewKey}`, { type: 'merge_intent', prNumber: number, head: f.head, base: f.base, reviewKey });
  at.phase = 'GitHub-Merge';
  this.note(number, 'merging');
  const sha = await this.api.merge(number, f.head, this.config.merge.method); report.merged++;
  this.note(number, 'merged');
  f.state = 'closed'; f.mergeSha = sha;
  await this.event(live, `merge-completed:${f.head}`, { type: 'merge_completed', prNumber: number, head: f.head, mergeSha: sha },
    `**Gemergt.** Die KI hat den geprüften Commit freigegeben; GitHub hat den Merge bestätigt: \`${sha}\`.${followUps(review, earlierRequest) ? `\n\n${followUps(review, earlierRequest).trimEnd()}` : ''}${objectionWarnings.length ? `\n\n### Folgeaufgaben (nicht blockierend)\n\n${objectionWarnings.map(w => `- ${safe(w.replace(/^Folgeaufgabe:\s*/, ''))}`).join('\n')}` : ''}`);
  if (stackOrigin !== null) { at.phase = 'Stack-Teil abschließen'; await this.closeStackPart(live, snapshot); return; }
  at.phase = 'Workflows nach Merge';
  await this.postMerge(live, sha);

}