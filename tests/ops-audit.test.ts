import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { loadOpsAudit, opsAuditActions, parseOpsAuditQuery, recordOpsAudit, type NewOpsAuditEntry, type OpsAuditEntry, type OpsAuditQuery } from '../src/runtime/ops-audit.js';
import { runtimeServer, type RuntimeBinding } from '../src/runtime/server.js';
import type { RuntimeStore } from '../src/runtime/store.js';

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
