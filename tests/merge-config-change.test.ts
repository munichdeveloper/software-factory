import { describe, expect, it, vi } from 'vitest';
import { GitHubMergePort } from '../src/merge/github.js';
import { MergeManager } from '../src/merge/manager.js';
import type { ConfigPullRequest } from '../src/merge/contract.js';
import { addIntent, temporal } from './merge-helpers.js';

const configPath = '.github/software-factory.yml';
const bot = 'sf-manager[bot]';

/** A green config pull request of the SF Manager's bot, next to task #7 whose run has finished. */
function setup() {
  const x = temporal(); x.f.draft = false; x.f.body = ''; x.f.labels = [];
  x.f.headBranch = 'sf-manager/config/0f8fad5b-d9cb-469f-a165-70867728950e';
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  x.cfg.manager.trustedActors = ['github-actions[bot]', bot];
  const file = () => ({ path: configPath, status: 'modified', changes: '-old: 1\n+new: 2' });
  const pr: ConfigPullRequest = { author: bot, head: x.f.head, defaultBranch: 'main', files: [file()], firstFiles: [file()],
    commits: [{ sha: x.f.head, parents: ['1'.repeat(40)], author: bot }], pushes: [{ after: x.f.head, actor: bot }] };
  x.api.configPullRequest = vi.fn(async () => structuredClone({ ...pr, head: x.f.head }));
  vi.mocked(x.api.comment).mockImplementation(async (_n, body) => { x.f.comments.push({ id: x.f.comments.length + 1, body, author: bot, createdAt: new Date().toISOString() }); });
  const fail = async (): Promise<never> => { throw new Error('no model may be called'); };
  const reviewer = { review: vi.fn(fail) };
  const notes: string[] = [];
  const reread = { getIssue: vi.fn(), snapshot: vi.fn(async () => structuredClone(x.snapshot)) } as never;
  const pass = (tasks: ConstructorParameters<typeof MergeManager>[4] = reread) => new MergeManager(x.api, x.cfg, reviewer, 'test', tasks,
    { configPath, assessor: { assess: fail } as never, objection: { check: fail } as never, observe: (_n, _step, detail) => { if (detail) notes.push(detail); } })
    .run(structuredClone(x.snapshot));
  return { ...x, pr, reviewer, notes, pass };
}
const running = (x: ReturnType<typeof setup>) => addIntent(x, '9'.repeat(32), []);

describe('config pull requests of the SF Manager', () => {
  it('squash-merges the checked head without any model call', async () => {
    const x = setup(); x.cfg.merge.method = 'merge';
    expect(await x.pass()).toMatchObject({ merged: 1, errors: [] });
    expect(x.api.merge).toHaveBeenCalledWith(52, 'a'.repeat(40), 'squash');
    expect(x.reviewer.review).not.toHaveBeenCalled();
    expect(x.api.context).not.toHaveBeenCalled();
  });

  it.each<[string, (x: ReturnType<typeof setup>) => void]>([
    ['a foreign author', x => { x.pr.author = 'someone'; }],
    ['github-actions[bot] as author', x => { x.pr.author = 'github-actions[bot]'; }],
    ['an additional file', x => { x.pr.files.push({ path: 'src/index.ts', status: 'modified', changes: '+x' }); }],
    ['a removed config file', x => { x.pr.files[0]!.status = 'removed'; }],
    ['another branch name', x => { x.f.headBranch = 'sf-manager/update/0f8fad5b-d9cb-469f-a165-70867728950e'; }],
    ['a fork', x => { x.f.sameRepository = false; }],
    ['another target branch', x => { x.f.baseBranch = 'release'; }]
  ])('leaves a pull request with %s untouched', async (_name, change) => {
    const x = setup(); change(x);
    expect(await x.pass()).toMatchObject({ merged: 0, updated: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.api.update).not.toHaveBeenCalled();
    expect(x.api.comment).not.toHaveBeenCalled();
  });

  it('does not merge a branch with a further commit', async () => {
    const x = setup(); x.f.head = '2'.repeat(40);
    x.pr.commits.push({ sha: x.f.head, parents: ['a'.repeat(40)], author: 'maintainer' });
    expect(await x.pass()).toMatchObject({ merged: 0 });
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.notes.join()).toContain('weitere Commits');
  });

  it.each<[string, (x: ReturnType<typeof setup>) => void]>([
    ['someone else pushed the only commit', x => { x.pr.pushes = [{ after: x.f.head, actor: 'maintainer' }]; }],
    ['no push of the commit is listed', x => { x.pr.pushes = []; }],
    ['the change is not the one of the first commit', x => { x.pr.files[0]!.changes += '\n+trustedActors: [someone]'; }],
    ['GitHub shows no patch', x => { x.pr.files[0]!.changes = x.pr.firstFiles[0]!.changes = ''; }]
  ])('does not merge when %s', async (_name, change) => {
    const x = setup(); change(x);
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.notes.join()).toContain('nicht automatisch');
  });

  it('updates a stale branch and then merges the base update of the Factory', async () => {
    const x = setup(); x.f.behindBy = 1;
    expect(await x.pass()).toMatchObject({ updated: 1, merged: 0 });
    x.f.behindBy = 0; x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
    x.pr.commits.push({ sha: x.f.head, parents: ['a'.repeat(40), 'b'.repeat(40)], author: bot });
    expect(await x.pass()).toMatchObject({ merged: 1 });
  });

  it('waits while a coding run is active, but not for a task awaiting its pull request', async () => {
    const x = setup(); running(x);
    expect(await x.pass()).toMatchObject({ merged: 0 });
    expect(x.notes.join()).toContain('Coding-Lauf');
    // The default fixture holds task #7 with a journaled success: it only waits for its pull request.
    expect((await setup().pass()).merged).toBe(1);
  });

  it('does not merge when a run started before the merge', async () => {
    const x = setup(); const before = structuredClone(x.snapshot);
    running(x); const after = structuredClone(x.snapshot); x.snapshot.comments = before.comments;
    const tasks = { getIssue: vi.fn(), snapshot: vi.fn(async () => after) } as never;
    expect(await x.pass(tasks)).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it('does not merge when the head changed before the merge', async () => {
    const x = setup(); let reads = 0;
    vi.mocked(x.api.facts).mockImplementation(async () => structuredClone(++reads > 1 ? { ...x.f, head: '3'.repeat(40) } : x.f));
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it('keeps the merge gate', async () => {
    const x = setup(); x.f.checks.push({ name: 'extra', state: 'failure' });
    expect(await x.pass()).toMatchObject({ merged: 0 });
    x.f.checks.pop(); x.f.labels = ['sf:blocked'];
    expect(await x.pass()).toMatchObject({ merged: 0 });
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it.each(['failure', 'in_progress'])('does not merge while the check of an external app is %s', async state => {
    const x = setup(); x.f.mergeState = 'UNSTABLE';
    x.f.checks.push({ name: 'GitGuardian', state, external: true });
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.notes.join()).toContain('weitere Prüfung');
  });

  it('does not merge when an external check turned red before the merge', async () => {
    const x = setup(); let reads = 0;
    vi.mocked(x.api.facts).mockImplementation(async () => structuredClone(++reads > 1
      ? { ...x.f, mergeState: 'UNSTABLE', checks: [...x.f.checks, { name: 'GitGuardian', state: 'failure', external: true }] } : x.f));
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it('does not merge when the active runs cannot be read again', async () => {
    const x = setup();
    expect(await x.pass({ getIssue: vi.fn() } as never)).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it('leaves a conflict open with a single note', async () => {
    const x = setup(); x.f.mergeState = 'DIRTY';
    await x.pass(); await x.pass();
    expect(x.api.comment).toHaveBeenCalledTimes(1);
    expect(vi.mocked(x.api.comment).mock.calls[0]![1]).toContain('neue Änderung vorbereiten');
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it('gives the same note when the branch update reports the conflict', async () => {
    const x = setup(); x.f.behindBy = 1;
    vi.mocked(x.api.update).mockRejectedValue(new Error('MERGE_CONFLICT'));
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.comment).toHaveBeenLastCalledWith(52, expect.stringContaining('neue Änderung vorbereiten'));
  });

  it.each<[string, (x: ReturnType<typeof setup>) => void]>([
    ['merging is off', x => { x.cfg.merge.enabled = false; }],
    ['merge_pr is denied', x => { x.cfg.autonomy.overrides.merge_pr = 'deny'; }]
  ])('does nothing where %s', async (_name, change) => {
    const x = setup(); change(x);
    expect(await x.pass()).toMatchObject({ merged: 0 });
    expect(x.api.merge).not.toHaveBeenCalled();
  });

  it('counts towards merge.maxActionsPerRun', async () => {
    const x = setup(); vi.mocked(x.api.candidates).mockResolvedValue([52, 53]);
    vi.mocked(x.api.facts).mockImplementation(async number => structuredClone({ ...x.f, number, state: 'open' }));
    expect(x.cfg.merge.maxActionsPerRun).toBe(1);
    expect(await x.pass()).toMatchObject({ merged: 1, errors: [] });
  });
});

it('lists open config branches as candidates and reads author, files, commits and pushes', async () => {
  const ref = 'sf-manager/config/0f8fad5b-d9cb-469f-a165-70867728950e';
  const file = { filename: configPath, status: 'modified', patch: '@@ -1 +1 @@\n context\n-old: 1\n+new: 2' };
  const asked: (string | null)[] = [];
  const fetcher = (async input => {
    const url = new URL(String(input)), path = url.pathname;
    if (path.endsWith('/activity')) asked.push(url.searchParams.get('ref'));
    const value = path.endsWith('/pulls') ? [{ number: 5, state: 'open', labels: [], head: { ref } }, { number: 6, state: 'closed', labels: [], head: { ref } },
      { number: 7, state: 'open', labels: [], head: { ref: 'sf-manager/update/1' } }]
      : path.endsWith('/files') ? [file]
      : path.endsWith(`/commits/${'a'.repeat(40)}`) ? { files: [file] }
      : path.endsWith('/commits') ? [{ sha: 'a'.repeat(40), parents: [{ sha: 'b'.repeat(40) }], author: { login: bot } }]
      : path.endsWith('/activity') ? [{ after: 'a'.repeat(40), actor: { login: bot } }]
      : path.endsWith('/pulls/5') ? { user: { login: bot }, head: { ref, sha: 'a'.repeat(40) } } : { default_branch: 'main' };
    return Response.json(value);
  }) as typeof fetch;
  const port = new GitHubMergePort('owner/target', 'test-token', 'C', 'sf:automerge', fetcher);
  expect(await port.candidates()).toEqual([5]);
  const files = [{ path: configPath, status: 'modified', changes: '-old: 1\n+new: 2' }];
  expect(await port.configPullRequest(5)).toEqual({ author: bot, head: 'a'.repeat(40), defaultBranch: 'main', files, firstFiles: files,
    commits: [{ sha: 'a'.repeat(40), parents: ['b'.repeat(40)], author: bot }], pushes: [{ after: 'a'.repeat(40), actor: bot }] });
  expect(asked).toEqual([`refs/heads/${ref}`]);
});
