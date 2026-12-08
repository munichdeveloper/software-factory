import type { Config } from '../config/index.js';
import type { Snapshot } from '../types.js';
import { decodeEvent, encodeEvent, type HarnessEvent } from '../state/events.js';
import { untrustedEdit } from '../state/content-trust.js';
import { hash, taskVersion } from '../state/identity.js';
import type { GitHubPort } from '../github/port.js';
import { permission, policyVersion } from '../policies/engine.js';
import { stackBranch, stackBranchOrigin, stackComplete, stackOf } from '../state/stack.js';
import { conflictReasonPrefix, emptyChangeError, locatedReviewSchema, maxNeedsFiles, mergeReviewSchema, needsHumanLabel, plainReview, type LocatedReview, type MergeFacts, type MergeIntervention, type MergePort, type MergeReview, type MergeReviewer, type ReviewInput } from './contract.js';
import { pullRequestReview } from './review-comments.js';
import { aboveThreshold, builtinCriticalPaths, classifyRisk, describeRisk, riskRank, type RiskAssessor, type RiskRecord } from './risk.js';
import { routeNoteDe, routeOutcome } from '../llm/router.js';
import { safeRepoPath } from './base-files.js';
import { combineReviews, contextLimitError, defaultMaxParts, partsLimitError, reviewParts } from './parts.js';
import { recordLlmVerdict, setLlmSubject, withLlmContext } from '../llm/analytics.js';
import { maxConflictReworks, reconstruct, type Execution } from '../state/reconstruct.js';
import { reworkOf } from '../runtime/coding-context.js';
import type { MergeObserver } from '../runtime/merge.js';
import { dependencies } from '../state/lifecycle.js';
import { heldBackIdIn, parseHeldBack, type HeldBackData } from './held-back.js';
import { isGitHubFolderPath } from '../workers/coding.js';
import { exhaustionOf, type Exhaustion } from '../llm/exhaustion.js';
import { reviewPausedText } from '../runtime/provider-hold.js';
import { describeReason, followUpWarnings, normalizeAnswer, maxObjectionReasons, type ObjectionChecker, type ObjectionReason, type ObjectionResult } from './objection.js';
import { approvalIdentifier, checkRunName, checkRunView, type CheckApprovals, type MergeCheckRuns } from './check-run.js';

const safe = (s: string) => s.replaceAll('@', '@\u200b').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
// The broker's own display-only risk and hand-over labels are no input of a review: setting them must not invalidate it.
const factsKey = (f: MergeFacts) => ({ ...f, comments: [], labels: f.labels.filter(l => !l.startsWith('sf:risk-') && l !== needsHumanLabel).sort(),
  nativeRequiredChecks: [...f.nativeRequiredChecks].sort(),
  checks: [...f.checks].sort((a, b) => `${a.name}:${a.state}`.localeCompare(`${b.name}:${b.state}`)) });
/** Warnings of a rework review that describe a concrete defect (the reviewer marks them "Folgeaufgabe:"), as a list for follow-ups. */
const followUps = (review: MergeReview, rework: unknown) => {
  const items = rework ? review.findings.filter(x => x.severity === 'warning' && x.explanation.startsWith('Folgeaufgabe:')) : [];
  return items.length ? `### Folgeaufgaben (nicht blockierend)\n\n${items.map(x => `- ${safe(x.path)} – ${safe(x.explanation.replace(/^Folgeaufgabe:\s*/, ''))}`).join('\n')}\n\n` : '';
};
/** An objection is one more review finding of its head: blocking, so the rework and the next review treat it like the review's own. */
const objectionReview = (reasons: ObjectionReason[]): MergeReview => ({ decision: 'request_changes',
  reason: clip('Die Einwandprüfung vor dem Merge hat einen konkreten Einwand gefunden. Behebe ihn im Code und pushe einen neuen Commit.', 3000),
  findings: (reasons.length ? reasons : [{ change: 'Einwandprüfung', mechanism: 'Die Einwandprüfung meldet einen Einwand ohne vollständige Begründung.', impact: 'Unbekannt.', evidence: 'Keine.' }]).slice(0, 15)
    .map(r => ({ path: clip(r.change, 500), severity: 'blocking' as const, explanation: clip(`${r.mechanism} Auswirkung: ${r.impact} Beleg: ${r.evidence}`, 2000) })) });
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
  if (f.mergeState !== 'CLEAN') return `GitHub meldet ${f.mergeState}; kein Merge bei veraltetem, blockiertem oder unklarem Stand.`;
  for (const name of new Set([...config.merge.requiredChecks, ...f.nativeRequiredChecks])) {
    const checks = f.checks.filter(c => c.name === name);
    // A job its workflow skipped on purpose (an `if:` such as path-based CI, #234) passes, as on GitHub; a missing,
    // pending, neutral or failed one does not. A workflow change that skips a required job is a critical path anyway.
    if (!checks.length || checks.some(c => !requiredPassing.has(c.state))) return `Prüfung ${name} fehlt, läuft noch oder ist nicht erfolgreich.`;
  }
  if (f.checks.some(c => !['success', 'neutral', 'skipped'].includes(c.state))) return 'Mindestens eine weitere Prüfung ist offen oder fehlgeschlagen.';
  return null;
}

/** A review that stops the merge of its head: changes requested, deferred to a person, or a blocking finding. */
const rejects = (review: MergeReview | LocatedReview) => review.findings.some(x => x.severity === 'blocking') || ['request_changes', 'defer'].includes(review.decision);
/** After the validation again run: the review is made only once the run has had time to appear on the head's checks (GitHub registers it late). */
export const revalidationGraceMs = 2 * 60000;
/**
 * The review deferred (no blocking finding) and names one of the checks that failed in the run's independent validation as its reason. The
 * checks come from the runtime's own validation record of the published attempt, not from the pull request text people can edit; a name
 * counts only where the reason quotes it or calls it a check, so a deferral for another reason that mentions "validation" in passing does not.
 */
export function defersForFailedValidation(failed: readonly string[], review: MergeReview | LocatedReview): boolean {
  if (!failed.length || review.decision !== 'defer' || review.findings.some(x => x.severity === 'blocking')) return false;
  const text = [review.reason, ...review.findings.map(x => x.explanation)].join('\n').toLowerCase();
  return failed.some(name => { const n = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`["'\`„“»«]${n}["'\`“”«»]|\\b${n}[- ](?:check|job|step|prüfung)|(?:check|job|step|prüfung|prüfschritt)[ :]+${n}\\b`).test(text); });
}
const failedCheck = (state: string) => ['failure', 'timed_out', 'cancelled', 'startup_failure', 'error'].includes(state);
const blockedLabel = (f: MergeFacts) => f.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l));
/** What a conflict rework tells the coding worker; the executor leaves the conflicting merge in its workspace. */
const conflictReview = (f: MergeFacts): MergeReview => ({ decision: 'request_changes', findings: [],
  reason: `${conflictReasonPrefix} Der Branch ${f.headBranch} lässt sich nicht konfliktfrei mit ${f.baseBranch} (Basis ${f.base.slice(0, 7)}) zusammenführen. ` +
    'Setze die bisherigen Änderungen dieses Versuchs auf der aktuellen Basis fort. Wo sie kollidieren, enthält der Arbeitsbereich Konfliktmarker ' +
    '(<<<<<<<, =======, >>>>>>>). Löse jeden Konflikt so auf, dass die neueren Änderungen der Basis erhalten bleiben und die Aufgabe weiterhin ' +
    'vollständig erfüllt ist. Baue nichts neu, was schon vorhanden ist, und hinterlasse keine Konfliktmarker.' });
/** The Factory waits at most this long for checks that stay pending on one head; then a person takes over. */
export const pendingChecksLimitMs = 6 * 3600000;
const clip = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1)}…` : s;
const scannerCheck = /gitguardian|gitleaks|trufflehog|secret/i;
/** What a rework of a red check or of open review threads tells the coding worker (German, like every review text). */
const checksReview = (red: MergeFacts['checks']): MergeReview => {
  const scanner = red.filter(c => scannerCheck.test(c.name));
  const reason = `${red.length === 1 ? 'Die Prüfung' : 'Die Prüfungen'} ${red.map(c => c.name).join(', ')} ${red.length === 1 ? 'ist' : 'sind'} auf dem Head fehlgeschlagen. Behebe die Ursache im Code und pushe einen neuen Commit.` +
    (scanner.length ? ' Ein Secret-Scanner hat einen Fund gemeldet (' + scanner.map(c => c.name).join(', ') + '): Ersetze den markierten Wert durch einen offensichtlichen Platzhalter (z. B. `example-api-key`, `dummy-token`, `REPLACE_ME`). Erfinde keine echt aussehenden Zugangsdaten. Schließe, markiere oder ignoriere den Fund nicht selbst und ändere keine Scanner-Konfiguration.' : '');
  return { decision: 'request_changes', reason: clip(reason, 3000),
    findings: red.slice(0, 15).map(c => ({ path: clip(`Prüfung: ${c.name}`, 500), severity: 'blocking' as const,
      explanation: clip(`Status ${c.state}.${c.summary ? ` ${c.summary}` : ''}${scannerCheck.test(c.name) ? ' Wert durch einen offensichtlichen Platzhalter ersetzen; den Fund nicht selbst schließen.' : ''}`, 2000) })) };
};
const threadsReview = (threads: string[]): MergeReview => ({ decision: 'request_changes',
  reason: clip(`Es gibt ${threads.length} ungelöste Review-Diskussion(en) am PR. Arbeite jeden Kommentar im Code ein und pushe einen neuen Commit; die Factory löst Diskussionen nicht selbst auf.`, 3000),
  findings: threads.slice(0, 15).map((t, i) => ({ path: `Review-Diskussion ${i + 1}`, severity: 'blocking' as const, explanation: clip(t, 2000) })) });
/** Red check names of a base commit, read once per repository and base sha (shared by the passes of this process). */
const baseRedCache = new Map<string, Promise<Set<string>>>();
const baseChanged = 'Basis hat sich geändert; Branch wird aktualisiert und neu geprüft';
const behind = (f: MergeFacts, config: Config) => config.merge.protection === 'factory' ? !!f.behindBy : f.mergeState === 'BEHIND';
export interface MergeOptions {
  /** Only pull requests the Factory published for its own tasks; no adoption by label (an issue-scoped broker). */
  ownedOnly?: boolean;
  /** Assesses the risk class of a head when merge.risk is enabled; without it every assessment fails closed (critical). */
  assessor?: RiskAssessor;
  /** The objection check (#466) for merge.risk.objectionCheckFrom; without it every PR above the threshold waits for a person. */
  objection?: ObjectionChecker;
  /** Told where each pull request stands after this pass looked at it (the queue view's merge step); display only. */
  observe?: MergeObserver;
  /** Shows the same steps as a check run on the head of each pull request (issue #208); display only. */
  checkRuns?: MergeCheckRuns;
  /** The approvals the check-run buttons stand for (issue #246); without it the check run has no button. */
  approvals?: CheckApprovals;
  /** The provider hold of review and risk calls (SF #393), kept across passes; without it every pass asks the chain. */
  reviewHold?: ReviewHoldPort;
  /** Told what counts for the intervention log (foreign commits, hand-overs, approvals); never fails the pass. */
  intervention?: (i: MergeIntervention) => void;
}
/** The broker's review hold (runtime/provider-hold.ts) for one repository. */
export interface ReviewHoldPort {
  /** True while every review account is used up: no review or risk call (a due probe runs inside). */
  held(): Promise<boolean>;
  /** The reviewer or risk chain answered only with exhaustion. */
  exhausted(accounts: Exhaustion[]): Promise<void>;
  /** A review or risk call succeeded. */
  succeeded(): Promise<void>;
}
/** The journaled decision that a pull request's change is already on its base (software-factory#384). */
type AlreadyOnBase = Extract<HarnessEvent['data'], { type: 'merge_already_on_base' }>;
/** A pull request the Factory published for a task, with the outcome it was published with. */
/** `executionId`: the newest attempt that published this pull request (a rework publishes on the branch of the first attempt). */
/** `unjournaled`: the newest publication's attempt has no journaled result yet, so it has no status. */
interface Ownership { task: Snapshot['issues'][number]; status: string; publishedHead: string | null; executionId: string; unjournaled: boolean }

/**
 * Context errors that depend only on the pull request's head and base, not on GitHub or a provider being reachable
 * (geschaeftsideen-web#57 added a ZIP file: every pass failed the same way and the monitor promised another try).
 */
/** Check and commit status states that do not hold a merge back. */
const passingStates = new Set(['success', 'neutral', 'skipped']);
const permanentContextErrors = new Set(['Change set exceeds review file limit', 'Diff is incomplete or contains binary changes',
  'File cannot be reviewed completely', 'Binary file cannot be reviewed', contextLimitError, partsLimitError]);

/**
 * Fingerprint of a pull request's own change, its diff against the merge base (issue #378): per file the path, the previous path
 * of a rename, the status and the patch. The line numbers of the hunk headers are left out: they move when the base changes
 * elsewhere in the same file, while the changed lines and their context stay. Order of files does not matter.
 */
function changeFingerprint(changes: ReviewInput['changes']) {
  return hash(changes.map(c => [c.path, c.previousPath ?? null, c.status, c.contentScope === 'lockfile' || c.contentScope === 'generated' ? c.patch
    : c.patch.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm, '@@')]).sort((a, b) => a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
}
export class MergeManager {
  constructor(private api: MergePort, private config: Config, private reviewer: MergeReviewer, private correlationId: string,
    private tasks?: Pick<GitHubPort, 'getIssue'>, private options: MergeOptions = {}) {}
  private events(f: MergeFacts) { return f.comments.flatMap(c => { const e = decodeEvent(c, this.config.manager.trustedActors); return e ? [e] : []; }); }
  private async event(f: MergeFacts, key: string, data: HarnessEvent['data'], text = '') {
    if (this.events(f).some(e => e.key === key)) return;
    const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId, data });
    const summary = text ? Buffer.from(`\n\n### Software Factory – Mergeprüfung\n\n${safe(text)}`) : Buffer.alloc(0);
    // Keep the full durable decision; bound the extra human-readable presentation.
    await this.api.comment(f.number, journal + summary.subarray(0, Math.max(0, 60000 - Buffer.byteLength(journal) - 4)).toString('utf8'));
  }
  /**
   * A signed click on the button of the check run (issue #246), forwarded by the SF Manager. It counts like `/harness approve <id>`
   * from the person who clicked, with the same identity check, and only for the approval the button was shown for: another head,
   * base, review or risk class has another id. Returns whether it was applied; a delivery seen before is not applied again.
   */
  async checkApproval(click: { pullRequest: number; head: string; identifier: string; login: string; deliveryId: string }): Promise<{ applied: boolean }> {
    const pending = this.options.approvals?.get(click.pullRequest);
    if (!pending || pending.head !== click.head || approvalIdentifier(pending.approvalId) !== click.identifier) throw new Error('STALE_APPROVAL');
    const f = await this.api.facts(click.pullRequest);
    if (f.state !== 'open' || f.head !== click.head) throw new Error('STALE_APPROVAL');
    const key = `merge-check-approval:${click.deliveryId}`;
    if (this.events(f).some(e => e.key === key)) return { applied: false };
    if (!await this.api.canApprove(click.login)) throw new Error('ACTOR_NOT_AUTHORIZED');
    await this.event(f, key, { type: 'merge_check_approval', prNumber: f.number, head: f.head, approvalId: pending.approvalId, approver: click.login, deliveryId: click.deliveryId },
      `**Freigegeben von @${click.login} über den GitHub-Check.** Die Freigabe gilt nur für diesen Head, diese Basis und dieses Review.`);
    return { applied: true };
  }
  /** Names of the checks that are red (failure) on the base commit; one read per base sha. An unreadable base counts as green. */
  private baseRed(base: string): Promise<Set<string>> {
    const id = `${this.api.repository.toLowerCase()}@${base}`;
    let known = baseRedCache.get(id);
    if (!known) {
      known = (this.api.baseChecks?.(base) ?? Promise.resolve([])).then(list => new Set(list.filter(c => c.state === 'failure').map(c => c.name)), () => { baseRedCache.delete(id); return new Set<string>(); });
      baseRedCache.set(id, known);
      if (baseRedCache.size > 50) baseRedCache.delete(baseRedCache.keys().next().value!);
    }
    return known;
  }
  /** Whether the Factory handed this head over because of red or pending checks (not for review, conflict or risk). */
  private handedOverForChecks(f: MergeFacts, red: MergeFacts['checks']): boolean {
    const repository = this.api.repository.toLowerCase();
    const keys = [`merge-handover:merge-checks-wait:${hash({ head: f.head })}`];
    if (red.length) keys.push(`merge-handover:${hash({ protocol: 'sf-merge-checks-rework-v1', repository, head: f.head, checks: red.map(c => `${c.name}:${c.state}`).sort() })}`);
    return this.events(f).some(e => keys.includes(e.key));
  }
  private async explain(f: MergeFacts, reason: string) {
    await this.event(f, `merge-status:${hash({ head: f.head, base: f.base, reason })}`,
      { type: 'merge_status', head: f.head, base: f.base, reason }, `${f.mergeSha ? '**Merge bestätigt – Nacharbeit offen.**' : '**Noch kein Merge.**'} ${reason}\n\nGeprüfter Head: \`${f.head}\`; Basis: \`${f.base}\`.`);
  }
  /**
   * The review asked for changes to a pull request the Factory published for a task: journal that on the task, once per
   * review. It is the source a rework answers (with execution.rework), so the pull request does not wait for nobody.
   */
  private async changesRequested(f: MergeFacts, task: Snapshot['issues'][number], snapshot: Snapshot, reviewKey: string, review: MergeReview) {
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
  private approved(pr: number, c: MergeFacts['comments'][number], id: string, approval: 'merge-approval' | 'monitor-approval') {
    this.intervene({ kind: 'approval', pullRequest: pr, key: `${approval}:${c.id}:${id.slice(0, 16)}`, approval, at: c.createdAt });
  }
  private intervene(i: MergeIntervention) { try { this.options.intervention?.(i); } catch { /* the log never fails the pass */ } }
  /**
   * Sets or removes `sf:needs-human` on the pull request and, when given, on its task. Only changes what differs, so a
   * pass that finds the same state touches nothing. Setting it for a hand-over is an escalation for the intervention log;
   * setting it to ask for a merge approval (`approval`) is not, approvals are their own category. `conflict` is a hand-over
   * of a merge conflict, so the log names that module.
   */
  private async needsHuman(f: MergeFacts, on: boolean, task?: Snapshot['issues'][number], reason: 'handover' | 'conflict' | 'approval' = 'handover') {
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
  /** Tells the task, once per approval request, that its pull request waits for a person, why, and how to approve. */
  private async approvalOnTask(task: Snapshot['issues'][number], snapshot: Snapshot, data: Extract<HarnessEvent['data'], { type: 'merge_approval_required' }>) {
    const key = `merge-approval-required:${data.approvalId}`;
    if ((snapshot.comments.get(task.number) ?? []).some(c => decodeEvent(c, this.config.manager.trustedActors)?.key === key)) return;
    const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId, data });
    const summary = Buffer.from(`\n\n### Software Factory – Freigabe nötig\n\n${safe(`PR #${data.prNumber} ist geprüft, wartet aber auf eine menschliche Freigabe: ${data.lapsed ? `Die Freigabe von @${data.lapsed.approver} gilt nicht mehr, weil ${data.lapsed.reason}. ` : ''}Risiko ${data.riskClass} liegt über der Schwelle ${data.autoMergeUpTo} für automatisches Mergen. Freigeben mit diesem Kommentar am PR #${data.prNumber}:`)}\n\n\`/harness approve ${data.approvalId}\``);
    await this.api.comment(task.number, journal + summary.subarray(0, Math.max(0, 60000 - Buffer.byteLength(journal) - 4)).toString('utf8'));
  }
  /**
   * Commits pushed onto a Factory pull request after it was published (a person fixed review findings, or updated the
   * branch). They are adopted when every one of them comes from an account that may write to the repository, which could
   * merge the pull request itself anyway: the new head then goes through the required checks, the validation workflow
   * and a fresh review like any other head. Returns why the head is refused, or null when it is adopted.
   */
  /**
   * Held-back GitHub folder files of a Factory pull request (merge/held-back.ts, #320): the id its text names and the data of
   * the Factory's comment with that id. `data` is null when the text names an id but no trusted comment carries it.
   */
  private heldBack(f: MergeFacts): { id: string; data: HeldBackData | null } | null {
    const id = heldBackIdIn(f.body);
    if (!id) return null;
    const data = f.comments.filter(c => this.config.manager.trustedActors.includes(c.author)).map(c => parseHeldBack(c.body)).find(d => d?.id === id) ?? null;
    return { id, data };
  }
  /**
   * Asks the objection checker about every review part; the first objection decides. A failure or an unusable answer is `error`:
   * no objection, checked again later. `standing` (#595): the earlier objection the checker sees with the rework context; `fixed`
   * is true only when every part that holds a file the objection names (all parts when it names none) states it as fixed.
   */
  private async objectionCheck(load: () => Promise<ReviewInput>, plan: () => Promise<ReviewInput[]>, review: MergeReview, risk: RiskRecord,
    standing?: { reasons: ObjectionReason[]; rework: ReviewInput['rework'] }):
    Promise<{ result: ObjectionResult; reasons: ObjectionReason[]; warnings: string[]; fixed: boolean }> {
    const checker = this.options.objection!;
    try {
      const parts = (await plan().catch(async () => [await load()])).map(part => standing ? { ...part, rework: standing.rework } : part);
      const warnings: string[] = []; const stated: boolean[] = [];
      for (const part of parts) {
        const answer = normalizeAnswer(await checker.check({ review: part, mergeReview: review, risk }));
        if (answer.objection) return { result: 'objection', reasons: answer.reasons.slice(0, maxObjectionReasons), warnings: [], fixed: false };
        stated.push(answer.fixed);
        warnings.push(...followUpWarnings(answer.warnings));
      }
      const named = standing?.reasons.map(r => `${r.change}\n${r.evidence}`).join('\n') ?? '';
      const holding = parts.map((part, i) => part.changes.some(c => named.includes(c.path)) ? i : -1).filter(i => i >= 0);
      const fixed = !!standing && (holding.length ? holding : parts.map((_, i) => i)).every(i => stated[i]);
      return { result: 'no_objection', reasons: [], warnings: warnings.slice(0, 10), fixed };
    } catch { return { result: 'error', reasons: [], warnings: [], fixed: false }; }
  }
  /** The person whose last approve/revoke comment or check-run click with `id` decides; null when none approves. */
  private async approverOf(comments: MergeFacts['comments'], id: string, pr: number) {
    let by: string | null = null;
    for (const c of comments) {
      const click = decodeEvent(c, this.config.manager.trustedActors)?.data;
      if (click?.type === 'merge_check_approval') { if (click.approvalId === id && await this.api.canApprove(click.approver)) { by = click.approver; this.approved(pr, c, id, 'monitor-approval'); } continue; }
      const match = c.body.trim().match(/^\/harness (approve|revoke) ([a-f0-9]{64})$/);
      if (match?.[2] === id && await this.api.canApprove(c.author)) { by = match[1] === 'approve' ? c.author : null; if (by) this.approved(pr, c, id, 'merge-approval'); }
    }
    return by;
  }
  /**
   * Held-back files not pushed yet: wait for a person's approval of exactly their id, then push them (with the workflows
   * token) and let the next pass check, review and merge the new head. Returns whether it pushed.
   */
  private async holdBack(f: MergeFacts, held: { id: string; data: HeldBackData | null }, task: Snapshot['issues'][number] | undefined, snapshot: Snapshot): Promise<boolean> {
    const { id, data } = held;
    if (!data) {
      const why = 'Der PR nennt zurückgehaltene Änderungen im GitHub-Ordner, aber kein Kommentar der Factory enthält sie (passend zur Kennung). Die Factory pusht und mergt nichts; bitte selbst prüfen.';
      this.note(f.number, 'handover', why); await this.needsHuman(f, true, task); await this.explain(f, why); return false;
    }
    const approver = await this.approverOf(f.comments, id, f.number);
    if (!approver) {
      const line = `/harness approve ${id}`;
      this.note(f.number, 'approval-required', `Änderungen im GitHub-Ordner warten auf Freigabe (critical). Freigeben mit diesem Kommentar am PR: ${line}`, 'critical', { id, overrule: false });
      const request = { type: 'merge_approval_required' as const, prNumber: f.number, head: f.head, base: f.base, approvalId: id, riskClass: 'critical' as const,
        autoMergeUpTo: this.config.merge.risk.autoMergeUpTo };
      await this.event(f, `merge-approval-required:${id}`, request);
      await this.needsHuman(f, true, task, 'approval');
      if (task) await this.approvalOnTask(task, snapshot, request);
      await this.explain(f, `Änderungen im GitHub-Ordner warten auf Freigabe (critical): ${data.files.map(x => `\`${x.path.replaceAll('`', '')}\``).join(', ')}. Sie sind noch nicht auf dem Branch. Freigeben: ${line}`);
      return false;
    }
    let pushed: string;
    try {
      if (!this.api.pushHeldBack) throw new Error('HELD_BACK_NO_WORKFLOWS_TOKEN');
      pushed = await this.api.pushHeldBack(f, data, approver);
    } catch (error) {
      const message = error instanceof Error ? error.message : '', status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : null;
      const why = message === 'HELD_BACK_STALE'
        ? 'Freigegeben, aber nicht gepusht: Der Branch hat sich seit der Veröffentlichung so verändert, dass die zurückgehaltenen Dateien nicht mehr passen (eine davon wurde inzwischen geändert). Die Factory überschreibt nichts; bitte selbst übernehmen.'
        : message === 'HELD_BACK_NO_WORKFLOWS_TOKEN' || status === 403 || status === 422 || /permission|workflow/i.test(message)
          ? 'Freigegeben, aber nicht gepusht: Die GitHub-App der Factory braucht das Repository-Recht „Workflows: Read and write“, und die Installation muss es bestätigen (GitHub → Settings → Applications → Installed GitHub Apps). Danach pusht die Factory im nächsten Durchlauf.'
          : `Freigegeben, aber der Push der zurückgehaltenen Dateien ist fehlgeschlagen (${status ?? 'unbekannt'}). Der nächste Durchlauf versucht es erneut.`;
      this.note(f.number, 'handover', why); await this.needsHuman(f, true, task); await this.explain(f, why); return false;
    }
    await this.event(f, `held-back-pushed:${id}`, { type: 'held_back_pushed', prNumber: f.number, heldBackId: id, head: pushed, approver },
      `**Freigegeben von @${approver}.** Die zurückgehaltenen Änderungen im GitHub-Ordner sind als Commit \`${pushed}\` auf dem Branch. Pflichtprüfungen und KI-Review folgen; die Freigabe gilt genau für diesen Head.`);
    this.note(f.number, 'checks', 'Freigegebene Änderungen im GitHub-Ordner gepusht; Prüfungen folgen.');
    await this.needsHuman(f, false, task);
    return true;
  }
  private async laterCommits(f: MergeFacts, publishedHead: string): Promise<string | null> {
    const refused = 'Der Head entspricht nicht dem veröffentlichten, validierten Commit; die Factory mergt keine fremden Änderungen.';
    if (!this.api.pushedSince) return refused;
    const authors = await this.api.pushedSince(publishedHead, f.head);
    if (!authors?.length) return `${refused} Der Head setzt den veröffentlichten Commit nicht fort (umgeschriebene Historie).`;
    const unique = [...new Set(authors)];
    const foreign = unique.filter(a => !this.config.manager.trustedActors.includes(a));
    if (foreign.length) this.intervene({ kind: 'foreign-commits', pullRequest: f.number, head: f.head, authors: foreign.map(a => a || 'unbekannt'), at: new Date().toISOString() });
    const trusted = await Promise.all(unique.map(a => !!a && (this.config.manager.trustedActors.includes(a) || this.api.canApprove(a))));
    const outsiders = unique.filter((_, i) => !trusted[i]).map(a => a || 'unbekannt');
    let who = unique.join(', ');
    if (outsiders.length) {
      // The author identity of a commit is free text (a Claude session commits as an unrelated public account); the account
      // that pushed the head is what GitHub authenticated. One extra request, only when the authors do not qualify.
      const pusher = await this.api.pusherOf?.(f.headBranch, f.head).catch(() => null) ?? null;
      if (!pusher || !(this.config.manager.trustedActors.includes(pusher) || await this.api.canApprove(pusher)))
        return `${refused} Nachträgliche Commits ohne Schreibrecht im Repository: ${outsiders.join(', ')} (gepusht von ${pusher ?? 'unbekannt'}).`;
      who = `${pusher} (Autoren: ${unique.map(a => a || 'unbekannt').join(', ')})`;
    }
    await this.dispatch(f, this.config.merge.validationWorkflow, f.headBranch, f.head);
    await this.explain(f, `Nachträgliche Commits von ${who} (Schreibrecht im Repository) werden übernommen: der neue Head durchläuft Pflichtprüfungen, Validierung und ein neues KI-Review.`);
    return null;
  }
  private adoptedBy(f: MergeFacts) { return !this.options.ownedOnly && f.labels.includes(this.config.merge.adoptLabel); }
  /**
   * The branch conflicts with its base. A Factory pull request goes back to the coding worker as a rework when
   * execution.rework allows one (journaled on the task once per head, like review findings); it resolves the conflict on
   * the current base with the first-attempt agents. Everything else is handed over to a person (sf:needs-human).
   */
  private async conflict(f: MergeFacts, snapshot: Snapshot, ownership: Ownership | undefined, adopted: boolean) {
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
    // Through needsHuman(), so the hand-over reaches the intervention log as an escalation (module merge-conflict).
    await this.needsHuman(f, true, undefined, 'conflict');
    await this.explain(f, `Der Branch hat Merge-Konflikte mit der Basis. ${why} Bitte die Konflikte selbst auflösen; danach folgen Pflichtprüfungen, Validierung und ein neues KI-Review.`);
  }
  /**
   * Checks or review threads the Factory resolves itself (issue #251): a Factory pull request goes back to the coding worker as
   * a rework (journaled on the task once per cause and head), the new head is reviewed again. Where no rework can start
   * (rework off, attempts used up, not the last attempt, not a Factory pull request) a person gets it, with the cause named.
   */
  private async reworkOrHandOver(f: MergeFacts, snapshot: Snapshot, ownership: Ownership | undefined, adopted: boolean,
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
      await this.needsHuman(f, true);
      this.note(f.number, 'handover', `${spec.what}; ${blocker}`);
    } else this.note(f.number, spec.step, `${spec.what}; ${blocker}`);
    await this.explain(f, `${spec.what}. ${blocker} Bitte selbst beheben; ein neuer Commit startet die Prüfung neu.`);
  }
  /** Merges the base into the branch (once per head and base), then dispatches the validation of the new head. */
  private async updateBranch(f: MergeFacts, snapshot: Snapshot, ownership: Ownership | undefined, adopted: boolean, done: string): Promise<boolean> {
    // A rework publishes on this branch and moves it only from the head it continued (compare and swap): updating the branch
    // meanwhile would make its publication fail (EXECUTION_BRANCH_MOVED). The update follows on the rework's new head.
    if (ownership && !adopted && this.reworkRunning(f, snapshot, ownership)) {
      const why = 'Eine Nacharbeit dieses PR läuft und veröffentlicht auf diesem Branch; die Branch-Aktualisierung folgt nach ihrer Veröffentlichung.';
      this.note(f.number, 'waiting', why); await this.explain(f, why); return false;
    }
    const key = `branch-update:${hash({ head: f.head, base: f.base })}`;
    if (this.events(f).some(e => e.key === key)) { await this.explain(f, 'Branch-Aktualisierung wurde bereits angefordert; GitHub-Status prüfen.'); return false; }
    await this.event(f, key, { type: 'branch_update', head: f.head, base: f.base });
    let head: string;
    try { head = await this.api.update(f.number, f.head); }
    catch (error) {
      if (!(error instanceof Error && error.message === 'MERGE_CONFLICT')) throw error;
      await this.conflict(f, snapshot, ownership, adopted); return false;
    }
    const updated = await this.read(f.number);
    if (updated.head !== head) { await this.explain(updated, 'Branch wurde erneut verändert; keine Freigabe für den ungeprüften Stand.'); return true; }
    await this.dispatch(updated, this.config.merge.validationWorkflow, updated.headBranch, head);
    await this.explain(updated, done);
    return true;
  }
  /**
   * `Depends on: #n` in the pull request text: why the pull request must wait for a predecessor (or a person must look), or
   * null when every predecessor is done (PR merged, issue closed). Cycles block like a predecessor closed without merge.
   */
  private async predecessors(f: MergeFacts): Promise<{ step: 'waiting' | 'handover'; detail: string } | null> {
    const direct = dependencies(f.body);
    if (!direct.length || !this.api.predecessor) return null;
    const lookup = this.api.predecessor.bind(this.api), known = new Map<number, Awaited<ReturnType<typeof lookup>>>();
    const get = async (n: number) => { if (!known.has(n)) known.set(n, await lookup(n)); return known.get(n)!; };
    // A cycle runs back to this pull request through open predecessors only; done ones never wait.
    const visited = new Set<number>();
    const walk = async (n: number, path: number[]): Promise<number[] | null> => {
      if (n === f.number) return [...path, n];
      if (visited.has(n) || path.length > 50) return null;
      visited.add(n);
      const p = await get(n);
      if (!p || p.state !== 'open') return null;
      for (const next of dependencies(p.body)) { const found = await walk(next, [...path, n]); if (found) return found; }
      return null;
    };
    for (const n of direct) {
      const cycle = await walk(n, [f.number]);
      if (cycle) return { step: 'handover', detail: `Zyklus bei \`Depends on:\` erkannt (${cycle.map(x => `#${x}`).join(' → ')}); der PR bleibt blockiert, bis ein Mensch den Zyklus auflöst.` };
    }
    const infos = await Promise.all(direct.map(async n => [n, await get(n)] as const));
    const abandoned = infos.find(([, p]) => p?.kind === 'pr' && p.state === 'closed' && !p.merged);
    if (abandoned) return { step: 'handover', detail: `Vorgänger #${abandoned[0]} ohne Merge geschlossen; der PR bleibt blockiert, bis ein Mensch entscheidet.` };
    const open = infos.filter(([, p]) => !p || p.state === 'open').map(([n]) => n);
    return open.length ? { step: 'waiting', detail: `Wartet auf Vorgänger ${open.map(n => `#${n}`).join(', ')}` } : null;
  }
  /**
   * A rework of an attempt that published this pull request publishes on its branch (publisher.ts), and its result is journaled
   * only after the run. 'running': such a rework is unfinished. 'unjournaled': one finished after the attempt the pull request's
   * status comes from, without a result that names the pull request (for example its publication failed after moving the branch),
   * so a later commit by the Factory could be its unvalidated publication. null: none.
   */
  private pendingRework(f: MergeFacts, snapshot: Snapshot, ownership: Ownership): 'running' | 'unjournaled' | null {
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
  private reworkRunning(f: MergeFacts, snapshot: Snapshot, ownership: Ownership) { return ownership.unjournaled || this.pendingRework(f, snapshot, ownership) === 'running'; }
  /** The attempt a pull request belongs to: the newest one that published it, else the one its branch is named after. */
  private attemptOf(f: MergeFacts, snapshot: Snapshot) {
    return this.ownership(f, snapshot)?.executionId ?? f.headBranch.match(/^sf\/issue-\d+\/([a-f0-9]{32})$/)?.[1];
  }
  /** The checks that failed in the independent validation of the attempt that published the pull request, from the runtime's own record. */
  private failedValidationOf = (snapshot: Snapshot, ownership: Ownership | undefined): string[] => {
    const validation = snapshot.runtimeExecutions?.find(r => r.executionId === ownership?.executionId)?.validation;
    return validation?.status === 'failed' ? validation.failed.map(c => c.name) : [];
  };
  private ownership(f: MergeFacts, snapshot: Snapshot): Ownership | undefined {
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
  private note(n: number, step: Parameters<MergeObserver>[1], detail?: string | null, risk?: string | null, button?: { id: string; overrule: boolean }) {
    try { this.options.observe?.(n, step, detail, risk); } catch { /* display only: never fails the pass */ }
    const head = this.heads.get(n);
    // The button of the check run stands for exactly this approval id of this head, never for anything older.
    if (button && head) this.options.approvals?.set(n, head, button.id); else this.options.approvals?.clear(n);
    if (!head || this.config.merge.checkRun === false) return;
    if (risk) this.risks.set(head, risk);
    try { this.options.checkRuns?.show(n, head, checkRunView(step, detail, risk ?? this.risks.get(head), button && this.options.approvals ? button : null)); } catch { /* display only */ }
  }
  /** The head each pull request had when this pass last read it, and the risk class seen for a head (check runs). */
  private heads = new Map<number, string>();
  private risks = new Map<string, string>();
  /** Reads a pull request without the Factory's own check run: it shows the merge pass and must never gate it (issue #208). */
  private async read(number: number) {
    const f = await this.api.facts(number);
    // A token without checks:read reads the Actions jobs only and never lists the check run of the app: the Factory knows
    // from its own writes that it set one for this head (issue #248).
    const own = f.checks.some(c => c.name === checkRunName) || (this.config.merge.checkRun !== false && !!this.options.checkRuns?.has?.(f.head));
    f.checks = f.checks.filter(c => c.name !== checkRunName);
    // GitHub counts that check run into mergeStateStatus: while it is in progress the pull request reads UNSTABLE. Every
    // review then saw the state change under it and the gate never saw CLEAN (geschaeftsideen-web#57). UNSTABLE with every
    // other check passing is the Factory's own check run alone.
    if (own && f.mergeState === 'UNSTABLE' && f.checks.every(c => passingStates.has(c.state))) f.mergeState = 'CLEAN';
    this.heads.set(number, f.head);
    return f;
  }
  private owned(f: MergeFacts, snapshot: Snapshot) { return this.ownership(f, snapshot)?.task; }
  private eligible(f: MergeFacts, snapshot: Snapshot) {
    const owned = this.config.merge.includeFactoryPRs && !!this.ownership(f, snapshot);
    return this.options.ownedOnly ? owned : f.labels.includes(this.config.merge.adoptLabel) || owned;
  }
  /**
   * Starts `workflow` on `ref` once per commit. A workflow without a workflow_dispatch trigger on `ref` is skipped: GitHub
   * would refuse it with 422 in every pass, and the pull_request checks of the new head run without it (issue #195).
   */
  private async dispatch(f: MergeFacts, workflow: string | null, ref: string, sha: string) {
    if (!workflow) return;
    const key = `merge-ci:${hash({ workflow, ref, sha })}`;
    if (this.events(f).some(e => e.key === key)) return;
    if (!(await this.api.workflowAvailable(workflow, ref))) return;
    await this.api.dispatch(workflow, ref);
    await this.event(f, key, { type: 'workflow_dispatch', workflow, ref, sha });
  }
  private async postMerge(f: MergeFacts, sha: string) {
    // Nothing of a stack is deployed before its pull request to the default branch merged.
    if (stackBranchOrigin(f.baseBranch) !== null) return;
    for (const workflow of new Set(this.config.merge.postMergeWorkflows)) await this.dispatch(f, workflow, f.baseBranch, sha);
  }
  /** Closes the task of a part merged into its stack branch, once, with a note where its change is now. */
  private async closeStackPart(f: MergeFacts, snapshot: Snapshot) {
    const task = this.owned(f, snapshot), origin = stackBranchOrigin(f.baseBranch);
    if (!task || origin === null || !this.api.closeIssue) return;
    const live = this.tasks ? await this.tasks.getIssue(task.number) : task;
    if (live.state !== 'open' || stackOf(live)?.origin !== origin) return;
    await this.api.closeIssue(task.number, `### Software Factory – Stack\n\n${safe(`Dieser Teil ist mit #${f.number} in den Stack-Branch \`${f.baseBranch}\` gemergt, noch nicht nach ${snapshot.defaultBranch || 'main'}. Er geht zusammen mit den übrigen Teilen des Stacks von #${origin} über einen gemeinsamen PR nach ${snapshot.defaultBranch || 'main'}, sobald alle Teile erledigt sind.`)}`);
  }
  /** Why a pull request whose head adds nothing to its base is closed (software-factory#384), naming the base commit. */
  private onBaseReason(d: AlreadyOnBase, baseBranch: string) {
    return `Die Änderungen dieses PR sind bereits auf der Basis (\`${baseBranch}\`, Commit \`${d.base}\`): der Head \`${d.head}\` fügt nichts hinzu. ` +
      `Die Factory schließt den PR ohne Merge.${d.task !== null ? ` Die Aufgabe #${d.task} ist damit wie nach einem Merge erledigt: keine Nacharbeit, kein neuer Versuch.` : ''}`;
  }
  /** The checks of the merge path before a task counts as done: still open, managed, not blocked, unrevised, no untrusted edit. */
  private taskUnchanged(task: Snapshot['issues'][number], version: string | null) {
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
  private async alreadyOnBase(f: MergeFacts, snapshot: Snapshot) {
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
  private async closeTaskOnBase(f: MergeFacts, record: AlreadyOnBase, snapshot: Snapshot) {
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
  private async stacks(snapshot: Snapshot, report: { errors: string[] }) {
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
  /** One merge pass; its model calls are recorded for analytics under the pull request (and issue) they review. */
  run(snapshot: Snapshot) { return withLlmContext({}, () => this.pass(snapshot)); }
  /** Pull requests the last pass left for lack of review or merge budget; the next pass handles them first (#381). */
  private waitedForBudget = new Set<number>();
  /** Pull requests whose step failed in the last pass; the next pass handles them after all others (#391). */
  private failedLastPass = new Set<number>();
  private async pass(snapshot: Snapshot) {
    const report: { reviewed: number; updated: number; merged: number; errors: string[] } = { reviewed: 0, updated: 0, merged: 0, errors: [] };
    if (!this.config.factory.enabled || !this.config.merge.enabled || this.config.execution.dryRun || this.config.autonomy.profile === 'advisory') return report;
    if (permission(this.config, 'merge_pr') === 'deny') return report;
    await this.stacks(snapshot, report);
    // Every candidate is read in every pass (#381): branch updates, check handling and status notes are not limited, so
    // one pull request can never hold the others back. Only fresh reviews (maxReviewsPerRun) and merges (maxActionsPerRun)
    // are limited; a pull request that waited for one of them last pass comes first in this pass.
    const candidates = await this.api.candidates(), waited = this.waitedForBudget, failed = this.failedLastPass;
    this.waitedForBudget = new Set(); this.failedLastPass = new Set();
    const ordered = [...candidates.filter(n => waited.has(n) && !failed.has(n)), ...candidates.filter(n => !waited.has(n) && !failed.has(n)),
      ...candidates.filter(n => failed.has(n))];
    // Every review account answered that it is used up (SF #393): no further review or risk call in this pass. Pull
    // requests that need one wait with their order kept; everything else (checks, updates, cached verdicts) goes on.
    let paused = false;
    const hold = this.options.reviewHold;
    const pause = (number: number) => { paused = true; this.waitedForBudget.add(number); this.note(number, 'waiting', `${reviewPausedText}.`); };
    for (const number of ordered) {
      setLlmSubject({ repository: this.api.repository, prNumber: number, issueNumber: snapshot.prs.find(p => p.number === number)?.closingIssues[0] ?? null });
      let f: MergeFacts | undefined;
      let phase = 'GitHub-Zustand lesen';
      try {
        f = await this.read(number);
        if (!this.eligible(f, snapshot)) continue;
        if (f.state === 'closed') {
          // Closed by the Factory because its change was already on the base: the task closure is completed if it failed.
          const onBase = f.mergeSha ? undefined : this.events(f).flatMap(e => e.data.type === 'merge_already_on_base' && e.data.head === f!.head ? [e.data] : [])[0];
          this.note(number, f.mergeSha ? 'merged' : 'stopped', f.mergeSha ? null : onBase ? this.onBaseReason(onBase, f.baseBranch) : 'PR wurde ohne Merge geschlossen.');
          if (onBase) { phase = 'Aufgabe abschließen (Änderung bereits auf der Basis)'; await this.closeTaskOnBase(f, onBase, snapshot); }
          // Nobody waits for an approval any more, also when a person merged or closed the pull request themselves.
          phase = 'Übergabe-Label entfernen';
          await this.needsHuman(f, false, this.owned(f, snapshot));
          // A part merged into its stack branch (by the Factory or a person) is done; GitHub closes issues only on the default branch.
          if (f.mergeSha && stackBranchOrigin(f.baseBranch) !== null) { phase = 'Stack-Teil abschließen'; await this.closeStackPart(f, snapshot); }
          if (f.mergeSha && f.mergeActorType === 'Bot' && this.events(f).some(e => e.data.type === 'merge_intent' && e.data.head === f!.head)) {
            await this.event(f, `merge-completed:${f.head}`, { type: 'merge_completed', prNumber: number, head: f.head, mergeSha: f.mergeSha });
            await this.postMerge(f, f.mergeSha);
          }
          continue;
        }
        const ownership = this.ownership(f, snapshot), owner = ownership?.task;
        // Stacks (state/stack.ts): a part goes into its stack branch only, and nothing else goes into a stack branch.
        const stackOrigin = stackBranchOrigin(f.baseBranch), member = owner ? stackOf(owner) : null;
        if (member ? stackOrigin !== member.origin : stackOrigin !== null) {
          const why = member ? `Die Aufgabe #${owner!.number} ist Teil des Stacks von #${member.origin}: sie geht nur über den Stack-Branch \`${stackBranch(member.origin)}\` und den gemeinsamen Stack-PR nach ${snapshot.defaultBranch || 'main'}, nie einzeln. Die Factory mergt diesen PR nicht.`
            : `Der PR zielt auf den Stack-Branch \`${f.baseBranch}\`, gehört aber zu keinem Teil dieses Stacks. Die Factory mergt ihn nicht.`;
          this.note(number, 'stopped', why); await this.explain(f, why); continue;
        }
        // Predecessors first: no review, no risk assessment and no merge while one is open (a person gets a closed or cyclic one).
        phase = 'Vorgänger prüfen';
        const predecessor = await this.predecessors(f);
        if (predecessor) {
          this.note(number, predecessor.step, predecessor.detail);
          if (predecessor.step === 'handover') {
            await this.event(f, `merge-handover:${hash({ protocol: 'sf-merge-depends-v1', head: f.head, reason: predecessor.detail })}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base, reviewKey: hash(predecessor.detail), decision: 'defer' });
            await this.needsHuman(f, true);
          } else await this.needsHuman(f, false);
          await this.explain(f, predecessor.detail); continue;
        }
        // A conflict is mechanical, so a Factory pull request of an open task gets its conflict rework whatever its state: draft,
        // failed validation, task harness:blocked or harness:failed, attempts used (software-factory#495). A person's lock on the
        // pull request (`sf:blocked`) still stops it; held-back GitHub folder files wait for the rework's new pull request.
        if (f.state === 'open' && f.sameRepository && f.mergeState === 'DIRTY' && ownership && !this.adoptedBy(f) && owner?.state === 'open' && !f.labels.includes('sf:blocked')) {
          phase = 'Merge-Konflikt behandeln';
          this.note(number, 'conflict');
          await this.conflict(f, snapshot, ownership, false); continue;
        }
        phase = 'GitHub-Zustand lesen';
        // The published head of a blocked run whose branch was repaired afterwards (its PR text describes that head).
        let revalidated: string | null = null;
        if (owner && (owner.state === 'closed' || owner.labels.includes('harness:blocked'))) { this.note(number, 'stopped', 'Die zugehörige Aufgabe wurde geschlossen oder blockiert.'); await this.explain(f, 'Die zugehörige Aufgabe wurde geschlossen oder blockiert.'); continue; }
        const adopted = this.adoptedBy(f);
        if (ownership && !adopted) {
          // A rework publishes on this pull request and its result is journaled only after the run: until then the pull
          // request's status still belongs to the earlier attempt while its head may already be the rework's, unvalidated commit.
          const pending = ownership.unjournaled ? 'running' : this.pendingRework(f, snapshot, ownership);
          if (pending === 'running') {
            const why = 'Eine Nacharbeit dieses PR läuft oder ihr Ergebnis ist noch nicht verbucht; Review und Merge folgen, sobald ihr Ergebnis vorliegt.';
            this.note(number, 'waiting', why); await this.explain(f, why); continue;
          }
          // Only a successful run whose independent validation passed is a merge candidate; a draft kept for review is not.
          // Exception (issue #188 step 6, concept 6.4): a blocked run whose branch people with write access repaired
          // afterwards. Its new head is validated again (validationWorkflow), must pass the required checks and gets a new
          // AI review, like any later commit on a successful run.
          const repaired = ownership.status === 'blocked' && !!ownership.publishedHead && f.head !== ownership.publishedHead;
          if (ownership.status !== 'success' && !repaired) { this.note(number, 'stopped', `Lauf mit Status ${ownership.status} veröffentlicht, nicht als erfolgreich validiert.`); await this.explain(f, `Der Lauf wurde mit Status ${ownership.status} veröffentlicht, nicht als erfolgreich validiert; die Factory mergt ihn nicht. Ein neuer Commit auf dem Branch (von jemandem mit Schreibrecht) wird erneut validiert und geprüft.`); continue; }
          if (repaired) revalidated = ownership.publishedHead;
          // A later rework that journaled no result for this pull request may still have moved its branch (its publication failed
          // after the branch update): any other head could be its unvalidated commit, also on top of a base update, so none is taken.
          if (ownership.publishedHead && f.head !== ownership.publishedHead && pending === 'unjournaled') {
            const refusal = 'Der Head entspricht nicht dem veröffentlichten, validierten Commit, und eine spätere Nacharbeit dieses PR hat kein Ergebnis für ihn verbucht; der Head könnte ihr nicht validierter Commit sein. Die Factory übernimmt ihn nicht.';
            this.note(number, 'stopped', refusal); await this.explain(f, refusal); continue;
          }
          // The published, validated commit or a base update the Factory itself requested; nothing pushed by others.
          // All attempts publish on one pull request, so its journal holds branch updates of earlier heads too: only an update of
          // the published head itself is the Factory's own commit on top of it.
          if (ownership.publishedHead && f.head !== ownership.publishedHead && (repaired || !this.events(f).some(e => e.data.type === 'branch_update' && e.data.head === ownership.publishedHead))) {
            phase = 'Nachträgliche Commits prüfen';
            const refusal = await this.laterCommits(f, ownership.publishedHead);
            if (refusal) { this.note(number, 'stopped', refusal); await this.explain(f, refusal); continue; }
          }
          if (f.draft && f.state === 'open' && this.api.ready && !f.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l))) {
            phase = 'Entwurf freigeben';
            await this.api.ready(number, f.head);
            this.note(number, 'checks', 'Entwurf zur Prüfung freigegeben.');
            await this.explain(f, 'Der validierte Entwurf wurde zur Prüfung freigegeben; Review und Merge folgen im nächsten Durchlauf.'); continue;
          }
        }
        // Held-back GitHub folder files (#320): nothing is reviewed or merged before a person approved and the broker pushed them.
        const held = ownership && !adopted ? this.heldBack(f) : null;
        const heldPushed = held ? this.events(f).flatMap(e => e.data.type === 'held_back_pushed' && e.data.heldBackId === held.id ? [e.data] : [])[0] : undefined;
        if (held && !heldPushed && f.state === 'open' && !f.draft) {
          phase = 'Zurückgehaltene Änderungen im GitHub-Ordner';
          if (await this.holdBack(f, held, owner, snapshot)) report.updated++;
          continue;
        }
        // The approval of the held-back files covers exactly the head the broker pushed; any later commit needs a new one.
        const heldGate = !!held && f.head !== heldPushed?.head;
        // A conflicting branch gets no pull-request checks from GitHub, so it would wait for them forever: resolve it first.
        if (f.state === 'open' && !f.draft && f.sameRepository && !blockedLabel(f) && f.mergeState === 'DIRTY') {
          phase = 'Merge-Konflikt behandeln';
          this.note(number, 'conflict');
          await this.conflict(f, snapshot, ownership, adopted); continue;
        }
        if (f.state === 'open' && !f.draft) {
          const required = [...new Set([...this.config.merge.requiredChecks, ...f.nativeRequiredChecks])];
          const failed = f.checks.filter(c => required.includes(c.name) && failedCheck(c.state));
          // A red or pending required check of a branch behind its base may be fixed on the base already: update first (once per
          // head and base), and treat the check as a defect of the change only if the updated head is still red.
          const checksOpen = failed.length > 0 || required.some(name => !f!.checks.some(c => c.name === name && passingStates.has(c.state)));
          const updateKey = `branch-update:${hash({ head: f.head, base: f.base })}`;
          if (checksOpen && f.sameRepository && !blockedLabel(f) && this.config.merge.updateBranch && behind(f, this.config) && !f.unresolvedThreads.length &&
            !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(f.reviewDecision ?? '') && !this.events(f).some(e => e.key === updateKey)) {
            phase = 'Branch-Aktualisierung bei roter Prüfung';
            // A hand-over only because of checks ends with the new base; any other cause stays with the person.
            if (f.labels.includes(needsHumanLabel) && this.handedOverForChecks(f, f.checks.filter(c => failedCheck(c.state)))) await this.needsHuman(f, false);
            this.note(number, 'branch-update', baseChanged);
            if (await this.updateBranch(f, snapshot, ownership, adopted, `${baseChanged}. Pflichtprüfungen, Validierung und KI-Review folgen für den neuen Stand.`)) report.updated++;
            continue;
          }
          // A required check that is red on the base as well is no defect of this change: wait for the base to be fixed.
          if (failed.length && this.api.baseChecks) {
            const onBase = await this.baseRed(f.base);
            const same = failed.filter(c => onBase.has(c.name));
            if (same.length === failed.length) {
              phase = 'Basis ebenfalls rot';
              const names = same.map(c => c.name).join(', ');
              this.note(number, 'checks', `Basis ist ebenfalls rot (Prüfung ${names}); wartet auf Korrektur der Basis`);
              await this.explain(f, `Basis ist ebenfalls rot (Prüfung ${names}); wartet auf Korrektur der Basis. Kein Rework und keine Übergabe, bis sich die Basis ändert.`); continue;
            }
          }
          if (failed.length) {
            phase = 'Fehlgeschlagene Pflichtprüfung wiederholen';
            // At most once per workflow run (only first attempts are re-run): a failure of the re-run stands.
            if (this.api.rerunFailed && await this.api.rerunFailed(number, f.head, required)) {
              this.note(number, 'checks', `Pflichtprüfung ${failed.map(c => c.name).join(', ')} wird einmal wiederholt.`);
              await this.explain(f, 'Eine Pflichtprüfung ist fehlgeschlagen und wird einmal wiederholt, falls die Ursache die Ausführungsumgebung war (z. B. Netzwerk bei der Installation).'); continue;
            }
          }
          const actionRequired = f.checks.some(c => c.state === 'action_required');
          const canRework = f.sameRepository && !blockedLabel(f);
          // A red check goes back to rework with what it reports (issue #251); the Factory never dismisses a scanner finding.
          const red = f.checks.filter(c => failedCheck(c.state));
          if (red.length && canRework) {
            phase = 'Nacharbeit wegen fehlgeschlagener Prüfung';
            const key = hash({ protocol: 'sf-merge-checks-rework-v1', repository: this.api.repository.toLowerCase(), head: f.head, checks: red.map(c => `${c.name}:${c.state}`).sort() });
            const names = red.map(c => c.name).join(', ');
            await this.reworkOrHandOver(f, snapshot, ownership, adopted, { cause: 'checks', key, review: checksReview(red), step: 'checks-failed',
              what: `Prüfung ${names} ist fehlgeschlagen` });
            continue;
          }
          if (failed.length) {
            this.note(number, 'checks-failed', `Pflichtprüfung ${failed.map(c => c.name).join(', ')} ist fehlgeschlagen.`);
            await this.explain(f, `Pflichtprüfung ${failed.map(c => c.name).join(', ')} ist fehlgeschlagen; kein Review und kein Merge für diesen Stand.`); continue;
          }
          // Unresolved review comments are worked in by a rework; the Factory resolves no thread itself.
          if (f.unresolvedThreads.length && canRework) {
            phase = 'Nacharbeit wegen offener Review-Diskussionen';
            const key = hash({ protocol: 'sf-merge-threads-rework-v1', repository: this.api.repository.toLowerCase(), head: f.head, threads: f.unresolvedThreads });
            await this.reworkOrHandOver(f, snapshot, ownership, adopted, { cause: 'threads', key, review: threadsReview(f.unresolvedThreads), step: 'review-rejected',
              what: `${f.unresolvedThreads.length} Review-Diskussion(en) sind ungelöst` });
            continue;
          }
          // A review of a state whose checks are still running would only defer, and be repeated for each check. A workflow
          // waiting in action_required is the exception: it never ends by itself, the review explains the gate and defers.
          const running = f.checks.filter(c => !passingStates.has(c.state) && !failedCheck(c.state) && c.state !== 'action_required').map(c => c.name);
          const pending = [...new Set([...running, ...required.filter(name => !f!.checks.some(c => c.name === name))])];
          if (pending.length && !actionRequired) {
            const waitKey = `merge-checks-wait:${hash({ head: f.head })}`;
            const since = this.events(f).find(e => e.key === waitKey)?.at;
            const waited = since ? Date.now() - Date.parse(since) : 0;
            if (waited > pendingChecksLimitMs) {
              phase = 'Übergabe wegen wartender Prüfungen';
              const why = `Die Prüfung ${pending.join(', ')} läuft seit mehr als ${Math.round(pendingChecksLimitMs / 3600000)} Stunden oder fehlt weiterhin.`;
              if (owner && !adopted) {
                await this.event(f, `merge-handover:${waitKey}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base, reviewKey: hash({ waitKey }), decision: 'defer' });
                await this.needsHuman(f, true);
                this.note(number, 'handover', why);
              } else this.note(number, 'checks', why);
              await this.explain(f, `${why} Die Factory wartet nicht länger; bitte die Prüfung prüfen oder neu starten.`); continue;
            }
            if (!since) await this.event(f, waitKey, { type: 'merge_status', head: f.head, base: f.base, reason: `Wartet auf Prüfung ${pending.join(', ')}.` });
            this.note(number, 'checks', `Prüfung ${pending.join(', ')} fehlt oder läuft noch.`);
            await this.explain(f, `Prüfung ${pending.join(', ')} fehlt oder läuft noch; Review und Merge folgen danach.`); continue;
          }
        }
        if (f.state !== 'open' || f.draft || !f.sameRepository || f.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l))) {
          this.note(number, 'stopped', 'PR ist nicht offen/freigegeben oder wurde ausdrücklich blockiert.');
          await this.explain(f, 'PR ist nicht offen/freigegeben, stammt aus einem Fork/falschen Zielbranch oder wurde ausdrücklich blockiert.'); continue;
        }
        const pendingUpdate = this.events(f).find(e => e.data.type === 'branch_update' && e.data.base === f!.base && e.data.head !== f!.head);
        if (pendingUpdate) {
          const previous = phase; phase = 'Validierung nach Branch-Aktualisierung starten';
          await this.dispatch(f, this.config.merge.validationWorkflow, f.headBranch, f.head);
          phase = previous;
        }
        const sourceTask = owner ? { number: owner.number, title: owner.title, body: owner.body } : null;
        // Immutable head/base IDs bind all source/context files. Mutable facts and task intent are included explicitly.
        // The risk settings decide only whether a person approves; they are no input of the code review.
        const { risk: _risk, ...mergePolicy } = this.config.merge; void _risk;
        // A rework attempt is reviewed against the findings of the task's latest earlier review (none: a first review, as before).
        const earlierRequest = owner ? (snapshot.comments.get(owner.number) ?? []).flatMap(c => {
          const e = decodeEvent(c, this.config.manager.trustedActors)?.data;
          return e?.type === 'merge_changes_requested' && e.prNumber === number && e.head !== f!.head && (!e.cause || e.cause === 'review') ? [e] : [];
        }).at(-1) : undefined;
        const reworkKey = earlierRequest ? { rework: { head: earlierRequest.head, findings: earlierRequest.review.findings } } : {};
        // The Factory ran the validation of this head again because the review deferred only for its failed independent validation: the next review is a new one.
        const revalidationKey = `merge-revalidate:${hash({ head: f.head })}`;
        const revalidatedAt = revalidated ? this.events(f).find(e => e.key === revalidationKey)?.at : undefined;
        const revalidation = revalidatedAt ? { revalidation: true } : {};
        // The run just ordered is not yet on the head's checks (GitHub registers it late): a review now would judge the old, green checks.
        if (revalidatedAt && Date.now() - Date.parse(revalidatedAt) < revalidationGraceMs) {
          const why = 'Die erneute Validierung dieses Heads läuft; das neue Review folgt, sobald ihre Prüfungen vorliegen.';
          this.note(number, 'checks', why); await this.explain(f, why); continue;
        }
        const reviewKey = hash({ protocol: 'sf-merge-review-v1', repository: this.api.repository.toLowerCase(), sourceTask, ...reworkKey, ...revalidation,
          facts: factsKey(f), merge: mergePolicy, policy: policyVersion(this.config) });
        const cached = this.events(f).find(e => e.data.type === 'merge_review' && e.data.reviewKey === reviewKey);
        // The same head, task, checks and policy without the base: a newer base alone does not change a rejection. Only
        // a new commit, a revised task or a changed configuration earns a new review (controla#123: 16 reviews of one head).
        const verdictKey = hash({ protocol: 'sf-merge-verdict-v1', repository: this.api.repository.toLowerCase(), sourceTask, ...reworkKey, ...revalidation, head: f.head,
          checks: factsKey(f).checks, labels: factsKey(f).labels, merge: mergePolicy, policy: policyVersion(this.config) });
        // A head that only brings base updates (merge commits of the base, the Factory's branch update) has the same own change:
        // the rejection of the earlier head stands for it as well (#595).
        const pr = f;
        const ownVerdict = async () => {
          if (!this.events(pr).some(e => e.data.type === 'merge_review' && e.data.ownKey && rejects(e.data.review))) return undefined;
          const fingerprint = await this.api.context(pr, this.config.merge.review.maxFiles, this.config.merge.review.maxContextBytes * (this.config.merge.review.maxParts ?? defaultMaxParts))
            .then(i => changeFingerprint(i.changes), () => undefined);
          return fingerprint ? ownKeyOf(fingerprint) : undefined;
        };
        const ownKeyOf = (fingerprint: string) => hash({ protocol: 'sf-merge-own-verdict-v1', repository: this.api.repository.toLowerCase(), sourceTask, fingerprint,
          checks: factsKey(pr).checks, labels: factsKey(pr).labels, merge: mergePolicy, policy: policyVersion(this.config) });
        const ownKey = cached ? undefined : await ownVerdict();
        const rejected = cached ? undefined : this.events(f).find(e => e.data.type === 'merge_review' && rejects(e.data.review) && (e.data.verdictKey === verdictKey || (!!ownKey && e.data.ownKey === ownKey)));
        if (rejected?.data.type === 'merge_review') {
          const earlier = rejected.data;
          // The same step as the first pass for this decision: a deferral (or changes without rework) is handed to a person.
          const wasBlocked = earlier.review.decision === 'request_changes' || earlier.review.findings.some(x => x.severity === 'blocking');
          const wasHandedOver = !!owner && !adopted && ((wasBlocked && !this.config.execution.rework) || earlier.review.decision === 'defer');
          this.note(number, wasHandedOver ? 'handover' : 'review-rejected', `KI-Review hat diesen Stand bereits abgelehnt (${earlier.review.decision}). Ein neues Review folgt erst nach einem neuen Commit, einer geänderten Aufgabe oder Konfiguration.`);
          await this.event(f, `merge-status:${hash({ head: f.head, verdictKey })}`, { type: 'merge_status', head: f.head, base: f.base,
            reason: `Das KI-Review hat diesen Stand bereits abgelehnt (${earlier.review.decision}, Basis ${earlier.base.slice(0, 7)}).` },
            `**Noch kein Merge.** Das KI-Review hat diesen Head bereits abgelehnt (**${earlier.review.decision}**). Eine neuere Basis allein ändert daran nichts; ein neues Review folgt erst nach einem neuen Commit, einer geänderten Aufgabe oder Konfiguration.\n\nGeprüfter Head: \`${f.head}\`.`);
          continue;
        }
        // A branch behind its base is brought up to date before any review: the review of a stale state would only be
        // repeated after the update (controla#135 waited 16 base commits behind for a review that never asked for one).
        if (this.config.merge.updateBranch && behind(f, this.config) && !f.unresolvedThreads.length &&
          !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(f.reviewDecision ?? '')) {
          phase = 'Branch-Aktualisierung';
          this.note(number, 'branch-update', `Branch lag ${f.behindBy ?? 'einige'} Commit(s) hinter der Basis.`);
          if (await this.updateBranch(f, snapshot, ownership, adopted, `Der Branch enthielt ${f.behindBy ?? 'einige'} neuere Commit(s) der Basis nicht und wurde von der Factory aktualisiert. Pflichtprüfungen, Validierung und KI-Review folgen für den neuen Stand.`)) report.updated++;
          continue;
        }
        const risk = this.config.merge.risk;
        // One assessment per head, base and risk configuration; the built-in list is part of the protocol. v3 (0.26.0):
        // fixed Haiku assessor and hard rules, so heads assessed by Jev are assessed again.
        const riskKey = risk.enabled ? hash({ protocol: 'sf-merge-risk-v4', repository: this.api.repository.toLowerCase(), head: f.head, base: f.base,
          risk: { ...risk, objectionCheckFrom: undefined }, builtin: builtinCriticalPaths, requiredChecks: this.config.merge.requiredChecks, validationWorkflow: this.config.merge.validationWorkflow }) : null;
        const cachedRisk = riskKey ? this.events(f).find(e => e.data.type === 'merge_risk' && e.data.riskKey === riskKey) : undefined;
        let context: Promise<ReviewInput> | undefined;
        const current = f;
        // The names the runtime recorded for the failed checks, as plain words for the note to the second review.
        const failedList = this.failedValidationOf(snapshot, ownership).slice(0, 5).map(n => `"${n.replace(/[^\w .:/-]/g, '').slice(0, 60)}"`).join(', ');
        const { maxFiles, maxContextBytes } = this.config.merge.review, maxParts = this.config.merge.review.maxParts ?? defaultMaxParts;
        // The whole context may span maxParts review parts; each part stays under maxContextBytes (issue #189).
        const load = () => context ??= this.api.context(current, maxFiles, maxContextBytes * maxParts).then(async input => {
          if (sourceTask) input.sourceTask = sourceTask;
          if (earlierRequest) input.rework = { reviewedHead: earlierRequest.head, findings: earlierRequest.review.findings,
            changesSince: this.api.changesSince ? await this.api.changesSince(earlierRequest.head, current.head) : null };
          if (revalidated) input.validationNote = `The Factory run that published this pull request was blocked by its independent validation at commit ${revalidated}. The pull request text still describes that commit. People with write access pushed fixes since; the current head was validated again and is judged by its current checks.${revalidation.revalidation ? ` An earlier review deferred because of the check ${failedList}, which failed in that independent validation. The Factory cannot repeat the runtime's independent validation on a head people changed: it ran only the repository's validation workflow again, and its required checks of the current head are green. That check was not run again; judge it by the code and the current checks, and defer again if they do not cover it.` : ''}`;
          return input; });
        let planned: Promise<ReviewInput[]> | undefined;
        const plan = () => planned ??= load().then(input => reviewParts(input, maxContextBytes, maxParts));
        // Which model did the work, when the model router was asked (router.review, router.risk); shown, never journaled.
        // The review budget of this pass is used up: the pull request is reviewed first in the next pass (#381).
        if ((!cached || riskKey && !cachedRisk) && (paused || await hold?.held().catch(() => false))) { pause(number); continue; }
        if (!cached && report.reviewed >= this.config.merge.maxReviewsPerRun) {
          this.waitedForBudget.add(number);
          this.note(number, 'waiting', 'KI-Review folgt im nächsten Durchlauf (Review-Kontingent dieses Durchlaufs ausgeschöpft).'); continue;
        }
        let reviewNote = '', riskNote = '';
        const configuredAssessor = this.options.assessor;
        // Whether a call of this pull request reached a working account, and the accounts its risk chain found used up.
        const calls = { answered: false, riskExhausted: null as Exhaustion[] | null };
        const assessor: RiskAssessor | undefined = configuredAssessor && { assess: async i => {
          try {
            const assessed = await configuredAssessor.assess({ ...i, pullRequest: number }); riskNote = routeNoteDe(routeOutcome(assessed)); calls.answered = true; return assessed;
          } catch (error) { calls.riskExhausted = exhaustionOf(error) ?? calls.riskExhausted; throw error; } } };
        // Review and risk assessment are independent and run in parallel; the assessment never rejects (failures are critical).
        // The fresh review with the locations of its findings (only for the GitHub review's inline comments).
        let located: LocatedReview | undefined;
        const reviewing: Promise<MergeReview> = cached?.data.type === 'merge_review' ? Promise.resolve(cached.data.review) : (async () => {
          report.reviewed++;
          phase = 'Vollständigen Änderungskontext laden';
          const parts = await plan();
          phase = parts.length > 1 ? `KI-Review in ${parts.length} Teilen` : 'KI-Review';
          this.note(number, 'review', parts.length > 1 ? `KI-Review in ${parts.length} Teilen.` : null);
          // Reviews every part at the same time (Johannes 2026-12-07: sequential parts cost ~2 min each); a part that does
          // not approve decides for the whole pull request, and the findings of all parts reach the rework at once.
          // A part that only asks for unchanged base files (needsFiles, no blocking finding) does not decide.
          const asksOnly = (r: LocatedReview) => !!r.needsFiles?.length && r.decision !== 'request_changes' && !r.findings.some(x => x.severity === 'blocking');
          const runParts = async (list: ReviewInput[]) => {
            const reviews = await Promise.all(list.map(async part => {
              const reviewed = await this.reviewer.review(part);
              reviewNote = routeNoteDe(routeOutcome(reviewed));
              return locatedReviewSchema.parse(reviewed);
            }));
            const wanted = reviews.filter(asksOnly).flatMap(r => r.needsFiles!);
            return { reviews, wanted: [...new Set(wanted)].slice(0, maxNeedsFiles) };
          };
          const combine = (reviews: LocatedReview[], total: number) => total > 1 ? locatedReviewSchema.parse(combineReviews(reviews, total)) : reviews[0]!;
          let round = await runParts(parts); let total = parts.length;
          const blockedElsewhere = round.reviews.some(r => !asksOnly(r) && rejects(r));
          if (round.wanted.length && !blockedElsewhere) {
            // One extra round per head: the requested unchanged base files are loaded and the review runs once more.
            phase = 'Angeforderte Basisdateien laden';
            const base = await load();
            const asked = round.wanted;
            const shown = new Set(base.changes.map(c => c.path));
            const loaded = (await (this.api.baseFiles?.(current, asked.filter(p => safeRepoPath(p) !== null && !shown.has(safeRepoPath(p)!)), maxContextBytes / 2) ?? Promise.resolve([])));
            const baseFiles: NonNullable<ReviewInput['baseFiles']> = asked.map(p => {
              const safe = safeRepoPath(p);
              if (!safe) return { path: p, content: null, refused: 'Pfad liegt außerhalb des Repositorys' };
              if (shown.has(safe)) return { path: safe, content: null, refused: 'Datei ist Teil der Änderung und dort enthalten' };
              return loaded.find(x => x.path === safe) ?? { path: safe, content: null, refused: 'nicht verfügbar' };
            });
            let second: typeof parts | undefined;
            try { second = reviewParts({ ...base, baseFiles }, maxContextBytes, maxParts); } catch { second = undefined; }
            const again = second ? await runParts(second) : { reviews: [], wanted: [] };
            if (second && again.reviews.length) { round = again; total = second.length; }
            const missing = (second ? again.wanted : asked);
            if (!second || (again.wanted.length && !again.reviews.some(r => !asksOnly(r) && rejects(r)))) {
              // Still asking (or no room for the files): a deferral that names the missing paths.
              const reason = `KI-Review braucht weitere Dateien der Basis, die nicht bereitgestellt werden konnten: ${missing.join(', ')}. Eine zweite Runde pro Head ist bereits verbraucht.`.slice(0, 3000);
              located = { decision: 'defer', reason, findings: [] };
              const result = mergeReviewSchema.parse(plainReview(located));
              recordLlmVerdict('review', result.decision, true);
              return result;
            }
          }
          located = combine(round.reviews, total);
          // The journal keeps the review without locations, readable by every release.
          const result = mergeReviewSchema.parse(plainReview(located));
          // Router evaluation: the verdict on what the (routed) coding model wrote, once per fresh review.
          recordLlmVerdict('review', result.decision, rejects(result));
          calls.answered = true;
          return result;
        })();
        const assessing: Promise<RiskRecord | null> = !riskKey ? Promise.resolve(null) : cachedRisk?.data.type === 'merge_risk' ? Promise.resolve(cachedRisk.data.risk)
          // Without a review plan (more than maxParts parts) the whole change set is assessed at once, as before parts existed.
          : load().then(input => plan().then(parts => parts.map(p => p.changes), () => [input.changes])
            .then(parts => classifyRisk(input.changes, risk, assessor, parts, this.config.merge)),
            () => classifyRisk([], risk, { assess: () => Promise.reject(new Error('No context')) }));
        const [review, assessed] = await Promise.all([reviewing, assessing]);
        // GitHub folder changes a coding run wrote, and a stack bringing them to the default branch, are always critical (#320).
        const writtenByFactory = !!held || (/^sf\/stack-\d+$/.test(f.headBranch) && (await load().then(i => i.changes, () => [])).some(c => isGitHubFolderPath(c.path)));
        const riskRecord: RiskRecord | null = assessed && writtenByFactory && assessed.class !== 'critical' ? { ...assessed, class: 'critical' } : assessed;
        const reviewedOwnKey = (review.decision === 'request_changes' || review.findings.some(x => x.severity === 'blocking')) && !cached ? await load().then(i => ownKeyOf(changeFingerprint(i.changes)), () => undefined) : undefined;
        await this.event(f, `merge-review:${reviewKey}`, { type: 'merge_review', head: f.head, base: f.base, reviewKey, review, verdictKey, ...(reviewedOwnKey ? { ownKey: reviewedOwnKey } : {}) },
          `**KI-Entscheidung: ${review.decision}**\n\n${review.reason}\n\n${review.findings.map(x => `- ${x.severity}: ${x.path} – ${x.explanation}`).join('\n')}\n\n${followUps(review, earlierRequest)}${reviewNote ? `${reviewNote}\n\n` : ''}Head: \`${f.head}\`; Basis: \`${f.base}\`.`);
        if (located && this.api.review) {
          phase = 'GitHub-Review veröffentlichen';
          // Display only, once per fresh review: a refused or failed review never holds the merge decision back.
          const { body, comments, fallbackBody } = pullRequestReview(located, (await load()).changes, f.head, reviewNote);
          await this.api.review(number, f.head, body, comments, fallbackBody)
            .catch((error: unknown) => console.warn(JSON.stringify({ event: 'merge-review-publish-failed', repository: this.api.repository, pullRequest: number,
              status: error && typeof error === 'object' && 'status' in error ? error.status : null, message: error instanceof Error ? error.message.slice(0, 300) : 'unknown' })));
        }
        // The risk chain answered only with exhaustion: its assessment is not journaled, and the pass makes no further calls.
        if (calls.riskExhausted) { await hold?.exhausted(calls.riskExhausted).catch(() => {}); pause(number); continue; }
        if (calls.answered) await hold?.succeeded().catch(() => {});
        this.note(number, 'review', null, riskRecord && riskRecord.source !== 'error' ? riskRecord.class : null);
        if (riskKey && riskRecord) {
          // A failed assessment is not journaled, so the next pass assesses again; until then it counts as critical.
          if (riskRecord.source === 'error') await this.explain(f, describeRisk(riskRecord, risk));
          else await this.event(f, `merge-risk:${riskKey}`, { type: 'merge_risk', head: f.head, base: f.base, riskKey, risk: riskRecord },
            `${describeRisk(riskRecord, risk)}\n\n${riskNote ? `${riskNote}\n\n` : ''}Head: \`${f.head}\`; Basis: \`${f.base}\`.`);
          const label = `sf:risk-${riskRecord.class}`;
          if (this.api.riskLabel && (!f.labels.includes(label) || f.labels.some(l => l.startsWith('sf:risk-') && l !== label))) {
            phase = 'Risiko-Label setzen';
            await this.api.riskLabel(number, label);
          }
        }
        if (f.checks.some(c => c.state === 'action_required')) { this.note(number, 'gate', 'GitHub verlangt eine Workflow-Freigabe am PR.'); await this.explain(f, mergeGate(f, this.config)!); continue; }
        const blocked = review.decision === 'request_changes' || review.findings.some(x => x.severity === 'blocking');
        // The risk class only tightens 'allow': above the threshold a person approves (or merges) instead of the Factory.
        // A deferral a person overrules counts like a merge decision here, so one approval covers both gates.
        const deferred = review.decision === 'defer' && !blocked;
        // A part merged into its stack branch reaches nobody: the stack's pull request to the default branch carries the
        // risk gate for the whole change (Johannes, 2026-11-29). Its risk is still assessed and shown.
        const riskGate = stackOrigin === null && !!riskKey && !!riskRecord && risk.mode === 'enforce' && (review.decision === 'merge' || deferred) &&
          permission(this.config, 'merge_pr') === 'allow' && aboveThreshold(riskRecord.class, risk);
        // A person may overrule a deferral, never a request for changes or a blocking finding, and never where the Factory
        // does not merge at all (critical or aboveThreshold: block).
        const overridable = deferred && !(riskGate && risk.aboveThreshold === 'block');
        const approvalFor = () => hash({ repository: this.api.repository, number, head: f!.head, base: f!.base, reviewKey, review,
          ...(riskGate ? { riskKey, riskClass: riskRecord!.class } : {}) });
        const approvalLine = `/harness approve ${approvalFor()}`;
        // The last approve/revoke comment with the current id from a person who may approve decides; null when none approves.
        const approverIn = async (comments: MergeFacts['comments']) => {
          const id = approvalFor(); let by: string | null = null;
          for (const c of comments) {
            const click = decodeEvent(c, this.config.manager.trustedActors)?.data;
            if (click?.type === 'merge_check_approval') { if (click.approvalId === id && await this.api.canApprove(click.approver)) { by = click.approver; this.approved(number, c, id, 'monitor-approval'); } continue; }
            const match = c.body.trim().match(/^\/harness (approve|revoke) ([a-f0-9]{64})$/);
            if (match?.[2] === id && await this.api.canApprove(c.author)) { by = match[1] === 'approve' ? c.author : null; if (by) this.approved(number, c, id, 'merge-approval'); }
          }
          return by;
        };
        const overruledBy = overridable ? await approverIn(f.comments) : null;
        // Hand over to a person what nothing in the Factory will continue: changes without automatic rework, or a deferral.
        if (owner && !adopted && blocked) {
          phase = 'Nacharbeit an der Aufgabe vermerken';
          await this.changesRequested(f, owner, snapshot, reviewKey, review);
        }
        // A deferral that names a check that failed in the independent validation of the published commit (the runtime's record; no blocking
        // finding, the required checks of the current head are green): no person is asked. The Factory runs the validation workflow again on
        // this head, once; green checks earn a new review, red ones go back to rework like any red check.
        if (deferred && !overruledBy && !revalidation.revalidation && revalidated && owner && !adopted && defersForFailedValidation(this.failedValidationOf(snapshot, ownership), review) && this.config.merge.validationWorkflow
          && await this.api.workflowAvailable(this.config.merge.validationWorkflow, f.headBranch)) {
          phase = 'Validierung erneut ausführen';
          const workflow = this.config.merge.validationWorkflow;
          await this.api.dispatch(workflow, f.headBranch);
          await this.event(f, revalidationKey, { type: 'workflow_dispatch', workflow, ref: f.headBranch, sha: f.head },
            '**Validierung wird erneut ausgeführt.** Das KI-Review hat wegen der fehlgeschlagenen unabhängigen Validierung zurückgestellt (kein blockierender Befund, Pflichtprüfungen des Heads grün). Die Factory führt den Validierungs-Workflow für den aktuellen Head noch einmal aus; danach folgt ein neues Review, das ausdrücklich weiß, dass die fehlgeschlagene Prüfung der Runtime-Validierung nicht wiederholt wurde. Eine Freigabe per Kommentar ist dafür nicht nötig.');
          this.note(number, 'checks', 'Validierung für den aktuellen Head wird erneut ausgeführt; danach folgt ein neues Review.');
          await this.needsHuman(f, false);
          continue;
        }
        const handOver = !!owner && !adopted && ((blocked && !this.config.execution.rework) || (review.decision === 'defer' && !overruledBy));
        if (handOver) await this.event(f, `merge-handover:${reviewKey}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base,
          reviewKey, decision: review.decision === 'defer' ? 'defer' : 'request_changes' });
        // sf:needs-human marks what waits for a person: a hand-over, or an approval (below). Another rejection takes it off;
        // the approval and merge path decides it for a review that lets the change through.
        if (handOver || (rejects(review) && !overruledBy)) { phase = 'Übergabe-Label setzen'; await this.needsHuman(f, handOver); }
        if (rejects(review) && !overruledBy) {
          let detail = `KI-Entscheidung: ${review.decision}.`;
          if (overridable) {
            detail += ` Eine Person mit Freigaberecht kann die Zurückstellung überstimmen mit diesem Kommentar am PR: ${approvalLine}`;
            await this.explain(f, `Das KI-Review hat die Entscheidung zurückgestellt (defer), ohne blockierenden Befund. Der Kommentar \`${approvalLine}\` überstimmt die Zurückstellung (nur für diesen Head, diese Basis und dieses Review)${riskGate ? `; er deckt auch die Freigabe für Risiko ${riskRecord!.class} über der Schwelle ${risk.autoMergeUpTo} ab` : ''}.`);
          } else if ((await Promise.all(f.comments.map(async c => c.body.trim() === approvalLine && await this.api.canApprove(c.author)))).some(Boolean)) {
            detail += ' Freigabe-Kommentar vorhanden, aber nicht überstimmbar.';
            await this.explain(f, `Die Freigabe wurde ignoriert: nicht überstimmbar. Das KI-Review hat ${blocked ? 'Änderungen verlangt oder einen blockierenden Befund gemeldet' : 'zurückgestellt, die Factory mergt diesen PR aber nicht selbst'}; dafür gibt es keine Freigabe.`);
          }
          // The button for a deferral without blocking finding; never for critical, which a person merges themselves.
          const button = overridable && riskRecord?.class !== 'critical' ? { id: approvalFor(), overrule: true } : undefined;
          this.note(number, handOver ? 'handover' : 'review-rejected', detail, null, button); continue;
        }
        if (overruledBy) {
          await this.event(f, `merge-defer-overridden:${approvalFor()}`, { type: 'merge_defer_overridden', prNumber: number, head: f.head, base: f.base,
            approvalId: approvalFor(), approver: overruledBy }, `**Zurückstellung überstimmt von @${overruledBy}.** Das KI-Review hatte zurückgestellt (defer), ohne blockierenden Befund; die Freigabe gilt nur für diesen Head, diese Basis und dieses Review.`);
        }
        const live = await this.read(number);
        if (hash(factsKey(live)) !== hash(factsKey(f)) || !this.eligible(live, snapshot) || live.state !== 'open' || live.draft || !live.sameRepository ||
          live.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l))) { this.note(number, 'review', 'Stand hat sich während der KI-Prüfung geändert; erneute Prüfung folgt.'); await this.explain(live, 'PR, Head, Basis oder Freigabe hat sich während der KI-Prüfung geändert; erneute Prüfung erforderlich.'); continue; }
        let liveOwner: Snapshot['issues'][number] | undefined;
        if (owner) {
          liveOwner = this.tasks ? await this.tasks.getIssue(owner.number) : owner;
          if (liveOwner.state !== 'open' || liveOwner.labels.includes('harness:blocked') || !liveOwner.labels.includes('harness:managed') ||
            taskVersion(liveOwner) !== taskVersion(owner) || untrustedEdit(liveOwner)) {
            this.note(number, 'stopped', 'Die zugehörige Aufgabe wurde während des Reviews verändert.');
            await this.explain(live, 'Die zugehörige Aufgabe wurde während des Reviews geschlossen, blockiert, abgemeldet oder fachlich verändert.'); continue;
          }
        }
        if (riskGate && risk.aboveThreshold === 'block') {
          await this.event(live, `merge-risk-handover:${hash({ head: f.head, base: f.base, riskKey })}`, { type: 'merge_risk_handover', prNumber: number,
            head: f.head, base: f.base, riskKey, riskClass: riskRecord!.class, autoMergeUpTo: risk.autoMergeUpTo });
          this.note(number, 'handover', `Risiko ${riskRecord!.class} über der Schwelle ${risk.autoMergeUpTo}; bitte selbst mergen.`);
          await this.explain(live, `Risiko ${riskRecord!.class} liegt über der Schwelle ${risk.autoMergeUpTo}; die Factory mergt diesen PR nicht. Bitte selbst prüfen und mergen.`); continue;
        }
        let objectionWarnings: string[] = [];
        // An objection stays until a check states it as fixed (#595), whatever risk class this head has: the latest journaled
        // result of this pull request decides. Where the Factory merges without a person (merge_pr allow) it must not merge past it.
        const latestCheck = this.events(live).flatMap(e => e.data.type === 'merge_objection_check' && e.data.result !== 'error' ? [e.data] : []).at(-1);
        const standing = latestCheck?.result === 'objection' && review.decision === 'merge' && !!this.options.objection && !!risk.objectionCheckFrom && risk.mode === 'enforce'
          && stackOrigin === null && !!riskKey && !!riskRecord && riskRecord.source !== 'error' && !heldGate && permission(this.config, 'merge_pr') === 'allow' ? latestCheck : undefined;
        if (permission(this.config, 'merge_pr') === 'approval' || riskGate || heldGate || standing) {
          const approvalId = approvalFor();
          const held_ = (!!heldPushed && f.head === heldPushed.head);
          // The person who approved the held-back files approved this very head (the one the broker pushed).
          const approver = held_ ? null : await approverIn(live.comments);
          let approved = held_ || !!approver;
          // An approval stays valid while the pull request's own change stays the same (issue #378). Held-back GitHub folder
          // changes keep their head-bound approval.
          let lapsed: { approver: string; reason: string } | undefined;
          if (!held_ && !heldGate) {
            const fingerprint = changeFingerprint((await load()).changes);
            const grantClass = riskRecord && riskRecord.source !== 'error' ? riskRecord.class : null;
            const taskNow = liveOwner ? taskVersion(liveOwner) : null;
            const grantData = { prNumber: number, head: f.head, base: f.base, approvalId, fingerprint, riskClass: grantClass, task: taskNow };
            if (approver) await this.event(live, `merge-approval-granted:${approvalId}`, { type: 'merge_approval_granted', ...grantData, approver });
            else {
              const earlier = this.events(live).flatMap(e => e.data.type === 'merge_approval_granted' ? [e.data] : []).at(-1);
              // A carried-over approval is still the person's approval of the original id: its revocation ends it.
              const granted = earlier ? earlier.carriedFrom ?? earlier.approvalId : null;
              const who = earlier && (earlier.approvalId !== approvalId || earlier.carriedFrom) ? await this.approverOf(live.comments, granted!, live.number) : null;
              if (earlier?.approvalId === approvalId && earlier.carriedFrom) {
                // Carried over to exactly this id in an earlier pass that did not merge (merge budget, merge gate, failed merge):
                // it still applies unless the person revoked the id they approved.
                if (who) approved = true;
                else lapsed = { approver: earlier.approver, reason: 'die Freigabe widerrufen wurde oder die Person nicht mehr freigeben darf' };
              } else if (earlier && earlier.approvalId !== approvalId) {
                const reason = !who ? 'die Freigabe widerrufen wurde oder die Person nicht mehr freigeben darf'
                  // A carried-over approval also survives a new review of the same head (e.g. GitHub reported the merge state
                  // late); a person's approval of a head stays bound to its id, as before.
                  : earlier.head === f.head && !earlier.carriedFrom ? 'Review oder Risikobewertung für denselben Head haben sich geändert'
                  : earlier.fingerprint !== fingerprint ? 'die eigene Änderung des PR (Diff gegen die Basis) sich geändert hat'
                  : earlier.task !== taskNow ? 'die Aufgabe überarbeitet wurde'
                  : earlier.riskClass !== null && (grantClass === null || riskRank(grantClass) > riskRank(earlier.riskClass)) ? `das Risiko von ${earlier.riskClass} auf ${grantClass ?? 'unbekannt'} gestiegen ist`
                  : null;
                if (reason === null) {
                  approved = true;
                  await this.event(live, `merge-approval-granted:${approvalId}`, { type: 'merge_approval_granted', ...grantData, approver: who!, riskClass: earlier.riskClass, carriedFrom: granted! },
                    `Freigabe von @${who} gilt weiter: eigene Änderung unverändert, nur Basis aktualisiert.`);
                } else lapsed = { approver: earlier.approver, reason };
              }
            }
          }
          // Objection check (#466): merge by default unless a model names a concrete reason against it. Never for held-back
          // workflow files, a deferral or a failed risk assessment; the result is journaled once per head, base, review and risk key.
          if (!approved && !held_ && !heldGate && review.decision === 'merge' && this.options.objection && (standing || (riskGate && risk.aboveThreshold === 'approval' && risk.objectionCheckFrom &&
            riskRecord!.source !== 'error' && riskRank(riskRecord!.class) >= riskRank(risk.objectionCheckFrom)))) {
            const checkKey = hash({ head: f.head, base: f.base, reviewKey, riskKey });
            const prefix = `merge-objection-check:${checkKey}`;
            // A failed check is no result: it is journaled per try and the check runs again in the next pass.
            const checks = this.events(live).filter(e => e.key === prefix || e.key.startsWith(`${prefix}:`)).flatMap(e => e.data.type === 'merge_objection_check' ? [e.data] : []);
            const journaled = checks.find(d => d.result !== 'error');
            let result: ObjectionResult, reasons: ObjectionReason[], warnings: string[];
            if (journaled) { ({ result, reasons } = journaled); warnings = journaled.warnings ?? []; }
            else {
              // An objection stays until the pull request's own change fixes it (#595): the latest journaled result of this pull
              // request decides. A head with the same own change (base updates only) is not checked again; a changed head is
              // checked with the rework context and clears the objection only when the check states it as fixed.
              const fingerprint = await load().then(i => changeFingerprint(i.changes), () => undefined);
              let fixed = false, carried = false;
              if (standing && fingerprint && standing.fingerprint === fingerprint) { result = 'objection'; reasons = standing.reasons; warnings = []; carried = true; }
              else {
                phase = 'Einwandprüfung'; this.note(number, 'review', 'Einwandprüfung.');
                // The check sees the objection among the earlier findings and the diff since the objected head, whatever rework
                // the review of this head carries (an objection of head A stays in view when a later review asked for other changes).
                const rework = standing ? { reviewedHead: standing.head, changesSince: this.api.changesSince ? await this.api.changesSince(standing.head, f.head).catch(() => null) : null,
                  findings: [...(earlierRequest?.review.findings ?? []), ...objectionReview(standing.reasons).findings]
                    .filter((x, i, all) => all.findIndex(y => y.path === x.path && y.explanation === x.explanation) === i) } : undefined;
                ({ result, reasons, warnings, fixed } = await this.objectionCheck(load, plan, review, riskRecord!, standing && { reasons: standing.reasons, rework }));
                if (standing && result === 'no_objection' && !fixed) { result = 'objection'; reasons = standing.reasons; warnings = []; carried = true; }
              }
              const text = carried ? `**Einwandprüfung: Einwand bleibt.** Der Einwand gegen einen früheren Head gilt weiter, bis eine Änderung des PR selbst ihn behebt und die Einwandprüfung das ausdrücklich bestätigt; ein erneutes Nichtfinden genügt nicht. Er wird wie ein Befund des Reviews behandelt (Nacharbeit):${reasons.length ? `\n\n${reasons.map(r => `- ${describeReason(r)}`).join('\n')}` : ''}`
                : result === 'no_objection'
                ? standing ? `**Einwandprüfung: früherer Einwand behoben, kein Einwand.** Die Einwandprüfung (${this.options.objection.model}) hat mit dem Nacharbeits-Kontext (frühere Befunde und Einwand, Diff seit dem beanstandeten Head) bestätigt, dass die Änderung des PR den Einwand behebt, und keinen neuen Grund gegen den Merge gefunden. Die Factory merged ohne menschliche Freigabe.${warnings.length ? `\n\n${warnings.map(w => `- ${w}`).join('\n')}` : ''}\n\nHead: \`${f.head}\`; Basis: \`${f.base}\`.`
                : `**Einwandprüfung: kein Einwand.** Risiko ${riskRecord!.class} liegt über der Schwelle ${risk.autoMergeUpTo}, die Einwandprüfung (${this.options.objection.model}) hat aber keinen konkreten Grund gegen den Merge gefunden. Die Factory merged ohne menschliche Freigabe.${warnings.length ? `\n\n${warnings.map(w => `- ${w}`).join('\n')}` : ''}\n\nHead: \`${f.head}\`; Basis: \`${f.base}\`.`
                : result === 'error' ? '**Einwandprüfung: fehlgeschlagen.** Die Prüfung ist fehlgeschlagen oder lieferte keine brauchbare Antwort. Das ist kein Einwand; die Prüfung läuft im nächsten Durchlauf erneut.'
                : `**Einwandprüfung: Einwand.** Es gibt einen konkreten Grund gegen den Merge. Er wird wie ein Befund des Reviews behandelt (Nacharbeit):${reasons.length ? `\n\n${reasons.map(r => `- ${describeReason(r)}`).join('\n')}` : ''}`;
              await this.event(live, result === 'error' ? `${prefix}:error:${checks.length}` : `${prefix}:${result}`, { type: 'merge_objection_check', head: f.head, base: f.base, reviewKey, riskKey: riskKey!,
                riskClass: riskRecord!.class, model: this.options.objection.model, result, reasons, ...(warnings.length ? { warnings } : {}),
                ...(fingerprint ? { fingerprint } : {}), ...(standing && fixed && result === 'no_objection' ? { fixed } : {}), ...(carried ? { carried } : {}) }, text);
            }
            if (result === 'error') {
              this.note(number, 'review', 'Einwandprüfung fehlgeschlagen; sie läuft im nächsten Durchlauf erneut.');
              await this.explain(live, 'Die Einwandprüfung ist fehlgeschlagen oder lieferte keine brauchbare Antwort. Das ist kein Einwand und keine Freigabe nötig; die Prüfung läuft im nächsten Durchlauf erneut.'); continue;
            }
            if (result === 'no_objection') { approved = true; objectionWarnings = warnings; }
            else {
              // An objection is one more review finding (Johannes, 2026-12-07): the same rework as a rejected review, and the
              // same review_rejected state once no rework is left. A person is asked only when a run reports blocked.
              phase = 'Nacharbeit wegen Einwand';
              const objectionKey = hash({ protocol: 'sf-merge-objection-rework-v1', repository: this.api.repository.toLowerCase(), head: f.head });
              const rejection = objectionReview(reasons);
              if (owner && !adopted) await this.changesRequested(live, owner, snapshot, objectionKey, rejection);
              const handOver = !!owner && !adopted && !this.config.execution.rework;
              if (handOver) await this.event(live, `merge-handover:${objectionKey}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base,
                reviewKey: objectionKey, decision: 'request_changes' });
              await this.needsHuman(live, handOver, liveOwner);
              // Like reworkOrHandOver: a rework starts only while attempts are left and for the task's latest attempt.
              const executionId = owner && !adopted ? this.attemptOf(f, snapshot) : undefined;
              const taskState = executionId ? reconstruct(snapshot, this.config).find(t => t.issue.number === owner!.number) : undefined;
              const reworks = !!owner && !adopted && this.config.execution.rework && !!taskState && taskState.attemptsUsed <= this.config.execution.maxRetries
                && taskState.latest?.input.executionId === executionId;
              const status = reworks ? 'Einwandprüfung: Einwand, Nacharbeit läuft' : 'Die Einwandprüfung hat einen Einwand gefunden und keine Nacharbeit ist übrig; das KI-Review gilt als abgelehnt';
              this.note(number, handOver ? 'handover' : 'review-rejected', status);
              await this.explain(live, `${status}: ${rejection.findings.map(x => `${x.path}: ${x.explanation}`).join(' | ')}`.slice(0, 3000)); continue;
            }
          }
          if (!approved) {
            const lapseText = lapsed ? `Die Freigabe von @${lapsed.approver} gilt nicht mehr, weil ${lapsed.reason}. ` : '';
            this.note(number, 'approval-required', `${lapseText}${riskGate ? `Risiko ${riskRecord!.class} über der Schwelle ${risk.autoMergeUpTo}: menschliche Freigabe nötig.` : 'Menschliche Freigabe nötig.'} Freigeben mit diesem Kommentar am PR: /harness approve ${approvalId}`, null,
              riskRecord?.class !== 'critical' ? { id: approvalId, overrule: false } : undefined);
            if (riskGate) await this.event(live, `merge-approval-required:${approvalId}`, { type: 'merge_approval_required', prNumber: number,
              head: f.head, base: f.base, approvalId, riskClass: riskRecord!.class, autoMergeUpTo: risk.autoMergeUpTo, ...(lapsed ? { lapsed } : {}) });
            // Visible where people look: on the pull request and on its task, with the reason and the command (issue #204).
            phase = 'Übergabe-Label setzen';
            await this.needsHuman(live, true, liveOwner, 'approval');
            if (liveOwner && riskGate) await this.approvalOnTask(liveOwner, snapshot, { type: 'merge_approval_required', prNumber: number,
              head: f.head, base: f.base, approvalId, riskClass: riskRecord!.class, autoMergeUpTo: risk.autoMergeUpTo, ...(lapsed ? { lapsed } : {}) });
            await this.explain(live, `${lapseText}${riskGate ? `Risiko ${riskRecord!.class} liegt über der Schwelle ${risk.autoMergeUpTo}. ` : ''}Menschliche Freigabe erforderlich: /harness approve ${approvalId}`); continue;
          }
        }
        // Nothing waits for a person any more: the review lets the change through and no approval is (still) missing.
        phase = 'Übergabe-Label setzen';
        await this.needsHuman(live, false, liveOwner);
        if (review.decision === 'update_branch') {
          if (!this.config.merge.updateBranch || !behind(live, this.config) || live.unresolvedThreads.length ||
            ['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(live.reviewDecision ?? '')) { this.note(number, 'gate', 'Branch-Aktualisierung ist nicht erlaubt oder durch offene Reviews blockiert.'); await this.explain(live, 'Branch-Aktualisierung ist nicht erlaubt oder durch offene Reviews blockiert.'); continue; }
          phase = 'Branch-Aktualisierung';
          this.note(number, 'branch-update', 'KI hat eine Branch-Aktualisierung veranlasst.');
          if (await this.updateBranch(live, snapshot, ownership, adopted, 'KI hat eine Branch-Aktualisierung veranlasst. Neue Tests und eine neue KI-Entscheidung sind vor dem Merge erforderlich.')) report.updated++;
          continue;
        }
        const gate = mergeGate(live, this.config);
        if (gate) { this.note(number, 'gate', gate); await this.explain(live, gate); continue; }
        // One merge moves the base: further merges wait for the next pass, which checks them against the new base (#381).
        if (report.merged >= this.config.merge.maxActionsPerRun) {
          this.waitedForBudget.add(number);
          this.note(number, 'waiting', 'Merge folgt im nächsten Durchlauf gegen die neue Basis (Merge-Kontingent dieses Durchlaufs ausgeschöpft).'); continue;
        }
        await this.event(live, `merge-intent:${reviewKey}`, { type: 'merge_intent', prNumber: number, head: f.head, base: f.base, reviewKey });
        phase = 'GitHub-Merge';
        this.note(number, 'merging');
        const sha = await this.api.merge(number, f.head, this.config.merge.method); report.merged++;
        this.note(number, 'merged');
        f.state = 'closed'; f.mergeSha = sha;
        await this.event(live, `merge-completed:${f.head}`, { type: 'merge_completed', prNumber: number, head: f.head, mergeSha: sha },
          `**Gemergt.** Die KI hat den geprüften Commit freigegeben; GitHub hat den Merge bestätigt: \`${sha}\`.${followUps(review, earlierRequest) ? `\n\n${followUps(review, earlierRequest).trimEnd()}` : ''}${objectionWarnings.length ? `\n\n### Folgeaufgaben (nicht blockierend)\n\n${objectionWarnings.map(w => `- ${safe(w.replace(/^Folgeaufgabe:\s*/, ''))}`).join('\n')}` : ''}`);
        if (stackOrigin !== null) { phase = 'Stack-Teil abschließen'; await this.closeStackPart(live, snapshot); continue; }
        phase = 'Workflows nach Merge';
        await this.postMerge(live, sha);
      } catch (error) {
        // The reviewer chain answered only with exhaustion (SF #393): not this pull request's failure. It waits for the
        // review with its order kept, and the pass makes no further review call.
        const exhausted = exhaustionOf(error);
        if (exhausted) { await hold?.exhausted(exhausted).catch(() => {}); pause(number); continue; }
        const status = error instanceof Error && 'status' in error && error.status !== undefined ? String(error.status)
          : error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unavailable';
        // The head adds nothing to the base: not a limit and no failure; the pull request is closed (software-factory#384).
        if (f && error instanceof Error && error.message === emptyChangeError && this.api.closePullRequest) {
          phase = 'PR schließen (Änderung bereits auf der Basis)';
          try { await this.alreadyOnBase(f, snapshot); continue; } catch (failure) {
            const code = failure instanceof Error && 'status' in failure && failure.status !== undefined ? String(failure.status) : 'unavailable';
            report.errors.push(`PR #${number}: closing the pull request whose change is already on the base not confirmed (${code})`);
            this.note(number, 'error', `${phase} konnte nicht bestätigt werden (${code}).`);
            this.failedLastPass.add(number); continue;
          }
        }
        report.errors.push(`PR #${number}: review/update/merge not confirmed (${status}); no unreviewed merge performed`);
        this.note(number, 'error', `${phase} konnte nicht bestätigt werden (${status}).`);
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
          const why = `${phase} ist für diesen Stand nicht möglich. ${detail}`.trim();
          this.note(number, 'stopped', `${why} Ein neuer Commit startet die Prüfung neu.`);
          await this.explain(f, `${why} Die Factory prüft diesen Head nicht erneut und gibt keinen ungeprüften Stand frei. Ein neuer Commit auf dem Branch (etwa ohne die Datei, oder nachdem die Basis sie enthält) startet die Prüfung neu; sonst entscheidet ein Mensch über den PR.`).catch(() => {});
          await this.needsHuman(f, true).catch(() => {});
          continue;
        }
        // Only the error class is shown (TimeoutError, SyntaxError, ZodError ...): messages may carry provider text or secrets.
        const unknown = !reasons[message] && error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? ` Fehlerart: ${error.name}.` : '';
        if (f) await this.explain(f, `${phase} konnte nicht bestätigt werden (${status}). ${detail}${unknown} Kein ungeprüfter Stand wird freigegeben; vorhandene Intents bleiben zur Wiederaufnahme erhalten.`).catch(() => {});
        // One failing pull request must not hold the others back (#391): the pass goes on and handles this one last next
        // time. Only a rate limit or exhausted quota (403/429) ends the pass, since every further call would fail the same way.
        this.failedLastPass.add(number);
        if (status === '403' || status === '429') break;
        continue;
      }
    }
    return report;
  }
}
