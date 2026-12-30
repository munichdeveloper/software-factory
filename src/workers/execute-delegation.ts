// SF owns authorization and durable publication around one external Harness call.
import type { GitHubPort } from '../github/port.js';
import type { Config } from '../config/index.js';
import { decodeEvent } from '../state/events.js';
import { frozenIssue } from '../state/frozen-text.js';
import { workerInputSchema, workerResultSchema, type WorkerResult } from './contract.js';
import type { HarnessPort } from './harness-client.js';
import { actionId, taskVersion } from '../state/identity.js';
import { currentAutomaticBlock } from '../state/blocks.js';
import { permission, policyVersion } from '../policies/engine.js';
import type { Action } from '../types.js';

export async function authorizeDelegation(github: GitHubPort, config: Config, issueNumber: number, id: string) {
  if (!config.factory.enabled || config.execution.dryRun || config.autonomy.profile === 'advisory') throw new Error('Worker execution disabled by configuration');
  const live = await github.getIssue(issueNumber);
  const comments = await github.comments(issueNumber);
  const events = comments.flatMap(c => { const e = decodeEvent(c, config.manager.trustedActors); return e ? [e] : []; });
  const issue = frozenIssue(live, events);
  const previous = events.find(e => e.data.type === 'result' && e.data.result.executionId === id);
  const event = events.find(e => e.data.type === 'intent' && e.data.input.executionId === id);
  if (event?.data.type !== 'intent') throw new Error('No trusted manager intent for this execution');
  const input = workerInputSchema.parse(event.data.input);
  if (input.repository.toLowerCase() !== github.repository.toLowerCase() || input.issueNumber !== issueNumber) throw new Error('Worker repository/issue mismatch');
  const { attempt, actionId: delegatedId } = event.data;
  const delegation = (kind: Action['kind']): Action => ({ kind, issueNumber,
    taskVersion: input.taskVersion, attempt, status: null, priority: null, followup: null, reason: 'Revalidate original delegation' });
  // A first start keeps attempt zero unless earlier starts of the task version were refused by the runtime; their numbers
  // stay taken (software-factory#53). So the attempt alone does not say whether it was a start or a retry: the action ID does.
  const original = [delegation(attempt === 0 ? 'start_worker' : 'retry_worker'), delegation(attempt === 0 ? 'retry_worker' : 'start_worker')]
    .find(a => actionId(a, policyVersion(config)) === delegatedId) ?? delegation(attempt === 0 ? 'start_worker' : 'retry_worker');
  let approved = false;
  for (const c of comments) {
    const command = c.body.trim().match(/^\/harness (approve|revoke) ([a-f0-9]{64})$/);
    if (command?.[2] === event.data.actionId && await github.canApprove(c.author)) approved = command[1] === 'approve';
  }
  const rule = permission(config, original.kind);
  const workerEnabled = input.worker === 'codex' ? config.workers.coding && config.workers.coding.enabled : config.workers.test.enabled;
  const policyChanged = !workerEnabled || actionId(original, policyVersion(config)) !== event.data.actionId || rule === 'deny' || (rule === 'approval' && !approved);
  const explicitlyBlocked = issue.labels.includes('harness:blocked') && !currentAutomaticBlock(issue, events, config.manager.trustedActors);
  const stale = policyChanged || explicitlyBlocked || issue.state !== 'open' || !issue.labels.includes('harness:managed') || taskVersion(issue) !== input.taskVersion;
  const cancelled = stale ? workerResultSchema.parse({ contractVersion: '1.0', executionId: id, issueNumber, status: 'cancelled',
    summary: 'Task, policy or approval changed after delegation', artifacts: [], error: null, proposedActions: [] }) : null;
  return { input, cancelled, previous: previous?.data.type === 'result' ? previous.data.result : null };
}

export async function persistResult(github: GitHubPort, result: WorkerResult, correlationId: string): Promise<void> {
  await github.writeEvent(result.issueNumber, { version: 1, key: `result:${result.executionId}`, at: new Date().toISOString(), correlationId, data: { type: 'result', result } });
}

export async function executeDelegation(github: GitHubPort, config: Config, issueNumber: number, id: string, correlationId: string, harness: HarnessPort): Promise<WorkerResult> {
  const { input, cancelled, previous } = await authorizeDelegation(github, config, issueNumber, id);
  if (previous) return previous;
  let result: WorkerResult;
  if (cancelled) result = cancelled;
  else {
    if (input.worker !== 'test') throw new Error('Codex delegation requires isolated coding workflow');
    try { result = workerResultSchema.parse(await harness.execute(input)); }
    catch { result = workerResultSchema.parse({ contractVersion: '1.0', executionId: id, issueNumber, status: 'failed',
      summary: 'Harness invocation failed', artifacts: [], error: 'Runtime unavailable or invalid result', proposedActions: [] }); }
    if (result.executionId !== id || result.issueNumber !== issueNumber) throw new Error('Harness adapter returned an unrelated delegation result');
  }
  if (Buffer.byteLength(JSON.stringify(result)) > input.limits.maxOutputBytes) throw new Error('Worker output exceeds contract resource limit');
  // Persistence and lifecycle decisions are SF responsibilities; Harness only returned a run result.
  await persistResult(github, result, correlationId);
  return result;
}
