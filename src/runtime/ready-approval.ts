import { riskSplitPartMarker, type BlockLabelEvent, type Issue } from '../types.js';
import { followupOrigin } from '../state/reconstruct.js';
import { sizeSplitPart } from '../state/size-split.js';
import { readyApprovalSchema, type ReadyApproval } from './contract.js';
import { hash } from '../state/identity.js';
import { dokuOrder } from '../state/lifecycle.js';
import { untrustedEdit } from '../state/content-trust.js';

/**
 * The grant of a documentation order (software-factory#805): the Factory's own App created it with `sf:doku` and `harness:managed`,
 * so it needs no person's label. The proof is stable (task number, the App, creation time) and covers the text as created.
 */
export function dokuGrant(issue: Issue, trustedActors: string[]): ReadyApproval | null {
  if (issue.state !== 'open' || !dokuOrder(issue, trustedActors) || !issue.createdAt) return null;
  if (issue.contentEdits?.some(e => !e.trusted && !trustedActors.includes(e.actor))) throw new Error('READY_CONTENT_CHANGED');
  const parsed = readyApprovalSchema.safeParse({ eventId: issue.number, actor: issue.authorLogin!.replace(/\[bot\]$/, ''), createdAt: issue.createdAt });
  return parsed.success ? parsed.data : null;
}

/** Native GitHub timeline evidence; neither a comment nor the reconcile caller grants execution. */
export async function authorizeReadyLabel(issue: Issue, events: BlockLabelEvent[], canApprove: (actor: string) => Promise<boolean>,
  trustedActors: string[], expected?: ReadyApproval, rework?: ReadyApproval, origin?: () => Promise<ReadyApproval>): Promise<ReadyApproval> {
  if (issue.state !== 'open' || !issue.labels.includes('harness:managed')) throw new Error('READY_APPROVAL_REQUIRED');
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const grant = ordered.filter(e => e.event === 'labeled').at(-1);
  if (!grant) throw new Error('READY_APPROVAL_REQUIRED');
  // A label applied by an App or the Manager itself (e.g. "name[bot]") is a status, never a grant.
  const parsed = readyApprovalSchema.safeParse({ eventId: grant.id, actor: grant.actor, createdAt: grant.createdAt });
  let proof: ReadyApproval;
  if (parsed.success && await canApprove(parsed.data.actor)) {
    proof = parsed.data;
    // The grant covers the text as it was when the label was applied, and no later change by someone without write access.
    if (untrustedEdit(issue) || untrustedEdit(issue, proof.createdAt)) throw new Error('READY_CONTENT_CHANGED');
  } else if (origin && trustedActors.includes(grant.actor)) {
    // A part of a risk or size split, labelled ready by the Factory itself, carries the grant of the task it was split from (SF #210, #315).
    if (untrustedEdit(issue)) throw new Error('READY_CONTENT_CHANGED');
    proof = await origin();
  } else throw new Error('READY_ACTOR_NOT_AUTHORIZED');
  if (expected && hash(proof) !== hash(expected)) throw new Error('READY_APPROVAL_CHANGED');
  const later = ordered.filter(e => e.id > grant.id);
  // The Manager consumes the ready status when moving the same execution to running.
  // A human unlabel, a new grant, or any unknown transition revokes this exact proof.
  const taken = later.length === 1 && later[0]!.event === 'unlabeled' && trustedActors.includes(later[0]!.actor);
  const consumed = expected && taken && issue.labels.includes('harness:running');
  // The grant that admitted an attempt also covers its bounded rework or its retry after a failure: same proof, consumed
  // only by the Manager, and the task still in a status the Manager set for that attempt or its successor.
  const carried = rework && hash(proof) === hash(rework) && taken && ['harness:running', 'harness:failed', 'harness:blocked'].some(l => issue.labels.includes(l));
  if (later.length && !consumed && !carried || !issue.labels.includes('harness:ready') && !consumed && !carried) throw new Error('READY_APPROVAL_REVOKED');
  return proof;
}

/**
 * The ready grant a risk split inherits (SF #210): a person with write access applied `harness:ready` to the origin task,
 * nobody without write access changed its text since, and nobody but the Factory removed or re-applied the label since
 * (the Factory's own start or block of the origin does not revoke it). The proof is the origin's native label event.
 */
export async function authorizeOriginReady(origin: Issue, events: BlockLabelEvent[], canApprove: (actor: string) => Promise<boolean>,
  trustedActors: string[], parent?: () => Promise<ReadyApproval>): Promise<ReadyApproval> {
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const grant = ordered.filter(e => e.event === 'labeled').at(-1);
  if (!grant) throw new Error('READY_APPROVAL_REQUIRED');
  if (ordered.some(e => e.id > grant.id && !trustedActors.includes(e.actor))) throw new Error('READY_APPROVAL_REVOKED');
  const parsed = readyApprovalSchema.safeParse({ eventId: grant.id, actor: grant.actor, createdAt: grant.createdAt });
  if (parsed.success && await canApprove(parsed.data.actor)) {
    if (untrustedEdit(origin) || untrustedEdit(origin, parsed.data.createdAt)) throw new Error('READY_CONTENT_CHANGED');
    return parsed.data;
  }
  // The origin is itself a split part the Factory labelled ready (a part of a part, SF #315): its own origin's grant.
  if (!parent || !trustedActors.includes(grant.actor)) throw new Error('READY_ACTOR_NOT_AUTHORIZED');
  if (untrustedEdit(origin)) throw new Error('READY_CONTENT_CHANGED');
  return parent();
}

/** The task a Factory split part inherits its grant from: the origin of a risk split (SF #210) or a size split (SF #315) part. */
export function inheritedFrom(issue: Issue): number | null {
  if (!issue.body.includes(riskSplitPartMarker) && !sizeSplitPart(issue.body)) return null;
  const origin = followupOrigin(issue.body);
  return origin && origin !== issue.number ? origin : null;
}
/** Splits above a part at most: a size split nests maxSplitDepth deep, a risk split of its deepest part adds one. */
const maxInheritance = 3;
export interface ReadySource {
  getIssue(number: number): Promise<Issue>;
  readyEvents(number: number): Promise<BlockLabelEvent[]>;
  canApprove(actor: string): Promise<boolean>;
}
/** The ready-label grant of a task; a split part's grant is its origin's, up the chain of splits. */
export async function readyApprovalOf(number: number, source: ReadySource, trustedActors: string[], expected?: ReadyApproval, rework?: ReadyApproval): Promise<ReadyApproval> {
  const issue = await source.getIssue(number);
  const doku = dokuGrant(issue, trustedActors);
  if (doku) return doku;
  const canApprove = (actor: string) => source.canApprove(actor);
  const originGrant = (n: number, depth: number): () => Promise<ReadyApproval> => async () => {
    const origin = await source.getIssue(n), above = inheritedFrom(origin);
    return authorizeOriginReady(origin, await source.readyEvents(n), canApprove, trustedActors,
      above && depth < maxInheritance ? originGrant(above, depth + 1) : undefined);
  };
  const origin = inheritedFrom(issue);
  return authorizeReadyLabel(issue, await source.readyEvents(number), canApprove, trustedActors, expected, rework,
    origin ? originGrant(origin, 1) : undefined);
}

/**
 * The grant where `autonomy.startGrant` is `managed-label`: a person with write access applied `harness:managed`, and
 * nobody without write access changed the task text since. A follow-up the Factory itself created and labelled
 * inherits the grant of the task it came from (`origin`), so planned splits run without a further click. The proof is
 * the native timeline event of that label, so it changes only when a person labels the task again.
 */
export async function authorizeManagedLabel(issue: Issue, events: BlockLabelEvent[], canApprove: (actor: string) => Promise<boolean>,
  trustedActors: string[], origin?: () => Promise<ReadyApproval>, asOrigin = false): Promise<ReadyApproval> {
  const doku = dokuGrant(issue, trustedActors);
  if (doku) return doku;
  // A size split closes the task it replaces (SF #315); as the origin of a part it still holds the grant.
  if (issue.state !== 'open' && !asOrigin || !issue.labels.includes('harness:managed')) throw new Error('MANAGED_GRANT_REQUIRED');
  const grant = [...events].sort((a, b) => a.id - b.id).filter(e => e.event === 'labeled').at(-1);
  if (!grant) throw new Error('MANAGED_GRANT_REQUIRED');
  const parsed = readyApprovalSchema.safeParse({ eventId: grant.id, actor: grant.actor, createdAt: grant.createdAt });
  if (parsed.success && await canApprove(parsed.data.actor)) {
    if (untrustedEdit(issue) || untrustedEdit(issue, parsed.data.createdAt)) throw new Error('MANAGED_CONTENT_CHANGED');
    return parsed.data;
  }
  // Only the Factory's own follow-up, labelled by the Factory, carries its origin's grant over.
  if (!origin || !trustedActors.includes(grant.actor)) throw new Error('MANAGED_ACTOR_NOT_AUTHORIZED');
  if (untrustedEdit(issue)) throw new Error('MANAGED_CONTENT_CHANGED');
  return origin();
}
