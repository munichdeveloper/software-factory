import type { Snapshot } from '../types.js';
import { dokuLabel, dokuOrder } from '../state/lifecycle.js';
import type { MergeFacts } from './contract.js';
import type { MergeManager } from './manager.js';

/**
 * Labels the pull request of a documentation order (software-factory#805) `sf:doku`, once: the documentation check uses the label as
 * loop protection. It runs before the review, so review and merge see the same labels; the pull request is merged like any other.
 */
export async function dokuMark(this: MergeManager, f: MergeFacts, number: number, owner?: Snapshot['issues'][number]): Promise<void> {
  if (f.labels.includes(dokuLabel) || !owner || !dokuOrder(owner, this.config.manager.trustedActors) || !this.api.addLabel) return;
  await this.api.addLabel(number, dokuLabel);
  f.labels = [...f.labels, dokuLabel];
}
