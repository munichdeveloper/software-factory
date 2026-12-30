import type { Config } from '../config/index.js';
import { startedTextBlockSuffix, type Task } from '../state/reconstruct.js';
import { hasReadyGrant } from '../state/lifecycle.js';
import { routeNoteEn } from '../llm/router.js';
import { usageNoteEn } from '../runtime/usage.js';
import { protectedPathBlockPrefix } from '../state/protected-paths.js';
import { harnessRequestLimits, requestLimitBlockSuffix } from '../runtime/coding-contract.js';
import { subscriptionApprovalId, subscriptionApprovalLine } from '../state/subscription-approval.js';
import { chatgptBusyCode, chatgptBusyReason } from '../runtime/provider-hold.js';

export const statusMarker = '<!-- software-factory:status -->';
/** Shown while the issue's text differs from the one the task was started with (state/frozen-text.ts). */
export const textRevisedLine = 'Textänderung nicht übernommen, bitte neue Aufgabe anlegen.';
/** A task that has run keeps its text: a change is a new task. */
const newTask = 'create a new task with the changed text and close this one';

/** The worker's own words, reduced to inert plain text: no markup, links, mentions or references that GitHub would act on. */
function quoted(text: string): string {
  const plain = text.replace(/[<>`*_~|[\]()!]/g, ' ').replace(/https?:\/\/\S+/gi, ' ').replace(/[@#]/g, ' ').replace(/\s+/g, ' ').trim();
  return plain.length > 700 ? `${plain.slice(0, 700)} …` : plain;
}
const validationReasons: Record<string, string> = {
  CHECK_FAILED: 'at least one check failed', NO_PUBLISHABLE_CHANGES: 'the worker produced no changes', UNSUPPORTED_PROJECT: 'this project type is not supported by the validation',
  VALIDATION_SETUP_FAILED: 'the validation environment could not be set up', SOURCE_CHANGED: 'the checks modified the source files', CHECKS_COMPLETED: 'all checks completed', DOCS_ONLY: 'only documentation changed, no install, test or build needed',
  TEST_INFRASTRUCTURE_FAILED: 'the test infrastructure did not work (the services.postgres database did not start, or the browser setup (`browser-install`) or launch failed, or a check ran into its time limit without a failed test or a program was missing); no rework is started, fix the validation plan or runner and retry',
};

/**
 * Why the last run ended blocked, and what exactly a person has to do about it.
 * Facts come from the broker (its bound validation report and the status line it appends to the summary).
 * The worker's own explanation is repeated as inert, clearly marked text, never as fact.
 */
function blocked(task: Task, repository: string, config: Config): { state: string[]; needs: string } {
  const result = task.latest!.result!, validation = task.latest!.runtime?.validation;
  // The broker appends this line only together with a validation reference it created itself.
  const brokerLine = result.artifacts.some(a => a.startsWith('urn:sf-validation:'))
    ? result.summary.match(/\nOriginal model status: ([a-z_]+)\. Independent automated validation: ([a-z]+)\. Manual acceptance is not implied\.$/) : null;
  const model = brokerLine?.[1], verdict = validation?.status ?? brokerLine?.[2];
  const own = quoted(brokerLine ? result.summary.slice(0, brokerLine.index) : result.summary);
  const state: string[] = [];
  const again = `if the task has to change, ${newTask}`;
  let needs: string;
  if (verdict && verdict !== 'passed') {
    const failed = validation?.failed.map(c => `\`${c.name}\`${c.exitCode === null ? '' : ` (exit code ${c.exitCode})`}`) ?? [];
    state.push(`**Blocked because the independent validation ${verdict === 'failed' ? 'failed' : `ended as \`${verdict}\``}**${validation ? `: ${validationReasons[validation.reason] ?? validation.reason}` : ''}.`);
    if (failed.length) state.push(`Failed checks: ${failed.join(', ')}.`);
    // Program output, repeated as inert plain text in a code-free quotation (last lines of each failed check).
    for (const entry of validation?.outputs?.slice(0, 3) ?? []) state.push('', `Last output of \`${entry.name}\` (unverified program output):`, ...entry.output.split('\n').slice(-50).map(line => `> ${quoted(line)}`.trimEnd()));
    if (validation) state.push(`Validation run: https://github.com/${repository}/actions/runs/${validation.runId}`,
      // The job log carries the verdict and the last lines of each failed check; the complete output of each check is uploaded as a separate artifact of that run.
      `Complete output of the checks: download the artifact \`coding-validation-logs-${task.latest!.input.executionId}\` in the "Artifacts" section at the bottom of that run page (one log file per check, kept for 7 days).`);
    state.push(model === 'success' ? 'The worker itself reported success; it could not run these checks in its isolated environment.' : `The worker itself reported \`${model ?? 'blocked'}\`.`);
    needs = `${task.reworkable ? '' : config.execution.rework && task.attemptsUsed > 1 ? `The automatic rework attempts are used up (${task.attemptsUsed} of ${task.attemptLimit} attempts). ` : 'The Factory does not repair a failed validation on its own in this installation. '}Either fix the failing checks in the draft pull request and merge it yourself; ${again}.`;
  } else {
    state.push(`**Blocked because the worker itself stopped**${verdict === 'passed' ? ', although the independent validation passed' : ''}. It did not consider the task complete.`);
    needs = `Read the worker's explanation below. If its changes are acceptable, continue in the draft pull request yourself; ${again}.`;
  }
  if (own) state.push('', 'The worker\'s own explanation (unverified, repeated as plain text):', `> ${own}`);
  return { state, needs };
}

/**
 * Where a managed task stands in the Factory's queue, the same fact the status comment states in words
 * (the queue view of the broker, software-factory-monitor).
 */
export const queueStages = ['starting', 'running', 'awaiting-approval', 'awaiting-subscription-approval', 'queued', 'awaiting-grant', 'retry', 'refused', 'blocked', 'awaiting-pr', 'failed', 'closed'] as const;
export type QueueStage = typeof queueStages[number];
export type StatusContext = { repository: string; readyIsGrant: boolean; rejection?: string; queued?: boolean;
  /** The task waits because the repository holds its limit of open Factory pull requests (execution.maxOpenPullRequests). */
  prLimit?: { open: number; max: number };
  /** The task waits for files another open pull request or running task occupies (execution.overlapCheck): the reason, e.g. `wartet auf #412 (gleiche Dateien: a.ts)`. */
  overlapHold?: string;
  /** Why the last reconciliation did not start this startable task (software-factory#313), a fixed code. */
  hold?: string;
  /** The provider hold's reason where the runtime refused the start with PROVIDER_HOLD (SF #393), the Factory's own text. */
  providerHold?: string };
/** The reason a start waits for the open pull request limit, in the queue's words. */
export const prLimitText = (l: { open: number; max: number }) => `wartet: ${l.open} offene Factory-PRs, Grenze ${l.max}`;
/** What a hold means, in the status comment's words; unknown codes are named as they are. */
const holdReasons: Record<string, string> = {
  PLANNER_NOT_PROPOSED: 'the planner did not propose this task for a start',
  PLANNER_HELD: 'the planner held it back for its current text',
  START_NOT_EXECUTED: 'the start was allowed but did not happen',
  START_FAILED: 'the start failed with an error',
  TASK_CHANGED_DURING_START: 'the task changed while it was being started; it is offered again with its current text',
  RECONCILIATION_ABORTED: 'the reconciliation stopped early after an error in another action',
  STALE_PROPOSAL: 'the planner proposed it for an older text or attempt',
  ACTION_LIMIT_REACHED: 'the reconciliation reached its action limit (manager.maxActions)',
  APPROVAL_REQUIRED: 'the start needs a maintainer approval of this exact action',
  POLICY_DENIED: 'the autonomy policy did not allow the start',
};
/**
 * The one readable comment of a managed task: what the Factory is doing with it, why it is not progressing and what
 * exactly it needs from a person. Lifecycle facts, fixed codes and links come from the Factory's own records. Worker
 * text appears only as an inert, marked quotation. The comment is not part of the journal and is never read back as state.
 */
export function statusComment(task: Task, config: Config, context: StatusContext): string {
  return statusView(task, config, context).body;
}
/**
 * The status comment together with whether the task waits for nothing but a person's `harness:ready` grant. That flag
 * is the same fact the comment states, so a notice about the wait (software-factory#127) can never contradict it.
 */
export function statusView(task: Task, config: Config, context: StatusContext): { body: string; awaitsGrant: boolean; stage: QueueStage; reason?: string } {
  const running = task.executions.find(e => e.active && e.runtime?.status === 'running' && e.runtime.phase !== 'awaiting-approval') ?? task.executions.find(e => e.active && e.run);
  const waiting = task.executions.some(e => e.active && e.runtime?.phase === 'awaiting-approval');
  const result = task.latest?.result;
  const prLinks = (result?.artifacts ?? []).filter(a => /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+$/.test(a));
  const grant = 'An authorized person applies the label `harness:ready`. Nothing else is missing; the run starts on the next reconciliation.';
  let state: string[], needs = 'Nothing.', awaitsGrant = false, stage: QueueStage = 'queued', reason: string | undefined;
  // A refusal of this reconciliation, or one recorded earlier that still holds.
  const rejection = context.rejection ?? (task.refusal?.waiting ? task.refusal.code : undefined);
  if (task.issue.state === 'closed') { state = ['The task is closed.']; stage = 'closed'; }
  else if (task.executions.some(e => e.ambiguous)) { stage = 'starting'; state = ['A start was sent and its outcome is not known yet. The Factory keeps resolving it and starts nothing else for this task meanwhile.']; }
  else if (waiting) { stage = 'awaiting-approval'; state = ['A run is waiting at the approval gate.']; needs = 'Approve or cancel the run in the SF Manager.'; }
  else if (running) { state = ['A worker is running.']; stage = 'running'; }
  else if (task.blockReason && !(result?.status === 'blocked' && task.automaticBlockCause === 'worker')) {
    state = [`**Blocked: ${task.blockReason}.**`]; stage = 'blocked';
    // A task that has run keeps its text, so no edit of it helps any more; GitHub's "blocked by" list is not part of the text.
    needs = task.blockReason.startsWith('Unresolved dependencies') ? task.issue.taskVersion
      ? `Close the issues this task depends on; an entry that is only in GitHub's "blocked by" list can also be removed there. The \`Depends on:\` line and the \`sf:meta\` block of a task that has run are not changed any more: otherwise ${newTask}.`
      : 'Close the issues this task depends on, or remove them from its `Depends on:` line, `sf:meta` block or GitHub "blocked by" list.'
      : task.issue.taskVersion && (task.blockReason.startsWith('Missing Acceptance') || task.blockReason.startsWith(protectedPathBlockPrefix) || task.blockReason.endsWith(startedTextBlockSuffix) || task.blockReason.endsWith(requestLimitBlockSuffix)) ? `The text of a task that has run is not changed any more: ${newTask}.`
      : task.blockReason.startsWith('Missing Acceptance') ? 'Add a section `## Acceptance criteria` with at least one list item to the task text.'
      : task.blockReason.startsWith(protectedPathBlockPrefix) ? 'The coding worker may not change agent instruction files, CODEOWNERS, `.gitmodules` or the Factory files the SF Manager owns (`.github/software-factory.yml`, `.github/software-factory.validation.json`). A maintainer makes that part of the change, then removes it from the task text (or moves it to a section `## Out of scope` / `## Nicht enthalten`); the task then starts normally.'
      : task.blockReason.endsWith(requestLimitBlockSuffix) ? `Shorten the task text or split it into smaller tasks: the coding request allows at most ${harnessRequestLimits.acceptanceCriteria} acceptance criteria of at most ${harnessRequestLimits.acceptanceCriterionChars} characters each and a description of at most ${harnessRequestLimits.descriptionChars} characters. The edited text is a new task version and starts again${context.readyIsGrant ? ' once `harness:ready` is applied' : ' on its own'}.`
      : task.automaticBlockCause === 'planner' && task.issue.taskVersion ? `The planner judged this task text unclear or too large for one run. Remove the label \`harness:blocked\` to continue it as it is, or ${newTask}.`
      : task.automaticBlockCause === 'planner' ? 'The planner judged this task text unclear or too large for one run. Revise the task text (a revised text is judged again), or remove the label `harness:blocked` to start it as it is.'
      : 'Remove the label `harness:blocked` when the task may continue.';
  } else if (task.loop?.waiting && !(result?.status === 'success' && !task.reworkReview)) {
    if (task.loop.kind === 'result') {
      // The last two runs ended the same way on an input that has not changed since (#675): no run starts until something changes.
      stage = 'failed'; reason = task.loop.reason;
      state = ['**Schleife erkannt.** Die letzten zwei Läufe endeten gleich, und an der Eingabe hat sich seitdem nichts geändert.', '', `Wiederholtes Ergebnis: ${quoted(task.loop.repeated)}`];
      needs = 'Nichts, die Aufgabe wartet auf eine Änderung (Basis-Commit, PR-Head, Factory-Release, Konfiguration, Abhängigkeiten oder Freigabe). Danach läuft sie im nächsten Durchlauf weiter.';
    } else {
      stage = 'retry';
      state = [`Die letzten ${task.loop.runs} Läufe endeten ohne Ergebnis. Die nächste Wiederholung wartet bis ${task.loop.until}.`];
      needs = 'Nichts; die Factory versucht es nach der Pause von selbst erneut (15 Minuten, 1 Stunde, dann 6 Stunden).';
    }
  } else if (task.subscriptionApproval && !task.subscriptionApproval.approved && !rejection) {
    // The last run ended on the Claude subscription's daily cap (SF #330); no attempt was spent.
    const { runs, max } = task.subscriptionApproval;
    stage = 'awaiting-subscription-approval';
    state = [`**Wartet auf Freigabe für einen Lauf über das Claude-Abo-Tageslimit**${runs === null ? '' : ` (${runs} von ${max} Läufen in 24 Stunden)`}. Es wurde kein Versuch verbraucht.`];
    needs = `Eine Person mit Schreibrecht gibt genau diesen einen Lauf frei: Button im SF Monitor oder dieser Kommentar am Issue: \`${subscriptionApprovalLine(subscriptionApprovalId(context.repository, task.issue.number, task.version, task.subscriptionApproval.executionId))}\``;
  } else if (rejection === chatgptBusyCode) {
    // Busy is not used up: the task stays queued until the other run releases the subscription.
    state = [`**${chatgptBusyReason}.** Die Factory startet keinen Lauf, bis es frei ist; es wird kein Versuch verbraucht.`];
    needs = 'Nichts; die Factory startet die Aufgabe von selbst, sobald der andere Lauf das Abo freigegeben hat.';
  } else if (rejection === 'PROVIDER_HOLD') {
    // Every configured provider account is used up (SF #393): the task stays queued, nothing ran and no attempt is spent.
    state = [`**${context.providerHold ?? 'Alle konfigurierten Konten erschöpft'}.** Die Factory startet keinen Lauf, bis ein Konto wieder antwortet; es wird kein Versuch verbraucht.`];
    needs = 'Nichts; die Factory fragt die Konten höchstens alle 15 Minuten mit einer kleinen Anfrage ab und startet die Aufgabe in ihrer Reihenfolge von selbst, sobald ein Konto wieder antwortet. Guthaben oder Kontingent aufzuladen beschleunigt das.';
  } else if (rejection) {
    const ready = rejection.startsWith('READY_');
    // A retry after a failed attempt says so; "ready to run" alone hid that the previous run had failed.
    const previous = result && ['failed', 'cancelled'].includes(result.status)
      ? `The last run ${result.status === 'cancelled' ? 'was cancelled' : 'failed'} (attempt ${task.attemptsUsed} of ${task.attemptLimit}). ` : '';
    awaitsGrant = ready; stage = ready ? 'awaiting-grant' : 'refused';
    state = ready ? [previous ? `${previous}**A further attempt waits only for the grant.**` : 'Ready to run. **Waiting only for the grant.**'] : [`**The runtime refused to start this task (\`${rejection}\`).** Nothing ran, so this costs no attempt.`];
    // The label is there but was applied by an account that cannot grant, typically the Factory's own App (software-factory#109).
    if (rejection === 'READY_ACTOR_NOT_AUTHORIZED' && task.issue.labels.includes('harness:ready')) state.push('', 'The label `harness:ready` on this issue was applied by an account that cannot grant a run, for example the Factory\'s own App. It does not count as a grant.');
    if (rejection === 'MANAGED_ACTOR_NOT_AUTHORIZED') state.push('', 'In this repository a person\'s `harness:managed` is the grant; this one was applied by an account that cannot grant a run.');
    needs = rejection.startsWith('MANAGED_') && rejection !== 'MANAGED_GRANT_UNSUPPORTED'
      ? 'A person with write access removes the label `harness:managed` and applies it again. Nothing else is missing; the run starts on the next reconciliation.'
      : rejection === 'READY_ACTOR_NOT_AUTHORIZED' && task.issue.labels.includes('harness:ready')
      ? 'An authorized person removes the label `harness:ready` and applies it again. Nothing else is missing; the run starts on the next reconciliation.'
      : ready ? grant : rejection === 'EXECUTOR_WRAPPER_RELEASE_MISMATCH'
      ? 'Roll this repository out to the Factory release the runtime runs, through the SF Manager. The task starts on its own afterwards.'
      : 'Check the runtime registry entry and the Factory configuration of this repository; the code above names the failed check.';
    // A refusal that still holds is not offered again on every reconciliation (software-factory#53).
    if (task.refusal?.waiting) state.push('', `The next start waits for a new grant, a changed policy or configuration, or at the latest until ${task.refusal.until}.`);
  } else if (result?.status === 'success' && task.reworkReview) {
    stage = 'retry';
    const conflict = task.reworkCause === 'conflict';
    state = [conflict ? 'Implemented and independently validated, but the pull request branch conflicts with the current base.'
      : 'Implemented and independently validated, but the independent merge review asked for changes.',
      '', conflict ? 'A conflict rework starts on its own; it continues these changes on the current base and resolves the conflicts. It uses no attempt of the task.'
        : `Attempt ${task.attemptsUsed} of ${task.attemptLimit}. A further attempt starts on its own; it continues these changes and receives the review findings.`];
    if (task.progress && task.progressExtra) state.push('', `Zusätzlicher Versuch, weil die Reviews konvergieren. Fortschritt: ${task.progress.join(' → ')} blockierende Funde.`);
    needs = conflict ? 'Nothing; the Factory resolves the merge conflicts on its own.' : 'Nothing; the Factory reworks the review findings on its own.';
  } else if (result?.status === 'success' && task.rejectedNoRework) {
    // The merge review rejected this task's own pull request and no rework is left: it does not merely wait for a merge.
    stage = 'failed'; reason = 'REVIEW_REJECTED_NO_REWORK';
    state = ['**The independent merge review rejected the pull request and no rework is left.** It will not be merged as it is.'];
    needs = 'Nothing is merging. A person decides: rework the pull request by hand, close it, or create a new task and close this one. The ops agent has been notified.';
  } else if (result?.status === 'success') { stage = 'awaiting-pr'; state = ['Implemented and independently validated.']; needs = 'Review and merge the pull request. The Factory does not merge on its own in this installation.'; }
  else if (result?.status === 'blocked') {
    ({ state, needs } = blocked(task, context.repository, config)); stage = 'blocked';
    // Same facts, different consequence: the Factory repairs this itself and needs nobody yet.
    if (task.reworkable) {
      stage = 'retry';
      state.push('', `Attempt ${task.attemptsUsed} of ${config.execution.maxRetries + 1}. A further attempt starts on its own; it continues these changes and receives the failed checks and their output.`);
      needs = 'Nothing; the Factory reworks the failed checks on its own.';
    }
  }
  else if (result?.status === 'needs_approval') { stage = 'awaiting-approval'; state = ['The last run asks for an approval before it continues.']; needs = `Read the worker's request: ${quoted(result.summary)}`; }
  else if (result) {
    const left = task.attemptsUsed <= config.execution.maxRetries, code = result.error && /^[A-Z_]{1,60}$/.test(result.error) ? ` (\`${result.error}\`)` : '';
    state = [task.latest!.infrastructure
      ? `The last run failed before the agent started${code}, while setting up the runner or workspace. Nothing of the task ran, so this costs no attempt (${task.attemptsUsed} of ${config.execution.maxRetries + 1} used).`
      : `The last run ${result.status === 'cancelled' ? 'was cancelled' : 'failed'}${code} (attempt ${task.attemptsUsed} of ${task.attemptLimit}).`];
    needs = left ? 'Nothing; the Factory retries on its own.' : `The retry limit is reached. To go on, ${newTask}.`;
    stage = left ? 'retry' : 'failed';
    if (task.reworkReview) {
      // The pull request of an earlier attempt waits for a rework: it is proposed again from that attempt.
      stage = 'retry';
      state.push('', `The pull request of an earlier attempt is still open and waits for a rework (${task.reworkCause === 'conflict' ? 'merge conflict with the base' : 'review findings'}). A further attempt starts on its own and continues that pull request.`);
      needs = 'Nothing; the Factory reworks that pull request on its own.';
    } else if (task.rejectedNoRework) {
      stage = 'failed'; reason = 'REVIEW_REJECTED_NO_REWORK';
      state.push('', '**The independent merge review rejected the open pull request of this task and no rework is left.** It will not be merged as it is.');
      needs = 'A person decides: rework the pull request by hand, close it, or create a new task and close this one. The ops agent has been notified.';
    } else if (left && task.hasOpenPR && !task.reworkable) {
      // A plain retry never starts while a pull request of the task is open, and no rework applies.
      stage = 'failed'; reason = 'RETRY_BLOCKED_BY_OPEN_PR';
      state.push('', '**No automatic retry:** a pull request of this task is open, and no rework applies to it (`RETRY_BLOCKED_BY_OPEN_PR`).');
      needs = 'Merge or close the open pull request of this task, then the Factory retries on its own; or create a new task and close this one.';
    } else if (left && context.prLimit) {
      // A plain retry adds a pull request, so it waits for the open pull request limit like a first start.
      state.push('', `The next attempt waits: ${prLimitText(context.prLimit)}. It starts after one of them is merged or closed.`);
      needs = 'Nothing; the Factory retries on its own once an open Factory pull request is merged or closed.';
    }
  } else if (task.hasOpenPR) { stage = 'awaiting-pr'; state = ['A pull request for this task is open.']; needs = 'Review and merge the pull request.'; }
  else if (context.readyIsGrant && !hasReadyGrant(task.issue, config.manager.trustedActors)) { state = ['Ready to run. **Waiting only for the grant.**']; needs = grant; awaitsGrant = true; stage = 'awaiting-grant'; }
  else if (context.prLimit) { state = [`Queued: ${prLimitText(context.prLimit)}. It starts after one of them is merged or closed.`]; }
  else if (context.overlapHold) { state = [`Queued: ${context.overlapHold}. It starts on the new base once that work has merged or closed.`]; }
  else if (context.hold && !context.queued) {
    const why = holdReasons[context.hold] ?? (context.hold.startsWith('PLANNING_') ? 'planning failed' : 'see the code');
    state = [`Startable, but **not started in the last reconciliation** (\`${context.hold}\`: ${why}). The Factory tries again on every reconciliation.`];
    needs = 'Nothing yet. If this stays for long, the broker reports it as needing attention.';
  }
  else state = [context.queued ? 'Queued: all worker slots are in use. It starts when one is free.' : 'Queued; starts on the next reconciliation.'];
  // Which agent the running or latest coding execution uses, when the model router was asked (router.coding).
  const routedRuntime = (running ?? task.latest)?.runtime, routed = routedRuntime?.route;
  const model = routed && task.issue.state === 'open' ? ['', routeNoteEn(routed.record, routed.agent, routed.accounts, routedRuntime?.usage, routedRuntime?.billing)] : [];
  // What the latest finished agent run cost, once the broker recorded its usage.
  const spent = task.latest?.runtime?.usage;
  if (spent && task.issue.state === 'open') model.push(...(model.length ? [] : ['']), usageNoteEn(spent));
  // Facts only (numbers and fixed text): the dependencies of all sources merged, and what in a metadata block was ignored.
  const extra: string[] = [];
  if (task.issue.state === 'open' && task.dependsOn.length) extra.push('', `**Dependencies** (\`Depends on:\` line, \`sf:meta\` block and GitHub "blocked by", combined): ${task.dependsOn.map(n => `#${n}`).join(', ')}.`);
  if (task.issue.state === 'open' && task.metaProblems.length) extra.push('', ...task.metaProblems.map(p => `**Ignored metadata:** ${p}.`));
  return { awaitsGrant, stage, reason, body: [statusMarker, `**Software Factory** · \`${task.desiredStatus}\``, '', ...state, ...(task.issue.state === 'open' && task.issue.textRevised ? ['', textRevisedLine] : []), ...model, ...extra, '', `**Needed from you:** ${needs}`,
    ...(prLinks.length ? ['', `**Pull request:** ${prLinks.join(', ')}`] : []),
    '', '_Kept up to date by the Factory. Editing or deleting this comment changes nothing._'].join('\n') };
}
