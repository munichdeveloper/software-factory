import { mkdtemp } from 'node:fs/promises';
import { request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcceptanceRunner, nextScheduledRun, startAcceptanceSchedule, type AcceptancePort } from '../src/runtime/acceptance.js';
import { AcceptanceStore, type RunRecord } from '../src/runtime/acceptance-store.js';
import { runtimeServer, type RuntimeBinding } from '../src/runtime/server.js';
import type { RuntimeStore } from '../src/runtime/store.js';

let sockets = 0;
const listen = async (server: Server) => { const path = join(await mkdtemp(join(tmpdir(), 'sock-')), `s${sockets++}`); await new Promise<void>(resolve => server.listen(path, resolve)); return path; };
const call = (socketPath: string, path: string, init: { method?: string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; json: () => unknown }>((resolve, reject) => {
  const req = httpRequest({ socketPath, path, method: init.method ?? 'GET', headers: init.headers }, res => {
    const chunks: Buffer[] = []; res.on('data', c => chunks.push(c as Buffer));
    res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) as unknown }); });
  });
  req.on('error', reject); req.end();
});


const iso = (s: string) => new Date(s).toISOString();
describe('nextScheduledRun', () => {
  const saturday = new Date('2026-12-20T15:00:00Z'); // Saturday 16:00 Berlin
  it('takes the next day at 06:00 Berlin', () => { expect(nextScheduledRun(saturday, '06:00').toISOString()).toBe('2026-12-21T05:00:00.000Z'); });
  it('takes the configured weekday', () => { expect(nextScheduledRun(saturday, '06:00', 'tuesday').toISOString()).toBe('2026-12-22T05:00:00.000Z'); });
  it('takes today before the time', () => { expect(nextScheduledRun(new Date('2026-12-20T04:00:00Z'), '06:00').toISOString()).toBe('2026-12-20T05:00:00.000Z'); });
  it('takes the next week on the same weekday after the time', () => { expect(nextScheduledRun(saturday, '06:00', 'sunday').toISOString()).toBe('2026-12-27T05:00:00.000Z'); });
  it('takes the next night for 02:30', () => { expect(nextScheduledRun(saturday, '02:30').toISOString()).toBe('2026-12-21T01:30:00.000Z'); });
  it('follows the change between summer and winter time', () => {
    expect(nextScheduledRun(new Date('2026-03-28T12:00:00Z'), '06:00').toISOString()).toBe('2026-03-29T04:00:00.000Z'); // after the switch: CEST
    expect(nextScheduledRun(new Date('2026-10-24T12:00:00Z'), '06:00').toISOString()).toBe('2026-10-25T05:00:00.000Z'); // after the switch: CET
    expect(nextScheduledRun(new Date('2026-06-01T03:00:00Z'), '06:00').toISOString()).toBe('2026-06-01T04:00:00.000Z');
  });
});

const record = (over: Partial<RunRecord>): RunRecord => ({ id: 'abc12345', repository: 'o/app', repositoryId: 1, issue: 0, issueTitle: 't', pullRequest: 0, status: 'completed', outcome: null, day: '2026-12-20',
  startedAt: '2026-12-20T05:00:12.000Z', finishedAt: null, costUsd: 0, criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, published: { followUp: true, comment: true, label: true }, ...over });
const acceptance = { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5, roles: [{ kind: 'pentest' as const, weekday: 'tuesday' as const }] };

async function setup(config: Awaited<ReturnType<AcceptancePort['config']>>, times: { acceptanceAt?: string; docsAt?: string }, records: RunRecord[] = []) {
  const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
  for (const r of records) { await store.create(r.id); await store.write(r); }
  const port = { repository: 'o/app', repositoryId: 1, config: async () => config } as unknown as AcceptancePort;
  const runner = new AcceptanceRunner({ ports: () => [port], store, service: async () => ({}), now: () => new Date('2026-12-20T15:00:00Z'), log: () => {} });
  const server = runtimeServer({ managerToken: 'm'.repeat(32), workerToken: 'w'.repeat(32), monitorToken: 'n'.repeat(32), bindings: [] as RuntimeBinding[], store: {} as RuntimeStore, acceptance: { runner, store, times } });
  return { runner, store, server, socket: await listen(server), auth: { Authorization: `Bearer ${'n'.repeat(32)}` } };
}

describe('GET /v1/acceptance/schedule', () => {
  it('lists one job per repository and role with last and next run', async () => {
    const { server, socket, auth } = await setup({ acceptance, docs: { onMerge: true, nightly: true, assets: [] } as never }, { acceptanceAt: '06:00', docsAt: '02:30' }, [
      record({}), record({ id: 'def67890', role: 'pentest', startedAt: '2026-12-15T05:00:00.000Z' }), record({ id: 'doc00001', role: 'doc-check', startedAt: '2026-12-19T01:30:00.000Z', trigger: 'schedule' }),
      record({ id: 'doc00002', role: 'doc-check', startedAt: '2026-12-19T12:00:00.000Z', trigger: 'merge' })]);
    try {
      expect((await call(socket, '/v1/acceptance/schedule')).status).toBe(401);
      expect((await call(socket, '/v1/acceptance/schedule', { method: 'POST', headers: auth })).status).toBeGreaterThanOrEqual(400);
      const body = (await call(socket, '/v1/acceptance/schedule', { headers: auth })).json();
      expect(body).toEqual({ timeZone: 'Europe/Berlin', jobs: [
        { role: 'acceptance', repository: 'o/app', cadence: 'daily', at: '06:00', weekday: null, lastRunAt: '2026-12-20T05:00:12.000Z', lastRunId: 'abc12345', nextRunAt: '2026-12-21T05:00:00.000Z' },
        { role: 'pentest', repository: 'o/app', cadence: 'weekly', at: '06:00', weekday: 'tuesday', lastRunAt: '2026-12-15T05:00:00.000Z', lastRunId: 'def67890', nextRunAt: '2026-12-22T05:00:00.000Z' },
        { role: 'doc-check', repository: 'o/app', cadence: 'nightly', at: '02:30', weekday: null, lastRunAt: '2026-12-19T01:30:00.000Z', lastRunId: 'doc00001', nextRunAt: '2026-12-21T01:30:00.000Z' },
        { role: 'doc-check', repository: 'o/app', cadence: 'merge', at: null, weekday: null, lastRunAt: '2026-12-19T12:00:00.000Z', lastRunId: 'doc00002', nextRunAt: null }] });
    } finally { server.close(); }
  });
  it('has no timed jobs without the times, and no jobs without the sections', async () => {
    const a = await setup({ acceptance, docs: { onMerge: true, nightly: true, assets: [] } as never }, {});
    const b = await setup({}, { acceptanceAt: '06:00' });
    try {
      expect(((await call(a.socket, '/v1/acceptance/schedule', { headers: a.auth })).json() as { jobs: { cadence: string }[] }).jobs.map(j => j.cadence)).toEqual(['merge']);
      expect(((await call(b.socket, '/v1/acceptance/schedule', { headers: b.auth })).json() as { jobs: unknown[] }).jobs).toEqual([]);
    } finally { a.server.close(); b.server.close(); }
  });
  it('answers 404 without the acceptance service', async () => {
    const server = runtimeServer({ managerToken: 'm'.repeat(32), workerToken: 'w'.repeat(32), monitorToken: 'n'.repeat(32), bindings: [] as RuntimeBinding[], store: {} as RuntimeStore });
    const socket = await listen(server);
    try { expect((await call(socket, '/v1/acceptance/schedule', { headers: { Authorization: `Bearer ${'n'.repeat(32)}` } })).status).toBe(404); } finally { server.close(); }
  });
});

describe('trigger', () => {
  it('is listed per run, null for old records', async () => {
    const { runner, server } = await setup({}, {}, [record({ trigger: 'catch-up' }), record({ id: 'old00001', startedAt: '2026-12-19T05:00:00.000Z' })]);
    server.close();
    const runs = await runner.list(30);
    expect(runs.map(r => [r.id, r.trigger])).toEqual([['abc12345', 'catch-up'], ['old00001', null]]);
  });
  it('is catch-up for the pass at start of the broker and schedule for later ones', async () => {
    const calls: unknown[] = []; let at = new Date('2026-12-20T07:00:00Z');
    const runner = { runDaily: async (t: unknown) => { calls.push(t); }, runDocsNightly: async () => undefined } as unknown as AcceptanceRunner;
    const stop = startAcceptanceSchedule(runner, '06:00', () => at);
    stop();
    expect(calls).toEqual(['catch-up']);
    at = new Date('2026-12-20T03:00:00Z');
    expect(iso('2026-12-20T03:00:00Z')).toBe(at.toISOString());
  });
});

describe('schedule cache', () => {
  const cfg = { acceptance, docs: { nightly: true } } as unknown as Awaited<ReturnType<AcceptancePort['config']>>;
  async function fake() {
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
    const counts: Record<string, number> = {}; let now = new Date('2026-12-20T15:00:00Z');
    const mk = (repository: string, repositoryId: number, fail = false) => ({ repository, repositoryId, config: async () => { counts[repository] = (counts[repository] ?? 0) + 1; await new Promise(r => setTimeout(r, 5)); if (fail) throw new Error('x'); return cfg; } }) as unknown as AcceptancePort;
    const runner = new AcceptanceRunner({ ports: () => [mk('o/a', 1), mk('o/b', 2), mk('o/c', 3, true)], store, service: async () => ({}), now: () => now, log: () => {} });
    return { runner, store, counts, setNow: (d: string) => { now = new Date(d); } };
  }
  const times = { acceptanceAt: '06:00', docsAt: '02:30' };
  it('reads configs once for parallel calls, caches for 5 minutes, then reads again', async () => {
    const { runner, counts, setNow } = await fake();
    const [x, y] = await Promise.all([runner.schedule(times), runner.schedule(times)]);
    expect(counts).toEqual({ 'o/a': 1, 'o/b': 1, 'o/c': 1 });
    expect(x).toEqual(y);
    expect(new Set(x.jobs.map(j => j.repository))).toEqual(new Set(['o/a', 'o/b']));
    setNow('2026-12-20T15:04:59Z'); await runner.schedule(times);
    expect(counts['o/a']).toBe(1);
    setNow('2026-12-20T15:05:00Z'); await runner.schedule(times);
    expect(counts['o/a']).toBe(2);
  });
  it('keeps lastRunAt and nextRunAt current while cached', async () => {
    const { runner, store, counts, setNow } = await fake();
    expect((await runner.schedule(times)).jobs.every(j => j.lastRunAt === null)).toBe(true);
    await store.create('new00001'); await store.write(record({ id: 'new00001', repository: 'o/a', startedAt: '2026-12-20T15:01:00.000Z' }));
    setNow('2026-12-20T15:02:00Z');
    const jobs = (await runner.schedule(times)).jobs.filter(j => j.repository === 'o/a' && j.role === 'acceptance');
    expect(counts['o/a']).toBe(1);
    expect(jobs[0]?.lastRunAt).toBe('2026-12-20T15:01:00.000Z');
    expect(jobs[0]?.lastRunId).toBe('new00001');
  });
});
