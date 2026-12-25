import type { Snapshot } from '../types.js';
import { decodeEvent, encodeEvent, type HarnessEvent } from '../state/events.js';
import { untrustedEdit } from '../state/content-trust.js';
import { hash, taskVersion } from '../state/identity.js';
import { permission } from '../policies/engine.js';
import type { MergeFacts, MergeReview, ReviewInput } from './contract.js';
import { reviewIncompleteReason } from './contract.js';
import { aboveThreshold, isSensitive, riskRank, type RiskRecord } from './risk.js';
import { reconstruct } from '../state/reconstruct.js';
import { describeReason, followUpWarnings, normalizeAnswer, maxObjectionReasons, type ObjectionReason, type ObjectionResult } from './objection.js';
import { approvalIdentifier } from './check-run.js';
import type { MergeManager } from './manager.js';
import { changeFingerprint } from './review.js';
import { mergeGate } from './gate.js';
import { safe, clip, rejects, factsKey, type Verdict, type Live, type Judged, type Verdicted, type Rechecked } from './shared.js';

/** An objection is one more review finding of its head: blocking, so the rework and the next review treat it like the review's own. */
export const objectionReview = (reasons: ObjectionReason[]): MergeReview => ({ decision: 'request_changes',
  reason: clip('Die Einwandprüfung vor dem Merge hat einen konkreten Einwand gefunden. Behebe ihn im Code und pushe einen neuen Commit.', 3000),
  findings: (reasons.length ? reasons : [{ change: 'Einwandprüfung', mechanism: 'Die Einwandprüfung meldet einen Einwand ohne vollständige Begründung.', impact: 'Unbekannt.', evidence: 'Keine.' }]).slice(0, 15)
    .map(r => ({ path: clip(r.change, 500), severity: 'blocking' as const, explanation: clip(`${r.mechanism} Auswirkung: ${r.impact} Beleg: ${r.evidence}`, 2000) })) });
/**
 * A signed click on the button of the check run (issue #246), forwarded by the SF Manager. It counts like `/harness approve <id>`
 * from the person who clicked, with the same identity check, and only for the approval the button was shown for: another head,
 * base, review or risk class has another id. Returns whether it was applied; a delivery seen before is not applied again.
 */
export async function checkApproval(this: MergeManager, click: { pullRequest: number; head: string; identifier: string; login: string; deliveryId: string }): Promise<{ applied: boolean }> {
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
/** Tells the task, once per approval request, that its pull request waits for a person, why, and how to approve. */
export async function approvalOnTask(this: MergeManager, task: Snapshot['issues'][number], snapshot: Snapshot, data: Extract<HarnessEvent['data'], { type: 'merge_approval_required' }>, sensitiveChange = false) {
  const key = `merge-approval-required:${data.approvalId}`;
  if ((snapshot.comments.get(task.number) ?? []).some(c => decodeEvent(c, this.config.manager.trustedActors)?.key === key)) return;
  const journal = encodeEvent({ version: 1, key, at: new Date().toISOString(), correlationId: this.correlationId, data });
  const summary = Buffer.from(`\n\n### Software Factory – Freigabe nötig\n\n${safe(`PR #${data.prNumber} ist geprüft, wartet aber auf eine menschliche Freigabe: ${data.lapsed ? `Die Freigabe von @${data.lapsed.approver} gilt nicht mehr, weil ${data.lapsed.reason}. ` : ''}${sensitiveChange ? 'Sensible Änderung im GitHub-Ordner (nie allein auf Grund der Klasse gemergt).' : riskRank(data.riskClass) > riskRank(data.autoMergeUpTo) ? `Risiko ${data.riskClass} liegt über der Schwelle ${data.autoMergeUpTo} für automatisches Mergen.` : `Risiko ${data.riskClass}: der PR berührt sensible Bereiche und mergt nie allein auf Grund der Klasse.`} Freigeben mit diesem Kommentar am PR #${data.prNumber}:`)}\n\n\`/harness approve ${data.approvalId}\``);
  await this.api.comment(task.number, journal + summary.subarray(0, Math.max(0, 60000 - Buffer.byteLength(journal) - 4)).toString('utf8'));
}
/**
 * Asks the objection checker about every review part; the first objection decides. A failure or an unusable answer is `error`:
 * no objection, checked again later. `standing` (#595): the earlier objection the checker sees with the rework context; `fixed`
 * is true only when every part that holds a file the objection names (all parts when it names none) states it as fixed.
 */
export async function objectionCheck(this: MergeManager, load: () => Promise<ReviewInput>, plan: () => Promise<ReviewInput[]>, review: MergeReview, risk: RiskRecord,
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
export async function approverOf(this: MergeManager, comments: MergeFacts['comments'], id: string, pr: number) {
  let by: string | null = null;
  for (const c of comments) {
    const click = decodeEvent(c, this.config.manager.trustedActors)?.data;
    if (click?.type === 'merge_check_approval') { if (click.approvalId === id && await this.api.canApprove(click.approver)) { by = click.approver; this.approved(pr, c, id, 'monitor-approval'); } continue; }
    const match = c.body.trim().match(/^\/harness (approve|revoke) ([a-f0-9]{64})$/);
    if (match?.[2] === id && await this.api.canApprove(c.author)) { by = match[1] === 'approve' ? c.author : null; if (by) this.approved(pr, c, id, 'merge-approval'); }
  }
  return by;
}
/** What the review means for the merge: hand-over to a person, rework, or a person's approval of a deferral. */
export async function verdictStep(this: MergeManager, c: Judged): Promise<Verdict | null> {
  const { f, number, snapshot, at, owner, adopted, stackOrigin, held, heldPushed, heldCheck, reviewKey, review, riskRecord, riskKey, risk } = c;
  if (f.checks.some(c => c.state === 'action_required')) { this.note(number, 'gate', 'GitHub verlangt eine Workflow-Freigabe am PR.'); await this.explain(f, mergeGate(f, this.config)!); return null; }
  const blocked = review.decision === 'request_changes' || review.findings.some(x => x.severity === 'blocking');
  // The risk class only tightens 'allow': above the threshold a person approves (or merges) instead of the Factory.
  // A deferral a person overrules counts like a merge decision here, so one approval covers both gates.
  const deferred = review.decision === 'defer' && !blocked;
  // A part merged into its stack branch reaches nobody: the stack's pull request to the default branch carries the
  // risk gate for the whole change (Johannes, 2026-11-29). Its risk is still assessed and shown.
  const riskGate = stackOrigin === null && !!riskKey && !!riskRecord && risk.mode === 'enforce' && (review.decision === 'merge' || deferred) &&
    permission(this.config, 'merge_pr') === 'allow' && (aboveThreshold(riskRecord.class, risk) || isSensitive(riskRecord));
  // A person may overrule a deferral, never a request for changes or a blocking finding, and never where the Factory
  // does not merge at all (critical or aboveThreshold: block).
  const overridable = deferred && !(riskGate && risk.aboveThreshold === 'block');
  const approvalFor = () => hash({ repository: this.api.repository, number, head: f.head, base: f.base, reviewKey, review,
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
  // What nothing in the Factory will continue becomes a hang for the ops agent: changes without automatic rework, or a deferral.
  if (owner && !adopted && blocked) {
    at.phase = 'Nacharbeit an der Aufgabe vermerken';
    await this.changesRequested(f, owner, snapshot, reviewKey, review);
  }
  // Held-back files whose review defers: nobody pushes them, so the approval request is the way forward (#538).
  if (heldCheck && !heldPushed && held && deferred) { await this.holdBack(f, held, owner, snapshot); return null; }
  const handOver = !!owner && !adopted && ((blocked && !this.config.execution.rework) || (review.decision === 'defer' && !overruledBy));
  if (handOver) await this.event(f, `merge-handover:${reviewKey}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base,
    reviewKey, decision: review.decision === 'defer' ? 'defer' : 'request_changes',
    ...(review.decision === 'defer' && !blocked && review.reason.startsWith(reviewIncompleteReason) ? { cause: 'review-incomplete' as const } : {}) });
  // A rejection sets no sf:needs-human (software-factory#837): what no rework continues is a hang for the ops agent (step 'ops'), which
  // only escalates to a person with its dead end. The label marks an approval (below); the approval and merge path decides it for a review that lets the change through.
  if (rejects(review) && !overruledBy) { at.phase = 'Label zurücksetzen'; await this.needsHuman(f, false); }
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
    this.note(number, handOver ? 'ops' : 'review-rejected', detail, null, button, deferred); return null;
  }
  if (overruledBy) {
    await this.event(f, `merge-defer-overridden:${approvalFor()}`, { type: 'merge_defer_overridden', prNumber: number, head: f.head, base: f.base,
      approvalId: approvalFor(), approver: overruledBy }, `**Zurückstellung überstimmt von @${overruledBy}.** Das KI-Review hatte zurückgestellt (defer), ohne blockierenden Befund; die Freigabe gilt nur für diesen Head, diese Basis und dieses Review.`);
  }
  return { blocked, deferred, riskGate, overridable, approvalFor, approverIn, overruledBy };
}
/** Reads the pull request and its task again after the review: nothing is merged on a state that changed meanwhile. */
export async function recheckStep(this: MergeManager, c: Verdicted): Promise<Live | null> {
  const { f, number, snapshot, owner, riskRecord, riskKey, risk, riskGate } = c;
  const live = await this.read(number);
  if (hash(factsKey(live)) !== hash(factsKey(f)) || !this.eligible(live, snapshot) || live.state !== 'open' || live.draft || !live.sameRepository ||
    live.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l))) { this.note(number, 'review', 'Stand hat sich während der KI-Prüfung geändert; erneute Prüfung folgt.'); await this.explain(live, 'PR, Head, Basis oder Freigabe hat sich während der KI-Prüfung geändert; erneute Prüfung erforderlich.'); return null; }
  let liveOwner: Snapshot['issues'][number] | undefined;
  if (owner) {
    liveOwner = this.tasks ? await this.tasks.getIssue(owner.number) : owner;
    if (liveOwner.state !== 'open' || liveOwner.labels.includes('harness:blocked') || !liveOwner.labels.includes('harness:managed') ||
      taskVersion(liveOwner) !== taskVersion(owner) || untrustedEdit(liveOwner)) {
      this.note(number, 'stopped', 'Die zugehörige Aufgabe wurde während des Reviews verändert.');
      await this.explain(live, 'Die zugehörige Aufgabe wurde während des Reviews geschlossen, blockiert, abgemeldet oder fachlich verändert.'); return null;
    }
  }
  if (riskGate && risk.aboveThreshold === 'block') {
    await this.event(live, `merge-risk-handover:${hash({ head: f.head, base: f.base, riskKey })}`, { type: 'merge_risk_handover', prNumber: number,
      head: f.head, base: f.base, riskKey: riskKey!, riskClass: riskRecord!.class, autoMergeUpTo: risk.autoMergeUpTo });
    // Only a person's merge is left: a moved base alone neither updates nor reviews this pull request again (#735).
    const own = c.fingerprint ?? await c.load().then(i => changeFingerprint(i.changes), () => undefined);
    if (own) { const ownKey = c.ownKeyOf(own); await this.event(live, `merge-human-wait:${ownKey}`, { type: 'merge_human_wait', head: f.head, base: f.base, ownKey }); }
    this.note(number, 'handover', `${gateReason(riskRecord!, risk)}; bitte selbst mergen.`);
    await this.explain(live, `${gateReason(riskRecord!, risk, true)}; die Factory mergt diesen PR nicht. Bitte selbst prüfen und mergen.`); return null;
  }
  return { live, liveOwner };
}
/** Why the risk gate holds a pull request: the class above the threshold, or sensitive areas under it. */
const gateReason = (record: RiskRecord, risk: Parameters<typeof aboveThreshold>[1], is = false) => aboveThreshold(record.class, risk)
  ? `Risiko ${record.class} ${is ? 'liegt ' : ''}über der Schwelle ${risk.autoMergeUpTo}` : `Der PR berührt sensible Bereiche (Risiko ${record.class})`;
/** The risk gate and the approval: a person's approval, the objection check, or the request for one. */
export async function approvalStep(this: MergeManager, c: Rechecked): Promise<{ objectionWarnings: string[] } | null> {
  const { f, number, snapshot, at, owner, adopted, stackOrigin, held, heldPushed, heldGate, heldCheck, earlierRequest, reviewKey, review, riskRecord, riskKey, risk, load, plan, riskGate, approvalFor, approverIn, live, liveOwner } = c;
  const { report } = c.pass;
  let objectionWarnings: string[] = [];
  // An objection stays until a check states it as fixed (#595), whatever risk class this head has: the latest journaled
  // result of this pull request decides. Where the Factory merges without a person (merge_pr allow) it must not merge past it.
  const latestCheck = this.events(live).flatMap(e => e.data.type === 'merge_objection_check' && e.data.result !== 'error' ? [e.data] : []).at(-1);
  const standing = latestCheck?.result === 'objection' && review.decision === 'merge' && !!this.options.objection && !!risk.objectionCheckFrom && risk.mode === 'enforce'
    && stackOrigin === null && !!riskKey && !!riskRecord && riskRecord.source !== 'error' && (!heldGate || heldCheck) && permission(this.config, 'merge_pr') === 'allow' ? latestCheck : undefined;
  if (permission(this.config, 'merge_pr') === 'approval' || riskGate || heldGate || standing) {
    const approvalId = approvalFor();
    const held_ = (!!heldPushed && f.head === heldPushed.head);
    // The person who approved the held-back files approved this very head (the one the broker pushed).
    const approver = held_ || (heldCheck && !heldPushed) ? null : await approverIn(live.comments);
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
    // Objection check (#466): merge by default unless a model names a concrete reason against it. Never for a deferral or a
    // failed risk assessment, and for held-back files (#538) only where objectionCheckFrom is set; the result is journaled once per head, base, review and risk key.
    if (!approved && !held_ && (!heldGate || heldCheck) && review.decision === 'merge' && this.options.objection && (standing || (heldCheck && riskRecord?.source !== 'error' && !!riskRecord &&
      (isSensitive(riskRecord) || riskRank(riskRecord.class) >= riskRank(risk.objectionCheckFrom!))) || (!heldGate && riskGate && risk.aboveThreshold === 'approval' && risk.objectionCheckFrom &&
      riskRecord!.source !== 'error' && (isSensitive(riskRecord) || riskRank(riskRecord!.class) >= riskRank(risk.objectionCheckFrom))))) {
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
          at.phase = 'Einwandprüfung'; this.note(number, 'review', 'Einwandprüfung.');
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
          : riskRecord!.class === 'critical' ? `**Einwandprüfung: kein Einwand, aber Widerspruch zur Bewertung.** Die Risikobewertung hat \`critical\` vergeben, die Einwandprüfung (${this.options.objection.model}) hat den genannten Mechanismus nicht bestätigt und keinen Einwand erhoben. critical wird nie automatisch gemergt: Die Factory merged nicht, eine Person entscheidet.${warnings.length ? `\n\n${warnings.map(w => `- ${w}`).join('\n')}` : ''}\n\nHead: \`${f.head}\`; Basis: \`${f.base}\`.`
          : `**Einwandprüfung: kein Einwand.** ${gateReason(riskRecord!, risk)}, die Einwandprüfung (${this.options.objection.model}) hat aber keinen konkreten Grund gegen den Merge gefunden. Die Factory merged ohne menschliche Freigabe.${warnings.length ? `\n\n${warnings.map(w => `- ${w}`).join('\n')}` : ''}\n\nHead: \`${f.head}\`; Basis: \`${f.base}\`.`
          : result === 'error' ? '**Einwandprüfung: fehlgeschlagen.** Die Prüfung ist fehlgeschlagen oder lieferte keine brauchbare Antwort. Das ist kein Einwand; die Prüfung läuft im nächsten Durchlauf erneut.'
          : `**Einwandprüfung: Einwand.** Es gibt einen konkreten Grund gegen den Merge. Er wird wie ein Befund des Reviews behandelt (Nacharbeit):${reasons.length ? `\n\n${reasons.map(r => `- ${describeReason(r)}`).join('\n')}` : ''}`;
        await this.event(live, result === 'error' ? `${prefix}:error:${checks.length}` : `${prefix}:${result}`, { type: 'merge_objection_check', head: f.head, base: f.base, reviewKey, riskKey: riskKey!,
          riskClass: riskRecord!.class, model: this.options.objection.model, result, reasons, ...(warnings.length ? { warnings } : {}),
          ...(fingerprint ? { fingerprint } : {}), ...(standing && fixed && result === 'no_objection' ? { fixed } : {}), ...(carried ? { carried } : {}) }, text);
      }
      // Held-back files (#538): an error leaves the approval request for a person; the check runs again in the next pass.
      if (result === 'error' && heldCheck && !heldPushed && held) { await this.holdBack(live, held, liveOwner, snapshot); return null; }
      if (result === 'error') {
        this.note(number, 'review', 'Einwandprüfung fehlgeschlagen; sie läuft im nächsten Durchlauf erneut.');
        await this.explain(live, 'Die Einwandprüfung ist fehlgeschlagen oder lieferte keine brauchbare Antwort. Das ist kein Einwand und keine Freigabe nötig; die Prüfung läuft im nächsten Durchlauf erneut.'); return null;
      }
      if (result === 'no_objection' && heldCheck && !heldPushed && held?.data) {
        // No objection to the held-back files: the broker pushes them as after an approval; the next pass checks and merges that head.
        at.phase = 'Zurückgehaltene Änderungen pushen';
        if (await this.pushHeld(live, held.id, held.data, '', liveOwner, `objection-check:${checkKey}`)) report.updated++;
        return null;
      }
      // A real critical is never merged by the check: a person approves, also without an objection.
      if (result === 'no_objection') { approved = riskRecord!.class !== 'critical'; objectionWarnings = warnings; }
      else {
        // An objection is one more review finding (Johannes, 2026-12-07): the same rework as a rejected review, and the
        // same review_rejected state once no rework is left. A person is asked only when a run reports blocked.
        at.phase = 'Nacharbeit wegen Einwand';
        const objectionKey = hash({ protocol: 'sf-merge-objection-rework-v1', repository: this.api.repository.toLowerCase(), head: f.head });
        const rejection = objectionReview(reasons);
        if (owner && !adopted) await this.changesRequested(live, owner, snapshot, objectionKey, rejection);
        const handOver = !!owner && !adopted && !this.config.execution.rework;
        if (handOver) await this.event(live, `merge-handover:${objectionKey}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base,
          reviewKey: objectionKey, decision: 'request_changes' });
        await this.needsHuman(live, false, liveOwner);
        // Like reworkOrHandOver: a rework starts only while attempts are left and for the task's latest attempt.
        const executionId = owner && !adopted ? this.attemptOf(f, snapshot) : undefined;
        const taskState = executionId ? reconstruct(snapshot, this.config).find(t => t.issue.number === owner!.number) : undefined;
        const reworks = !!owner && !adopted && this.config.execution.rework && !!taskState && taskState.attemptsUsed <= this.config.execution.maxRetries
          && taskState.latest?.input.executionId === executionId;
        const status = reworks ? 'Einwandprüfung: Einwand, Nacharbeit läuft' : 'Die Einwandprüfung hat einen Einwand gefunden und keine Nacharbeit ist übrig; das KI-Review gilt als abgelehnt';
        this.note(number, handOver ? 'ops' : 'review-rejected', status);
        await this.explain(live, `${status}: ${rejection.findings.map(x => `${x.path}: ${x.explanation}`).join(' | ')}`.slice(0, 3000)); return null;
      }
    }
    // Held-back files that got no objection check (failed risk assessment, class below the threshold, update_branch): only
    // the approval of the held-back files pushes them, so ask for exactly that one (#538).
    if (!approved && heldCheck && !heldPushed && held) { await this.holdBack(live, held, liveOwner, snapshot); return null; }
    if (!approved) {
      const lapseText = lapsed ? `Die Freigabe von @${lapsed.approver} gilt nicht mehr, weil ${lapsed.reason}. ` : '';
      this.note(number, 'approval-required', `${lapseText}${riskGate ? `${gateReason(riskRecord!, risk)}: menschliche Freigabe nötig.` : 'Menschliche Freigabe nötig.'} Freigeben mit diesem Kommentar am PR: /harness approve ${approvalId}`, null,
        { id: approvalId, overrule: false });
      if (riskGate) await this.event(live, `merge-approval-required:${approvalId}`, { type: 'merge_approval_required', prNumber: number,
        head: f.head, base: f.base, approvalId, riskClass: riskRecord!.class, autoMergeUpTo: risk.autoMergeUpTo, ...(lapsed ? { lapsed } : {}) });
      // Visible where people look: on the pull request and on its task, with the reason and the command (issue #204).
      at.phase = 'Übergabe-Label setzen';
      await this.needsHuman(live, true, liveOwner, 'approval');
      if (liveOwner && riskGate) await this.approvalOnTask(liveOwner, snapshot, { type: 'merge_approval_required', prNumber: number,
        head: f.head, base: f.base, approvalId, riskClass: riskRecord!.class, autoMergeUpTo: risk.autoMergeUpTo, ...(lapsed ? { lapsed } : {}) });
      await this.explain(live, `${lapseText}${riskGate ? `${gateReason(riskRecord!, risk, true)}. ` : ''}Menschliche Freigabe erforderlich: /harness approve ${approvalId}`); return null;
    }
  }
  return { objectionWarnings };
}