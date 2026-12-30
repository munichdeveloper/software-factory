import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import { AcceptanceRunner, deployLine, deployProblem, type AcceptanceCandidate, type AcceptancePort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';
import { agentAnswerSchema, serviceRequestSchema, type DeployContext, type ServiceRequest, type ServiceResponse } from '../src/acceptance/contract.js';
import { buildPrompt, systemPrompt } from '../src/acceptance/service.js';

const now = new Date('2026-12-09T05:00:00Z');
const acceptance = { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5, versionUrl: '/health' };
const sha = (c: string) => c.repeat(40);
const candidate: AcceptanceCandidate = { issue: { number: 1, title: 'Task 1', body: '## Acceptance criteria\n- shows 1', labels: ['harness:done'] },
  pullRequest: { number: 101, title: 'PR 1', body: 'body', mergedAt: new Date(now.getTime() - 86400000).toISOString(), mergeSha: sha('a') } };
const good: Omit<DeployContext, 'problem'> = { deployedSha: sha('b'), mergeSha: sha('a'), deployments: [{ sha: sha('b'), createdAt: '2026-12-08T10:00:00Z', state: 'success' }, { sha: sha('a'), createdAt: '2026-12-08T09:00:00Z', state: 'success' }] };

function setup(context: Omit<DeployContext, 'problem'> = good) {
  const calls = { comments: [] as [number, string][], labels: [] as [number, string][], issues: [] as { title: string; body: string; labels: string[] }[] };
  const port: AcceptancePort = { repository: 'o/app', repositoryId: 1, config: async () => ({ acceptance }), candidates: async () => [candidate], deployed: async () => true, files: async () => ['src/a.ts'],
    deployContext: async mergeSha => ({ ...context, ...(mergeSha ? { mergeSha } : {}) }),
    comment: async (n, b) => { calls.comments.push([n, b]); }, addLabel: async (n, l) => { calls.labels.push([n, l]); }, removeLabel: async () => {},
    createIssue: async (title, body, labels) => { calls.issues.push({ title, body, labels }); return 900 + calls.issues.length; } };
  return { port, calls };
}
const answer = (outcome: 'passed' | 'failed', deployedState?: { app: string; deployment: string; matches: boolean | null; containsMerge: boolean }): ServiceResponse => ({ status: 'ok', costUsd: 0.5, files: [],
  answer: { outcome, summary: 'Zusammenfassung', criteria: [{ criterion: 'shows it', kind: 'app', result: outcome, observed: 'seen', screenshots: [], evidenceFiles: [] }],
    ...(deployedState ? { deployedState } : {}),
    ...(outcome === 'failed' ? { followUp: { kind: 'fix' as const, title: 'Fix it', observed: 'nothing', expected: 'something', acceptanceCriteria: ['It shows something'] } } : {}) } });
async function run(port: AcceptancePort, service: (r: ServiceRequest) => Promise<unknown>, at = now) {
  const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
  return { store, runner: new AcceptanceRunner({ ports: () => [port], store, service: r => service(r as ServiceRequest), now: () => at, log: () => {} }) };
}

describe('deploy state of the acceptance run', () => {
  it('gives the request the deploy context and versionUrl', async () => {
    const { port } = setup(); let seen: ServiceRequest | undefined;
    const { runner } = await run(port, async r => { seen = r; return answer('passed'); });
    await runner.runDaily();
    expect(seen?.versionUrl).toBe('/health');
    expect(seen?.deployContext).toEqual({ ...good, mergeSha: sha('a') });
    expect(serviceRequestSchema.safeParse(seen).success).toBe(true);
    const prompt = buildPrompt(seen!);
    expect(prompt).toContain('https://app.example.test/health');
    expect(prompt).toContain('<untrusted-data label="deploy context (GitHub deployments)">');
    expect(prompt).toContain(`${sha('b')} 2026-12-08T10:00:00Z success`);
    expect(systemPrompt).toContain('deployedState');
  });
  it('limits the context to 10 deployments and rejects more in the schema', () => {
    const many = Array.from({ length: 11 }, () => ({ sha: sha('c'), createdAt: '2026-12-08T10:00:00Z', state: 'failure' }));
    expect(serviceRequestSchema.safeParse({ runId: 'run-12345678', repositoryId: 1, url: 'https://x.test', usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD', maxCostUsd: 1, timeoutMs: 20000,
      task: { issue: { number: 1, title: 't', body: 'b' }, pullRequest: { number: 2, title: 't', body: 'b', files: [] } }, deployContext: { deployedSha: null, deployments: many } }).success).toBe(false);
  });
  it('validates deployedState in the answer and the config field', () => {
    const base = { outcome: 'passed', summary: 's', criteria: [{ criterion: 'c', result: 'passed', observed: 'o', screenshots: [] }] };
    expect(agentAnswerSchema.safeParse({ ...base, deployedState: { app: 'nicht ermittelbar', deployment: sha('b'), matches: null, containsMerge: true } }).success).toBe(true);
    expect(agentAnswerSchema.safeParse({ ...base, deployedState: { app: 'x', deployment: 'y' } }).success).toBe(false);
    const yaml = (v: string) => `version: 1\nfactory:\n  scope: test\nacceptance:\n  url: https://app.example.test\n  login: { usernameEnv: SF_ACCEPTANCE_1_USERNAME, passwordEnv: SF_ACCEPTANCE_1_PASSWORD }\n  maxTasksPerDay: 5\n${v}`;
    expect(loadConfig(yaml('')).acceptance?.versionUrl).toBeUndefined();
    expect(loadConfig(yaml('  versionUrl: /health\n')).acceptance?.versionUrl).toBe('/health');
    expect(() => loadConfig(yaml('  versionUrl: https://other.test/health\n'))).toThrow();
    expect(() => loadConfig(yaml('  versionUrl: //other.test/x\n'))).toThrow();
    expect(() => loadConfig(yaml('  versionUrl: "/\\\\other.test"\n'))).toThrow();
    const req = { runId: 'run-12345678', repositoryId: 1, url: 'https://x.test', usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD', maxCostUsd: 1, timeoutMs: 20000,
      task: { issue: { number: 1, title: 't', body: 'b' }, pullRequest: { number: 2, title: 't', body: 'b', files: [] } } };
    for (const bad of ['//other.test/x', '/\\other.test', '//[']) expect(serviceRequestSchema.safeParse({ ...req, versionUrl: bad }).success).toBe(false);
    expect(serviceRequestSchema.safeParse({ ...req, versionUrl: '/health' }).success).toBe(true);
    expect(buildPrompt({ ...req, versionUrl: '//[' } as unknown as ServiceRequest)).toContain('Version page: none configured');
  });
  it('classifies failed and hanging deployments', () => {
    const d = (state: string, createdAt: string) => [{ sha: sha('c'), createdAt, state }];
    expect(deployProblem(d('failure', '2026-12-09T04:59:00Z'), now)).toBe('failed');
    expect(deployProblem(d('in_progress', '2026-12-09T03:58:00Z'), now)).toBe('hanging');
    expect(deployProblem(d('in_progress', '2026-12-09T04:50:00Z'), now)).toBeUndefined();
    expect(deployProblem(d('success', '2026-12-01T00:00:00Z'), now)).toBeUndefined();
  });
  it('writes the state line in the comment and the monitor record when the state fits', async () => {
    const { port, calls } = setup();
    const { runner, store } = await run(port, async () => answer('passed', { app: sha('b').slice(0, 7), deployment: sha('b'), matches: true, containsMerge: true }));
    await runner.runDaily();
    expect(calls.comments[0]![1]).toContain(`Abgenommen gegen ${sha('b').slice(0, 7)} (App: ${sha('b').slice(0, 7)}, Deployment: ${sha('b')})`);
    expect(calls.labels).toEqual([[1, 'sf:abgenommen']]);
    expect(calls.issues).toEqual([]);
    const [record] = await store.list(1, now);
    expect(record!.status).toBe('completed');
    expect((await runner.list(1))[0]).toMatchObject({ deployedState: { matches: true }, deployLine: expect.stringContaining('Abgenommen gegen') });
    expect(deployLine({})).toBeNull();
  });
  it('fills in the state from GitHub when the agent reports none', async () => {
    const { port, calls } = setup();
    const { runner } = await run(port, async () => answer('passed'));
    await runner.runDaily();
    expect(calls.comments[0]![1]).toContain(`(App: nicht ermittelbar, Deployment: ${sha('b')})`);
  });
  it('creates no fix follow-up when the app does not match, escalates once with sf:ops and retries the next day', async () => {
    const { port, calls } = setup();
    const mismatch = { app: sha('d'), deployment: sha('b'), matches: false, containsMerge: true };
    const { runner, store } = await run(port, async () => answer('failed', mismatch));
    await runner.runDaily();
    expect(calls.labels).toEqual([]); expect(calls.comments).toEqual([]);
    expect(calls.issues).toHaveLength(1);
    expect(calls.issues[0]!.labels).toEqual(['sf:ops']);
    expect(calls.issues[0]!.body).toContain(sha('b'));
    const [record] = await store.list(1, now);
    expect(record).toMatchObject({ status: 'deferred', outcome: 'not_testable', reason: 'Deploy-Stand passt nicht', followUp: null, followUpIssue: 901 });
    // The next day: chosen again, no second ops issue, still no fix issue.
    const next = new AcceptanceRunner({ ports: () => [port], store, service: async () => answer('failed', mismatch), now: () => new Date(now.getTime() + 86400000), log: () => {} });
    await next.runDaily();
    expect(calls.issues).toHaveLength(1);
    expect((await store.list(3, new Date(now.getTime() + 86400000))).filter(r => r.reason === 'Deploy-Stand passt nicht')).toHaveLength(2);
  });
  it('keeps the ordinary fix follow-up when the state fits', async () => {
    const { port, calls } = setup();
    const { runner } = await run(port, async () => answer('failed', { app: sha('b'), deployment: sha('b'), matches: true, containsMerge: true }));
    await runner.runDaily();
    expect(calls.issues).toHaveLength(1);
    expect(calls.issues[0]!.labels).toEqual(['harness:managed', 'sf:abnahme']);
    expect(calls.labels).toEqual([[1, 'sf:abnahme-fehlgeschlagen']]);
  });
});

describe('failed or hanging latest deployment (software-factory#1096)', () => {
  const broken = (state: string, createdAt = '2026-12-09T04:00:00Z'): Omit<DeployContext, 'problem'> => ({ ...good, deployments: [{ sha: sha('e'), createdAt, state }, ...good.deployments] });
  const task = (n: number): AcceptanceCandidate => ({ issue: { ...candidate.issue, number: n, title: `Task ${n}` }, pullRequest: { ...candidate.pullRequest, number: 100 + n } });
  async function pass(context: Omit<DeployContext, 'problem'>, tasks = [candidate], maxTasksPerDay = 5) {
    const s = setup(context);
    s.port.config = async () => ({ acceptance: { ...acceptance, maxTasksPerDay } });
    s.port.candidates = async () => tasks;
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
    let services = 0;
    const at = async (days: number) => { const time = new Date(now.getTime() + days * 86400000);
      await new AcceptanceRunner({ ports: () => [s.port], store, service: async () => { services++; return answer('passed'); }, now: () => time, log: () => {} }).runDaily(); };
    const records = () => store.list(10, new Date(now.getTime() + 2 * 86400000));
    return { ...s, at, records, services: () => services };
  }

  it.each([['failure', '2026-12-09T04:59:00Z'], ['error', '2026-12-09T04:59:00Z'], ['in_progress', '2026-12-09T04:29:00Z']])('does not call the service (%s)', async (state, createdAt) => {
    const s = await pass(broken(state, createdAt));
    await s.at(0);
    expect(s.services()).toBe(0);
    expect(s.calls.comments).toEqual([]);
    expect(s.calls.labels).toEqual([]);
    expect(s.calls.issues).toMatchObject([{ labels: ['sf:ops'] }]);
    expect(s.calls.issues[0]!.body).toContain('nicht gestartet');
    expect(s.calls.issues[0]!.body).toContain(`Letztes erfolgreiches Deployment: ${sha('b')}`);
    expect(await s.records()).toMatchObject([{ status: 'deferred', reason: 'Deploy-Stand passt nicht', outcome: 'not_testable', costUsd: 0, followUpIssue: 901,
      deployBlock: { environment: 'production', sha: sha('e') } }]);
  });

  it('does not count against maxTasksPerDay and is not tried twice on a day', async () => {
    const context = broken('failure');
    const s = await pass(context, [task(1), task(2)], 1);
    await s.at(0); await s.at(0);
    expect(await s.records()).toHaveLength(2);
    expect((await s.records()).reduce((sum, r) => sum + r.costUsd, 0)).toBe(0);
    // The deploy recovers on the same day: the limit of one task is still free for one that was not tried.
    s.port.candidates = async () => [task(1), task(2), task(3)];
    context.deployments.shift();
    await s.at(0);
    expect(s.services()).toBe(1);
    expect((await s.records()).filter(r => r.status === 'completed').map(r => r.issue)).toEqual([3]);
  });

  it('opens one ops issue per deployment and comments once per further task', async () => {
    const s = await pass(broken('failure'), [task(1), task(2)]);
    await s.at(0);
    expect(s.calls.issues).toHaveLength(1);
    expect(s.calls.issues[0]!.body).toContain('#1 (PR #101)');
    expect(s.calls.comments).toHaveLength(1);
    expect(s.calls.comments[0]![0]).toBe(901);
    expect(s.calls.comments[0]![1]).toContain('#2 (PR #102)');
    await s.at(1);
    expect(s.calls.issues).toHaveLength(1);
    expect(s.calls.comments).toHaveLength(1);
    expect(await s.records()).toHaveLength(4);
  });

  it('retries a failed comment in a later pass', async () => {
    const s = await pass(broken('failure'), [task(1), task(2)]);
    const comment = s.port.comment;
    s.port.comment = async () => { throw new Error('down'); };
    await s.at(0);
    s.port.comment = comment;
    await s.at(1); await s.at(2);
    expect(s.calls.comments.map(c => c[0])).toEqual([901]);
  });

  it('starts the run without a deploy context', async () => {
    const s = await pass(broken('failure'));
    delete s.port.deployContext;
    await s.at(0);
    expect(s.services()).toBe(1);
    expect(s.calls.labels).toEqual([[1, 'sf:abgenommen']]);
  });
});

describe('GitHub deploy context', () => {
  it('lists at most 10 deployments with status, also failed and pending ones', async () => {
    const { githubAcceptancePort } = await import('../src/runtime/acceptance-github.js');
    const data = Array.from({ length: 12 }, (_, i) => ({ id: i, sha: sha('abcdef'[i % 6]!), created_at: `2026-12-0${(i % 9) + 1}T10:00:00Z` }));
    const states = ['failure', 'success', 'success'];
    const api = { repos: { listDeployments: async (a: { per_page: number }) => ({ data: data.slice(0, a.per_page) }),
      listDeploymentStatuses: async (a: { deployment_id: number }) => ({ data: a.deployment_id === 5 ? [] : [{ state: states[a.deployment_id] ?? 'success' }] }) } };
    const port = githubAcceptancePort({ repositoryId: 1, repository: 'o/app', api: api as never, config: async () => ({}) as never });
    const context = await port.deployContext!(sha('9'));
    expect(context.deployments).toHaveLength(10);
    expect(context.deployments[0]!.state).toBe('failure');
    expect(context.deployments[5]!.state).toBe('pending');
    expect(context).toMatchObject({ deployedSha: data[1]!.sha, mergeSha: sha('9') });
  });
});
