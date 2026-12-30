import type { HarnessEvent } from '../state/events.js';
import { admissionRejectedSummary, clearableRefusals } from '../state/reconstruct.js';
import { subscriptionApprovalCode } from '../state/subscription-approval.js';
import { chatgptBusyCode, providerHoldCode } from './provider-hold.js';
import { opsOrdered } from './coding-context.js';

/**
 * Refused orders of the ops agent (software-factory#1167): what a refusal code means in plain German, and what the task's log says
 * about the orders that were refused since its last real run.
 */

/** `person`: only a person can solve it (the start grant is missing or withdrawn). */
interface RefusalText { why: string; action: string; person?: boolean }
const readyAgain = 'Eine Person mit Schreibrecht muss die Aufgabe prüfen und das Label `harness:ready` entfernen und neu setzen.';
const managedAgain = 'Eine Person mit Schreibrecht muss die Aufgabe prüfen und das Label `harness:managed` entfernen und neu setzen.';
const texts: Record<string, RefusalText> = {
  OPS_ORDER_SOURCE_UNLINKED: { why: 'Der Lauf wurde abgelehnt, weil der genannte Versuch nicht die Quelle des offenen Pull Requests ist.',
    action: 'Die Verknüpfung von Aufgabe, Versuch und Pull Request muss geklärt werden, bevor ein neuer Lauf starten kann.' },
  READY_APPROVAL_REQUIRED: { why: 'Der Lauf wurde abgelehnt, weil die Startfreigabe der Aufgabe fehlt.', action: readyAgain, person: true },
  READY_CONTENT_CHANGED: { why: 'Der Lauf wurde abgelehnt, weil der Aufgabentext nach der Freigabe ohne Schreibrecht geändert wurde.', action: readyAgain, person: true },
  READY_ACTOR_NOT_AUTHORIZED: { why: 'Der Lauf wurde abgelehnt, weil das Freigabe-Label von einem Konto ohne Freigaberecht stammt.', action: readyAgain, person: true },
  READY_APPROVAL_CHANGED: { why: 'Der Lauf wurde abgelehnt, weil sich die Startfreigabe seit dem früheren Versuch geändert hat.', action: readyAgain, person: true },
  READY_APPROVAL_REVOKED: { why: 'Der Lauf wurde abgelehnt, weil die Startfreigabe zurückgezogen wurde.', action: readyAgain, person: true },
  MANAGED_GRANT_REQUIRED: { why: 'Der Lauf wurde abgelehnt, weil die Startfreigabe der Aufgabe fehlt.', action: managedAgain, person: true },
  MANAGED_CONTENT_CHANGED: { why: 'Der Lauf wurde abgelehnt, weil der Aufgabentext nach der Freigabe ohne Schreibrecht geändert wurde.', action: managedAgain, person: true },
  MANAGED_ACTOR_NOT_AUTHORIZED: { why: 'Der Lauf wurde abgelehnt, weil das Freigabe-Label von einem Konto ohne Freigaberecht stammt.', action: managedAgain, person: true },
};
export function refusalText(code: string): RefusalText {
  return texts[code] ?? { why: `Der Lauf wurde mit dem Code ${code} abgelehnt.`, action: 'Die Ursache zu diesem Code muss geklärt werden.' };
}

/** A provider limit or a release switch that is under way: the Factory resumes on its own, never a dead end. */
export const waitingRefusal = (code: string) => [providerHoldCode, chatgptBusyCode, subscriptionApprovalCode, ...clearableRefusals].includes(code);

/** The executions whose start the runtime refused or held: no run of the task. */
export function refusedExecutions(events: HarnessEvent[]): Set<string> {
  return new Set(events.flatMap(({ data }) => data.type === 'admission_rejected' || data.type === 'dispatch_refused' ? [data.executionId]
    : data.type === 'result' && (data.result.status === 'cancelled' && data.result.summary.startsWith(admissionRejectedSummary)
      || data.result.status === 'failed' && data.result.error === subscriptionApprovalCode) ? [data.result.executionId] : []));
}

export interface OpsRefusal {
  /** The code of the latest refused order. */
  code: string;
  /** The orders refused with this code since the last real run. */
  count: number;
  /** The latest refused order (its review key). */
  order: string;
  /** No newer order followed it: the task's latest order is the refused one. */
  latest: boolean;
}
/**
 * The refused ops orders since the task's last real run: an order followed by its `ops_order_refused` event (the Manager could not
 * start it) or by a run whose start the runtime refused. One order counts once. Undefined where none was refused.
 */
export function opsRefusalOf(events: HarnessEvent[], version: string | undefined): OpsRefusal | undefined {
  const refused = refusedExecutions(events), codes = new Map<string, string>();
  const errors = new Map(events.flatMap(({ data }) => data.type === 'result' || data.type === 'admission_rejected'
    ? [data.type === 'result' ? [data.result.executionId, data.result.error] as const : [data.executionId, data.code] as const] : []));
  let order: string | undefined;
  const set = (key: string, code: string) => { codes.delete(key); codes.set(key, code); };
  for (const { data } of events) {
    if (data.type === 'ops_run_requested' || data.type === 'merge_changes_requested' && data.cause === 'ops') order = data.reviewKey;
    else if (data.type === 'ops_order_refused') set(data.reviewKey, data.code);
    else if (data.type === 'intent') {
      const id = data.input.executionId;
      if (!refused.has(id)) codes.clear();
      else if (data.input.taskVersion === version && opsOrdered(data.input)) set(order ?? id, errors.get(id) ?? 'UNKNOWN');
    }
  }
  const last = [...codes].at(-1);
  if (!last) return undefined;
  const [key, code] = last;
  return { code, count: [...codes.values()].filter(c => c === code).length, order: key, latest: order === undefined || order === key };
}
