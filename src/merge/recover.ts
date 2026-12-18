import { decodeEvent } from '../state/events.js';
import type { MergeFacts } from './contract.js';
import type { MergeStep } from '../runtime/merge.js';

/**
 * The hand-over step of a pull request, rebuilt from its journal (merge_handover, merge_risk_handover) for a broker that has
 * restarted: the in-memory progress of the merge pass is empty until the pass reaches the pull request again, and the pass
 * does not journal a hand-over twice for the same head (software-factory#889). Only the steps the ops agent acts on at once
 * are rebuilt: 'ops' (nothing continues the pull request: no rework, a deferral, a conflict) and 'handover' (a person merges
 * or decides). Null where the journal shows neither for the current head.
 */
export function recoveredMergeStep(f: Pick<MergeFacts, 'comments' | 'head' | 'mergeState'>, trustedActors: string[]): { step: Extract<MergeStep, 'ops' | 'handover'>; detail: string } | null {
  let handover: { step: 'ops' | 'handover'; at: string } | undefined, reason: string | undefined, overridden = false;
  for (const c of f.comments) {
    const e = decodeEvent(c, trustedActors);
    if (!e) continue;
    const d = e.data;
    if (d.type === 'merge_status' && d.head === f.head) reason = d.reason;
    else if (d.type === 'merge_defer_overridden' && d.head === f.head) overridden = true;
    else if (d.type === 'merge_risk_handover' && d.head === f.head) handover = { step: 'handover', at: e.at };
    else if (d.type === 'merge_handover' && d.head === f.head) {
      // A conflict hand-over holds only while the conflict does (its key has no base). The review and the rework hand-overs
      // journal under their own review key; the waits of the merge pass (missing check, dependency) under another one.
      if (d.decision === 'conflict' && f.mergeState !== 'DIRTY') continue;
      handover = { step: e.key === `merge-handover:${d.reviewKey}` ? 'ops' : 'handover', at: e.at };
    }
  }
  if (!handover || (handover.step === 'ops' && overridden)) return null;
  return { step: handover.step, detail: `${(reason ?? 'Übergabe aus dem Journal wiederhergestellt.').slice(0, 300)} (nach Neustart aus dem Journal; Stand ${handover.at})` };
}
