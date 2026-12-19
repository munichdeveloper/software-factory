import type { Snapshot } from '../types.js';
import { dokuLabel, dokuOrder } from '../state/lifecycle.js';
import { dokuMergeText } from '../manager/status.js';
import type { MergeFacts } from './contract.js';
import type { MergeManager } from './manager.js';
import type { RiskRecord } from './risk.js';
import { changeFingerprint } from './review.js';
import { defaultMaxParts } from './parts.js';
import type { Rechecked } from './shared.js';

/**
 * A pull request of a documentation order (software-factory#805): it carries `sf:doku`, or it belongs to a task the Factory's own App
 * created with `sf:doku`. The Factory validates and reviews it like any pull request and merges it like any pull request when its risk class is `low`; a person merges the others.
 */
export function dokuPull(this: MergeManager, f: Pick<MergeFacts, 'labels'>, owner?: Snapshot['issues'][number]): boolean {
  return f.labels.includes(dokuLabel) || !!owner && dokuOrder(owner, this.config.manager.trustedActors);
}
/** Labels the pull request `sf:doku` (once) and states that a person merges it; nothing here merges. */
export async function dokuHold(this: MergeManager, f: MergeFacts, number: number, own?: (labels: string[]) => Promise<string | undefined>): Promise<void> {
  if (!f.labels.includes(dokuLabel) && this.api.addLabel) { await this.api.addLabel(number, dokuLabel); f.labels = [...f.labels, dokuLabel]; }
  // From here a moved base alone neither updates nor reviews this pull request again: only a person's merge is left (own: the key of its own change).
  const ownKey = await own?.(f.labels);
  if (ownKey) await this.event(f, `merge-human-wait:${ownKey}`, { type: 'merge_human_wait', head: f.head, base: f.base, ownKey });
  this.note(number, 'waiting', dokuMergeText);
  await this.explain(f, dokuMergeText);
}
/** Whether the risk record of the reviewed head says `low` (a failed assessment never does). */
export const dokuLow = (record: RiskRecord | null) => !!record && record.source !== 'error' && record.class === 'low';
/** The step before the approval step: a documentation pull request the review lets through waits for a person, and no approval is asked. */
export async function dokuStep(this: MergeManager, c: Rechecked): Promise<boolean> {
  if (!this.dokuPull(c.live, c.liveOwner)) return false;
  // Rework after findings and branch updates run as for any pull request; only the merge itself is a person's.
  if (c.review.decision !== 'merge') return false;
  // A low risk class of the reviewed head takes the normal way (approval and merge step, repository settings unchanged); no class, or a higher one, waits for a person.
  if (dokuLow(c.riskRecord)) return false;
  const { maxFiles, maxContextBytes } = this.config.merge.review, maxParts = this.config.merge.review.maxParts ?? defaultMaxParts;
  await this.dokuHold(c.live, c.number, async labels => {
    const fp = c.fingerprint ?? await this.api.context(c.f, maxFiles, maxContextBytes * maxParts).then(i => changeFingerprint(i.changes), () => undefined);
    return fp ? c.ownKeyOf(fp, labels) : undefined;
  });
  return true;
}
