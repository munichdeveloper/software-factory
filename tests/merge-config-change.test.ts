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
  const pr: ConfigPullRequest = { author: bot, head: x.f.head, defaultBranch: 'main', files: [{ path: configPath, status: 'modified' }],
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
    ['an additional file', x => { x.pr.files.push({ path: 'src/index.ts', status: 'modified' }); }],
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
    ['no push of the commit is listed', x => { x.pr.pushes = []; }]
  ])('does not merge when %s', async (_name, change) => {
    const x = setup(); change(x);
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.notes.join()).toContain('nicht automatisch');
  });

  const before = 'a:\n  enabled: true\nother: 1\nb:\n  enabled: true\n';
  const approved = 'a:\n  enabled: false\nother: 1\nb:\n  enabled: true\n';
  const moved = 'a:\n  enabled: true\nother: 1\nb:\n  enabled: false\n';
  /** The Factory updates the stale branch; `merged` is what the branch then holds on top of the bot's commit. */
  async function updated(contents: NonNullable<ConfigPullRequest['contents']>, pusher = bot) {
    const x = setup(); x.f.behindBy = 1;
    expect(await x.pass()).toMatchObject({ updated: 1, merged: 0 });
    x.f.behindBy = 0; x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
    x.pr.commits.push({ sha: x.f.head, parents: ['a'.repeat(40), 'b'.repeat(40)], author: bot });
    x.pr.pushes.unshift({ after: x.f.head, actor: pusher });
    x.pr.contents = contents;
    return x;
  }

  it.each<[string, NonNullable<ConfigPullRequest['contents']>]>([
    ['the base left the config file alone', { before, first: approved, base: before, head: approved }],
    ['the base changed another place of it', { before, first: approved, base: `${before}new: 1\n`, head: `${approved}new: 1\n` }]
  ])('updates a stale branch and then merges the base update when %s', async (_name, contents) => {
    expect(await (await updated(contents)).pass()).toMatchObject({ merged: 1, errors: [] });
  });

  it.each<[string, NonNullable<ConfigPullRequest['contents']>, string?]>([
    ['the merge commit applies the same lines at another place', { before, first: approved, base: before, head: moved }],
    ['the merge commit adds a line', { before, first: approved, base: before, head: `${approved}new: 1\n` }],
    ['the merge commit drops a change of the base', { before, first: approved, base: `${before}new: 1\n`, head: approved }],
    ['the base changed the same lines', { before, first: approved, base: before.replace('true', 'null'), head: approved }],
    ['someone else pushed the merge commit', { before, first: approved, base: before, head: approved }, 'maintainer']
  ])('does not merge an updated branch when %s', async (_name, contents, pusher) => {
    const x = await updated(contents, pusher);
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.notes.join()).toContain('nicht automatisch');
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

it('lists open config branches as candidates and reads author, files, commits, pushes and the config file', async () => {
  const ref = 'sf-manager/config/0f8fad5b-d9cb-469f-a165-70867728950e';
  const [parent, first, mergeBase, head] = ['b', 'a', 'c', 'd'].map(c => c.repeat(40)) as [string, string, string, string];
  const asked: (string | null)[] = [];
  const fetcher = (async input => {
    const url = new URL(String(input)), path = url.pathname;
    if (path.endsWith('/activity')) asked.push(url.searchParams.get('ref'));
    const value = path.endsWith('/pulls') ? [{ number: 5, state: 'open', labels: [], head: { ref } }, { number: 6, state: 'closed', labels: [], head: { ref } },
      { number: 7, state: 'open', labels: [], head: { ref: 'sf-manager/update/1' } }]
      : path.endsWith('/files') ? [{ filename: configPath, status: 'modified' }]
      : path.includes('/contents/') ? { encoding: 'base64', content: Buffer.from(url.searchParams.get('ref')!).toString('base64') }
      : path.includes('/compare/') ? { merge_base_commit: { sha: mergeBase } }
      : path.endsWith('/commits') ? [{ sha: first, parents: [{ sha: parent }], author: { login: bot } }]
      : path.endsWith('/activity') ? [{ after: first, actor: { login: bot } }]
      : path.endsWith('/pulls/5') ? { user: { login: bot }, head: { ref, sha: head } } : { default_branch: 'main' };
    return Response.json(value);
  }) as typeof fetch;
  const port = new GitHubMergePort('owner/target', 'test-token', 'C', 'sf:automerge', fetcher);
  expect(await port.candidates()).toEqual([5]);
  const read = { author: bot, head, defaultBranch: 'main', files: [{ path: configPath, status: 'modified' }],
    commits: [{ sha: first, parents: [parent], author: bot }], pushes: [{ after: first, actor: bot }] };
  const facts = { ...setup().f, number: 5, base: 'e'.repeat(40), head };
  expect(await port.configPullRequest(facts, configPath)).toEqual({ ...read, contents: { before: parent, first, base: mergeBase, head } });
  expect(await port.configPullRequest({ ...facts, head: first }, configPath)).toEqual(read);
  expect(asked).toEqual([`refs/heads/${ref}`, `refs/heads/${ref}`]);
});
