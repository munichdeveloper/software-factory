import type { Task } from '../state/reconstruct.js';
import { lifecycleLabels } from '../state/lifecycle.js';
import { proposal } from '../llm/provider.js';
import type { Action } from '../types.js';

export function reconciliationPlan(tasks: Task[]): Action[] {
  return tasks.flatMap(t => {
    const actions: Action[] = [];
    if (t.executions.some(e => e.active && e.timedOut && (e.run || e.runtime))) actions.push(proposal(t, 'cancel_worker', 'Worker exceeded its configured time limit'));
    else if (t.executions.some(e => e.orphaned)) actions.push(proposal(t, 'cancel_worker', 'Task was closed or revised while its worker was running'));
    if (t.issue.state === 'open' && t.hasClosingMerge && !t.executions.some(e => e.active)) {
      actions.push(proposal(t, 'close_issue', 'Verified native closing reference to a merged pull request'));
    } else if (t.issue.state === 'open' && t.dokuAbandoned && !t.executions.some(e => e.active)) {
      actions.push(proposal(t, 'close_issue', 'The pull request of this documentation order was closed without a merge by a person'));
    } else if (t.issue.state === 'open' && t.splitParts && !t.hasOpenPR && !t.executions.some(e => e.active)) {
      actions.push(proposal(t, 'close_issue', `Size split: the parts ${t.splitParts.map(n => `#${n}`).join(', ')} replace this task`));
    } else if (!t.issue.labels.includes(`harness:${t.desiredStatus}`) || t.issue.labels.filter(l => lifecycleLabels.includes(l)).length !== 1 ||
      t.executions.some(e => e.result && !t.events.some(event => event.data.type === 'result' && event.data.result.executionId === e.input.executionId))) {
      actions.push(proposal(t, 'transition', 'Reconcile lifecycle with GitHub facts', { status: t.desiredStatus }));
    }
    if (t.reworkable) actions.push(proposal(t, 'retry_worker', t.reworkReview ? 'Rework after the independent merge review asked for changes, within the configured limit'
      : 'Rework after a failed independent validation, within the configured limit'));
    else if (t.opsRun) actions.push(proposal(t, t.latest ? 'retry_worker' : 'start_worker', 'Ops run: the ops agent found the task stuck and orders a run on a new branch from the base'));
    else if (t.issue.state === 'open' && !t.blocked && !t.hasClosingMerge && !t.hasOpenPR && t.latest?.result &&
      ['failed', 'cancelled'].includes(t.latest.result.status) && !t.executions.some(e => e.active) && t.attemptsUsed < t.attemptLimit &&
      !t.refusal?.waiting && !(t.subscriptionApproval && !t.subscriptionApproval.approved)) {
      actions.push(proposal(t, 'retry_worker', 'Retry failed execution within configured limit'));
    }
    return actions;
  });
}
