import { hash } from './identity.js';

/**
 * Per-run approval of a coding run on the Claude subscription beyond its daily cap (SF #330, Johannes 2026-11-30).
 * The executor ends an execution whose only way forward was the capped subscription with the fixed error code below;
 * the task is then held (no attempt spent) until a person approves with `/harness approve <id>`. One approval releases
 * exactly one execution: the next one, which names the approval in its context references.
 */
export const subscriptionApprovalCode = 'SUBSCRIPTION_APPROVAL_REQUIRED';
/** Summary of the held result; runs and cap are read back from it for the status comment and the queue. */
export const subscriptionApprovalSummary = (runs: number, max: number) =>
  `Claude subscription daily cap reached (${runs} of ${max} runs in 24 hours); one run beyond the cap needs a person's approval`;
export function subscriptionApprovalUsage(summary: string): { runs: number; max: number } | null {
  const match = summary.match(/\((\d+) of (\d+) runs in 24 hours\)/);
  return match ? { runs: Number(match[1]), max: Number(match[2]) } : null;
}
/** Bound to repository, issue, task version and the held execution, so every hold needs its own approval. */
export const subscriptionApprovalId = (repository: string, issueNumber: number, taskVersion: string, heldExecutionId: string) =>
  hash({ kind: 'subscription-approval', repository: repository.toLowerCase(), issueNumber, taskVersion, heldExecutionId });
export const subscriptionApprovalLine = (approvalId: string) => `/harness approve ${approvalId}`;
/** Written by the Manager into the intent of the execution an approval releases. */
export const subscriptionApprovalMarker = (approvalId: string) => `urn:sf-subscription-approval:${approvalId}`;
export function subscriptionApprovalOf(input: { contextReferences: string[] }): string | null {
  const ids = input.contextReferences.flatMap(r => r.match(/^urn:sf-subscription-approval:([a-f0-9]{64})$/)?.[1] ?? []);
  return ids.length === 1 ? ids[0]! : null;
}
