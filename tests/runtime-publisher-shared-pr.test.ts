import { createHash } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import { Pool, type PoolClient } from 'pg';
import { expect, it } from 'vitest';
import { RuntimeEffects } from '../src/runtime/effects.js';
import { RuntimeStore } from '../src/runtime/store.js';
import { pullRequestTitle, RuntimeCodingPublisher } from '../src/runtime/publisher.js';
import { snapshotSchema } from '../src/runtime/contract.js';
import { hash } from '../src/state/identity.js';
import type { CodingArtifact } from '../src/workers/coding.js';
import { defaultValidationPlan } from '../src/runtime/validation-contract.js';
import { reportFor } from './validation-fixtures.js';

class Store extends RuntimeStore {
  effects = new Map<string, { payload_hash: string; phase: string; receipt: unknown }>();
  private tail = Promise.resolve();
  constructor() { super(new Pool()); }
  override async locked<T>(_repo: number, _id: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const previous = this.tail; let unlock!: () => void; this.tail = new Promise(resolve => { unlock = resolve; }); await previous;
    try { return await work({ query: async (sql: string, args: unknown[]) => {
      const key = `${args[1]}:${args[2]}`;
      if (sql.startsWith('SELECT')) return { rows: this.effects.has(key) ? [this.effects.get(key)] : [] };
      if (sql.startsWith('INSERT')) this.effects.set(key, { payload_hash: String(args[3]), phase: String(args[4]), receipt: null });
      if (sql.startsWith('UPDATE')) {
        Object.assign(this.effects.get(key)!, { phase: args[3], receipt: JSON.parse(String(args[4])) });
      }
      return { rows: [] };
    } } as unknown as PoolClient); } finally { unlock(); }
  }
}
const first = '1'.repeat(32), second = '3'.repeat(32), pushedByPerson = 'c'.repeat(40);
const make = (executionId: string, extra: Record<string, unknown> = {}, refs: string[] = [], validate = false) => snapshotSchema.parse({ version: 1, repositoryId: 42, repository: 'owner/target',
  release: { factorySha: 'a'.repeat(40), harnessSha: 'b'.repeat(40), workflowHash: 'c'.repeat(64), deploymentName: 'sf-publisher', buildId: 'v1', taskQueue: 'sf-publisher', schemaVersion: 1 },
  admission: { actionId: 'd'.repeat(64), policyHash: 'e'.repeat(64), input: { contractVersion: '1.0', repository: 'owner/target', issueNumber: 2, taskVersion: 'f'.repeat(64),
    description: 'Implement a safe change', acceptanceCriteria: ['Tests pass'], contextReferences: refs, executionId, allowedActions: ['publish_result'],
    limits: { timeoutMinutes: 5, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'codex', title: 'Dienste-Tab: Prüfung je Dienst', ...extra } },
  baseSha: '2'.repeat(40), specHash: 'f'.repeat(64), configHash: '3'.repeat(64), requireHumanGate: true, ...(validate ? { validationPlan: defaultValidationPlan() } : {}) });
const artifactFor = (s: ReturnType<typeof make>): CodingArtifact => ({ contractVersion: '3.0', baseSha: s.baseSha,
  result: { contractVersion: '2.0', executionId: s.admission.input.executionId, taskId: 'github:owner/target#2', taskVersion: s.specHash, status: 'success', summary: 'Done', artifacts: [], error: null },
  changes: [{ path: 'result.txt', content: Buffer.from(s.admission.input.executionId).toString('base64'), mode: '100644' }] });
interface FakePr { number: number; title?: string; body?: string; html_url: string; head: { sha?: string; ref: string; repo: { id: number } };
  base: { ref: string }; user: { login: string }; state: string; merged_at: null }
/** One shared fake repository: a branch, its pull request and every write, across attempts. */
function github() {
  const store = new Store(), writes: { kind: string; body: Record<string, unknown> }[] = [];
  const refs = new Map<string, string>(), prs = new Map<number, FakePr>();
  const commits = new Map<string, string[]>(); let lostUpdate = false, baseMoved = false, mergeConflict = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = decodeURIComponent(url.pathname).replace('/repos/owner/target', ''), method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {}; let data: unknown = {}, status = 200;
    if (path === '') data = { id: 42, default_branch: 'main' };
    else if (path === '/git/ref/heads/main') data = { object: { sha: '2'.repeat(40) } };
    else if (path === `/git/commits/${'2'.repeat(40)}`) data = { tree: { sha: '4'.repeat(40) } };
    else if (path === `/git/trees/${'4'.repeat(40)}`) data = { truncated: false, tree: [] };
    else if (path.startsWith('/git/commits/') && commits.has(path.slice('/git/commits/'.length))) data = { tree: { sha: '4'.repeat(40) }, parents: commits.get(path.slice('/git/commits/'.length))!.map(sha => ({ sha })) };
    else if (path.startsWith('/git/commits/')) data = { tree: { sha: '4'.repeat(40) }, parents: [] };
    else if (path === '/merges' && method === 'POST') {
      writes.push({ kind: 'merge', body });
      if (mergeConflict) status = 409; else { const sha = hash(body).slice(0, 40); commits.set(sha, [refs.get(body.base)!, body.head]); refs.set(body.base, sha); status = 201; data = { sha }; }
    }
    else if (path.startsWith('/git/blobs/')) status = 404;
    else if (path === '/git/blobs' && method === 'POST') { const bytes = Buffer.from(body.content, 'base64'); data = { sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') }; }
    else if (path === '/git/trees' || path === '/git/commits') { const sha = hash(body).slice(0, 40); if (path === '/git/commits') writes.push({ kind: 'commit', body }); data = { sha }; }
    // Every attempt here starts from the same base, so each published head contains it.
    else if (path.startsWith('/compare/')) { const [base] = path.slice('/compare/'.length).split('...'); data = baseMoved ? { status: 'diverged', merge_base_commit: { sha: '5'.repeat(40) } } : { status: 'ahead', merge_base_commit: { sha: base } }; }
    else if (path.startsWith('/git/ref/heads/')) { const sha = refs.get(path.slice('/git/ref/heads/'.length)); if (!sha) status = 404; data = { object: { sha } }; }
    else if (path === '/git/refs') { refs.set(body.ref.replace('refs/heads/', ''), body.sha); writes.push({ kind: 'create-ref', body }); data = { object: { sha: body.sha } }; }
    else if (path.startsWith('/git/refs/heads/') && method === 'PATCH') {
      writes.push({ kind: 'update-ref', body }); refs.set(path.slice('/git/refs/heads/'.length), body.sha); data = { object: { sha: body.sha } };
      if (lostUpdate) { lostUpdate = false; throw new Error('Response lost after acceptance'); }
    }
    else if (path === '/pulls' && method === 'POST') { const number = prs.size + 9; const pr = { ...body, number, html_url: `https://github.com/owner/target/pull/${number}`, head: { sha: refs.get(body.head), ref: body.head, repo: { id: 42 } },
      base: { ref: 'main' }, user: { login: 'factory[bot]' }, state: 'open', merged_at: null }; prs.set(number, pr); writes.push({ kind: 'create-pr', body }); data = pr; }
    else if (path === '/pulls') data = [...prs.values()].filter(p => `owner:${p.head.ref}` === url.searchParams.get('head'));
    else if (/^\/pulls\/\d+$/.test(path)) { const pr = prs.get(Number(path.split('/').at(-1)));
      if (!pr) status = 404; else { if (method === 'PATCH') { Object.assign(pr, body); writes.push({ kind: 'update-pr', body }); } pr.head.sha = refs.get(pr.head.ref); data = pr; } }
    else if (/^\/issues\/\d+\/comments$/.test(path) && method === 'POST') { writes.push({ kind: 'comment', body }); data = { id: 1, body: body.body, user: { login: 'factory[bot]' } }; }
    else if (/^\/issues\/\d+\/comments$/.test(path)) data = [];
    else throw new Error(`Unexpected simulated API ${method} ${path}`);
    const response = Response.json(data, { status }); Object.defineProperty(response, 'url', { value: String(input) }); return response;
  };
  const api = new Octokit({ auth: 'test-only', request: { fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  const receipts = new Map<string, { number: number; head: string }>();
  const publish = async (s: ReturnType<typeof make>, status: 'passed' | 'failed' = 'passed') => {
    const id = s.admission.input.executionId, source = artifactFor(s);
    const validation = s.validationPlan ? reportFor(source, s.validationPlan, status) : undefined;
    const pr = await new RuntimeCodingPublisher(api, new RuntimeEffects(store, 42, id, hash(s)), async () => {}, ['factory[bot]'], 'claude', undefined,
      async previous => receipts.get(previous) ?? null).publish(s, source, '2026-11-09T13:00:00.000Z', validation);
    receipts.set(id, { number: pr.number, head: pr.head }); return pr;
  };
  return { writes, refs, prs, commits, conflictOnMerge: () => { mergeConflict = true; }, publish, loseUpdate: () => { lostUpdate = true; }, moveBase: () => { baseMoved = true; } };
}
const reworkOfFirst = () => make(second, {}, [`urn:sf-rework:${first}`]);

it('titles the pull request like its issue, without a prefix, whatever the validation said', async () => {
  const ok = github(); await ok.publish(make(first));
  expect(ok.writes.find(w => w.kind === 'create-pr')!.body.title).toBe('Dienste-Tab: Prüfung je Dienst (#2)');
  const failed = github(); await failed.publish(make(first, {}, [], true), 'failed');
  const created = failed.writes.find(w => w.kind === 'create-pr')!.body;
  expect(created.title).toBe('Dienste-Tab: Prüfung je Dienst (#2)'); expect(created.body).toContain('validation: **failed**');
});
it('cuts a long title at a word boundary before the number, within 256 characters', () => {
  const long = `${'wort '.repeat(80)}ende`, title = pullRequestTitle(long, 192);
  expect(title.length).toBeLessThanOrEqual(256); expect(title.endsWith('wort… (#192)')).toBe(true);
  expect(pullRequestTitle('Kurz', 7)).toBe('Kurz (#7)'); expect(pullRequestTitle('a\nb  c', 7)).toBe('a b c (#7)');
});
it('keeps the earlier naming for an execution admitted without a recorded title', async () => {
  const f = github(); await f.publish(make(first, { title: undefined }));
  expect(f.writes.find(w => w.kind === 'create-pr')!.body.title).toBe('Implement #2 with Claude');
});
it('publishes a rework on the earlier branch and pull request, updating title and body, with no supersede', async () => {
  const f = github(), one = await f.publish(make(first)), branch = `sf/issue-2/${first}`;
  const two = await f.publish(reworkOfFirst());
  expect(two.number).toBe(one.number); expect([...f.prs.keys()]).toHaveLength(1);
  const commits = f.writes.filter(w => w.kind === 'commit'); expect(commits[1]!.body.parents).toEqual([one.head]);
  expect(f.refs.get(branch)).toBe(two.head); expect(f.writes.find(w => w.kind === 'update-ref')!.body.force).toBe(false);
  expect(f.prs.get(one.number)!.body).toContain(second); expect(f.writes.some(w => String(w.body.body ?? '').includes('Superseded'))).toBe(false);
  expect(f.writes.filter(w => w.kind === 'create-pr')).toHaveLength(1);
  const three = await f.publish(make('4'.repeat(32), {}, [`urn:sf-rework:${second}`]));
  expect(three.number).toBe(one.number); expect([...f.refs.keys()]).toEqual([branch]);
});
it('stops with EXECUTION_BRANCH_MOVED when the branch moved since the earlier attempt, and does not write', async () => {
  const f = github(); await f.publish(make(first)); f.refs.set(`sf/issue-2/${first}`, pushedByPerson);
  await expect(f.publish(reworkOfFirst())).rejects.toThrow('EXECUTION_BRANCH_MOVED');
  expect(f.refs.get(`sf/issue-2/${first}`)).toBe(pushedByPerson); expect(f.writes.some(w => w.kind === 'update-ref')).toBe(false);
});
it('returns the same receipt when retried after a lost branch update', async () => {
  const f = github(), one = await f.publish(make(first)); f.loseUpdate();
  await expect(f.publish(reworkOfFirst())).rejects.toThrow();
  const retried = await f.publish(reworkOfFirst()), again = await f.publish(reworkOfFirst());
  expect(retried).toEqual(again); expect(retried.number).toBe(one.number); expect(f.refs.get(`sf/issue-2/${first}`)).toBe(retried.head);
});
it('opens a new branch and pull request when the earlier pull request is closed', async () => {
  const f = github(), one = await f.publish(make(first)); f.prs.get(one.number)!.state = 'closed';
  const two = await f.publish(reworkOfFirst());
  expect(two.number).not.toBe(one.number); expect(f.refs.has(`sf/issue-2/${second}`)).toBe(true);
  expect(f.writes.filter(w => w.kind === 'commit')[1]!.body.parents).toEqual(['2'.repeat(40)]);
});
it('adds the base as a second parent when the earlier head does not contain it, so the pull request shows only the change', async () => {
  const f = github(), one = await f.publish(make(first)); f.moveBase();
  const two = await f.publish(reworkOfFirst());
  expect(two.number).toBe(one.number);
  expect(f.writes.filter(w => w.kind === 'commit')[1]!.body.parents).toEqual([one.head, '2'.repeat(40)]);
});

it('publishes a rework on top of a branch the Factory moved only by merging the base into it', async () => {
  const f = github(), one = await f.publish(make(first)), branch = `sf/issue-2/${first}`, merged = 'd'.repeat(40);
  f.commits.set(merged, [one.head, '5'.repeat(40)]); f.refs.set(branch, merged);
  const two = await f.publish(reworkOfFirst());
  const merge = f.writes.find(w => w.kind === 'merge')!; expect(merge.body.base).toBe(branch);
  expect(two.head).toBe(f.refs.get(branch)); expect(two.head).not.toBe(merged);
  expect(f.commits.get(two.head)).toEqual([merged, merge.body.head]); expect(f.writes.some(w => w.kind === 'update-ref')).toBe(false);
});
it('still stops with EXECUTION_BRANCH_MOVED when the base merge into the branch conflicts with the run', async () => {
  const f = github(), one = await f.publish(make(first)), branch = `sf/issue-2/${first}`, merged = 'd'.repeat(40);
  f.commits.set(merged, [one.head, '5'.repeat(40)]); f.refs.set(branch, merged); f.conflictOnMerge();
  await expect(f.publish(reworkOfFirst())).rejects.toThrow('EXECUTION_BRANCH_MOVED');
});
it('still stops with EXECUTION_BRANCH_MOVED when a foreign commit moved the branch, even one with two parents', async () => {
  const f = github(), one = await f.publish(make(first)), branch = `sf/issue-2/${first}`;
  f.commits.set(pushedByPerson, [one.head, '5'.repeat(40)]); f.refs.set(branch, pushedByPerson); f.moveBase();
  await expect(f.publish(reworkOfFirst())).rejects.toThrow('EXECUTION_BRANCH_MOVED');
  expect(f.writes.some(w => w.kind === 'merge')).toBe(false);
});
