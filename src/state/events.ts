import { z } from 'zod';
import type { Comment } from '../types.js';
import { workerInputSchema, workerResultSchema } from '../workers/contract.js';
import { mergeReviewSchema } from '../merge/contract.js';
import { riskClassSchema, riskRecordSchema } from '../merge/risk.js';
import { opsContextMax } from '../runtime/coding-context.js';

export const marker = '<!-- software-factory:v1 -->';
const legacyMarker = '<!-- dev-agent-harness:v1 -->';
export const blockCauseSchema = z.enum(['specification', 'dependencies', 'dispatch', 'worker', 'planner']);
export type BlockCause = z.infer<typeof blockCauseSchema>;
/** Where an execution was when the Manager cancelled it for exceeding the overall time limit; unknown where it could not be read. */
export const timeoutPhaseSchema = z.enum(['dispatch wait', 'coding', 'validation', 'collect', 'unknown']);
export type TimeoutPhase = z.infer<typeof timeoutPhaseSchema>;
export const eventSchema = z.strictObject({
  version: z.literal(1), key: z.string().min(1).max(200), at: z.iso.datetime(), correlationId: z.string().max(100),
  data: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('intent'), input: workerInputSchema, actionId: z.string().length(64), attempt: z.number().int().nonnegative(),
      /** Fingerprint of the run's inputs when it was started (see state/loop.ts); the loop check compares the current input with it. */
      inputFingerprint: z.string().length(64).optional() }),
    z.strictObject({ type: z.literal('receipt'), executionId: z.string().length(32), runId: z.number().int().positive() }),
    z.strictObject({ type: z.literal('temporal_receipt'), executionId: z.string().length(32), workflowId: z.string().max(200), runId: z.uuid(), binding: z.string().length(64) }),
    z.strictObject({ type: z.literal('result'), result: workerResultSchema }),
    // The runtime definitely refused to start an execution; with the policy it was refused under (software-factory#53).
    // The Manager asked to cancel an execution past its overall time limit; the result of the ended run names the phase.
    z.strictObject({ type: z.literal('timeout_cancelled'), executionId: z.string().length(32), phase: timeoutPhaseSchema,
      elapsedMinutes: z.number().int().nonnegative(), limitMinutes: z.number().int().positive() }),
    z.strictObject({ type: z.literal('admission_rejected'), executionId: z.string().length(32), code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/), policyHash: z.string().length(64) }),
    // A dispatch the runtime refused before any executor run existed, as its observation said: no run (state/frozen-text.ts).
    z.strictObject({ type: z.literal('dispatch_refused'), executionId: z.string().length(32) }),
    z.strictObject({ type: z.literal('block_intent'), taskVersion: z.string().length(64), cause: blockCauseSchema, afterLabelEventId: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('issue_creation_intent'), followupKey: z.string().regex(/^[a-f0-9]{64}$/), actionId: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.strictObject({ type: z.literal('notification_sent'), deliveryId: z.string().regex(/^[a-f0-9]{64}$/), channel: z.string().max(100), timestamp: z.string().max(100) }),
    z.strictObject({ type: z.literal('notification_attempt'), deliveryId: z.string().regex(/^[a-f0-9]{64}$/) }),
    z.strictObject({ type: z.literal('notification_rejected'), deliveryId: z.string().regex(/^[a-f0-9]{64}$/) }),
    // verdictKey: the review's inputs without the base; a rejection under it stands for every base (controla#123).
    z.strictObject({ type: z.literal('merge_review'), head: z.string().length(40), base: z.string().length(40), reviewKey: z.string().length(64), review: mergeReviewSchema,
      verdictKey: z.string().length(64).optional(),
      // The review's inputs with the pull request's own change instead of the head: a rejection under it stands for a head that only brings base updates (#595).
      ownKey: z.string().length(64).optional() }),
    z.strictObject({ type: z.literal('merge_risk'), head: z.string().length(40), base: z.string().length(40), riskKey: z.string().length(64), risk: riskRecordSchema }),
    // The pull request's only next step is a person's merge; a moved base alone neither updates nor reviews it again (ownKey: as in merge_review).
    z.strictObject({ type: z.literal('merge_human_wait'), head: z.string().length(40), base: z.string().length(40), ownKey: z.string().length(64) }),
    z.strictObject({ type: z.literal('merge_intent'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40), reviewKey: z.string().length(64) }),
    z.strictObject({ type: z.literal('merge_completed'), prNumber: z.number().int().positive(), head: z.string().length(40), mergeSha: z.string().length(40) }),
    z.strictObject({ type: z.literal('branch_update'), head: z.string().length(40), base: z.string().length(40) }),
    z.strictObject({ type: z.literal('workflow_dispatch'), workflow: z.string().max(100), ref: z.string().max(200), sha: z.string().length(40) }),
    // Written once per approval request of a risk gate; the Slack notice for a PR awaiting `/harness approve` reads it.
    z.strictObject({ type: z.literal('merge_approval_required'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40),
      approvalId: z.string().regex(/^[a-f0-9]{64}$/), riskClass: riskClassSchema, autoMergeUpTo: riskClassSchema,
      // Set when an earlier approval of this pull request no longer counts: whose it was and why (Slack says so).
      lapsed: z.strictObject({ approver: z.string().max(100), reason: z.string().max(500) }).optional(),
      // The reasons of the objection check (#466) that sent this pull request to a person.
      objection: z.array(z.string().max(1500)).max(10).optional() }),
    // Written when the objection check ran (#466). `objection` is handled like a review rejection (rework). `error`: the call failed or the
    // answer was unusable; it is no objection, the check runs again in a later pass.
    z.strictObject({ type: z.literal('merge_objection_check'), head: z.string().length(40), base: z.string().length(40), reviewKey: z.string().length(64),
      riskKey: z.string().length(64), riskClass: riskClassSchema, model: z.string().max(100), result: z.enum(['no_objection', 'objection', 'error']),
      reasons: z.array(z.strictObject({ change: z.string().max(1000), mechanism: z.string().max(1000), impact: z.string().max(1000), evidence: z.string().max(1000) })).max(10),
      // Non-blocking "Folgeaufgabe:" remarks of a check that found no objection.
      warnings: z.array(z.string().max(1000)).max(10).optional(),
      // Fingerprint of the pull request's own change at this head; the same fingerprint at a later head means base updates only (#595).
      fingerprint: z.string().length(64).optional(),
      // `no_objection` only: a rework check stated that the earlier objection is fixed. `carried` (`objection`): the earlier objection stays, not found anew.
      fixed: z.boolean().optional(), carried: z.boolean().optional() }),
    // Written once when an approval is granted (or carried over to a new base): what the approval covers, so a later branch update
    // of the base alone keeps it. `fingerprint` is the hash of the pull request's own diff against the merge base; `carriedFrom`
    // names the approval id the person granted when this approval was carried over to a new base.
    z.strictObject({ type: z.literal('merge_approval_granted'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40),
      approvalId: z.string().regex(/^[a-f0-9]{64}$/), approver: z.string().max(100), fingerprint: z.string().length(64), riskClass: riskClassSchema.nullable(),
      task: z.string().max(100).nullable(), carriedFrom: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
    // Written once when a person with approval rights overrules a `defer` of the merge review with `/harness approve <id>`.
    z.strictObject({ type: z.literal('merge_defer_overridden'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40),
      approvalId: z.string().regex(/^[a-f0-9]{64}$/), approver: z.string().max(100) }),
    // Written when a person approves with the button of the GitHub check (software-factory#246); counts like `/harness approve <id>`
    // from that person, and records the delivery so the same click is never applied twice.
    z.strictObject({ type: z.literal('merge_check_approval'), prNumber: z.number().int().positive(), head: z.string().length(40),
      approvalId: z.string().regex(/^[a-f0-9]{64}$/), approver: z.string().max(100), deliveryId: z.string().max(100) }),
    // Written once when the broker pushed held-back GitHub folder files after a person approved them (software-factory#320).
    // `head` is the pushed commit: the approval covers exactly that head, a later commit needs a new approval.
    z.strictObject({ type: z.literal('held_back_pushed'), prNumber: z.number().int().positive(), heldBackId: z.string().regex(/^[a-f0-9]{64}$/),
      head: z.string().length(40), approver: z.string().max(100) }),
    // Written once per head and base when a risk class above the threshold with `aboveThreshold: block` stops a pull request
    // (a person merges it themselves); the Slack notice risk_handover_required reads it.
    z.strictObject({ type: z.literal('merge_risk_handover'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40),
      riskKey: z.string().length(64), riskClass: riskClassSchema, autoMergeUpTo: riskClassSchema }),
    // Written on the task when the independent review asked for changes to a Factory pull request, or when its branch
    // conflicts with the base (cause conflict): the rework source.
    z.strictObject({ type: z.literal('merge_changes_requested'), prNumber: z.number().int().positive(), head: z.string().length(40),
      executionId: z.string().regex(/^[a-f0-9]{32}$/), reviewKey: z.string().length(64), review: mergeReviewSchema,
      cause: z.enum(['review', 'conflict', 'checks', 'threads', 'ops']).optional(),
      // Cause ops only (software-factory#540): the context of the hang the ops agent collected for the ops run (job-log tails,
      // check output, failed validation), already marked as untrusted data; the Manager appends it to the run's description.
      opsContext: z.string().max(opsContextMax).optional() }),
    // Written by the ops agent for a stuck task without an open pull request (software-factory#579): the order of an ops run on a new
    // branch from the base, with the hang context (already marked as untrusted data). The Manager starts it once.
    z.strictObject({ type: z.literal('ops_run_requested'), reviewKey: z.string().length(64), opsContext: z.string().max(opsContextMax).optional() }),
    // Written by the Manager for an ops order (merge_changes_requested, cause ops) it cannot start (#867): the order names an attempt that is
    // no source of the open pull request at the current task text. The code is the outcome of that order, read by the ops agent like a refused start.
    z.strictObject({ type: z.literal('ops_order_refused'), reviewKey: z.string().length(64), executionId: z.string().regex(/^[a-f0-9]{32}$/), code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/) }),
    // Written once per review that hands a Factory pull request over to a person; the Slack notice handover_required reads it.
    z.strictObject({ type: z.literal('merge_handover'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40),
      reviewKey: z.string().length(64), decision: z.enum(['request_changes', 'defer', 'conflict']),
      // 'review-incomplete': a deferral only because base files could not be delivered (no finding), not on the merits.
      cause: z.literal('review-incomplete').optional() }),
    // Written once when a person approves, with `/harness approve <id>`, one coding run beyond the Claude subscription's daily cap (SF #330).
    // executionId is the held execution the approval answers; the next execution of that task version is the one released.
    z.strictObject({ type: z.literal('subscription_approved'), executionId: z.string().length(32), approvalId: z.string().regex(/^[a-f0-9]{64}$/), approver: z.string().max(100) }),
    // Written once per head whose comparison with its base is empty (software-factory#384): the change is already on the base,
    // the pull request is closed without merge and its task (at the version checked then) is done like a merged one. A
    // later pass completes a task closure that failed from this record.
    z.strictObject({ type: z.literal('merge_already_on_base'), prNumber: z.number().int().positive(), head: z.string().length(40), base: z.string().length(40),
      task: z.number().int().positive().nullable(), taskVersion: z.string().length(64).nullable() }),
    // The ops run asked for a new AI review of this head and base (software-factory#977): the merge pass reviews it again, once.
    z.strictObject({ type: z.literal('merge_rereview'), head: z.string().length(40), base: z.string().length(40), executionId: z.string().max(64) }),
    z.strictObject({ type: z.literal('merge_status'), head: z.string().length(40), base: z.string().length(40), reason: z.string().max(3000) }),
    z.strictObject({ type: z.literal('decision'), action: z.string().max(30000), outcome: z.enum(['allow', 'deny', 'approval', 'executed', 'refused']), reason: z.string().max(2000) })
  ])
});
export type HarnessEvent = z.infer<typeof eventSchema>;
export function encodeEvent(event: HarnessEvent): string {
  const body = `${marker}\n\`\`\`json\n${JSON.stringify(eventSchema.parse(event), null, 2)}\n\`\`\``;
  if (Buffer.byteLength(body) > 60000) throw new Error('Harness event exceeds GitHub comment limit');
  return body;
}
export function decodeEvent(comment: Comment, trustedActors: string[]): HarnessEvent | undefined {
  const prefix = [marker, legacyMarker].map(m => `${m}\n\`\`\`json\n`).find(p => comment.body.startsWith(p));
  if (!trustedActors.includes(comment.author) || !prefix) return;
  try {
    const payload = comment.body.slice(prefix.length);
    const end = payload.indexOf('\n```');
    if (end < 0) return;
    const data: unknown = JSON.parse(payload.slice(0, end));
    const result = eventSchema.safeParse(data);
    return result.success ? result.data : undefined;
  } catch { return; }
}
