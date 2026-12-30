import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { loadConfig } from '../src/config/index.js';
import { AcceptanceRunner, type AcceptanceCandidate, type AcceptancePort, type PrivateRepositoryPort } from '../src/runtime/acceptance.js';
import { githubAcceptancePort } from '../src/runtime/acceptance-github.js';
import { AcceptanceStore, type RunRecord } from '../src/runtime/acceptance-store.js';
import type { ServiceResponse } from '../src/acceptance/contract.js';

const now = new Date('2026-12-09T05:00:00Z'), day = 86400000, slug = 'o/internal';
const acceptance = { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5 };
const task: AcceptanceCandidate = { issue: { number: 7, title: 'Task 7', body: '- shows 7', labels: ['harness:done'] },
  pullRequest: { number: 107, title: 'PR 7', body: '', mergedAt: new Date(now.getTime() - day).toISOString(), mergeSha: 'sha7' } };
const answer = (kind: 'fix' | 'precondition'): ServiceResponse => ({ status: 'ok', costUsd: 0.1, files: [], answer: { outcome: 'not_testable', summary: 's',
  criteria: [{ criterion: 'c', result: 'not_testable', observed: 'o', screenshots: [] }], followUp: { kind, title: 't', observed: 'o', expected: 'e', acceptanceCriteria: ['a'] } } } as never);
type Issue = { title: string; body: string; labels: string[] };

async function setup(options: { key?: boolean; service?: ServiceResponse } = {}) {
  const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
  const state = { private: true, reachable: true, service: options.service ?? answer('precondition'), deployFailed: false, at: now };
  const own: Issue[] = [], companion: Issue[] = [], comments: string[] = [], labels: string[] = [], logs: Record<string, unknown>[] = [];
  const repo: PrivateRepositoryPort = {
    isPrivate: async () => { if (!state.reachable) throw Object.assign(new Error('x'), { reason: 'app-not-installed' }); return state.private; },
    findIssue: async (title, body) => { const i = companion.findIndex(x => x.title === title && x.body === body); return i < 0 ? null : i + 1; },
    createIssue: async (title, body, l) => companion.push({ title, body, labels: l }),
    openIssueTitles: async () => [], closedFindings: async () => [], comment: async () => {}, reopen: async () => {}, addLabel: async () => {}, removeLabel: async () => {} };
  const port: AcceptancePort = { repository: 'o/app', repositoryId: 1,
    config: async () => ({ acceptance: { ...acceptance, ...(options.key === false ? {} : { followUpRepository: slug }) } }),
    candidates: async () => [task], deployed: async () => true, files: async () => [],
    deployContext: async () => ({ deployedSha: 'sha7', deployments: state.deployFailed ? [{ sha: 'sha8', createdAt: state.at.toISOString(), state: 'failure' }] : [] }),
    comment: async (_n, body) => { comments.push(body); }, addLabel: async (_n, l) => { labels.push(l); }, removeLabel: async () => {},
    createIssue: async (title, body, l) => { own.push({ title, body, labels: l }); return 900 + own.length; },
    bugHunt: { isPublic: async () => true, deployedCommit: async () => null, openIssueTitles: async () => [], openAdvisoryTitles: async () => [], createAdvisory: async () => 'x', privateRepository: () => repo } };
  const run = async (offset = 0) => { state.at = new Date(now.getTime() + offset * day);
    await new AcceptanceRunner({ ports: () => [port], store, service: async () => state.service, now: () => state.at, log: e => { logs.push(e); } }).runDaily(); };
  const records = () => store.list(30, state.at);
  return { port, store, state, own, companion, comments, labels, logs, run, records, repo };
}

describe('acceptance.followUpRepository', () => {
  it('is optional, has no default and accepts only owner/name', () => {
    const yaml = (extra: string) => `version: 1\nfactory:\n  scope: test\nacceptance:\n  url: https://app.example.test\n  login: { usernameEnv: SF_ACCEPTANCE_1_USERNAME, passwordEnv: SF_ACCEPTANCE_1_PASSWORD }\n  maxTasksPerDay: 5\n${extra}`;
    expect(loadConfig(yaml('')).acceptance).not.toHaveProperty('followUpRepository');
    expect(loadConfig(yaml(`  followUpRepository: ${slug}\n`)).acceptance?.followUpRepository).toBe(slug);
    expect(() => loadConfig(yaml('  followUpRepository: internal\n'))).toThrow();
  });

  it('creates a precondition follow-up there, with full references and a neutral comment', async () => {
    const s = await setup();
    await s.run();
    expect(s.own).toEqual([]);
    expect(s.companion).toMatchObject([{ title: 'Abnahme nicht möglich: Task 7', labels: ['sf:needs-human', 'sf:abnahme'] }]);
    expect(s.companion[0]!.body).toContain('Die Abnahme von o/app#7 (Pull Request o/app#107)');
    expect(s.companion[0]!.body).toContain('Abnahme-Ursprung: o/app#7\nAbnahme-Vorgänger: o/app#7');
    expect(s.comments[0]).toContain('Folge-Issue: liegt im privaten Repo.');
    expect(s.comments[0]).not.toContain(slug);
    expect((await s.records())[0]).toMatchObject({ followUpIssue: 1, followUpRepository: slug });
  });

  it('keeps a fix follow-up in the checked repository', async () => {
    const s = await setup({ service: answer('fix') });
    await s.run();
    expect(s.companion).toEqual([]);
    expect(s.own).toMatchObject([{ labels: ['harness:managed', 'sf:abnahme'] }]);
    expect(s.own[0]!.body).toContain('Abnahme-Vorgänger: #7');
    expect(s.comments[0]).toContain('Folge-Issue: #901');
  });

  it.each([['same number in the private repository', slug, 'Abnahme nicht möglich: Task 7', 0], ['old record without repository', undefined, 'Abnahme nicht möglich: Kette erreicht Höchstlänge: Task 7', 5]] as const)(
    'counts the chain depth: %s', async (_name, followUpRepository, title) => {
      const s = await setup();
      const old = (n: number, issue: number, followUpIssue: number): RunRecord => ({ id: `20261201-1-${n}-aaaaaaaa`, repository: 'o/app', repositoryId: 1, issue, issueTitle: 'x', pullRequest: 1, status: 'completed', outcome: 'failed',
        day: '2026-12-01', startedAt: '2026-11-20T05:00:00.000Z', finishedAt: null, costUsd: 0, criteria: [], summary: '', followUp: null, files: [], followUpIssue, ...(followUpRepository ? { followUpRepository } : {}), published: { followUp: true, comment: true, label: true } });
      for (const r of [old(1, 1, 2), old(2, 2, 3), old(3, 3, 4), old(4, 4, 5), old(5, 5, 7)]) { await s.store.create(r.id); await s.store.write(r); }
      await s.run();
      expect(s.companion.map(i => i.title)).toEqual([title]);
    });

  it('creates „Abnahme nicht auswertbar“ there', async () => {
    const s = await setup({ service: { status: 'invalid', costUsd: 0.1 } as ServiceResponse });
    for (const offset of [0, 1, 2]) await s.run(offset);
    expect(s.own).toEqual([]);
    expect(s.companion).toMatchObject([{ title: 'Abnahme nicht auswertbar: Task 7', labels: ['sf:ops'] }]);
    expect(s.companion[0]!.body).toContain('o/app#7 (PR o/app#107)');
    expect(s.comments[0]).toContain('Ops-Issue: liegt im privaten Repo.');
  });

  it('comments once per further task after a pending deploy issue was created', async () => {
    const s = await setup();
    const comments: [number, string][] = [];
    s.repo.comment = async (n, body) => { comments.push([n, body]); };
    s.port.candidates = async () => [task, { issue: { ...task.issue, number: 8 }, pullRequest: { ...task.pullRequest, number: 108 } }];
    s.state.deployFailed = true; s.state.reachable = false;
    await s.run();
    expect(s.companion).toEqual([]);
    expect((await s.records()).filter(r => r.pendingIssue)).toHaveLength(1);
    s.state.reachable = true;
    await s.run(1); await s.run(2);
    expect(s.companion).toHaveLength(1);
    expect(s.companion[0]!.body).toContain('o/app#7 (PR o/app#107)');
    expect(comments).toEqual([[1, expect.stringContaining('o/app#8 (PR o/app#108)')]]);
    expect(s.own).toEqual([]);
  });

  it('creates „Deploy-Stand passt nicht“ there once', async () => {
    const s = await setup(); s.state.deployFailed = true;
    await s.run(); await s.run(1);
    expect(s.own).toEqual([]);
    expect(s.companion).toMatchObject([{ title: 'Deploy-Stand passt nicht: Deployment sha8 (production)', labels: ['sf:ops'] }]);
    expect(s.companion[0]!.body).toContain('o/app#7 (PR o/app#107)');
  });

  it.each([['unreachable', 'app-not-installed'], ['public', 'not-private']] as const)('writes no public issue while the repository is %s and catches up once', async (mode, reason) => {
    const s = await setup();
    if (mode === 'public') s.state.private = false; else s.state.reachable = false;
    await s.run();
    expect(s.own).toEqual([]); expect(s.companion).toEqual([]);
    expect(s.comments[0]).toContain('noch nicht angelegt'); expect(s.comments[0]).not.toContain(slug);
    expect(s.labels).toEqual(['sf:abnahme-nicht-pruefbar']);
    expect(s.logs).toContainEqual(expect.objectContaining({ outcome: 'private-repository-unavailable', reason }));
    expect((await s.records())[0]).toHaveProperty('pendingIssue');
    s.state.private = true; s.state.reachable = true;
    await s.run(1); await s.run(2);
    expect(s.companion).toHaveLength(1); expect(s.own).toEqual([]);
    expect((await s.records())[0]).toMatchObject({ followUpIssue: 1, followUpRepository: slug });
    expect((await s.records())[0]).not.toHaveProperty('pendingIssue');
  });

  it('creates no duplicate when the issue was created but the answer got lost', async () => {
    const s = await setup(), create = s.repo.createIssue;
    s.repo.createIssue = async (...args) => { await create(...args); s.repo.createIssue = create; throw new Error('connection lost'); };
    await s.run(); await s.run(1);
    expect(s.companion).toHaveLength(1);
    expect((await s.records())[0]).toMatchObject({ followUpIssue: 1 });
  });

  it('drafts „Deploy-Stand passt nicht“ once while the repository is unusable', async () => {
    const s = await setup(); s.state.deployFailed = true; s.state.reachable = false;
    await s.run(); await s.run(1);
    s.state.reachable = true;
    await s.run(2); await s.run(3);
    expect(s.companion).toHaveLength(1); expect(s.own).toEqual([]);
  });

  it('behaves as before without the key', async () => {
    const s = await setup({ key: false });
    await s.run();
    expect(s.companion).toEqual([]);
    expect(s.own[0]!.body).toContain('Die Abnahme von #7 (Pull Request #107)');
    expect(s.comments[0]).toContain('Folge-Issue: #901\n\nNachweise:');
    expect((await s.records())[0]).not.toHaveProperty('followUpRepository');
  });

  it('finds an issue of an earlier attempt by title and body', async () => {
    const issues = [{ number: 4, title: 'T', body: 'a\r\nb' }, { number: 5, title: 'T', body: 'other' }];
    const api = { paginate: async () => issues, issues: { listForRepo: {} } } as unknown as Octokit;
    const repo = githubAcceptancePort({ repositoryId: 1, repository: 'o/app', api, config: async () => ({}) as never }).bugHunt!.privateRepository!(slug);
    expect(await repo.findIssue('T', 'a\nb', ['sf:ops'], now)).toBe(4);
    expect(await repo.findIssue('T', 'none', ['sf:ops'], now)).toBeNull();
  });
});
