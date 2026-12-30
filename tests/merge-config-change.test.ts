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
    lastWrite: { after: x.f.head, actor: bot } };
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

  it('updates a stale branch the bot created and then merges the base update of the bot', async () => {
    const x = setup(); x.f.behindBy = 1;
    expect(await x.pass()).toMatchObject({ updated: 1, merged: 0 });
    x.f.behindBy = 0; x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
    x.pr.lastWrite = { after: x.f.head, actor: bot };
    expect(await x.pass()).toMatchObject({ merged: 1, errors: [] });
  });

  // The activity type (push, force_push) is not read: only the account and the resulting commit count.
  it.each([0, 1])('neither updates nor merges after a foreign write (behind by %i) and says so once', async behindBy => {
    const x = setup(); x.f.behindBy = behindBy; x.pr.lastWrite!.actor = 'maintainer';
    expect(await x.pass()).toMatchObject({ merged: 0, updated: 0, errors: [] });
    x.f.base = '4'.repeat(40);
    expect(await x.pass()).toMatchObject({ merged: 0, updated: 0, errors: [] });
    expect(x.api.update).not.toHaveBeenCalled();
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.api.comment).toHaveBeenCalledTimes(1);
    expect(vi.mocked(x.api.comment).mock.calls[0]![1]).toContain('anderes Konto');
  });

  it.each<[string, (x: ReturnType<typeof setup>) => void]>([
    ['is missing', x => { delete x.pr.lastWrite; }],
    ['does not match the head yet', x => { x.pr.lastWrite!.after = '2'.repeat(40); }]
  ])('waits while the activity entry %s', async (_name, change) => {
    const x = setup(); x.f.behindBy = 1; change(x);
    expect(await x.pass()).toMatchObject({ merged: 0, updated: 0, errors: [] });
    expect(x.api.update).not.toHaveBeenCalled();
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.api.comment).not.toHaveBeenCalled();
    expect(x.notes.join()).toContain('nächste Durchlauf');
  });

  it('does not merge when a foreign account writes between the first read and the merge', async () => {
    const x = setup(); let reads = 0;
    x.api.configPullRequest = vi.fn(async () => structuredClone(++reads > 1 ? { ...x.pr, lastWrite: { after: x.f.head, actor: 'maintainer' } } : x.pr));
    expect(await x.pass()).toMatchObject({ merged: 0, errors: [] });
    expect(reads).toBe(2);
    expect(x.api.merge).not.toHaveBeenCalled();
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

it('lists open config branches as candidates and reads author, head, files and the newest activity entry', async () => {
  const ref = 'sf-manager/config/0f8fad5b-d9cb-469f-a165-70867728950e';
  const head = 'd'.repeat(40);
  const asked: string[] = [];
  let activity: unknown[] = [{ after: head, actor: { login: bot }, activity_type: 'branch_creation' }];
  const fetcher = (async input => {
    const url = new URL(String(input)), path = url.pathname;
    asked.push(path.endsWith('/activity') ? `${path}?${url.searchParams}` : path);
    const value = path.endsWith('/pulls') ? [{ number: 5, state: 'open', labels: [], head: { ref } }, { number: 6, state: 'closed', labels: [], head: { ref } },
      { number: 7, state: 'open', labels: [], head: { ref: 'sf-manager/update/1' } }]
      : path.endsWith('/files') ? [{ filename: configPath, status: 'modified' }]
      : path.endsWith('/activity') ? activity
      : path.endsWith('/pulls/5') ? { user: { login: bot }, head: { ref, sha: head } } : { default_branch: 'main' };
    return Response.json(value);
  }) as typeof fetch;
  const port = new GitHubMergePort('owner/target', 'test-token', 'C', 'sf:automerge', fetcher);
  expect(await port.candidates()).toEqual([5]);
  const read = { author: bot, head, defaultBranch: 'main', files: [{ path: configPath, status: 'modified' }] };
  const facts = { ...setup().f, number: 5, head };
  asked.length = 0;
  expect(await port.configPullRequest(facts)).toEqual({ ...read, lastWrite: { after: head, actor: bot } });
  const query = new URLSearchParams({ ref: `refs/heads/${ref}`, direction: 'desc', per_page: '1' });
  expect(asked.sort()).toEqual(['/repos/owner/target', `/repos/owner/target/activity?${query}`, '/repos/owner/target/pulls/5', '/repos/owner/target/pulls/5/files']);
  activity = [];
  expect(await port.configPullRequest(facts)).toEqual(read);
});
