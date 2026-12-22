import type { Config } from '../config/index.js';
import type { MergeFacts } from './contract.js';
import { judgedOnly, requiredNames } from './external-checks.js';

const requiredPassing = new Set(['success', 'skipped']);
export function mergeGate(f: MergeFacts, config: Config): string | null {
  if (f.state !== 'open' || f.draft || !f.sameRepository) return 'PR ist geschlossen, ein Entwurf oder stammt aus einem anderen Repository/Zielbranch.';
  if (f.labels.includes('sf:blocked') || f.labels.includes('harness:blocked')) return 'PR wurde ausdrücklich blockiert.';
  if (f.unresolvedThreads.length) return 'Es gibt ungelöste Review-Diskussionen.';
  if (f.reviewDecision === 'CHANGES_REQUESTED' || f.reviewDecision === 'REVIEW_REQUIRED') return 'GitHub verlangt Änderungen oder zusätzliche Reviews.';
  if (config.merge.protection === 'factory') {
    // No server-side rules: the head must contain the current base, so the required checks below ran on what is merged.
    if (f.behindBy !== 0) return f.behindBy ? `Der Branch enthält ${f.behindBy} neuere Commit(s) der Basis nicht; Aktualisierung und neue Prüfungen sind erforderlich.` : 'Ob der Branch die aktuelle Basis enthält, ist unbekannt.';
  } else if (!f.strictChecks || !f.nativeRequiredChecks.length) return 'Serverseitige PR-Regeln mit strikt aktuellen Pflichtprüfungen sind erforderlich.';
  if (f.checks.some(c => c.state === 'action_required')) return 'GitHub verlangt eine Workflow-Freigabe am PR: Approve workflows to run. Separat per workflow_dispatch gestartete Tests ersetzen diese Pflichtprüfungen nicht. SF umgeht oder erteilt diese Freigabe nicht.';
  const required = requiredNames(f, config);
  // Checks of external apps that are not required gate nothing (the review judged them): they hold the merge neither directly nor as UNSTABLE.
  const gating = f.checks.filter(c => !judgedOnly(c, required));
  const onlyJudged = f.mergeState === 'UNSTABLE' && f.checks.some(c => judgedOnly(c, required) && !requiredPassing.has(c.state)) && gating.every(c => ['success', 'neutral', 'skipped'].includes(c.state));
  if (f.mergeState !== 'CLEAN' && !onlyJudged) return `GitHub meldet ${f.mergeState}; kein Merge bei veraltetem, blockiertem oder unklarem Stand.`;
  for (const name of required) {
    const checks = f.checks.filter(c => c.name === name);
    // A job its workflow skipped on purpose (an `if:` such as path-based CI, #234) passes, as on GitHub; a missing,
    // pending, neutral or failed one does not. A workflow change that skips a required job is a critical path anyway.
    if (!checks.length || checks.some(c => !requiredPassing.has(c.state))) return `Prüfung ${name} fehlt, läuft noch oder ist nicht erfolgreich.`;
  }
  if (gating.some(c => !['success', 'neutral', 'skipped'].includes(c.state))) return 'Mindestens eine weitere Prüfung ist offen oder fehlgeschlagen.';
  return null;
}