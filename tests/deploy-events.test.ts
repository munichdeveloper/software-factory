import { describe, expect, it, vi } from 'vitest';
import { applyDeploy, deployEventOf, deployFailureOf, DeployPoller, eventBusSettings, type DeployEvent, type DeployState, type DeployStore } from '../src/runtime/deploy-events.js';
import { detectStuck, issueBody, StateTracker, stuckAfterMs, type OpsObservation } from '../src/runtime/ops-agent.js';
import { RuntimeStore } from '../src/runtime/store.js';
import type { Pool } from 'pg';
import { deployRerunner, type DeployRun, type DeployRunPort } from '../src/runtime/deploy-rerun.js';

/** The example answer of the task, verbatim. */
const example = `{
  "events": [
    {
      "cursor": "42",
      "event": {
        "specversion": "1.0",
        "id": "deployment_status:9001",
        "source": "https://github.com/munichdeveloper/letterflow",
        "type": "deployment.failed",
        "time": "2026-12-27T09:15:00.000Z",
        "subject": "production",
        "datacontenttype": "application/json",
        "correlationid": "deployment:munichdeveloper/letterflow:7001",
        "data": {
          "version": 1,
          "severity": "error",
          "repository": "munichdeveloper/letterflow",
          "repositoryId": 1001,
          "environment": "production",
          "production": true,
          "deploymentId": 7001,
          "commit": "0123456789abcdef0123456789abcdef01234567",
          "state": "failure",
          "url": "https://github.com/munichdeveloper/letterflow/actions/runs/1"
        }
      }
    }
  ],
  "nextCursor": "42",
  "hasMore": false
}`;
const first = Date.parse('2026-12-27T09:15:00.000Z');
const base = JSON.parse(example).events[0].event;
/** An event `minutes` after the example's. */
const event = (id: string, minutes: number, failed: boolean, data: Record<string, unknown> = {}) => ({ ...base, id, type: failed ? 'deployment.failed' : 'deployment.completed',
  time: new Date(first + minutes * 60000).toISOString(), data: { ...base.data, ...data } });
const page = (events: unknown[], nextCursor: string | null, hasMore = false) =>
  new Response(JSON.stringify({ events: events.map((e, i) => ({ cursor: String(i), event: e })), nextCursor, hasMore }));

class MemoryStore implements DeployStore {
  cursor: string | null = null;
  states = new Map<string, DeployState>();
  async deployCursor() { return this.cursor; }
  async deployApply(cursor: string, events: DeployEvent[]) {
    for (const e of events) { const key = `${e.repositoryId}:${e.environment}`; this.states.set(key, applyDeploy(this.states.get(key) ?? null, e)); }
    this.cursor = cursor;
  }
  failures() { return [...this.states].flatMap(([key, state]) => deployFailureOf(key.slice(key.indexOf(':') + 1), state) ?? []); }
}
const settings = eventBusSettings({ FACTORY_EVENT_BUS_URL: 'https://bus.example.test', FACTORY_EVENT_BUS_TOKEN: 'test-token' })!;
const poller = (store: DeployStore, answer: (url: URL) => Response | Promise<Response>, log: string[] = [], timeoutMs?: number) =>
  new DeployPoller({ settings, store, repositories: async () => new Set([1001]), log: line => log.push(line), ...(timeoutMs ? { timeoutMs } : {}),
    fetch: (async (input: URL, init?: RequestInit) => Promise.race([answer(input), new Promise<never>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))])) as typeof fetch });
const deliver = async (store: MemoryStore, ...events: unknown[]) => poller(store, () => page(events, String(Number(store.cursor ?? 0) + 1))).poll();
const observation = (store: MemoryStore): OpsObservation => ({ repository: 'munichdeveloper/letterflow', repositoryId: 1001, tasks: [], pulls: [], findings: [], failure: null, maxCostUsd: null, deploys: store.failures() });
const stuck = (store: MemoryStore, minutes: number) => detectStuck(observation(store), new StateTracker(), new Date(first + minutes * 60000));

describe('deploy events', () => {
  it('reads the example answer and reports the failure after stuckAfterMs', async () => {
    const store = new MemoryStore(), urls: URL[] = [];
    await poller(store, url => { urls.push(url); return new Response(example); }).poll();
    expect(store.cursor).toBe('42');
    expect(urls[0]!.pathname).toBe('/api/events');
    expect(urls[0]!.searchParams.has('after')).toBe(false);
    expect(stuck(store, stuckAfterMs / 60000 - 1)).toEqual([]);
    const [item] = stuck(store, 30);
    expect(item).toMatchObject({ key: 'munichdeveloper/letterflow:deploy-failed:production', scope: 'repository', kinds: ['deploy-failed'], since: '2026-12-27T09:15:00.000Z' });
    const body = issueBody(item!, [], new Date(first + stuckAfterMs));
    for (const text of ['munichdeveloper/letterflow', '> - Umgebung: `production`', '0123456789abcdef0123456789abcdef01234567', '2026-12-27T09:15:00.000Z',
      '> - Deploy-Lauf: https://github.com/munichdeveloper/letterflow/actions/runs/1', 'Zuerst den aktuellen Deploy-Stand im Repository prüfen']) expect(body).toContain(text);
  });
  it('ends the hang with a later success', async () => {
    const store = new MemoryStore();
    await deliver(store, event('a', 0, true));
    await deliver(store, event('b', 45, false));
    expect(stuck(store, 60)).toEqual([]);
  });
  it('keeps one item and the clock of the first failure over further failures', async () => {
    const store = new MemoryStore();
    await deliver(store, event('a', 0, true), event('b', 20, true), event('c', 29, true));
    expect(stuck(store, 30)).toMatchObject([{ since: base.time }]);
    expect(stuck(store, 30)).toHaveLength(1);
  });
  it('is not moved wrongly by duplicate and late events', async () => {
    const store = new MemoryStore();
    await deliver(store, event('ok', 10, false));
    await deliver(store, event('old', 0, true));
    expect(store.failures()).toEqual([]);
    await deliver(store, event('f3', 40, true), event('f1', 20, true), event('f3', 40, true));
    await deliver(store, event('old-ok', 5, false), event('ok', 10, false));
    expect(store.failures()).toMatchObject([{ since: event('f1', 20, true).time }]);
    // A success that arrives late, between two failures: the hang counts from the failure after it.
    await deliver(store, event('late-ok', 30, false));
    expect(store.failures()).toMatchObject([{ since: event('f3', 40, true).time }]);
    expect(store.states.get('1001:production')!.failures).toHaveLength(1);
  });
  it('skips previews, unknown repositories, types and versions, and takes unknown fields', async () => {
    const store = new MemoryStore();
    await deliver(store, event('p', 0, true, { production: false, environment: 'preview' }), event('r', 0, true, { repositoryId: 2002 }),
      { ...event('t', 0, true), type: 'deployment.started' }, event('v', 0, true, { version: 2 }), null, { nonsense: true });
    expect(store.cursor).toBe('1');
    expect(store.states.size).toBe(0);
    await deliver(store, { ...event('x', 0, true, { extra: 1 }), causationid: 'c', other: true });
    expect(store.states.size).toBe(1);
  });
  it('keeps only inert event texts', () => {
    expect(deployEventOf(event('i', 0, true, { environment: 'prod`\n@all', url: 'https://evil.example.test/x', commit: '<b>' })))
      .toMatchObject({ environment: 'prod @all', url: null, commit: null });
    expect(deployEventOf(event('n', 0, true, { url: null }))).toMatchObject({ url: null });
  });
  it('follows all pages and continues from the stored cursor after a restart', async () => {
    const store = new MemoryStore(), after: (string | null)[] = [];
    await poller(store, url => { const a = url.searchParams.get('after'); after.push(a); return a === null ? page([event('a', 0, true)], '1', true) : page([], '1'); }).poll();
    await poller(store, url => { after.push(url.searchParams.get('after')); return page([], '1'); }).poll();
    expect(after).toEqual([null, '1', '1']);
    expect(store.failures()).toHaveLength(1);
  });
  it('keeps the cursor and logs a short line without the token when the bus fails', async () => {
    const answers: [() => Response | Promise<Response>, string][] = [
      [() => { throw new TypeError('connect test-token'); }, 'FAILED'], [() => new Response('no', { status: 503 }), 'HTTP_503'],
      [() => new Response('<html>'), 'INVALID_JSON'], [() => new Response('{"events":1}'), 'INVALID_RESPONSE'],
      [() => new Promise<Response>(() => undefined), 'TIMEOUT'], [() => page([], '7', true), 'NO_PROGRESS']];
    for (const [answer, code] of answers) {
      const store = new MemoryStore(), log: string[] = [];
      store.cursor = '7';
      await expect(poller(store, answer, log, 20).poll()).resolves.toBeUndefined();
      expect(store.cursor).toBe('7');
      expect(log).toEqual([JSON.stringify({ event: 'factory-event-bus-failed', code })]);
    }
  });
  it('is off without both settings', () => {
    const log = vi.fn();
    expect(eventBusSettings({}, log)).toBeNull();
    expect(eventBusSettings({ FACTORY_EVENT_BUS_URL: 'https://bus.example.test', FACTORY_EVENT_BUS_TOKEN: '' }, log)).toBeNull();
    expect(eventBusSettings({ FACTORY_EVENT_BUS_TOKEN: 'test-token' }, log)).toBeNull();
    expect(log).not.toHaveBeenCalled();
    expect(eventBusSettings({ FACTORY_EVENT_BUS_URL: 'nonsense', FACTORY_EVENT_BUS_TOKEN: 'test-token' }, log)).toBeNull();
    expect(log).toHaveBeenCalledOnce();
  });
  it('stores state and cursor in one transaction', async () => {
    const run = async (fail: boolean) => {
      const statements: string[] = [];
      const client = { release: () => undefined, query: async (sql: string) => {
        statements.push(sql.split(/[\s(]/).slice(0, 3).join(' '));
        if (fail && sql.startsWith('INSERT INTO factory_deploy_cursor')) throw new Error('db down');
        return { rows: [] };
      } };
      const done = new RuntimeStore({ connect: async () => client } as unknown as Pool).deployApply('42', [deployEventOf(base)!]);
      if (fail) await expect(done).rejects.toThrow('db down'); else await done;
      return statements;
    };
    expect(await run(false)).toEqual(['BEGIN', 'SELECT state FROM', 'INSERT INTO factory_deploy_state', 'INSERT INTO factory_deploy_cursor', 'COMMIT']);
    expect((await run(true)).at(-1)).toBe('ROLLBACK');
  });
});

const timedOut = ['Phase upload: start 09:14:00Z duration 20s (failed, exit 255)', 'ssh: connect to host *** port 22: Connection timed out',
  '{"error":"Deployment upload failed (exit 255)"}'].map(line => `2026-12-27T09:14:20.0000000Z ${line}`).join('\n');
const jobUrl = 'https://github.com/munichdeveloper/letterflow/actions/runs/5/job/6';

describe('restart of a deploy that did not reach the server', () => {
  const setup = (over: { log?: string | Error; run?: Partial<DeployRun>; newer?: boolean; rerun?: Error } = {}) => {
    const store = new MemoryStore(), lines: string[] = [], reruns: number[] = [];
    let attempt = over.run?.attempt ?? 1;
    const jobAttempt = attempt;
    const port: DeployRunPort = {
      repository: 'munichdeveloper/letterflow',
      run: async () => ({ repositoryId: 1001, workflowId: 3, status: 'completed', createdAt: base.time, ...over.run, attempt }),
      job: async () => ({ runId: 5, attempt: jobAttempt, conclusion: 'failure' }),
      jobLog: async () => { const log = over.log ?? timedOut; if (log instanceof Error) throw log; return log; },
      newerRun: async () => over.newer ?? false,
      rerunFailedJobs: async id => { if (over.rerun) throw over.rerun; reruns.push(id); attempt++; },
    };
    // A new rerunner each time, as after a restart of the broker.
    const send = (...events: unknown[]) => new DeployPoller({ settings, store, repositories: async () => new Set([1001]),
      rerun: deployRerunner({ port: () => port, state: async (id, env) => store.states.get(`${id}:${env}`) ?? null, log: line => lines.push(line) }),
      fetch: (async () => page(events, String(Number(store.cursor ?? 0) + 1))) as typeof fetch }).poll();
    return { store, lines, reruns, send };
  };
  const failed = (id = 'a', data: Record<string, unknown> = {}) => event(id, 0, true, { url: jobUrl, ...data });

  it('restarts the failed jobs, logs the run and attempt and keeps the report', async () => {
    const t = setup();
    await t.send(failed());
    expect(t.reruns).toEqual([5]);
    expect(t.lines).toEqual([JSON.stringify({ event: 'factory-deploy-rerun', repositoryId: 1001, runId: 5, attempt: 1 })]);
    expect(stuck(t.store, 30)).toHaveLength(1);
    await t.send(event('ok', 10, false));
    expect(stuck(t.store, 30)).toEqual([]);
  });
  it('does not restart other failures', async () => {
    for (const log of ['npm run build failed', 'canary failed', timedOut.replace('Connection timed out', 'Connection refused'),
      'git@host: Permission denied (publickey).\n{"error":"Deployment upload failed (exit 255)"}',
      'Timeout, server *** not responding.\n{"error":"Deployment upload failed (exit 255)"}', new Error('gone')]) {
      const t = setup({ log });
      await t.send(failed());
      expect(t.reruns).toEqual([]);
      expect(t.store.failures()).toHaveLength(1);
    }
  });
  it('does not restart for another repository or without a job link', async () => {
    for (const [data, run] of [[{ url: jobUrl.replace('letterflow', 'other') }, {}], [{ url: 'https://github.com/munichdeveloper/letterflow/actions/runs/5' }, {}],
      [{}, { repositoryId: 2002 }], [{}, { status: 'in_progress' }]] as const) {
      const t = setup({ run });
      await t.send(failed('a', data));
      expect(t.reruns).toEqual([]);
    }
  });
  it('never deploys over a newer deploy', async () => {
    const running = setup({ newer: true });
    await running.send(failed());
    expect(running.reruns).toEqual([]);
    const succeeded = setup();
    await succeeded.send(failed(), event('ok', 5, false));
    expect(succeeded.reruns).toEqual([]);
    const later = setup();
    await later.send(failed(), event('b', 5, true, { url: jobUrl.replace('/5/', '/8/') }));
    expect(later.reruns).not.toContain(5);
    const runUrl = 'https://github.com/munichdeveloper/letterflow/actions/runs/';
    for (const [url, expected] of [[null, []], [`${runUrl}8`, []], ['https://github.com/munichdeveloper/letterflow/deployments', []], [`${runUrl}5`, [5]]] as const) {
      const t = setup();
      await t.send(failed(), event('b', 5, true, { url }));
      expect(t.reruns).toEqual(expected);
    }
  });
  it('stops at the fourth attempt of GitHub', async () => {
    for (const [attempt, expected] of [[3, [5]], [4, []], [9, []]] as const) {
      const t = setup({ run: { attempt } });
      await t.send(failed());
      expect(t.reruns).toEqual(expected);
    }
  });
  it('restarts once per attempt for a repeated event', async () => {
    const t = setup();
    await t.send(failed(), failed('same-job'));
    await t.send(failed());
    expect(t.reruns).toEqual([5]);
  });
  it('keeps polling when the restart fails, without error text in the log', async () => {
    const t = setup({ rerun: new Error('secret address') });
    await t.send(failed());
    expect(t.store.cursor).toBe('1');
    expect(t.lines).toEqual([JSON.stringify({ event: 'factory-deploy-rerun-failed', repositoryId: 1001, runId: 5 })]);
    await t.send(event('ok', 10, false));
    expect(t.store.cursor).toBe('2');
  });
});
