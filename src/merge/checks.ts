import { hash } from '../state/identity.js';
import { needsHumanLabel } from './contract.js';
import type { MergeManager } from './manager.js';
import { checksReview, threadsReview } from './conflict.js';
import { failedCheck, blockedLabel, passingStates, behind, baseChanged, type Candidate } from './shared.js';

/** A required check that is missing while nothing runs may still be created by a workflow that starts later; a person takes over after this grace. */
export const missingChecksGraceMs = 5 * 60000;
/** Required checks and review threads before any review; true when the pull request is done for this pass. */
export async function checksStep(this: MergeManager, c: Candidate): Promise<boolean> {
  const { f, number, snapshot, at, ownership, owner, adopted } = c;
  const { report } = c.pass;
  if (f.state === 'open' && !f.draft) {
    const required = [...new Set([...this.config.merge.requiredChecks, ...f.nativeRequiredChecks])];
    const failed = f.checks.filter(c => required.includes(c.name) && failedCheck(c.state));
    // A red or pending required check of a branch behind its base may be fixed on the base already: update first (once per
    // head and base), and treat the check as a defect of the change only if the updated head is still red.
    const checksOpen = failed.length > 0 || required.some(name => !f.checks.some(c => c.name === name && passingStates.has(c.state)));
    const updateKey = `branch-update:${hash({ head: f.head, base: f.base })}`;
    if (checksOpen && f.sameRepository && !blockedLabel(f) && this.config.merge.updateBranch && behind(f, this.config) && !f.unresolvedThreads.length &&
      !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(f.reviewDecision ?? '') && !this.events(f).some(e => e.key === updateKey)) {
      at.phase = 'Branch-Aktualisierung bei roter Prüfung';
      // A hand-over only because of checks ends with the new base; any other cause stays with the person.
      if (f.labels.includes(needsHumanLabel) && this.handedOverForChecks(f, f.checks.filter(c => failedCheck(c.state)))) await this.needsHuman(f, false);
      this.note(number, 'branch-update', baseChanged);
      if (await this.updateBranch(f, snapshot, ownership, adopted, `${baseChanged}. Pflichtprüfungen, Validierung und KI-Review folgen für den neuen Stand.`)) report.updated++;
      return true;
    }
    // A required check that is red on the base as well is no defect of this change: wait for the base to be fixed.
    if (failed.length && this.api.baseChecks) {
      const onBase = await this.baseRed(f.base, f.baseBranch);
      const same = failed.filter(c => onBase.has(c.name));
      if (same.length === failed.length) {
        at.phase = 'Basis ebenfalls rot';
        const names = same.map(c => c.name).join(', ');
        this.note(number, 'checks', `Basis ist ebenfalls rot (Prüfung ${names}); wartet auf Korrektur der Basis`);
        await this.explain(f, `Basis ist ebenfalls rot (Prüfung ${names}); wartet auf Korrektur der Basis. Kein Rework und keine Übergabe, bis sich die Basis ändert.`); return true;
      }
    }
    if (failed.length) {
      at.phase = 'Fehlgeschlagene Pflichtprüfung wiederholen';
      // At most once per workflow run (only first attempts are re-run): a failure of the re-run stands.
      if (this.api.rerunFailed && await this.api.rerunFailed(number, f.head, required)) {
        this.note(number, 'checks', `Pflichtprüfung ${failed.map(c => c.name).join(', ')} wird einmal wiederholt.`);
        await this.explain(f, 'Eine Pflichtprüfung ist fehlgeschlagen und wird einmal wiederholt, falls die Ursache die Ausführungsumgebung war (z. B. Netzwerk bei der Installation).'); return true;
      }
    }
    const actionRequired = f.checks.some(c => c.state === 'action_required');
    const canRework = f.sameRepository && !blockedLabel(f);
    // A red required check starts no rework here (software-factory#817): whether code, a restart of the jobs or waiting helps is the
    // ops agent's decision. The pull request stays as it is; the agent picks it up.
    if (failed.length) {
      this.note(number, 'checks-failed', `Pflichtprüfung ${failed.map(c => c.name).join(', ')} ist fehlgeschlagen.`);
      await this.explain(f, `Pflichtprüfung ${failed.map(c => c.name).join(', ')} ist fehlgeschlagen; kein Review und kein Merge für diesen Stand. Die Factory startet hier keine Nacharbeit: der Ops-Agent entscheidet, ob der Code nachgearbeitet, die Jobs neu gestartet werden oder gewartet wird.`); return true;
    }
    // Any other red check goes back to rework with what it reports (issue #251); the Factory never dismisses a scanner finding.
    const red = f.checks.filter(c => failedCheck(c.state));
    if (red.length && canRework) {
      at.phase = 'Nacharbeit wegen fehlgeschlagener Prüfung';
      const key = hash({ protocol: 'sf-merge-checks-rework-v1', repository: this.api.repository.toLowerCase(), head: f.head, checks: red.map(c => `${c.name}:${c.state}`).sort() });
      const names = red.map(c => c.name).join(', ');
      await this.reworkOrHandOver(f, snapshot, ownership, adopted, { cause: 'checks', key, review: checksReview(red), step: 'checks-failed',
        what: `Prüfung ${names} ist fehlgeschlagen` });
      return true;
    }
    // Unresolved review comments are worked in by a rework; the Factory resolves no thread itself.
    if (f.unresolvedThreads.length && canRework) {
      at.phase = 'Nacharbeit wegen offener Review-Diskussionen';
      const key = hash({ protocol: 'sf-merge-threads-rework-v1', repository: this.api.repository.toLowerCase(), head: f.head, threads: f.unresolvedThreads });
      await this.reworkOrHandOver(f, snapshot, ownership, adopted, { cause: 'threads', key, review: threadsReview(f.unresolvedThreads), step: 'review-rejected',
        what: `${f.unresolvedThreads.length} Review-Diskussion(en) sind ungelöst` });
      return true;
    }
    // A review of a state whose checks are still running would only defer, and be repeated for each check. A workflow
    // waiting in action_required is the exception: it never ends by itself, the review explains the gate and defers.
    const running = f.checks.filter(c => !passingStates.has(c.state) && !failedCheck(c.state) && c.state !== 'action_required').map(c => c.name);
    const pending = [...new Set([...running, ...required.filter(name => !f.checks.some(c => c.name === name))])];
    if (pending.length && !actionRequired) {
      // Nothing runs any more and a required check is still missing: the suites are complete, it will not come (software-factory#700).
      // Without any check at all the suites have not been created yet. Running checks fall under the general stall of the ops agent.
      // A short grace covers a workflow that only starts after another check (a fast external check is already green, jobs wait for `needs`).
      const missing = required.filter(name => !f.checks.some(c => c.name === name));
      const waitKey = `merge-checks-missing:${hash({ head: f.head, missing })}`;
      const since = !running.length && missing.length && f.checks.length ? this.events(f).find(e => e.key === waitKey)?.at : undefined;
      if (!running.length && missing.length && f.checks.length && !since)
        await this.event(f, waitKey, { type: 'merge_status', head: f.head, base: f.base, reason: `Pflichtprüfung ${missing.join(', ')} fehlt, obwohl keine Prüfung läuft.` });
      if (since && Date.now() - Date.parse(since) >= missingChecksGraceMs) {
        at.phase = 'Übergabe wegen fehlender Pflichtprüfung';
        const why = `Die Pflichtprüfung ${missing.join(', ')} fehlt, obwohl alle Check-Suites abgeschlossen sind.`;
        if (owner && !adopted) {
          await this.event(f, `merge-handover:${waitKey}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base, reviewKey: hash({ waitKey }), decision: 'defer' });
          await this.needsHuman(f, true);
          this.note(number, 'handover', why);
        } else this.note(number, 'checks', why);
        await this.explain(f, `${why} Die Factory wartet nicht; bitte den Workflow prüfen oder neu starten.`); return true;
      }
      this.note(number, 'checks', `Prüfung ${pending.join(', ')} fehlt oder läuft noch.`);
      await this.explain(f, `Prüfung ${pending.join(', ')} fehlt oder läuft noch; Review und Merge folgen danach.`); return true;
    }
  }
  if (f.state !== 'open' || f.draft || !f.sameRepository || f.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l))) {
    this.note(number, 'stopped', 'PR ist nicht offen/freigegeben oder wurde ausdrücklich blockiert.');
    await this.explain(f, 'PR ist nicht offen/freigegeben, stammt aus einem Fork/falschen Zielbranch oder wurde ausdrücklich blockiert.'); return true;
  }
  return false;
}