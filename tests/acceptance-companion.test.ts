import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcceptanceRunner, type AcceptancePort, type PrivateRepositoryPort } from '../src/runtime/acceptance.js';
import { githubAcceptancePort } from '../src/runtime/acceptance-github.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';
import { companionGitHub, scopedRuntimeGitHub } from '../src/runtime/github-app.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const future = () => new Date(Date.now() + 3600000).toISOString();

/** A simulated GitHub: the token for the checked repository (id 1) cannot see the companion repository (id 99); only the companion token may create issues. */
function github(installation: number | 'none' = 5) {
  const tokenRequests: { repository_ids?: number[]; repositories?: string[]; permissions?: Record<string, string> }[] = [], created: unknown[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), auth = new Headers(init?.headers).get('authorization') ?? '';
    if (url.pathname === '/repos/acme/app-private/installation') return installation === 'none' ? Response.json({ message: 'Not Found' }, { status: 404 }) : Response.json({ id: installation });
    if (url.pathname.endsWith('/access_tokens')) {
      const body = JSON.parse(String(init?.body)) as { repository_ids?: number[]; repositories?: string[]; permissions?: Record<string, string> }; tokenRequests.push(body);
      const token = body.repository_ids?.[0] === 1 ? 'checked-token' : body.repository_ids?.[0] === 99 ? 'companion-token' : 'metadata-token';
      return Response.json({ token, expires_at: future(), permissions: body.permissions ?? {}, repository_selection: 'selected' }, { status: 201 });
    }
    if (auth === 'token checked-token' || !url.pathname.startsWith('/repos/acme/app-private')) return Response.json({ message: 'Not Found' }, { status: 404 });
    if (url.pathname === '/repos/acme/app-private' && init?.method !== 'POST') return Response.json({ id: 99, private: true });
    if (url.pathname === '/repos/acme/app-private/issues' && init?.method === 'POST') {
      if (auth !== 'token companion-token') return Response.json({ message: 'Not Found' }, { status: 404 });
      created.push(JSON.parse(String(init.body))); return Response.json({ number: 12 }, { status: 201 });
    }
    return Response.json([]);
  };
  return { fetcher, tokenRequests, created };
}
const options = (allowedInstallationIds: string | undefined) => ({ appId: '1', privateKey, slug: 'acme/app-private', allowedInstallationIds });

describe('companion repository access', () => {
  const port = (g: ReturnType<typeof github>, allowed = '5', withOwnClient = true) => githubAcceptancePort({ repositoryId: 1, repository: 'acme/app', config: async () => ({}) as never,
    api: scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 5, repositoryId: 1 }, g.fetcher),
    ...(withOwnClient ? { privateApi: () => companionGitHub(options(allowed), g.fetcher) } : {}) });

  it('answers 404 for the token of the checked repository, but the own token (numeric id, issues: write only) creates the issue', async () => {
    const g = github();
    const without = port(g, '5', false).bugHunt!.privateRepository!('acme/app-private');
    await expect(without.isPrivate()).rejects.toMatchObject({ status: 404 });
    const companion = port(g).bugHunt!.privateRepository!('acme/app-private');
    expect(await companion.isPrivate()).toBe(true);
    expect(await companion.createIssue('Pentest: x', 'body', ['sf:pentest'])).toBe(12);
    expect(g.created).toEqual([{ title: 'Pentest: x', body: 'body', labels: ['sf:pentest'] }]);
    expect(g.tokenRequests.at(-1)).toEqual({ repository_ids: [99], permissions: { issues: 'write' } });
    expect(g.tokenRequests.filter(r => r.repository_ids?.[0] === 99).every(r => JSON.stringify(r.permissions) === '{"issues":"write"}')).toBe(true);
  });
  it('refuses an installation that is not allow-listed without asking for any token', async () => {
    const g = github();
    await expect(companionGitHub(options('6, 7'), g.fetcher)).rejects.toMatchObject({ reason: 'installation-not-allowed' });
    await expect(companionGitHub(options(undefined), g.fetcher)).rejects.toMatchObject({ reason: 'installation-not-allowed' });
    expect(g.tokenRequests).toEqual([]);
  });
  it('names an App that is not installed, and does not remember a failure', async () => {
    let installed = false; const g = github(5);
    const flaky: typeof fetch = (input, init) => !installed && new URL(String(input)).pathname.endsWith('/installation') ? Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 })) : g.fetcher(input, init);
    const repo = githubAcceptancePort({ repositoryId: 1, repository: 'acme/app', config: async () => ({}) as never, api: scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 5, repositoryId: 1 }, g.fetcher),
      privateApi: () => companionGitHub(options('5'), flaky) }).bugHunt!.privateRepository!('acme/app-private');
    await expect(repo.isPrivate()).rejects.toMatchObject({ reason: 'app-not-installed' });
    installed = true;
    expect(await repo.isPrivate()).toBe(true);
  });
});

describe('catch-up of findings in the monitor', () => {
  const base = { repositoryId: 1, repository: 'o/app', role: 'pentest' as const, issue: 0, issueTitle: 'Pentest', pullRequest: 0, outcome: null, finishedAt: null, costUsd: 0, criteria: [], summary: '', followUp: null, files: [], followUpIssue: null,
    published: { followUp: true, comment: true, label: true }, status: 'completed' as const, day: '2026-12-10', startedAt: '2026-12-10T05:00:00.000Z' };
  const monitorFinding = { title: 'Geheimer Befund', security: true, severity: 'high' as const, steps: ['a'], observed: 'o', expected: 'e', files: [], acceptanceCriteria: ['c'], cwe: 'CWE-639', cvss: 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N', published: 'monitor' as const };
  const setup = async (companion: Partial<PrivateRepositoryPort> | null, role: 'pentest' | 'bug-hunt' = 'pentest', findings = [monitorFinding]) => {
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-'))), created: string[] = [], notices: string[] = [], logs: Record<string, unknown>[] = [], advisories: unknown[] = [];
    await store.create(`20261210-1-${role}-aaaaaaaa`); await store.write({ ...base, role, id: `20261210-1-${role}-aaaaaaaa`, findings } as never);
    const priv: PrivateRepositoryPort = { isPrivate: async () => true, openIssueTitles: async () => [], closedFindings: async () => [], createIssue: async title => { created.push(title); return 3; }, comment: async () => {}, reopen: async () => {}, ...companion };
    const port: AcceptancePort = { repository: 'o/app', repositoryId: 1, candidates: async () => [], deployed: async () => true, files: async () => [], comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 1,
      config: async () => ({ acceptance: { url: 'https://app.example.test', login: { usernameEnv: 'X', passwordEnv: 'Y' }, maxTasksPerDay: 1, ...(companion ? { privateRepository: 'acme/app-private' } : {}) } as never }),
      notify: async t => { notices.push(t); },
      bugHunt: { isPublic: async () => true, deployedCommit: async () => null, openIssueTitles: async () => [], openAdvisoryTitles: async () => [], createAdvisory: async d => { advisories.push(d); return 'GHSA'; }, ...(companion ? { privateRepository: () => priv } : {}) } };
    const run = () => new AcceptanceRunner({ ports: () => [port], store, service: async () => { throw new Error('no run expected'); }, now: () => new Date('2026-12-14T05:00:00Z'), log: e => { logs.push(e); }, monitorUrl: 'https://monitor.example.test/abnahmen' }).runDaily();
    return { store, run, created, notices, logs, advisories, published: async () => (await store.list(30, new Date('2026-12-14T05:00:00Z')))[0]!.findings![0]! };
  };
  it('creates the issue for a finding that lies in the monitor, once, also when no role is due', async () => {
    const s = await setup({});
    await s.run();
    expect(s.created).toEqual(['Pentest: Geheimer Befund']);
    expect(await s.published()).toMatchObject({ published: 'private-issue', reference: 'acme/app-private#3' });
    await s.run();
    expect(s.created).toHaveLength(1);
    expect(s.advisories).toEqual([]); expect(s.notices).toEqual([]);
  });
  it('catches up only security findings of a bug hunt', async () => {
    const s = await setup({}, 'bug-hunt', [{ ...monitorFinding, security: false }]);
    await s.run();
    expect(s.created).toEqual([]);
  });
  it('creates no second issue when an open one with the same title exists', async () => {
    const s = await setup({ openIssueTitles: async () => ['Pentest: Geheimer Befund'] });
    await s.run();
    expect(s.created).toEqual([]);
    expect(await s.published()).toMatchObject({ published: 'private-issue' });
  });
  it('keeps the finding on monitor, names the reason in the log and sends no Slack message while the repository stays unreachable', async () => {
    const s = await setup({ isPrivate: async () => { throw Object.assign(new Error('x'), { reason: 'installation-not-allowed' }); } });
    await s.run(); await s.run();
    expect(await s.published()).toMatchObject({ published: 'monitor' });
    expect(s.logs.filter(l => l.outcome === 'private-repository-unavailable').map(l => l.reason)).toEqual(['installation-not-allowed', 'installation-not-allowed']);
    expect(s.notices).toEqual([]); expect(s.advisories).toEqual([]); expect(JSON.stringify(s.logs)).not.toContain('Geheimer');
  });
  it('does nothing without acceptance.privateRepository', async () => {
    const s = await setup(null);
    await s.run();
    expect(await s.published()).toMatchObject({ published: 'monitor' }); expect(s.logs.filter(l => l.outcome === 'private-repository-unavailable')).toEqual([]); expect(s.notices).toEqual([]);
  });
});
