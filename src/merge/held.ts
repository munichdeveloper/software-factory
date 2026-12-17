import type { Snapshot } from '../types.js';
import { permission } from '../policies/engine.js';
import type { MergeFacts, MergeReview, ReviewChange } from './contract.js';
import { heldBackIdIn, parseHeldBack, unifiedDiff, type HeldBackData } from './held-back.js';
import type { MergeManager } from './manager.js';
import { blockedLabel, type Work, type Intake, type Held } from './shared.js';

/** The held-back files as changes for the review and the objection check (#538): the broker has not pushed them yet. */
export const heldChanges = (data: HeldBackData): ReviewChange[] => data.files.map(x => {
  const text = x.content === null ? null : Buffer.from(x.content, 'base64').toString('utf8');
  return { path: x.path, status: text === null ? 'removed' : 'held-back', content: text,
    patch: text === null ? 'Datei wird gelöscht (zurückgehaltene Änderung im GitHub-Ordner, noch nicht auf dem Branch).'
      : `Zurückgehaltene Änderung im GitHub-Ordner, noch nicht auf dem Branch; neuer Inhalt der Datei:\n${unifiedDiff(null, text)}` };
});
/** The review prompt's note about held-back files (#807): part of the change, absent from the branch on purpose. */
export const heldBackNote = (data: HeldBackData) => `The files ${data.files.map(x => x.path).join(', ')} are held back on purpose until a person approves them: the Factory has not pushed them to the branch, so they are missing there by design. They appear in untrustedChanges with status "held-back" or "removed" and are part of this change; judge them like any other changed file. A finding that only complains that these files are not on the branch (or are held back) is no finding: do not report it as blocking and do not request changes for it.`;
// Only wording about the file's absence from the branch: a bare "fehlt"/"missing" also names content flaws ("permissions fehlt").
const absence = /nicht\s+(auf|in|an)\s+(dem|der)\s+(branch|head|pr)\b|(fehlt|fehlen|missing|absent)\s+(auf|in|im|from|on)\s+(dem\s+|the\s+)?(branch|head|pr)\b|not\s+(on|in|present on|present in)\s+the\s+(branch|head|pr)\b|(zurückgehalten\w*|held[- ]back|withheld)\b.{0,40}\bnicht\b|nicht\b.{0,40}\bzurückgehalten/i;
/** Every sentence of the text must be about the absence: one more sentence of content criticism keeps the finding blocking. */
const onlyAbsence = (text: string) => { const parts = text.split(/(?<=[.!?;])\s+|\n+/).map(x => x.trim()).filter(Boolean); return parts.length > 0 && parts.every(x => absence.test(x)); };
/**
 * A blocking finding that only complains that held-back files are not on the branch is no blocking finding (#807): a rework
 * could not fix it, only generate the files again under a new approval id. Such findings become warnings; a request for
 * changes that rested only on them becomes a merge decision.
 */
export function withoutHeldAbsence<T extends Pick<MergeReview, 'decision' | 'findings'>>(review: T, data: HeldBackData): T {
  const paths = new Set(data.files.map(x => x.path));
  const only = (x: T['findings'][number]) => x.severity === 'blocking' && paths.has(x.path.replace(/^\.?\//, '')) && onlyAbsence(`${x.explanation}`);
  if (!review.findings.some(only)) return review;
  const findings = review.findings.map(x => only(x) ? { ...x, severity: 'warning' as const } : x) as T['findings'];
  const blocking = findings.some(x => x.severity === 'blocking');
  return { ...review, findings, decision: review.decision === 'request_changes' && !blocking ? 'merge' as const : review.decision };
}
/**
 * Held-back GitHub folder files of a Factory pull request (merge/held-back.ts, #320): the id its text names and the data of
 * the Factory's comment with that id. `data` is null when the text names an id but no trusted comment carries it.
 */
export function heldBack(this: MergeManager, f: MergeFacts): { id: string; data: HeldBackData | null } | null {
  const id = heldBackIdIn(f.body);
  if (!id) return null;
  const data = f.comments.filter(c => this.config.manager.trustedActors.includes(c.author)).map(c => parseHeldBack(c.body)).find(d => d?.id === id) ?? null;
  return { id, data };
}
/**
 * Held-back files not pushed yet: wait for a person's approval of exactly their id, then push them (with the workflows
 * token) and let the next pass check, review and merge the new head. Returns whether it pushed.
 */
export async function holdBack(this: MergeManager, f: MergeFacts, held: { id: string; data: HeldBackData | null }, task: Snapshot['issues'][number] | undefined, snapshot: Snapshot): Promise<boolean> {
  const { id, data } = held;
  if (!data) {
    const why = 'Der PR nennt zurückgehaltene Änderungen im GitHub-Ordner, aber kein Kommentar der Factory enthält sie (passend zur Kennung). Die Factory pusht und mergt nichts; bitte selbst prüfen.';
    this.note(f.number, 'handover', why); await this.needsHuman(f, true, task); await this.explain(f, why); return false;
  }
  const approver = await this.approverOf(f.comments, id, f.number);
  if (!approver) {
    const line = `/harness approve ${id}`;
    // A rework may have written the change again with another id (#807): an approval of an older id does not carry over, and must not lie around unnoticed.
    const olderIds = [...new Set(f.comments.filter(c => this.config.manager.trustedActors.includes(c.author)).map(c => parseHeldBack(c.body)?.id).filter((x): x is string => !!x && x !== id))];
    const lapsed: { id: string; approver: string }[] = [];
    for (const older of olderIds) { const by = await this.approverOf(f.comments, older, f.number); if (by) lapsed.push({ id: older, approver: by }); }
    const lapseText = lapsed.length ? `Die Freigabe von ${lapsed.map(l => `@${l.approver} (Kennung \`${l.id.slice(0, 12)}…\`)`).join(', ')} ist verfallen: die zurückgehaltene Änderung hat sich geändert und trägt die neue Kennung \`${id}\`. ` : '';
    this.note(f.number, 'approval-required', `${lapseText}Sensible Änderung im GitHub-Ordner, wartet auf Freigabe. Freigeben mit diesem Kommentar am PR: ${line}`, 'critical', { id, overrule: false });
    const request = { type: 'merge_approval_required' as const, prNumber: f.number, head: f.head, base: f.base, approvalId: id, riskClass: 'critical' as const,
      autoMergeUpTo: this.config.merge.risk.autoMergeUpTo };
    await this.event(f, `merge-approval-required:${id}`, request);
    await this.needsHuman(f, true, task, 'approval');
    if (task) await this.approvalOnTask(task, snapshot, request, true);
    await this.explain(f, `${lapseText}Sensible Änderung im GitHub-Ordner, wartet auf Freigabe: ${data.files.map(x => `\`${x.path.replaceAll('`', '')}\``).join(', ')}. Sie sind noch nicht auf dem Branch. Freigeben: ${line}`);
    return false;
  }
  return this.pushHeld(f, id, data, approver, task);
}
/** Pushes the held-back files for a person's approval or, with `checkId` (an objection check, #538), for a check without objection. */
export async function pushHeld(this: MergeManager, f: MergeFacts, id: string, data: HeldBackData, approver: string, task: Snapshot['issues'][number] | undefined, checkId?: string): Promise<boolean> {
  let pushed: string;
  try {
    if (!this.api.pushHeldBack) throw new Error('HELD_BACK_NO_WORKFLOWS_TOKEN');
    pushed = await this.api.pushHeldBack(f, data, checkId ?? approver);
  } catch (error) {
    const message = error instanceof Error ? error.message : '', status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : null;
    const why = message === 'HELD_BACK_STALE'
      ? 'Freigegeben, aber nicht gepusht: Der Branch hat sich seit der Veröffentlichung so verändert, dass die zurückgehaltenen Dateien nicht mehr passen (eine davon wurde inzwischen geändert). Die Factory überschreibt nichts; bitte selbst übernehmen.'
      : message === 'HELD_BACK_NO_WORKFLOWS_TOKEN' || status === 403 || status === 422 || /permission|workflow/i.test(message)
        ? 'Freigegeben, aber nicht gepusht: Die GitHub-App der Factory braucht das Repository-Recht „Workflows: Read and write“, und die Installation muss es bestätigen (GitHub → Settings → Applications → Installed GitHub Apps). Danach pusht die Factory im nächsten Durchlauf.'
        : `Freigegeben, aber der Push der zurückgehaltenen Dateien ist fehlgeschlagen (${status ?? 'unbekannt'}). Der nächste Durchlauf versucht es erneut.`;
    this.note(f.number, 'handover', why); await this.needsHuman(f, true, task); await this.explain(f, why); return false;
  }
  await this.event(f, `held-back-pushed:${id}`, { type: 'held_back_pushed', prNumber: f.number, heldBackId: id, head: pushed, approver: checkId ?? approver },
    `${checkId ? `**Einwandprüfung ohne Einwand** (\`${checkId}\`).` : `**Freigegeben von @${approver}.**`} Die zurückgehaltenen Änderungen im GitHub-Ordner sind als Commit \`${pushed}\` auf dem Branch. Pflichtprüfungen und KI-Review folgen; die Freigabe gilt genau für diesen Head.`);
  this.note(f.number, 'checks', 'Freigegebene Änderungen im GitHub-Ordner gepusht; Prüfungen folgen.');
  await this.needsHuman(f, false, task);
  return true;
}
/** Held-back files (#320) wait for a person's approval or the objection check before anything is reviewed or merged; a conflict is resolved first. */
export async function heldBackStep(this: MergeManager, c: Work & Intake): Promise<Held | null> {
  const { f, number, snapshot, at, ownership, owner, adopted, stackOrigin } = c;
  const { report } = c.pass;
  // Held-back GitHub folder files (#320): nothing is reviewed or merged before a person approved and the broker pushed them.
  const held = ownership && !adopted ? this.heldBack(f) : null;
  const heldPushed = held ? this.events(f).flatMap(e => e.data.type === 'held_back_pushed' && e.data.heldBackId === held.id ? [e.data] : [])[0] : undefined;
  // With the objection check on (#538) the held-back files go through it like any other change above the threshold: the
  // pull request is reviewed and checked with them. A person's approval still replaces the check. Like every objection check
  // it applies only where the threshold asks for approval (aboveThreshold: block never reaches it).
  const checkHeld = !!held?.data && !!this.options.objection && !!this.config.merge.risk.objectionCheckFrom && this.config.merge.risk.enabled &&
    this.config.merge.risk.mode === 'enforce' && this.config.merge.risk.aboveThreshold === 'approval' && stackOrigin === null && permission(this.config, 'merge_pr') === 'allow';
  if (held && !heldPushed && f.state === 'open' && !f.draft && !(checkHeld && !await this.approverOf(f.comments, held.id, f.number))) {
    at.phase = 'Zurückgehaltene Änderungen im GitHub-Ordner';
    if (await this.holdBack(f, held, owner, snapshot)) report.updated++;
    return null;
  }
  // The approval of the held-back files covers exactly the head the broker pushed; any later commit needs a new one.
  const heldGate = !!held && f.head !== heldPushed?.head;
  const heldCheck = heldGate && checkHeld;
  // A conflicting branch gets no pull-request checks from GitHub, so it would wait for them forever: resolve it first.
  if (f.state === 'open' && !f.draft && f.sameRepository && !blockedLabel(f) && f.mergeState === 'DIRTY') {
    at.phase = 'Merge-Konflikt behandeln';
    this.note(number, 'conflict');
    await this.conflict(f, snapshot, ownership, adopted); return null;
  }
  return { held, heldPushed, heldGate, heldCheck };
}