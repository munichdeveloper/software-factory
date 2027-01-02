/**
 * The ops audit log (software-factory#802): an append-only record of everything the ops agent does when it steps in, one entry per
 * action (an order, a dead end, a write to GitHub) and per result of a run it ordered. Read through GET /v1/ops-audit.
 * Entries are only ever inserted, never changed. A failed write never fails the action itself.
 * `ops-decision` (software-factory#1214) also records why the agent decided, and is kept longer.
 */
import { maskSecrets } from './ops-agent.js';

export const opsAuditActions = ['ops-run-ordered', 'ops-rework-ordered', 'order-failed', 'conflict-run', 'dead-end', 'issue-created', 'issue-updated', 'issue-commented',
  'issue-closed', 'collective-issue', 'ops-run-result', 'ops-action', 'ops-decision'] as const;
export type OpsAuditAction = typeof opsAuditActions[number];
/** Entries older than this are removed; decisions (`ops-decision`) only after opsDecisionRetentionDays. */
export const opsAuditRetentionDays = 90, opsDecisionRetentionDays = 365;
export const opsAuditMaxDays = 90, opsAuditDefaultDays = 7, opsAuditMaxLimit = 500, opsAuditDefaultLimit = 200;
/** The hang context is stored cut at this many characters; the run summary of a result at opsAuditSummaryMax. */
export const opsAuditContextMax = 2000, opsAuditSummaryMax = 1500;

export interface NewOpsAuditEntry {
  at: string; repository: string; issueNumber: number | null; prNumber: number | null; action: OpsAuditAction;
  /** One sentence, German. */
  summary: string; details: Record<string, unknown>; itemKey: string | null; executionId?: string | null;
}
export interface OpsAuditEntry extends Omit<NewOpsAuditEntry, 'executionId'> { id: number; executionId: string | null }
export interface OpsAuditQuery { since: Date; repository: string | null; issue: number | null; action: OpsAuditAction | null; limit: number; before: number | null }
export interface OpsAuditWriteStore { opsAuditAdd?(entry: NewOpsAuditEntry): Promise<void> }
export interface OpsAuditReadStore { opsAuditList(query: OpsAuditQuery): Promise<OpsAuditEntry[]> }

/** Writes an entry; a failure is logged with its own code and never thrown. */
export async function recordOpsAudit(store: OpsAuditWriteStore, entry: NewOpsAuditEntry, log: (line: Record<string, unknown>) => void = line => console.log(JSON.stringify(line))): Promise<void> {
  try { await store.opsAuditAdd?.(entry); }
  catch { try { log({ event: 'factory-ops-audit-failed', code: 'AUDIT_NOT_WRITTEN', repository: entry.repository, action: entry.action }); } catch { /* logging must not fail the action */ } }
}
/** A run's summary is untrusted text: marked and cut. */
export const untrustedSummary = (text: string) => ({ untrusted: true, text: text.slice(0, opsAuditSummaryMax).replace(/[\uD800-\uDBFF]$/, '') });
/** Text kept in the log at most `max` characters long. */
export const cut = (text: string, max: number) => text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

/** One decision of the ops agent: to resolve an obstacle itself or to ask a person. The texts come from a run. */
export interface OpsDecision {
  at: string; repository: string; issueNumber: number | null; prNumber: number | null; itemKey: string | null; executionId?: string | null;
  /** Fixed key of the decision; the entry of its later outcome refers to it. */
  decisionKey: string;
  occasion: string; optionsConsidered: string[]; choice: string; reason: string; rule: 1 | 3; ruleReason: string;
  /** 0 if free of charge, null if unknown. */
  costEur: number | null; rollback: string;
}
/** At most this many of the options considered are kept. */
export const opsDecisionOptionsMax = 10;
// Masked before it is cut, so that the cut cannot leave part of a secret that no pattern matches anymore.
const untrustedMasked = (text: string) => untrustedSummary(maskSecrets(text));
const decisionEntry = (d: Pick<OpsDecision, 'at' | 'repository' | 'issueNumber' | 'prNumber' | 'itemKey' | 'executionId'>, summary: string, details: Record<string, unknown>): NewOpsAuditEntry =>
  ({ at: d.at, repository: d.repository, issueNumber: d.issueNumber, prNumber: d.prNumber, action: 'ops-decision', summary, details, itemKey: d.itemKey, executionId: d.executionId ?? null });
export function opsDecisionEntry(d: OpsDecision): NewOpsAuditEntry {
  return decisionEntry(d, `Entscheidung des Ops-Agenten nach Regel ${d.rule}.`, { kind: 'decision', decisionKey: d.decisionKey, occasion: untrustedMasked(d.occasion),
    optionsConsidered: d.optionsConsidered.slice(0, opsDecisionOptionsMax).map(untrustedMasked), choice: untrustedMasked(d.choice), reason: untrustedMasked(d.reason),
    rule: d.rule, ruleReason: untrustedMasked(d.ruleReason), costEur: d.costEur, rollback: untrustedMasked(d.rollback), outcome: null });
}
/** The later outcome of a decision: a further entry, the decision's own entry stays as it is. */
export function opsDecisionOutcomeEntry(o: Pick<OpsDecision, 'at' | 'repository' | 'issueNumber' | 'prNumber' | 'itemKey' | 'executionId' | 'decisionKey'> & { outcome: string }): NewOpsAuditEntry {
  return decisionEntry(o, 'Ergebnis einer Entscheidung des Ops-Agenten.', { kind: 'outcome', decisionKey: o.decisionKey, outcome: untrustedMasked(o.outcome) });
}

export type OpsAuditParse = { ok: true; query: OpsAuditQuery } | { ok: false; code: 'INVALID_DAYS' | 'INVALID_REPOSITORY' | 'INVALID_ISSUE' | 'INVALID_ACTION' | 'INVALID_LIMIT' | 'INVALID_BEFORE' };
const integer = (text: string | null, min: number, max: number): number | null => text !== null && /^\d{1,9}$/.test(text) && Number(text) >= min && Number(text) <= max ? Number(text) : null;
export function parseOpsAuditQuery(query: URLSearchParams, now = new Date()): OpsAuditParse {
  const maxDays = query.get('action') === 'ops-decision' ? opsDecisionRetentionDays : opsAuditMaxDays;
  const days = query.has('days') ? integer(query.get('days'), 1, maxDays) : opsAuditDefaultDays;
  if (days === null) return { ok: false, code: 'INVALID_DAYS' };
  const repository = query.get('repository');
  if (query.has('repository') && !(repository && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repository))) return { ok: false, code: 'INVALID_REPOSITORY' };
  const issue = query.has('issue') ? integer(query.get('issue'), 1, 2147483647) : null;
  if (query.has('issue') && issue === null) return { ok: false, code: 'INVALID_ISSUE' };
  const action = query.get('action');
  if (query.has('action') && !(opsAuditActions as readonly string[]).includes(action ?? '')) return { ok: false, code: 'INVALID_ACTION' };
  const limit = query.has('limit') ? integer(query.get('limit'), 1, opsAuditMaxLimit) : opsAuditDefaultLimit;
  if (limit === null) return { ok: false, code: 'INVALID_LIMIT' };
  const before = query.has('before') ? integer(query.get('before'), 1, 999999999) : null;
  if (query.has('before') && before === null) return { ok: false, code: 'INVALID_BEFORE' };
  return { ok: true, query: { since: new Date(now.getTime() - days * 86400000), repository, issue, action: action as OpsAuditAction | null, limit, before } };
}
/** The entries newest first; `nextBefore` is the id to pass as `before` for the next page, null on the last page. */
export async function loadOpsAudit(store: OpsAuditReadStore, query: OpsAuditQuery, now = new Date()): Promise<{ generatedAt: string; from: string; entries: OpsAuditEntry[]; nextBefore: number | null }> {
  const rows = await store.opsAuditList({ ...query, limit: query.limit + 1 });
  const entries = rows.slice(0, query.limit);
  return { generatedAt: now.toISOString(), from: query.since.toISOString(), entries, nextBefore: rows.length > query.limit ? entries.at(-1)!.id : null };
}
