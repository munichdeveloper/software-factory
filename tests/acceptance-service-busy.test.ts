import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptanceLimits, type ServiceRequest, type ServiceResponse } from '../src/acceptance/contract.js';
import { AcceptanceRunner, type AcceptancePort, type DocsPort } from '../src/runtime/acceptance.js';
import { postWhenFree, ServiceBusyError } from '../src/runtime/acceptance-client.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';

const now = new Date('2026-12-09T05:00:00Z');
const accepted: ServiceResponse = { status: 'ok', costUsd: 0.5, files: [], answer: { outcome: 'passed', summary: 'ok', criteria: [{ criterion: 'c', result: 'passed', observed: 'seen', screenshots: [] }] } };
const checked: ServiceResponse = { status: 'doc-check', costUsd: 0.5, files: [], answer: { status: 'up-to-date', summary: 'ok', deviations: [] } };

function port(repositoryId: number, docs?: DocsPort): AcceptancePort {
  const acceptance = { url: 'https://app.example.test', maxTasksPerDay: 5,
    login: { usernameEnv: `SF_ACCEPTANCE_${repositoryId}_USERNAME`, passwordEnv: `SF_ACCEPTANCE_${repositoryId}_PASSWORD` } };
  return { repository: `o/r${repositoryId}`, repositoryId, ...(docs ? { docs } : {}),
    config: async () => ({ acceptance, ...(docs ? { docs: { onMerge: false, nightly: true, maxCostUsd: 3, assets: [{ id: 'readme', kind: 'readme' as const, audience: 'x' }] } } : {}) }),
    candidates: async () => [{ issue: { number: repositoryId, title: 'Task', body: 'body', labels: ['harness:done'] },
      pullRequest: { number: 100 + repositoryId, title: 'PR', body: '', mergedAt: new Date(now.getTime() - 86400000).toISOString(), mergeSha: 'sha' } }],
    deployed: async () => true, files: async () => ['src/a.ts'], comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 900 };
}
const docsPort: DocsPort = { head: async () => 'a'.repeat(40), archive: async () => ({ status: 'loaded', files: 1, bytes: 1 }),
  openIssues: async () => [], openPullRequests: async () => [], createIssue: async () => 500 };
const store = async () => new AcceptanceStore(await mkdtemp(join(tmpdir(), 'busy-')));

describe('busy acceptance service', () => {
  it('runs the acceptance of all repositories after a documentation check that was running', async () => {
    let busy = false, refused = 0, finishDocs = () => {};
    const docsRunning = new Promise<void>(resolve => { finishDocs = resolve; });
    let docsAccepted = () => {};
    const started = new Promise<void>(resolve => { docsAccepted = resolve; });
    // One run at a time, like the service; the first refused call lets the documentation check finish.
    const post = async (request: ServiceRequest) => {
      if (busy) { refused++; return { status: 409, body: null }; }
      busy = true;
      try {
        if (request.role !== 'doc-check') return { status: 200, body: accepted };
        docsAccepted(); await docsRunning; return { status: 200, body: checked };
      } finally { busy = false; }
    };
    const evidence = await store();
    let docsPass = Promise.resolve();
    const runner = new AcceptanceRunner({ ports: () => [port(1, docsPort), port(2)], store: evidence, now: () => now, log: () => {},
      service: async request => (await postWhenFree(() => post(request), { now: () => 0, wait: async () => { finishDocs(); await docsPass; } })).body });
    docsPass = runner.runDocsNightly();
    await started;
    await runner.runDaily();
    await docsPass;
    expect(refused).toBe(1);
    const records = await evidence.list(3, now);
    expect(records.map(r => [r.repository, r.role ?? 'acceptance', r.status]).sort()).toEqual([
      ['o/r1', 'acceptance', 'completed'], ['o/r1', 'doc-check', 'completed'], ['o/r2', 'acceptance', 'completed']]);
  });

  it('defers with service-busy and no cost when the service stays busy for the whole wait', async () => {
    let time = 0, calls = 0;
    const waits: number[] = [];
    const evidence = await store();
    const runner = new AcceptanceRunner({ ports: () => [port(1), port(2)], store: evidence, now: () => now, log: () => {},
      service: request => postWhenFree(async () => { calls++; expect(request.runId).toBeTruthy(); return { status: 409 }; },
        { now: () => time, wait: async ms => { waits.push(ms); time += ms; } }) });
    await runner.runDaily();
    expect(new Set(waits)).toEqual(new Set([30000]));
    expect(time).toBe(acceptanceLimits.pentestMaxMs);
    expect(calls).toBe(waits.length + 1);
    expect((await evidence.list(3, now)).map(r => [r.status, r.reason, r.costUsd])).toEqual([['deferred', 'service-busy', 0]]);
  });

  it('returns any other status at once and passes connection errors on', async () => {
    const clock = { now: () => 0, wait: async () => { throw new Error('no wait expected'); } };
    expect(await postWhenFree(async () => ({ status: 500 }), clock)).toEqual({ status: 500 });
    await expect(postWhenFree(async () => { throw new Error('ECONNREFUSED'); }, clock)).rejects.toThrow('ECONNREFUSED');
    expect(new ServiceBusyError().message).toBe('ACCEPTANCE_SERVICE_BUSY');
  });
});
