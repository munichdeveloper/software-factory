import type { Snapshot } from '../types.js';
import { decodeEvent, encodeEvent } from '../state/events.js';
import { hash } from '../state/identity.js';
import { conflictReasonPrefix, type MergeFacts, type MergeReview } from './contract.js';
import { maxConflictReworks, reconstruct } from '../state/reconstruct.js';
import type { MergeManager } from './manager.js';
import { safe, clip, type Ownership } from './shared.js';

/** What a conflict rework tells the coding worker; the executor leaves the conflicting merge in its workspace. */
export const conflictReview = (f: MergeFacts): MergeReview => ({ decision: 'request_changes', findings: [],
  reason: `${conflictReasonPrefix} Der Branch ${f.headBranch} lässt sich nicht konfliktfrei mit ${f.baseBranch} (Basis ${f.base.slice(0, 7)}) zusammenführen. ` +
    'Setze die bisherigen Änderungen dieses Versuchs auf der aktuellen Basis fort. Wo sie kollidieren, enthält der Arbeitsbereich Konfliktmarker ' +
    '(<<<<<<<, =======, >>>>>>>). Löse jeden Konflikt so auf, dass die neueren Änderungen der Basis erhalten bleiben und die Aufgabe weiterhin ' +
    'vollständig erfüllt ist. Baue nichts neu, was schon vorhanden ist, und hinterlasse keine Konfliktmarker.' });
const scannerCheck = /gitguardian|gitleaks|trufflehog|secret/i;
/** What a rework of a red check or of open review threads tells the coding worker (German, like every review text). */
export const checksReview = (red: MergeFacts['checks']): MergeReview => {
  const scanner = red.filter(c => scannerCheck.test(c.name));
  const reason = `${red.length === 1 ? 'Die Prüfung' : 'Die Prüfungen'} ${red.map(c => c.name).join(', ')} ${red.length === 1 ? 'ist' : 'sind'} auf dem Head fehlgeschlagen. Behebe die Ursache im Code und pushe einen neuen Commit.` +
    (scanner.length ? ' Ein Secret-Scanner hat einen Fund gemeldet (' + scanner.map(c => c.name).join(', ') + '): Ersetze den markierten Wert durch einen offensichtlichen Platzhalter (z. B. `example-api-key`, `dummy-token`, `REPLACE_ME`). Erfinde keine echt aussehenden Zugangsdaten. Schließe, markiere oder ignoriere den Fund nicht selbst und ändere keine Scanner-Konfiguration.' : '');
  return { decision: 'request_changes', reason: clip(reason, 3000),
    findings: red.slice(0, 15).map(c => ({ path: clip(`Prüfung: ${c.name}`, 500), severity: 'blocking' as const,
      explanation: clip(`Status ${c.state}.${c.summary ? ` ${c.summary}` : ''}${scannerCheck.test(c.name) ? ' Wert durch einen offensichtlichen Platzhalter ersetzen; den Fund nicht selbst schließen.' : ''}`, 2000) })) };
};
export const threadsReview = (threads: string[]): MergeReview => ({ decision: 'request_changes',
  reason: clip(`Es gibt ${threads.length} ungelöste Review-Diskussion(en) am PR. Arbeite jeden Kommentar im Code ein und pushe einen neuen Commit; die Factory löst Diskussionen nicht selbst auf.`, 3000),
  findings: threads.slice(0, 15).map((t, i) => ({ path: `Review-Diskussion ${i + 1}`, severity: 'blocking' as const, explanation: clip(t, 2000) })) });
/** Whether the Factory handed this head over because of red or pending checks (not for review, conflict or risk). */
export function handedOverForChecks(this: MergeManager, f: MergeFacts, red: MergeFacts['checks']): boolean {
  const repository = this.api.repository.toLowerCase();
  const keys = [`merge-handover:merge-checks-wait:${hash({ head: f.head })}`];
  if (red.length) keys.push(`merge-handover:${hash({ protocol: 'sf-merge-checks-rework-v1', repository, head: f.head, checks: red.map(c => `${c.name}:${c.state}`).sort() })}`);
  return this.events(f).some(e => keys.includes(e.key));
}
/**
 * The branch conflicts with its base. A Factory pull request goes back to the coding worker as a rework when
 * execution.rework allows one (journaled on the task once per head, like review findings); it resolves the conflict on
 * the current base with the first-attempt agents. Everything else is a hang for the ops agent (step 'ops', no sf:needs-human; software-factory#837).
 */
export async function conflict(this: MergeManager, f: MergeFacts, snapshot: Snapshot, ownership: Ownership | undefined, adopted: boolean) {
  const conflictKey = hash({ protocol: 'sf-merge-conflict-v1', repository: this.api.repository.toLowerCase(), head: f.head });
  const executionId = this.attemptOf(f, snapshot);
  const task = ownership && !adopted && executionId ? reconstruct(snapshot, this.config).find(t => t.issue.number === ownership.task.number) : undefined;
  // A conflict rework uses no attempt of the task; maxConflictReworks bounds it.
  const limit = !!task && !task.conflictReworkAllowed;
  // Exactly the attempt reconstruct starts a conflict rework from (software-factory#495): the latest one that succeeded or
  // ended blocked by its failed validation, or the one that published the pull request while a later rework failed. The
  // task's state (blocked, failed) and the attempts it used do not matter; for any other attempt a person gets it.
  const continuable = !!task && !!executionId && task.conflictReworkFor === executionId;
  // A task blocked on purpose (a person's harness:blocked, an unresolved dependency) stays where it is, as before: no rework, no hand-over.
  if (task?.blockReason) {
    const why = 'Die zugehörige Aufgabe ist ausdrücklich blockiert (z. B. Label `harness:blocked` von Hand oder eine ungelöste Voraussetzung); der Merge-Konflikt wird erst danach aufgelöst.';
    this.note(f.number, 'stopped', why); await this.explain(f, why); return;
  }
  if (task && executionId && this.config.execution.rework && !limit && continuable) {
    const key = `merge-changes-requested:${conflictKey}`;
    if (!(snapshot.comments.get(task.issue.number) ?? []).some(c => decodeEvent(c, this.config.manager.trustedActors)?.key === key)) {
      const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId,
        data: { type: 'merge_changes_requested', prNumber: f.number, head: f.head, executionId, reviewKey: conflictKey, review: conflictReview(f), cause: 'conflict' } });
      const summary = `\n\n### Software Factory – Merge-Konflikt\n\n${safe(`Der Branch von #${f.number} hat Merge-Konflikte mit ${f.baseBranch}. Die Factory startet selbst eine Nacharbeit, die die Änderungen auf der aktuellen Basis fortsetzt und die Konflikte auflöst. Sie zählt nicht als Versuch der Aufgabe (höchstens ${maxConflictReworks} je Aufgabe).`)}`;
      await this.api.comment(task.issue.number, journal + summary);
    }
    await this.explain(f, 'Der Branch hat Merge-Konflikte mit der Basis. Die Factory löst sie mit einer Nacharbeit auf der aktuellen Basis auf; der neue Stand durchläuft danach Pflichtprüfungen, Validierung und ein neues KI-Review.');
    return;
  }
  const why = !ownership || adopted ? 'Der PR wurde nicht von der Factory für eine Aufgabe erstellt.'
    : !this.config.execution.rework ? 'Automatische Nacharbeit ist in diesem Repository aus (`execution.rework`).'
    : limit ? `Die Factory hat für diese Aufgabe schon ${maxConflictReworks} Konflikte aufgelöst (Sicherheitsgrenze); den nächsten löst ein Mensch.`
    : 'Der PR gehört nicht zu einem Versuch, den die Factory fortsetzen kann (nicht der letzte Versuch der Aufgabe, oder dieser endete ohne fehlgeschlagene Validierung blockiert).';
  await this.event(f, `merge-handover:${conflictKey}`, { type: 'merge_handover', prNumber: f.number, head: f.head, base: f.base, reviewKey: conflictKey, decision: 'conflict' });
  // No label: the pull request is a hang for the ops agent at once; a person gets only its dead end.
  await this.needsHuman(f, false);
  this.note(f.number, 'ops', `Merge-Konflikt mit der Basis; keine Nacharbeit möglich. ${why}`);
  await this.explain(f, `Der Branch hat Merge-Konflikte mit der Basis. ${why} Der Ops-Agent übernimmt den PR; danach folgen Pflichtprüfungen, Validierung und ein neues KI-Review.`);
}
/**
 * Checks or review threads the Factory resolves itself (issue #251): a Factory pull request goes back to the coding worker as
 * a rework (journaled on the task once per cause and head), the new head is reviewed again. Where no rework can start
 * (rework off, attempts used up, not the last attempt, not a Factory pull request) a person gets it, with the cause named.
 */
export async function reworkOrHandOver(this: MergeManager, f: MergeFacts, snapshot: Snapshot, ownership: Ownership | undefined, adopted: boolean,
  spec: { cause: 'checks' | 'threads'; key: string; review: MergeReview; step: 'checks-failed' | 'review-rejected'; what: string}) {
  const executionId = this.attemptOf(f, snapshot);
  const task = ownership && !adopted && executionId ? reconstruct(snapshot, this.config).find(t => t.issue.number === ownership.task.number) : undefined;
  const limit = !!task && task.attemptsUsed > this.config.execution.maxRetries;
  const blocker = (!ownership || adopted ? 'Der PR wurde nicht von der Factory für eine Aufgabe erstellt.'
    : !this.config.execution.rework ? 'Automatische Nacharbeit ist in diesem Repository aus (`execution.rework`).'
    : limit ? `Die Versuche der Aufgabe sind aufgebraucht (\`execution.maxRetries\`: ${this.config.execution.maxRetries}).`
    : !task || task.latest?.input.executionId !== executionId ? 'Der PR gehört nicht zum letzten Versuch der Aufgabe.' : null);
  if (!blocker && task && executionId) {
    const key = `merge-changes-requested:${spec.key}`;
    if (!(snapshot.comments.get(task.issue.number) ?? []).some(c => decodeEvent(c, this.config.manager.trustedActors)?.key === key)) {
      const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId,
        data: { type: 'merge_changes_requested', prNumber: f.number, head: f.head, executionId, reviewKey: spec.key, review: spec.review, cause: spec.cause } });
      const summary = `\n\n### Software Factory – Nacharbeit nötig\n\n${safe(`${spec.what} bei #${f.number}. Die Factory startet selbst einen weiteren Versuch, der die Änderungen des PR fortsetzt (bis zur Grenze von \`execution.maxRetries\`); danach wird der neue Stand erneut geprüft.`)}`;
      await this.api.comment(task.issue.number, journal + summary);
    }
    this.note(f.number, spec.step, `${spec.what}; Nacharbeit wird gestartet.`);
    await this.needsHuman(f, false);
    await this.explain(f, `${spec.what}. Die Factory arbeitet selbst nach; der neue Head durchläuft danach Prüfungen und ein neues KI-Review.`);
    return;
  }
  if (ownership && !adopted) {
    await this.event(f, `merge-handover:${spec.key}`, { type: 'merge_handover', prNumber: f.number, head: f.head, base: f.base, reviewKey: spec.key, decision: 'request_changes' });
    await this.needsHuman(f, false);
    this.note(f.number, 'ops', `${spec.what}; ${blocker}`);
  } else this.note(f.number, spec.step, `${spec.what}; ${blocker}`);
  await this.explain(f, `${spec.what}. ${blocker} Der Ops-Agent übernimmt den PR; ein neuer Commit startet die Prüfung neu.`);
}