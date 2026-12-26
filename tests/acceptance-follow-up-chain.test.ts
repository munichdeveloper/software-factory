import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { AcceptanceRunner } from '../src/runtime/acceptance.js';
import { githubAcceptancePort } from '../src/runtime/acceptance-github.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';

const start = new Date('2026-12-09T05:00:00Z'), day = 86400000, slug = 'o/internal', bot = 'factory[bot]';
const config = { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5 };
type Issue = { number: number; title: string; body: string; labels: string[]; state: string; closed_at: string | null; updated_at: string; user: { login: string } };
type Repo = { issues: Issue[]; comments: Map<number, { body: string; user: { login: string } }[]>; next: number };

/** An in-memory GitHub with the checked repository `o/app` and the private one `o/internal`. */
async function setup(options: { key?: boolean } = {}) {
  const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
  const state = { at: start, reachable: true, private: true, outcome: 'passed' as 'passed' | 'failed' | 'not_testable', kind: 'precondition' as 'fix' | 'precondition' };
  const repos: Record<string, Repo> = { app: { issues: [], comments: new Map(), next: 1 }, internal: { issues: [], comments: new Map(), next: 1 } };
  const logs: Record<string, unknown>[] = [], requests: number[] = [];
  const add = (name: string, number: number, patch: Partial<Issue> = {}) => {
    const r = repos[name]!;
    const issue: Issue = { number, title: `Task ${number}`, body: '- works', labels: ['sf:abnahme'], state: 'closed', closed_at: state.at.toISOString(), updated_at: state.at.toISOString(), user: { login: bot }, ...patch };
    r.issues.push(issue); r.next = Math.max(r.next, number + 1);
    return issue;
  };
  const at = (repo: string, n: number) => repos[repo]!.issues.find(i => i.number === n)!;
  const client = () => {
    const issues = {
      listForRepo: async (p: { repo: string; state: string; labels: string }) => repos[p.repo]!.issues.filter(i => (p.state === 'all' || i.state === p.state) && p.labels.split(',').every(l => i.labels.includes(l))),
      listComments: async (p: { repo: string; issue_number: number }) => repos[p.repo]!.comments.get(p.issue_number) ?? [],
      get: async (p: { repo: string; issue_number: number }) => ({ data: at(p.repo, p.issue_number) }),
      create: async (p: { repo: string; title: string; body: string; labels: string[] }) => ({ data: add(p.repo, repos[p.repo]!.next, { title: p.title, body: p.body, labels: p.labels, state: 'open', closed_at: null }) }),
      createComment: async (p: { repo: string; issue_number: number; body: string }) => { const m = repos[p.repo]!.comments; m.set(p.issue_number, [...m.get(p.issue_number) ?? [], { body: p.body, user: { login: bot } }]); },
      addLabels: async (p: { repo: string; issue_number: number; labels: string[] }) => { at(p.repo, p.issue_number).labels.push(...p.labels); },
      removeLabel: async (p: { repo: string; issue_number: number; name: string }) => { const i = at(p.repo, p.issue_number); i.labels = i.labels.filter(l => l !== p.name); }
    };
    return { issues,
      pulls: { list: async () => ({ data: [{ number: 107, title: 'PR', body: '', head: { ref: 'sf/issue-7/x' }, merged_at: new Date(start.getTime() - day).toISOString(), merge_commit_sha: 'sha7', updated_at: start.toISOString() }] }), listFiles: async () => [] },
      repos: { get: async (p: { repo: string }) => { if (p.repo === 'internal' && !state.reachable) throw new Error('gone'); return { data: { private: p.repo === 'internal' && state.private, default_branch: 'main' } }; },
        listDeployments: async () => ({ data: [{ id: 1, sha: 'sha7', created_at: start.toISOString() }] }), listDeploymentStatuses: async () => ({ data: [{ state: 'success' }] }),
        compareCommitsWithBasehead: async () => ({ data: { status: 'identical' } }) },
      paginate: async (fn: (p: unknown) => Promise<unknown>, p: unknown) => fn(p) } as unknown as Octokit;
  };
  const port = githubAcceptancePort({ repositoryId: 1, repository: 'o/app', api: client(), factoryLogin: async () => bot,
    config: async () => ({ acceptance: { ...config, ...(options.key === false ? {} : { followUpRepository: slug }) } }) as never });
  const service = async (request: unknown) => {
    requests.push((request as { task: { issue: { number: number } } }).task.issue.number);
    return { status: 'ok', costUsd: 0.1, files: [], answer: { outcome: state.outcome, summary: 's', criteria: [{ criterion: 'c', result: state.outcome, observed: state.outcome === 'failed' ? `see ${slug}#1` : 'ok', screenshots: [] }],
      ...(state.outcome === 'passed' ? {} : { followUp: { kind: state.kind, title: 't', observed: 'o', expected: 'e', acceptanceCriteria: ['a'] } }) } };
  };
  const run = async (offset = 0) => { state.at = new Date(start.getTime() + offset * day);
    await new AcceptanceRunner({ ports: () => [port], store, service, now: () => state.at, log: e => { logs.push(e); } }).runDaily(); };
  const close = (repo: string, n: number) => Object.assign(at(repo, n), { state: 'closed', closed_at: state.at.toISOString(), updated_at: state.at.toISOString() });
  const comments = (repo: string, n: number) => (repos[repo]!.comments.get(n) ?? []).map(c => c.body);
  const publicText = () => [...repos.app!.issues.filter(i => i.number !== 7).flatMap(i => [i.title, i.body]), ...[...repos.app!.comments.values()].flat().map(c => c.body)].join('\n');
  return { state, repos, logs, requests, add, at, run, close, comments, publicText };
}
const companionBody = (n: number) => `Abnahme-Ursprung: o/app#${n}\nAbnahme-Vorgänger: o/app#${n}`;

describe('follow-up issues closed in acceptance.followUpRepository', () => {
  it('runs a chain across both repositories and labels every issue where it lies', async () => {
    const s = await setup();
    s.add('app', 7, { labels: ['harness:done'] });
    s.state.outcome = 'not_testable';
    await s.run(); // the task: a precondition issue in the private repository
    expect(s.repos.internal!.issues).toHaveLength(1);
    s.state.outcome = 'failed'; s.state.kind = 'fix';
    s.close('internal', 1); s.at('internal', 1).labels.push('sf:abnahme-wiederholen');
    await s.run(1); // closed there: accepted again, the fix goes to the checked repository
    expect(s.at('internal', 1).labels).toContain('sf:abnahme-fehlgeschlagen');
    expect(s.at('internal', 1).labels).not.toContain('sf:abnahme-wiederholen');
    expect(s.comments('internal', 1)[0]).toContain('Pull Request o/app#107');
    expect(s.comments('internal', 1)[0]).toContain('Folge-Issue: o/app#8');
    expect(s.at('app', 8).body).toContain('Abnahme-Ursprung: #7\nAbnahme-Vorgänger: privat\n');
    s.state.outcome = 'passed';
    s.close('app', 8);
    await s.run(2);
    expect(s.requests).toEqual([7, 1, 8]);
    for (const [repo, n] of [['app', 8], ['app', 7], ['internal', 1]] as const) expect(s.at(repo, n).labels).toContain('sf:abgenommen');
    expect(s.at('internal', 1).labels).not.toContain('sf:abnahme-fehlgeschlagen');
    expect(s.comments('internal', 1).at(-1)).toContain('Die Abnahme von o/app#8 bestand');
    expect(s.publicText()).not.toMatch(/o\/internal/);
  });

  it('keeps the same number in both repositories apart', async () => {
    const s = await setup();
    s.add('app', 7, { labels: ['harness:done'] });
    s.add('internal', 7, { body: companionBody(7) });
    await s.run();
    expect(s.requests).toEqual([7, 7]);
    expect(s.at('app', 7).labels).toContain('sf:abgenommen');
    expect(s.at('internal', 7).labels).toContain('sf:abgenommen');
    expect(s.comments('internal', 7)[0]).toContain('Abnahme von #7 (Pull Request o/app#107)');
    expect(s.publicText()).not.toMatch(/o\/internal/);
  });

  it('ignores issues of other authors', async () => {
    const s = await setup();
    s.add('app', 7, { labels: ['harness:done', 'sf:abgenommen'] });
    s.add('internal', 1, { body: companionBody(7), user: { login: 'someone' } });
    await s.run();
    expect(s.requests).toEqual([]);
  });

  it.each(['unreachable', 'public'])('accepts the checked repository and logs the reason while the private one is %s', async mode => {
    const s = await setup();
    if (mode === 'public') s.state.private = false; else s.state.reachable = false;
    s.add('app', 7, { labels: ['harness:done'] });
    s.add('internal', 1, { body: companionBody(7) });
    await s.run();
    expect(s.requests).toEqual([7]);
    expect(s.logs).toContainEqual(expect.objectContaining({ outcome: 'private-repository-unavailable', reason: mode === 'public' ? 'not-private' : 'unreachable' }));
  });

  it('does not read the private repository without the key', async () => {
    const s = await setup({ key: false });
    s.add('app', 7, { labels: ['harness:done', 'sf:abgenommen'] });
    s.add('internal', 1, { body: companionBody(7) });
    await s.run();
    expect(s.requests).toEqual([]);
  });
});
