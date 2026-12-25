import type { Snapshot } from '../types.js';
import { emptyChangeError, type MergeFacts } from './contract.js';
import { contextLimitError, defaultMaxParts, partsLimitError } from './parts.js';
import { exhaustionOf } from '../llm/exhaustion.js';
import type { MergeManager } from './manager.js';
import type { Pass } from './shared.js';

/**
 * Context errors that depend only on the pull request's head and base, not on GitHub or a provider being reachable
 * (geschaeftsideen-web#57 added a ZIP file: every pass failed the same way and the monitor promised another try).
 */
const permanentContextErrors = new Set(['Change set exceeds review file limit', 'Diff is incomplete or contains binary changes',
  'File cannot be reviewed completely', 'Binary file cannot be reviewed', contextLimitError, partsLimitError]);
/** A candidate's step failed. Returns true when the pass ends (rate limit or exhausted quota). */
export async function failure(this: MergeManager, c: { f: MergeFacts | undefined; number: number; snapshot: Snapshot; pass: Pass; at: { phase: string } }, error: unknown): Promise<boolean> {
  const { f, number, snapshot, at, pass } = c; const { report, hold } = pass;
  // The reviewer chain answered only with exhaustion (SF #393): not this pull request's failure. It waits for the
  // review with its order kept, and the pass makes no further review call.
  const exhausted = exhaustionOf(error);
  if (exhausted) { await hold?.exhausted(exhausted).catch(() => {}); this.pauseReview(pass, number); return false; }
  const status = error instanceof Error && 'status' in error && error.status !== undefined ? String(error.status)
    : error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unavailable';
  const empty = error instanceof Error && error.message === emptyChangeError;
  // An empty branch whose held-back files are not pushed yet is not on the base: never closed (software-factory#1083).
  const held = f && empty ? this.heldBack(f) : null;
  if (f && held && !this.events(f).some(e => e.data.type === 'held_back_pushed' && e.data.heldBackId === held.id)) {
    const why = 'Der PR hat zurückgehaltene Änderungen im GitHub-Ordner, die noch nicht auf dem Branch sind. Die Factory schließt ihn nicht und kann ihn so nicht prüfen; bitte selbst übernehmen.';
    this.note(number, 'handover', why);
    await this.needsHuman(f, true).catch(() => {});
    await this.explain(f, why).catch(() => {});
    return false;
  }
  // The head adds nothing to the base: not a limit and no failure; the pull request is closed (software-factory#384).
  if (f && empty && this.api.closePullRequest) {
    at.phase = 'PR schließen (Änderung bereits auf der Basis)';
    try { await this.alreadyOnBase(f, snapshot); return false; } catch (failure) {
      const code = failure instanceof Error && 'status' in failure && failure.status !== undefined ? String(failure.status) : 'unavailable';
      report.errors.push(`PR #${number}: closing the pull request whose change is already on the base not confirmed (${code})`);
      this.note(number, 'error', `${at.phase} konnte nicht bestätigt werden (${code}).`);
      this.failedLastPass.add(number); return false;
    }
  }
  report.errors.push(`PR #${number}: review/update/merge not confirmed (${status}); no unreviewed merge performed`);
  this.note(number, 'error', `${at.phase} konnte nicht bestätigt werden (${status}).`);
  const reasons: Record<string, string> = {
    'Change set exceeds review file limit': 'Die Änderung überschreitet das konfigurierte Dateilimit für einen vollständigen KI-Review.',
    [emptyChangeError]: 'Die Änderungen dieses PR sind bereits auf der Basis; der Head fügt nichts hinzu.',
    [contextLimitError]: 'Der vollständige Review-Kontext überschreitet das konfigurierte Größenlimit, auch bei Prüfung in Teilen (merge.review.maxParts); eine gekürzte Prüfung genügt nicht. Bitte den PR in kleinere PRs aufteilen.',
    [partsLimitError]: `Die Prüfung bräuchte mehr als ${this.config.merge.review.maxParts ?? defaultMaxParts} Teile (merge.review.maxParts). Bitte den PR in kleinere PRs aufteilen (workers.coding.smallPullRequests).`,
    'Diff is incomplete or contains binary changes': 'Der Diff ist unvollständig oder enthält nicht prüfbare Binäränderungen.',
    'File cannot be reviewed completely': 'Mindestens eine Datei kann nicht vollständig geprüft werden.',
    'Binary file cannot be reviewed': 'Eine Binärdatei kann die KI nicht prüfen.',
    'Merge review incomplete or refused': 'Die KI-Prüfung wurde nicht vollständig abgeschlossen oder abgelehnt.',
    'A real OpenAI merge reviewer is required': 'Für den KI-Review ist kein Modellschlüssel konfiguriert (beim Temporal-Broker: OPENAI_API_KEY in seiner Umgebung) oder die Konfiguration verlangt keinen echten Reviewer.',
    'fetch failed': 'Der Review-Anbieter ist nicht erreichbar.',
    'Merge review provider unavailable': 'Der Review-Anbieter hat die Anfrage abgelehnt oder ist nicht verfügbar.'
  };
  const message = error instanceof Error ? error.message : '';
  const path = error instanceof Error && 'path' in error && typeof error.path === 'string' ? error.path : null;
  const detail = `${reasons[message] ?? ''}${path ? ` Betroffene Datei: \`${path}\`.` : ''}`;
  // The same head always gives the same result: a person (or a new commit) has to take over, retrying changes nothing.
  if (f && permanentContextErrors.has(message)) {
    const why = `${at.phase} ist für diesen Stand nicht möglich. ${detail}`.trim();
    this.note(number, 'stopped', `${why} Ein neuer Commit startet die Prüfung neu.`);
    await this.explain(f, `${why} Die Factory prüft diesen Head nicht erneut und gibt keinen ungeprüften Stand frei. Ein neuer Commit auf dem Branch (etwa ohne die Datei, oder nachdem die Basis sie enthält) startet die Prüfung neu; sonst entscheidet ein Mensch über den PR.`).catch(() => {});
    await this.needsHuman(f, true).catch(() => {});
    return false;
  }
  // Only the error class is shown (TimeoutError, SyntaxError, ZodError ...): messages may carry provider text or secrets.
  const unknown = !reasons[message] && error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? ` Fehlerart: ${error.name}.` : '';
  if (f) await this.explain(f, `${at.phase} konnte nicht bestätigt werden (${status}). ${detail}${unknown} Kein ungeprüfter Stand wird freigegeben; vorhandene Intents bleiben zur Wiederaufnahme erhalten.`).catch(() => {});
  // One failing pull request must not hold the others back (#391): the pass goes on and handles this one last next
  // time. Only a rate limit or exhausted quota (403/429) ends the pass, since every further call would fail the same way.
  this.failedLastPass.add(number);
  return status === '403' || status === '429';
}