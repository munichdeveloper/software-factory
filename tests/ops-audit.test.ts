import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { loadOpsAudit, opsAuditActions, opsDecisionEntry, opsDecisionOutcomeEntry, parseOpsAuditQuery, recordOpsAudit, type NewOpsAuditEntry, type OpsAuditEntry, type OpsAuditQuery, type OpsDecision } from '../src/runtime/ops-audit.js';
import { runtimeServer, type RuntimeBinding } from '../src/runtime/server.js';
import { RuntimeStore } from '../src/runtime/store.js';
import type { Pool } from 'pg';

const now = new Date('2026-12-10T12:00:00Z');
const entry = (id: number, over: Partial<OpsAuditEntry> = {}): OpsAuditEntry => ({ id, at: new Date(now.getTime() - id * 3600000).toISOString(), repository: 'o/r', issueNumber: 1, prNumber: null,
  action: 'ops-run-ordered', summary: 'Lauf angeordnet.', details: {}, itemKey: 'o/r#1', executionId: null, ...over });
/** An in-memory log with the filter and paging semantics of the store's query. */
class MemoryAudit {
  rows: OpsAuditEntry[] = [];
  async opsAuditList(q: OpsAuditQuery) {
    return this.rows.filter(r => Date.parse(r.at) >= q.since.getTime() && (!q.repository || r.repository.toLowerCase() === q.repository.toLowerCase()) && (q.issue === null || r.issueNumber === q.issue)
      && (!q.action || r.action === q.action) && (q.before === null || r.id < q.before)).sort((a, b) => b.id - a.id).slice(0, q.limit);
  }
}
const parse = (text: string) => { const p = parseOpsAuditQuery(new URLSearchParams(text), now); if (!p.ok) throw new Error(p.code); return p.query; };
const codeOf = (text: string) => { const p = parseOpsAuditQuery(new URLSearchParams(text), now); return p.ok ? null : p.code; };

describe('ops audit query', () => {
  it('has defaults of 7 days and 200 entries and accepts every filter', () => {
    expect(parse('')).toEqual({ since: new Date(now.getTime() - 7 * 86400000), repository: null, issue: null, action: null, limit: 200, before: null });
    expect(parse('days=90&repository=o/r&issue=12&action=dead-end&limit=500&before=40')).toEqual({ since: new Date(now.getTime() - 90 * 86400000), repository: 'o/r', issue: 12, action: 'dead-end', limit: 500, before: 40 });
    for (const action of opsAuditActions) expect(parse(`action=${action}`).action).toBe(action);
  });
  it('refuses invalid parameters with a fixed code', () => {
    expect(codeOf('days=91')).toBe('INVALID_DAYS'); expect(codeOf('days=0')).toBe('INVALID_DAYS'); expect(codeOf('days=x')).toBe('INVALID_DAYS');
    expect(codeOf('repository=a%20b/c')).toBe('INVALID_REPOSITORY'); expect(codeOf('repository=')).toBe('INVALID_REPOSITORY');
    expect(codeOf('issue=0')).toBe('INVALID_ISSUE'); expect(codeOf('issue=-1')).toBe('INVALID_ISSUE');
    expect(codeOf('action=rm-rf')).toBe('INVALID_ACTION');
    expect(codeOf('limit=501')).toBe('INVALID_LIMIT'); expect(codeOf('limit=0')).toBe('INVALID_LIMIT');
    expect(codeOf('before=abc')).toBe('INVALID_BEFORE'); expect(codeOf('before=0')).toBe('INVALID_BEFORE');
  });
});
describe('ops decisions', () => {
  const base = { at: now.toISOString(), repository: 'o/r', issueNumber: 1, prNumber: 2, itemKey: 'o/r#1', executionId: 'run-1', decisionKey: 'decision-1' };
  const decision: OpsDecision = { ...base, occasion: 'Anlass', optionsConsidered: ['A', 'B'], choice: 'A', reason: 'Grund', rule: 1, ruleReason: 'Warum', costEur: 0, rollback: 'Zurück' };
  const untrusted = (text: string) => ({ untrusted: true, text });

  it('builds an entry with every field, the run texts marked as untrusted', () => {
    expect(opsDecisionEntry(decision)).toEqual({ at: base.at, repository: 'o/r', issueNumber: 1, prNumber: 2, itemKey: 'o/r#1', executionId: 'run-1', action: 'ops-decision',
      summary: 'Entscheidung des Ops-Agenten nach Regel 1.',
      details: { kind: 'decision', decisionKey: 'decision-1', occasion: untrusted('Anlass'), optionsConsidered: [untrusted('A'), untrusted('B')], choice: untrusted('A'), reason: untrusted('Grund'),
        rule: 1, ruleReason: untrusted('Warum'), costEur: 0, rollback: untrusted('Zurück'), outcome: null } });
    expect(opsDecisionEntry({ ...decision, rule: 3, costEur: null }).details).toMatchObject({ rule: 3, costEur: null });
  });
  it('masks credentials in every run text before cutting it', () => {
    const secret = 'not-a-real-password', text = `password=${secret}`;
    const built = opsDecisionEntry({ ...decision, occasion: text, optionsConsidered: [text], choice: text, reason: text, ruleReason: text, rollback: text });
    const outcome = opsDecisionOutcomeEntry({ ...base, outcome: text });
    expect(JSON.stringify([built, outcome])).not.toContain(secret);
    expect(built.details.reason).toEqual(untrusted('password=***'));
    const long = opsDecisionEntry({ ...decision, reason: `${'x'.repeat(1488)} ${text}`, optionsConsidered: Array<string>(12).fill('o') });
    expect((long.details.reason as { text: string }).text).toHaveLength(1500);
    expect(JSON.stringify(long)).not.toContain('password=no');
    expect(long.details.optionsConsidered).toHaveLength(10);
  });
  it('records the outcome as a further entry that refers to the decision', () => {
    expect(opsDecisionOutcomeEntry({ ...base, outcome: 'Behoben' })).toMatchObject({ action: 'ops-decision', details: { kind: 'outcome', decisionKey: 'decision-1', outcome: untrusted('Behoben') } });
  });
  it('removes decisions after 365 days and every other action after 90', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const store = new RuntimeStore({ query } as unknown as Pool), day = 86400000;
    await store.opsAuditPrune(new Date(now.getTime() - 90 * day));
    expect(query).toHaveBeenCalledWith("DELETE FROM factory_ops_audit WHERE at < CASE WHEN action='ops-decision' THEN $2::timestamptz ELSE $1::timestamptz END",
      [new Date(now.getTime() - 90 * day), new Date(now.getTime() - 365 * day)]);
  });
  it('accepts up to 365 days only when filtered to ops-decision', () => {
    expect(parse('action=ops-decision&days=365').since).toEqual(new Date(now.getTime() - 365 * 86400000));
    expect(codeOf('action=ops-decision&days=366')).toBe('INVALID_DAYS');
    expect(codeOf('days=365')).toBe('INVALID_DAYS');
    expect(codeOf('action=dead-end&days=91')).toBe('INVALID_DAYS');
  });
});
describe('ops audit list', () => {
  it('returns the entries newest first, filtered, and pages with nextBefore', async () => {
    const store = new MemoryAudit();
    store.rows = [entry(1), entry(2, { repository: 'o/other' }), entry(3, { action: 'dead-end' }), entry(4, { issueNumber: 9 }), entry(5), entry(300, { at: new Date(now.getTime() - 10 * 86400000).toISOString() })];
    const all = await loadOpsAudit(store, parse(''), now);
    expect(all.entries.map(e => e.id)).toEqual([5, 4, 3, 2, 1]); expect(all.nextBefore).toBeNull();
    expect((await loadOpsAudit(store, parse('repository=O/R'), now)).entries.map(e => e.id)).toEqual([5, 4, 3, 1]);
    expect((await loadOpsAudit(store, parse('issue=9'), now)).entries.map(e => e.id)).toEqual([4]);
    expect((await loadOpsAudit(store, parse('action=dead-end'), now)).entries.map(e => e.id)).toEqual([3]);
    expect((await loadOpsAudit(store, parse('days=30'), now)).entries.map(e => e.id)).toEqual([300, 5, 4, 3, 2, 1]);
    const first = await loadOpsAudit(store, parse('limit=2'), now);
    expect(first.entries.map(e => e.id)).toEqual([5, 4]); expect(first.nextBefore).toBe(4);
    const second = await loadOpsAudit(store, parse(`limit=2&before=${first.nextBefore}`), now);
    expect(second.entries.map(e => e.id)).toEqual([3, 2]); expect(second.nextBefore).toBe(2);
    const last = await loadOpsAudit(store, parse(`limit=2&before=${second.nextBefore}`), now);
    expect(last.entries.map(e => e.id)).toEqual([1]); expect(last.nextBefore).toBeNull();
  });
});
describe('recording', () => {
  const sample: NewOpsAuditEntry = { at: now.toISOString(), repository: 'o/r', issueNumber: 1, prNumber: null, action: 'dead-end', summary: 'x', details: {}, itemKey: null };
  it('swallows a write error and logs it with its own code', async () => {
    const log = vi.fn();
    await expect(recordOpsAudit({ opsAuditAdd: async () => { throw new Error('db down'); } }, sample, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith({ event: 'factory-ops-audit-failed', code: 'AUDIT_NOT_WRITTEN', repository: 'o/r', action: 'dead-end' });
  });
});

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))); });
describe('GET /v1/ops-audit', () => {
  it('serves the monitor and manager tokens only, filters, pages and refuses invalid parameters', async () => {
    const managerToken = 'm'.repeat(32), workerToken = 'w'.repeat(32), monitorToken = 'q'.repeat(32);
    const memory = new MemoryAudit(); memory.rows = [entry(1), entry(2), entry(3, { action: 'dead-end' })];
    const store = { opsAuditList: (q: OpsAuditQuery) => memory.opsAuditList(q) } as unknown as RuntimeStore;
    const server = runtimeServer({ managerToken, workerToken, monitorToken, bindings: [] as RuntimeBinding[], store });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test listener');
    const get = (path: string, token: string) => fetch(`http://127.0.0.1:${address.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    // The entries are dated around "now" of the real clock here, so they are recent for the default window.
    memory.rows = memory.rows.map((r, i) => ({ ...r, at: new Date(Date.now() - (i + 1) * 60000).toISOString() }));
    const ok = await get('/v1/ops-audit', monitorToken);
    expect(ok.status).toBe(200);
    const body = await ok.json() as { entries: { id: number }[]; nextBefore: number | null };
    expect(body.entries.map(e => e.id)).toEqual([3, 2, 1]); expect(body.nextBefore).toBeNull();
    expect((await get('/v1/ops-audit', managerToken)).status).toBe(200);
    expect((await get('/v1/ops-audit', workerToken)).status).toBe(401);
    expect((await get('/v1/ops-audit', 'x'.repeat(32))).status).toBe(401);
    expect(((await (await get('/v1/ops-audit?action=dead-end', monitorToken)).json()) as { entries: { id: number }[] }).entries.map(e => e.id)).toEqual([3]);
    const paged = await (await get('/v1/ops-audit?limit=2', monitorToken)).json() as { entries: unknown[]; nextBefore: number };
    expect(paged.entries).toHaveLength(2); expect(paged.nextBefore).toBe(2);
    const bad = await get('/v1/ops-audit?days=91', monitorToken);
    expect(bad.status).toBe(400); expect(await bad.json()).toEqual({ code: 'INVALID_DAYS' });
    expect(((await (await get('/v1/ops-audit?limit=501', monitorToken)).json()) as { code: string }).code).toBe('INVALID_LIMIT');
  });
});
