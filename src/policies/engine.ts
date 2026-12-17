import type { Config } from '../config/index.js';
import { riskSplitKeyPrefix, sizeSplitKeyPrefix, type Action, type Decision } from '../types.js';
import type { Task } from '../state/reconstruct.js';
import { actionId, hash } from '../state/identity.js';
import { canTransition, hasReadyGrant } from '../state/lifecycle.js';
import { untrustedEdit, untrustedEditReason } from '../state/content-trust.js';

type Permission = 'allow' | 'deny' | 'approval';
const defaults: Record<Config['autonomy']['profile'], Record<Action['kind'], Permission>> = {
  advisory: { transition: 'deny', close_issue: 'deny', create_followup: 'deny', prioritize: 'deny', approve_task: 'deny', start_worker: 'deny', retry_worker: 'deny', cancel_worker: 'deny', expand_scope: 'deny', merge_pr: 'deny' },
  supervised: { transition: 'allow', close_issue: 'allow', create_followup: 'approval', prioritize: 'allow', approve_task: 'approval', start_worker: 'approval', retry_worker: 'approval', cancel_worker: 'allow', expand_scope: 'approval', merge_pr: 'deny' },
  autonomous: { transition: 'allow', close_issue: 'allow', create_followup: 'allow', prioritize: 'allow', approve_task: 'allow', start_worker: 'allow', retry_worker: 'allow', cancel_worker: 'allow', expand_scope: 'deny', merge_pr: 'deny' }
};
export const policyVersion = (config: Config): string => {
  const { notifications: _notifications, merge: _merge, ...policy } = config; void _notifications; void _merge;
  // execution.overlapCheck: false is the same as the key absent, so the hash of existing repositories stays the same.
  if (policy.execution.overlapCheck !== true) { const { overlapCheck: _off, ...execution } = policy.execution; void _off; return hash({ ...policy, execution }); }
  return hash(policy);
};
export function permission(config: Config, kind: Action['kind']): Permission {
  return config.autonomy.overrides[kind] ?? defaults[config.autonomy.profile][kind];
}
export interface Budget { actions: number; newIssues: number; activeWorkers: number;
  /** Open Factory pull requests plus active executions without one (execution.maxOpenPullRequests); unset: not checked. */
  openPullRequests?: number;
  /** Tasks that received a follow-up in this run: a split into several follow-ups is one response. */
  followupOrigins?: number[] }
/**
 * Pull requests the Factory holds open for this repository's tasks: every open pull request on a Factory branch
 * (sf/issue-<n>/…, draft or not, stack parts included, and the stack pull request sf/stack-<origin> that waits for its
 * review and merge) plus one for each task whose active execution has none yet.
 */
export function openFactoryPullRequests(tasks: readonly Task[], prs: readonly { state: string; foreignHead?: boolean; headRefName?: string }[]): number {
  const open = prs.filter(p => p.state === 'open' && !p.foreignHead && /^sf\/(issue-\d+\/|stack-\d+$)/.test(p.headRefName ?? ''));
  const unpublished = tasks.filter(t => t.executions.some(e => e.active) && !open.some(p => p.headRefName?.startsWith(`sf/issue-${t.issue.number}/`))).length;
  return open.length + unpublished;
}
export const openPullRequestsReason = 'Maximum open pull requests reached';
export interface PolicyContext { config: Config; task: Task; budget: Budget; approved: boolean; source: 'reconcile' | 'planner' | 'worker';
  /** harness:ready is a person's grant in this repository (approvalMode ready-label). */
  readyIsGrant?: boolean;
  /** Why a start waits for files another pull request or running task occupies (execution.overlapCheck), already worded. */
  overlapHold?: string }
export function evaluate(action: Action, ctx: PolicyContext): Decision {
  const { config, task, budget } = ctx;
  const id = actionId(action, policyVersion(config));
  const decide = (outcome: Decision['outcome'], reason: string): Decision => ({ outcome, reason, actionId: id });
  const deny = (reason: string) => decide('deny', reason);
  if (!config.factory.enabled) return deny('Harness globally disabled');
  if ((action.kind !== 'transition' && action.status !== null) ||
      (action.kind !== 'prioritize' && action.priority !== null) ||
      (action.kind !== 'create_followup' && action.followup !== null) ||
      (!['start_worker', 'retry_worker'].includes(action.kind) && action.attempt !== null)) return deny('Action contains fields belonging to a different operation');
  if (config.autonomy.profile === 'advisory') return deny('Advisory profile prohibits repository changes');
  if (action.kind === 'merge_pr') return deny('Merge requires the dedicated PR workflow with a commit-bound AI review');
  if (action.kind === 'expand_scope') return deny('Standalone scope changes are unsupported; permission applies to follow-ups');
  if (!task.issue.labels.includes('harness:managed')) return deny('Issue is not explicitly managed');
  const edit = action.kind === 'cancel_worker' ? undefined : untrustedEdit(task.issue);
  if (edit) return deny(untrustedEditReason(edit));
  if (action.taskVersion !== task.version) return deny('Task changed since proposal or approval');
  if (budget.actions >= config.manager.maxActions) return deny('Maximum actions per run reached');
  if (task.issue.state === 'closed' && !(action.kind === 'transition' && action.status === 'done') && action.kind !== 'cancel_worker') return deny('Issue is already closed');
  if (action.kind === 'transition') {
    if (!action.status || !canTransition(task.status, action.status)) return deny('Invalid lifecycle transition');
    if (ctx.source !== 'reconcile' && (['running', 'done', 'failed', 'awaiting-pr'].includes(action.status) || task.executions.some(e => e.active))) return deny('Planner cannot assert execution or completion facts');
    if (ctx.source === 'reconcile' && action.status !== task.desiredStatus) return deny('Transition does not match reconstructed facts');
    if (action.status === 'ready' && task.blocked) return deny('Task has unresolved dependencies or missing acceptance criteria');
    // The label would carry the Factory's own identity, which the runtime refuses as a grant (READY_ACTOR_NOT_AUTHORIZED, software-factory#109).
    if (action.status === 'ready' && ctx.readyIsGrant && !hasReadyGrant(task.issue, config.manager.trustedActors)) return deny('harness:ready is a person\'s grant in this repository; only an authorized person applies it');
  }
  // A size split replaces its origin once every part exists (SF #315); a closing merge still wins.
  const replaced = !!task.splitParts && !task.hasOpenPR;
  if (action.kind === 'close_issue' && (ctx.source !== 'reconcile' || !task.hasClosingMerge && !replaced && !task.dokuAbandoned || task.executions.some(e => e.active))) return deny('Closing requires a verified native closing link to a merged PR, or a complete size split, and no active execution');
  if (['start_worker', 'retry_worker'].includes(action.kind)) {
    if (!config.workers.test.enabled && !(config.workers.coding && config.workers.coding.enabled)) return deny('All workers disabled');
    // An ops run (software-factory#579) starts directly: it passes every block reconstruct names as passable for it, the open
    // pull request limit and the overlap hold.
    const ops = (!!task.opsRun || task.reworkable && task.reworkCause === 'ops') && !!task.opsUnblocked;
    if (task.blocked && !ops || task.issue.body.length > 20000) return deny('Task is blocked or exceeds worker input limit');
    // The parts of its size split replace the task; a part that builds on another waits until that one is done (SF #315).
    if (task.splitParts || task.splitPending) return deny('Task was split into smaller tasks that replace it');
    if (task.waitsForPart) return deny(`Size split part waits for the part it builds on: #${task.waitsForPart}`);
    if (task.stackWaits) return deny(`Stack part waits for #${task.stackWaits} of the same stack (one part at a time)`);
    if (task.executions.some(e => e.active)) return deny('Task already has an active or uncertain execution');
    // A rework continues the task's own published attempt; that pull request is replaced, not a competing implementation.
    const rework = action.kind === 'retry_worker' && task.reworkable;
    if (task.hasClosingMerge || task.hasOpenPR && !rework) return deny('Task already has implementation PRs');
    if (budget.activeWorkers >= config.execution.maxParallelWorkers) return deny('Maximum parallel workers reached');
    // A rework continues a task's own open pull request, so it adds none (execution.maxOpenPullRequests).
    const prLimit = config.execution.maxOpenPullRequests;
    if (prLimit !== undefined && !rework && !ops && budget.openPullRequests !== undefined && budget.openPullRequests >= prLimit) return deny(openPullRequestsReason);
    // Files another open pull request or a running task occupies (execution.overlapCheck); a rework continues its own pull request.
    if (ctx.overlapHold && !rework && !ops && action.kind === 'start_worker') return deny(ctx.overlapHold);
    // A start the runtime refused is not repeated until something it depends on changed (software-factory#53).
    if (task.refusal?.waiting) return deny(`Runtime refused the last start (${task.refusal.code}); waiting for a new grant, a policy or configuration change, or until ${task.refusal.until}`);
    // A run beyond the Claude subscription's daily cap waits for a person's approval of exactly that run (SF #330).
    if (task.subscriptionApproval && !task.subscriptionApproval.approved) return deny('Subscription approval required: the daily cap of the Claude subscription is reached; waiting for /harness approve');
    if (action.kind === 'retry_worker') {
      // A rework of a revised task continues the attempt at the earlier text whose pull request is still open (#188 step 5).
      const source = task.latest ?? (rework ? task.reworkFrom : undefined);
      // An ops run of a task without a pull request (software-factory#579) continues from whatever the latest attempt was.
      const opsRun = !!task.opsRun;
      if (!source?.result || !rework && !opsRun && !['failed', 'cancelled'].includes(source.result.status)) return deny('No failed execution to retry');
      // A conflict rework uses no attempt; reconstruct bounds it by maxConflictReworks.
      if (task.attemptsUsed >= task.attemptLimit && !(rework && (task.reworkCause === 'conflict' || task.reworkCause === 'ops')) && !opsRun) return deny('Maximum retries reached');
      if (action.attempt !== task.nextAttempt) return deny('Retry proposal is not bound to the next concrete attempt');
    } else {
      if (task.latest) return deny('Current task version already executed; use retry for failures or revise the task');
      // Where ready is a person's grant, a start without the label is refused by the runtime every time (SF #319): don't propose it.
      // An approved run beyond the subscription cap continues the held execution, whose grant carries over (SF #330).
      if (ctx.readyIsGrant && !task.subscriptionApproval?.approved && !hasReadyGrant(task.issue, config.manager.trustedActors)) return deny('Awaiting a person\'s grant: harness:ready is missing');
      // Zero, unless starts of this task version were refused before: their numbers stay taken.
      if (action.attempt !== task.nextAttempt) return deny('Initial execution must use the next free attempt number');
    }
  }
  if (action.kind === 'cancel_worker' && !task.executions.some(e => e.orphaned || e.active && e.timedOut && (e.run || e.runtime))) return deny('No timed out or orphaned workflow to cancel');
  if (action.kind === 'create_followup') {
    if (!action.followup) return deny('Follow-up details are required');
    if (budget.newIssues >= config.execution.maxNewIssues) return deny('Maximum new issues per run reached');
    // Follow-ups answer what an attempt found. A task that has not run, or whose run failed for reasons outside the
    // task, is started or retried itself; a copy would only compete for the same worker slot (software-factory#93).
    // A risk split before the run (SF #210): the planner judged the task text and the Factory writes its two parts.
    const plannedSplit = ctx.source === 'planner' && !task.latest && !action.followup.expandsScope && (action.followup.key.startsWith(riskSplitKeyPrefix) &&
      config.merge.risk.enabled && config.merge.risk.mode === 'enforce' || action.followup.key.startsWith(sizeSplitKeyPrefix) && config.autonomy.splitTasks !== false);
    const sizePart = action.followup.key.startsWith(sizeSplitKeyPrefix);
    if (sizePart && config.autonomy.splitTasks === false) return deny('Size splits are switched off (autonomy.splitTasks)');
    if (!plannedSplit && (!task.latest?.result || !['blocked', 'success'].includes(task.latest.result.status))) return deny('Follow-ups require a finished attempt that reported blocked or success; start or retry the task itself');
    // An open pull request still delivers the task; a follow-up written now copies work that is about to be merged (controla#103).
    if (task.hasOpenPR) return deny('Task has an open pull request; follow-ups wait until it is merged or closed');
    // The remaining parts of a size split that a previous run began (its new-issue budget ran out) complete it.
    const continuesSplit = sizePart && !!task.splitPending && task.openFollowups.every(n => task.splitPending!.includes(n));
    if (task.openFollowups.length && !continuesSplit && !budget.followupOrigins?.includes(task.issue.number)) return deny(`Task already has open follow-ups: ${task.openFollowups.map(n => `#${n}`).join(', ')}`);
    if (action.followup.expandsScope) {
      const scope = permission(config, 'expand_scope');
      if (scope === 'deny') return deny('Scope expansion forbidden');
      if (scope === 'approval' && !ctx.approved) return decide('approval', 'Scope expansion needs approval for this action');
    }
  }
  if (action.kind === 'prioritize' && !action.priority) return deny('Priority is required');
  if (action.kind === 'approve_task' && (task.blocked || task.hasOpenPR || task.hasClosingMerge || task.latest?.result?.status === 'success' || task.executions.some(e => e.active))) return deny('Task cannot be made ready');
  const rule = permission(config, action.kind);
  if (rule === 'deny') return deny(`Policy forbids ${action.kind}`);
  if (rule === 'approval' && !ctx.approved) return decide('approval', 'Maintainer approval required for this exact action and task version');
  return decide('allow', ctx.approved ? 'Concrete action approved by a repository maintainer' : 'Permitted by configured autonomy policy');
}
