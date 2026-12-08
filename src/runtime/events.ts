import type { Config } from '../config/index.js';
import type { SanityAlertSink } from '../notifications/sanity-alerts.js';
import type { Snapshot } from '../types.js';
import type { EventWebhooks } from './webhooks.js';
import { admissionBackoffMinutes, clearableRefusals, rescueMarker, infrastructureFailure, reconstruct, type Execution, type Task } from '../state/reconstruct.js';

/**
 * Runtime events (docs/failure-events.md, issue #188 step 1). The broker derives them from what every reconciliation
 * already knows: a failed independent validation, a refused start, a start that runs again after a refusal, a failed run
 * and a task that no automatic step can move any more. They cost no GitHub request.
 *
 * Events carry fixed codes and numbers only, never issue text, log lines or external error messages, so they may go to
 * Slack or a webhook. Every event has a key from its type, the execution and its code: deriving it again on the next
 * reconciliation stores nothing new.
 */
export const runtimeEventTypes = ['validation_failed', 'start_refused', 'start_resumed', 'run_failed', 'rescue_started', 'attention_required', 'start_held',
  // Measurement only (conflict metrics, software-factory#516): never posted to Slack.
  'pr_conflict', 'conflict_rework_run', 'start_wait_ended'] as const;
export type RuntimeEventType = typeof runtimeEventTypes[number];
export type EventValue = string | number | boolean | null | { name: string; exitCode: number | null }[];
export interface RuntimeEvent {
  key: string; type: RuntimeEventType; issueNumber: number; taskVersion: string; executionId: string | null;
  /** When the underlying fact happened (journal or runtime time), not when the broker noticed it. */
  at: string; data: Record<string, EventValue>;
}
/** Refusals that hold for every start of a repository until its installation or the host changes. */
export const repositoryWideRefusals = new Set(['EXECUTOR_WRAPPER_RELEASE_MISMATCH', 'UNKNOWN_WORKER_DEPLOYMENT_VERSION',
  'CODING_EXECUTOR_UNAVAILABLE', 'WORKER_READINESS_FAILED', 'POLICY_MISMATCH']);
export const attentionReasons = ['retries_exhausted', 'rework_exhausted', 'blocked_without_pr', 'review_rejected'] as const;

const code = (value: string | null | undefined) => value && /^[A-Z][A-Z0-9_]{1,79}$/.test(value) ? value : null;
const resultAt = (task: Task, e: Execution) =>
  task.events.find(x => x.data.type === 'result' && x.data.result.executionId === e.input.executionId)?.at ?? e.runtime?.createdAt ?? e.at;

/** The events one reconciliation's view implies, for the current version of every open task. */
export function deriveEvents(tasks: Task[]): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const task of tasks.filter(t => t.issue.state === 'open')) {
    const n = task.issue.number, version = task.version;
    const current = task.executions.filter(e => e.input.taskVersion === version).sort((a, b) => a.attempt - b.attempt);
    const push = (type: RuntimeEventType, e: Execution | null, discriminator: string, at: string, data: Record<string, EventValue>) =>
      events.push({ key: `${type}:${e?.input.executionId ?? `${n}:${version.slice(0, 16)}`}${discriminator ? `:${discriminator}` : ''}`,
        type, issueNumber: n, taskVersion: version, executionId: e?.input.executionId ?? null, at, data });
    let refused = 0;
    for (const [i, e] of current.entries()) {
      if (e.rejected) {
        refused++;
        const at = resultAt(task, e);
        push('start_refused', e, code(e.rejected) ?? 'UNKNOWN', at, { code: code(e.rejected) ?? 'UNKNOWN', refusals: refused,
          retryAt: new Date(Date.parse(at) + admissionBackoffMinutes(refused) * 60000).toISOString(),
          repositoryWide: repositoryWideRefusals.has(e.rejected) });
        continue;
      }
      const before = current[i - 1];
      if (before?.rejected) {
        // A start before the backoff ran out followed a changed grant or policy, or a release skew that is over (concept 6.1).
        const refusedAt = resultAt(task, before), until = Date.parse(refusedAt) + admissionBackoffMinutes(refused) * 60000;
        const regranted = !!task.issue.readyAt && task.issue.readyAt > refusedAt || !!task.issue.managedAt && task.issue.managedAt > refusedAt;
        push('start_resumed', e, '', e.at, { code: code(before.rejected) ?? 'UNKNOWN', refusals: refused,
          trigger: Date.parse(e.at) >= until ? 'backoff' : clearableRefusals.includes(before.rejected) && !regranted ? 'cause_cleared' : 'manual' });
      }
      refused = 0;
      // Tier 3 of the reaction chain (concept 6.5): the rescue attempt on retryAgents after maxRetries was used up.
      if (e.input.contextReferences.includes(rescueMarker)) push('rescue_started', e, '', e.at, { tier: 3, attempt: e.attempt });
      const validation = e.runtime?.validation;
      if (validation?.status === 'failed') {
        push('validation_failed', e, '', resultAt(task, e), { reason: code(validation.reason) ?? 'UNKNOWN', steps: validation.failed,
          validationRunId: validation.runId, attempt: e.attempt,
          next: task.latest === e && task.reworkable ? task.rescueDue ? 'rescue' : 'rework' : 'none' });
      }
      if (e.result && ['failed', 'cancelled'].includes(e.result.status)) {
        push('run_failed', e, '', resultAt(task, e), { status: e.result.status, error: code(e.result.error),
          infrastructure: infrastructureFailure(e.result.error), attempt: e.attempt,
          remainingAttempts: Math.max(0, task.attemptLimit - task.attemptsUsed) });
      }
    }
    // Merge conflicts of the task's pull requests (#516): one per head and resolution; a rework's own run is counted for its cost.
    for (const ev of task.events) {
      const d = ev.data;
      if (d.type === 'merge_handover' && d.decision === 'conflict') events.push({ key: `pr_conflict:${n}:${d.head}:person`, type: 'pr_conflict', issueNumber: n, taskVersion: version,
        executionId: null, at: ev.at, data: { prNumber: d.prNumber, resolution: 'person' } });
      if (d.type === 'merge_changes_requested' && d.cause === 'conflict') events.push({ key: `pr_conflict:${n}:${d.head}:rework`, type: 'pr_conflict', issueNumber: n, taskVersion: version,
        executionId: d.executionId, at: ev.at, data: { prNumber: d.prNumber, resolution: 'rework' } });
    }
    for (const e of task.executions.filter(x => x.conflictRework && !x.rejected)) push('conflict_rework_run', e, '', e.at, { attempt: e.attempt });
    const reason = attention(task);
    if (reason === 'review_rejected' && task.rejectedHead) {
      // One event per task version and pull request head, whichever attempt published it.
      push('attention_required', null, `${reason}:${task.rejectedHead}`, task.latest ? resultAt(task, task.latest) : task.issue.updatedAt ?? new Date(0).toISOString(),
        { reason, attempts: task.attemptsUsed, error: null, head: task.rejectedHead });
    } else if (reason && reason !== 'review_rejected') push('attention_required', task.latest ?? null, reason, task.latest ? resultAt(task, task.latest) : task.issue.updatedAt ?? new Date(0).toISOString(),
      { reason, attempts: task.attemptsUsed, error: code(task.latest?.result?.error) });
  }
  return events;
}

/** Why no automatic step can move this task any more; null while the Factory can still act on its own. */
export function attention(task: Task): typeof attentionReasons[number] | null {
  const active = task.executions.some(e => e.active);
  const reason = earlierReason(task, active);
  if (reason) return reason;
  // The merge review rejected the task's own open pull request and no rework is left or running (the status comment's "no rework is
  // left"). The older reasons come first, so a task that used up its attempts keeps its reason and its escalation.
  return task.issue.state === 'open' && !active && task.rejectedNoRework && task.hasOpenPR && task.rejectedHead ? 'review_rejected' : null;
}
function earlierReason(task: Task, active: boolean): typeof attentionReasons[number] | null {
  const latest = task.latest;
  if (task.issue.state !== 'open' || active || !latest?.result) {
    // A Factory block without a pull request and without any attempt (specification, planner) also needs a person.
    return task.issue.state === 'open' && !active && blockedWithoutPr(task) ? 'blocked_without_pr' : null;
  }
  if (['failed', 'cancelled'].includes(latest.result.status) && task.attemptsUsed >= task.attemptLimit) return 'retries_exhausted';
  if (latest.result.status === 'blocked' && latest.runtime?.validation?.status === 'failed' && !task.reworkable &&
    task.attemptsUsed >= task.attemptLimit) return 'rework_exhausted';
  return blockedWithoutPr(task) ? 'blocked_without_pr' : null;
}
/** The same dead end the sanity check reports: blocked by the Factory, no pull request, not waiting for anything. */
const blockedWithoutPr = (task: Task) => task.status === 'blocked' && task.desiredStatus === 'blocked' && !task.hasOpenPR &&
  !task.blockReason?.startsWith('Unresolved dependencies') && !task.blockReason?.startsWith('Issue explicitly marked blocked');

/**
 * An event in the ops agent's inbox. `consumedAt` is null until a pass looked at it (it wakes the agent once); a consumed event stays
 * as the agent's stuck item until the observation no longer shows it.
 */
export interface OpsInboxEvent extends RuntimeEvent { id: number; repositoryId: number; repository: string; consumedAt: string | null }
export interface StoredRuntimeEvent extends RuntimeEvent { id: number; repository: string; recordedAt: string }
export interface RuntimeEventStore {
  /** Stores events not yet known by key; returns the ones that are new. */
  recordEvents(repositoryId: number, repository: string, events: RuntimeEvent[]): Promise<RuntimeEvent[]>;
  /** The ops agent's inbox (durable, consumed once): gets the newly recorded events the agent wakes up for. */
  opsInboxAdd?(repositoryId: number, repository: string, events: RuntimeEvent[]): Promise<void>;
  /** True exactly once per key and kind (Slack deduplication across reconciliations and broker restarts). */
  claimUsageAlert(key: string, kind: string): Promise<boolean>;
}

/**
 * A startable task that is not started (software-factory#313) is posted to Slack once it has been held back this long for
 * the same reason; shorter holds (one planner pass, a start that failed once) resolve on their own.
 */
export const heldAlertAfterMs = 30 * 60000;
type Held = { code: string; version: string; at: string };
/**
 * Holds of one reconciliation as events: the key names the task version and the code, so a hold that persists is stored
 * once; `since` is when this hold was first seen (kept across reconciliations, reset when the code or the text changes).
 */
export function heldEvents(tasks: Task[], holds: ReadonlyMap<number, string>, before: ReadonlyMap<number, Held>, now: Date): { events: RuntimeEvent[]; next: Map<number, Held> } {
  const events: RuntimeEvent[] = [], next = new Map<number, Held>();
  for (const task of tasks.filter(t => t.issue.state === 'open')) {
    const n = task.issue.number, held = code(holds.get(n)), earlier = before.get(n);
    if (!held) continue;
    const at = earlier?.code === held && earlier.version === task.version ? earlier.at : now.toISOString();
    next.set(n, { code: held, version: task.version, at });
    events.push({ key: `start_held:${n}:${task.version.slice(0, 16)}:${held}`, type: 'start_held', issueNumber: n, taskVersion: task.version,
      executionId: null, at, data: { code: held, since: at } });
  }
  return { events, next };
}
/** Holds by the open pull request limit or the file overlap check: waits, not holds (no alert), but measured (#516). */
export const waitCodes = ['WAITS_FOR_PR_LIMIT', 'WAITS_FOR_OVERLAP'] as const;
/**
 * A start that waited for the open pull request limit or the file overlap check, once the wait is over: the key names the task
 * version, the code and when the wait began. The waits of the previous reconciliation are kept in memory (a broker restart
 * loses a wait in progress). `waits` holds what the run evaluated: the code of a task still waiting, null for one decided
 * otherwise. A task the run did not evaluate (aborted run, failed planning, not proposed again) keeps its wait; it ends when the
 * task is evaluated and no longer waits, is closed, or has a worker or an open pull request.
 */
export function waitEvents(tasks: Task[], waits: ReadonlyMap<number, string | null>, before: ReadonlyMap<number, Held>, now: Date): { events: RuntimeEvent[]; next: Map<number, Held> } {
  const events: RuntimeEvent[] = [], next = new Map<number, Held>();
  for (const [n, earlier] of before) {
    const task = tasks.find(t => t.issue.number === n), current = waits.get(n);
    const over = !task || task.issue.state !== 'open' || task.hasOpenPR || task.executions.some(e => e.active) || (current !== undefined && current !== earlier.code);
    if (!over) { next.set(n, earlier); continue; }
    events.push({ key: `start_wait_ended:${n}:${earlier.version.slice(0, 16)}:${earlier.code}:${earlier.at}`, type: 'start_wait_ended', issueNumber: n, taskVersion: earlier.version,
      executionId: null, at: now.toISOString(), data: { code: earlier.code, since: earlier.at, waitedMs: Math.max(0, now.getTime() - Date.parse(earlier.at)) } });
  }
  for (const [n, c] of waits) {
    const task = tasks.find(t => t.issue.number === n);
    if (!task || task.issue.state !== 'open' || !c || !(waitCodes as readonly string[]).includes(c) || next.has(n)) continue;
    next.set(n, { code: c, version: task.version, at: now.toISOString() });
  }
  return { events, next };
}
/** Only facts this recent are posted: the first reconciliation after a deploy records older ones silently. */
export const notifyWithinMs = 6 * 3600000;
const attentionText: Record<typeof attentionReasons[number], string> = {
  retries_exhausted: 'alle Versuche sind aufgebraucht', rework_exhausted: 'die Validierung scheitert auch nach allen Nachbesserungen',
  blocked_without_pr: 'die Aufgabe ist ohne PR blockiert', review_rejected: 'der Merge-Review hat den PR abgelehnt und keine Nacharbeit ist übrig',
};
const refusalHint: Record<string, string> = {
  EXECUTOR_WRAPPER_RELEASE_MISMATCH: 'Der Wrapper im Repository passt nicht zum Release des Hosts; die Factory-Version über den SF Manager ausrollen.',
  UNKNOWN_WORKER_DEPLOYMENT_VERSION: 'Der Host kennt die Worker-Version nicht; Deployment der Laufzeit prüfen.',
  CODING_EXECUTOR_UNAVAILABLE: 'Der Coding-Executor ist nicht erreichbar.',
  WORKER_READINESS_FAILED: 'Die Worker sind nicht bereit.',
  POLICY_MISMATCH: 'Die Policy des Repositories passt nicht zur Laufzeit.',
};
/** The Slack text of one event: repository, issue, what happened and what the Factory does next. Fixed codes only. */
export function eventText(repository: string, e: RuntimeEvent): string {
  const issue = `https://github.com/${repository}/issues/${e.issueNumber}`;
  if (e.type === 'attention_required') {
    return `SF braucht dich: ${repository}#${e.issueNumber}\nDie Factory kommt nicht mehr automatisch weiter: ${attentionText[e.data.reason as typeof attentionReasons[number]] ?? String(e.data.reason)} ` +
      `(${String(e.data.attempts)} Versuch(e)${e.data.error ? `, letzter Fehler ${String(e.data.error)}` : ''}).\n${issue}`;
  }
  if (e.type === 'start_held') {
    return `SF startet nicht: ${repository}#${e.issueNumber}\nDie Aufgabe ist freigegeben und startbereit, wird aber seit ${String(e.data.since).slice(0, 16).replace('T', ' ')} UTC nicht gestartet. ` +
      `Grund: ${String(e.data.code)}. Die Factory versucht es bei jedem Abgleich erneut.\n${issue}`;
  }
  if (e.type === 'start_refused') {
    return `SF Starts abgelehnt: ${repository}\nCode ${String(e.data.code)}; das betrifft alle Issues des Repositories. ${refusalHint[String(e.data.code)] ?? ''}`.trim() +
      `\n${e.data.retryAt ? `Nächster Versuch frühestens ${String(e.data.retryAt).slice(0, 16).replace('T', ' ')} UTC.` : 'Die Factory prüft bei jedem Abgleich erneut und startet, sobald die Ursache behoben ist.'} Zuerst gesehen bei ${issue}`;
  }
  if (e.type === 'validation_failed') {
    const steps = Array.isArray(e.data.steps) && e.data.steps.length ? e.data.steps.map(s => `${s.name} (Exit ${s.exitCode ?? '?'})`).join(', ') : String(e.data.reason);
    return `SF Validierung fehlgeschlagen: ${repository}#${e.issueNumber}\nSchritt: ${steps}. Nächster Schritt: ${e.data.next === 'rework' ? 'Nachbesserung startet automatisch' : e.data.next === 'rescue' ? 'Rettungsversuch mit dem stärkeren Modell startet automatisch' : 'keiner automatisch'}.` +
      `\n${issue}\nValidierungslauf: https://github.com/${repository}/actions/runs/${String(e.data.validationRunId)}`;
  }
  return `SF ${e.type}: ${repository}#${e.issueNumber}\n${issue}`;
}

/**
 * Refusals of the runtime's preflight (for example EXECUTOR_WRAPPER_RELEASE_MISMATCH): they happen before an intent, so
 * no journal holds them. The preflight runs again on every reconciliation, which is how such a start resumes as soon as
 * the cause is gone (concept 6.1); `cleared` lists the starts that followed a refusal of the previous reconciliation.
 */
export function preflightEvents(tasks: Task[], refused: ReadonlyMap<number, string>, before: ReadonlyMap<number, { code: string; version: string; at: string }>, now: Date): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const task of tasks.filter(t => t.issue.state === 'open')) {
    const n = task.issue.number, refusal = code(refused.get(n)), earlier = before.get(n);
    if (refusal) events.push({ key: `start_refused:${n}:${task.version.slice(0, 16)}:${refusal}`, type: 'start_refused', issueNumber: n, taskVersion: task.version,
      executionId: null, at: earlier?.code === refusal && earlier.version === task.version ? earlier.at : now.toISOString(),
      data: { code: refusal, refusals: 1, retryAt: null, repositoryWide: repositoryWideRefusals.has(refusal), stage: 'preflight' } });
    else if (earlier && earlier.version === task.version) {
      const started = task.executions.find(e => e.input.taskVersion === task.version && !e.rejected && e.at >= earlier.at);
      if (started) events.push({ key: `start_resumed:${started.input.executionId}:cleared`, type: 'start_resumed', issueNumber: n, taskVersion: task.version,
        executionId: started.input.executionId, at: started.at, data: { code: earlier.code, refusals: 1, trigger: 'cause_cleared' } });
    }
  }
  return events;
}

/**
 * The preflight refusals to remember for the next reconciliation: this one's, plus earlier ones that no start has
 * followed yet while the task is open on the same version. A refusal can clear while the task waits for something else
 * (its grant, a slot); the start that follows later still resumes it (geschaeftsideen-web#54 kept its refusal for a day).
 */
export function pendingRefusals(tasks: Task[], pre: RuntimeEvent[], before: ReadonlyMap<number, { code: string; version: string; at: string }>) {
  const next = new Map(pre.filter(e => e.type === 'start_refused').map(e => [e.issueNumber, { code: String(e.data.code), version: e.taskVersion, at: e.at }]));
  const resumed = new Set(pre.filter(e => e.type === 'start_resumed').map(e => e.issueNumber));
  for (const [n, earlier] of before) {
    const task = tasks.find(t => t.issue.number === n);
    if (!next.has(n) && !resumed.has(n) && task?.issue.state === 'open' && task.version === earlier.version) next.set(n, earlier);
  }
  return next;
}

/** Records the events of every completed reconciliation. Never throws: events never block the Factory. */
export class RuntimeEvents {
  /** Preflight refusals of the previous reconciliation per repository (in memory: a broker restart starts over). */
  private preflight = new Map<number, Map<number, { code: string; version: string; at: string }>>();
  /** Holds of the previous reconciliation per repository, with when each was first seen (in memory, like the refusals). */
  private held = new Map<number, Map<number, Held>>();
  /** Open start waits of the previous reconciliation per repository (in memory). */
  private waiting = new Map<number, Map<number, Held>>();
  constructor(private store: RuntimeEventStore, private now: () => Date = () => new Date(), private alerts?: SanityAlertSink, private webhooks?: EventWebhooks) {}
  async observed(target: { repositoryId: number; repository: string }, config: Config, snapshot: Snapshot | undefined,
    refused: ReadonlyMap<number, string> = new Map(), holds: ReadonlyMap<number, string> = new Map(),
    waits: ReadonlyMap<number, string | null> = new Map()): Promise<RuntimeEvent[]> {
    if (!snapshot) return [];
    try {
      const tasks = reconstruct(snapshot, config, this.now());
      const pre = preflightEvents(tasks, refused, this.preflight.get(target.repositoryId) ?? new Map(), this.now());
      this.preflight.set(target.repositoryId, pendingRefusals(tasks, pre, this.preflight.get(target.repositoryId) ?? new Map()));
      const held = heldEvents(tasks, holds, this.held.get(target.repositoryId) ?? new Map(), this.now());
      this.held.set(target.repositoryId, held.next);
      const waited = waitEvents(tasks, waits, this.waiting.get(target.repositoryId) ?? new Map(), this.now());
      this.waiting.set(target.repositoryId, waited.next);
      const found = [...deriveEvents(tasks), ...pre, ...held.events, ...waited.events];
      const added = found.length ? await this.store.recordEvents(target.repositoryId, target.repository, found) : [];
      if (added.length) console.log(JSON.stringify({ event: 'factory-runtime-events', repositoryId: target.repositoryId,
        added: added.map(e => ({ type: e.type, issue: e.issueNumber, ...(e.data.code ? { code: e.data.code } : {}), ...(e.data.reason ? { reason: e.data.reason } : {}) })) }));
      // The ops agent is woken by what needs attention instead of finding it after 2 hours; it never blocks the Factory.
      const wake = added.filter(e => e.type === 'attention_required');
      if (wake.length) try { await this.store.opsInboxAdd?.(target.repositoryId, target.repository, wake); } catch { console.warn(JSON.stringify({ event: 'factory-ops-inbox-failed', repositoryId: target.repositoryId })); }
      await this.notify(target, config, added);
      await this.notifyHeld(target, config, held.events);
      return added;
    } catch {
      console.warn(JSON.stringify({ event: 'factory-runtime-events-failed', repositoryId: target.repositoryId }));
      return [];
    }
  }
  /**
   * Posts new events the configuration subscribes to (notifications.slack.events). Decision 3 of the concept: Slack is for
   * what needs a person (attention_required) and for refusals that stop a whole repository; every event stays in the
   * store and the monitor. At most once: a message lost to Slack is not repeated.
   */
  /**
   * A hold that lasted heldAlertAfterMs is posted once per task version and code, as a message that needs attention
   * (the rule notifications.slack.events.attention_required, so no new configuration key is needed).
   */
  async notifyHeld(target: { repositoryId: number; repository: string }, config: Config, held: RuntimeEvent[]) {
    const slack = config.notifications.slack, rule = slack.events.attention_required, channel = rule?.channel ?? slack.channel;
    if (!this.alerts || !slack.enabled || !rule?.enabled || !channel) return;
    for (const e of held) {
      if (this.now().getTime() - Date.parse(e.at) < heldAlertAfterMs) continue;
      if (!await this.store.claimUsageAlert(`${target.repositoryId}:${e.key}`, 'start_held')) continue;
      try { await this.alerts.post(channel, eventText(target.repository, e)); }
      catch { console.warn(JSON.stringify({ event: 'factory-runtime-event-alert-failed', repositoryId: target.repositoryId, type: e.type })); }
    }
  }
  async notify(target: { repositoryId: number; repository: string }, config: Config, added: RuntimeEvent[]) {
    // Webhooks get every new event their rule names, also the ones Slack leaves out; stale ones (first reconciliation
    // after a deploy) are only stored, as for Slack.
    const fresh = added.filter(e => this.now().getTime() - Date.parse(e.at) <= notifyWithinMs);
    try { this.webhooks?.deliver(target, config.notifications.webhooks, fresh); } catch { /* never blocks the Factory */ }
    const slack = config.notifications.slack;
    if (!this.alerts || !slack.enabled) return;
    const now = this.now().getTime();
    for (const e of added) {
      if (e.type !== 'validation_failed' && e.type !== 'start_refused' && e.type !== 'attention_required') continue;
      const rule = slack.events[e.type], channel = rule?.channel ?? slack.channel;
      if (!rule?.enabled || !channel || now - Date.parse(e.at) > notifyWithinMs) continue;
      if (e.type === 'start_refused' && (!e.data.repositoryWide ||
        !await this.store.claimUsageAlert(`${target.repositoryId}:${String(e.data.code)}:${this.now().toISOString().slice(0, 10)}`, 'start_refused'))) continue;
      try { await this.alerts.post(channel, eventText(target.repository, e)); }
      catch { console.warn(JSON.stringify({ event: 'factory-runtime-event-alert-failed', repositoryId: target.repositoryId, type: e.type })); }
    }
  }
}
