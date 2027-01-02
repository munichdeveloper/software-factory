import { createHash } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import { Pool, type PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import { RuntimeEffects } from '../src/runtime/effects.js';
import { RuntimeStore } from '../src/runtime/store.js';
import { legacyCommitIdentity, RuntimeCodingPublisher } from '../src/runtime/publisher.js';
import { snapshotSchema } from '../src/runtime/contract.js';
import { hash } from '../src/state/identity.js';
import type { CodingArtifact } from '../src/workers/coding.js';
import { defaultValidationPlan, type ValidationReport } from '../src/runtime/validation-contract.js';
import { reportFor } from './validation-fixtures.js';
import { heldBackBodyMarker, parseHeldBack } from '../src/merge/held-back.js';

class Store extends RuntimeStore {
  effects = new Map<string, { payload_hash: string; phase: string; receipt: unknown }>();
  private tail = Promise.resolve();
  loseReceipt: string | null = null;
  constructor() { super(new Pool()); }
  override async locked<T>(_repo: number, _id: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const previous = this.tail; let unlock!: () => void; this.tail = new Promise(resolve => { unlock = resolve; }); await previous;
    try { return await work({ query: async (sql: string, args: unknown[]) => {
      const key = String(args[2]);
      if (sql.startsWith('SELECT')) return { rows: this.effects.has(key) ? [this.effects.get(key)] : [] };
      if (sql.startsWith('INSERT')) this.effects.set(key, { payload_hash: String(args[3]), phase: String(args[4]), receipt: null });
      if (sql.startsWith('UPDATE')) {
        if (this.loseReceipt === key) { this.loseReceipt = null; throw new Error('Lost database receipt'); }
        Object.assign(this.effects.get(key)!, { phase: args[3], receipt: JSON.parse(String(args[4])) });
      }
      return { rows: [] };
    } } as unknown as PoolClient); } finally { unlock(); }
  }
}
const snapshot = snapshotSchema.parse({ version: 1, repositoryId: 42, repository: 'owner/target',
  release: { factorySha: 'a'.repeat(40), harnessSha: 'b'.repeat(40), workflowHash: 'c'.repeat(64), deploymentName: 'sf-publisher', buildId: 'v1', taskQueue: 'sf-publisher', schemaVersion: 1 },
  admission: { actionId: 'd'.repeat(64), policyHash: 'e'.repeat(64), input: { contractVersion: '1.0', repository: 'owner/target', issueNumber: 2, taskVersion: 'f'.repeat(64),
    description: 'Implement a safe change', acceptanceCriteria: ['Tests pass'], contextReferences: [], executionId: '1'.repeat(32), allowedActions: ['publish_result'],
    limits: { timeoutMinutes: 5, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'codex' } },
  baseSha: '2'.repeat(40), specHash: 'f'.repeat(64), configHash: '3'.repeat(64), requireHumanGate: true });
const artifact = (): CodingArtifact => ({ contractVersion: '3.0', baseSha: snapshot.baseSha,
  result: { contractVersion: '2.0', executionId: snapshot.admission.input.executionId, taskId: 'github:owner/target#2', taskVersion: snapshot.specHash,
    status: 'success', summary: 'Implemented and tested; @nobody <untrusted>', artifacts: [], error: null },
  changes: [{ path: 'result.txt', content: Buffer.from('verified').toString('base64'), mode: '100644' }] });
const previousAttempt = '7'.repeat(32);
function fixture(selectedSnapshot = snapshot, agent: 'codex' | 'claude' = 'codex', previous?: (id: string) => Promise<{ number: number; head: string } | null>) {
  const store = new Store(), writes: { kind: string; body: Record<string, unknown> }[] = [];
  const blobs = new Map<string, string>();
  let branch: string | null = null, pr: Record<string, unknown> | null = null, comment: Record<string, unknown> | null = null, heldComment: Record<string, unknown> | null = null;
  const baseTree: { path: string; type: string; mode: string; sha: string }[] = [];
  let previousBranch = '6'.repeat(40), headTree = 'a'.repeat(40);
  let lost: string | null = null, before: string | null = null, collision = false, duplicate = false, moved: false | 'forward' | 'rewritten' = false;
  const closed: number[] = [];
  const object = (body: unknown) => createHash('sha1').update(JSON.stringify(body)).digest('hex');
  const fetcher: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname).replace('/repos/owner/target', ''), method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {}; let data: unknown, status = 200;
    let kind = '';
    if (method === 'POST') {
      kind = path === '/git/blobs' ? 'blob' : path === '/git/trees' ? 'tree' : path === '/git/commits' ? 'commit' : path === '/git/refs' ? 'branch' : path === '/pulls' ? 'draft-pr' : path === '/issues/2/comments' ? 'publication-comment' : path === '/issues/9/comments' ? 'held-back-comment' : 'superseded-comment';
      if (before === kind) { before = null; throw new Error('Request outcome unknown'); }
      writes.push({ kind, body });
    }
    if (path === '') data = { id: 42, default_branch: 'main' };
    else if (path === `/git/ref/heads/${selectedSnapshot.baseRef ?? 'main'}`) data = { object: { sha: moved ? '9'.repeat(40) : snapshot.baseSha } };
    else if (path.startsWith(`/compare/${snapshot.baseSha}...`)) data = moved === 'forward' ? { status: 'ahead', merge_base_commit: { sha: snapshot.baseSha } } : { status: 'diverged', merge_base_commit: { sha: '1'.repeat(40) } };
    else if (path === `/git/commits/${snapshot.baseSha}`) data = { tree: { sha: '4'.repeat(40) } };
    else if (path === `/git/commits/${'6'.repeat(40)}`) data = { tree: { sha: headTree }, parents: [] };
    else if (path === `/git/trees/${'4'.repeat(40)}`) data = { truncated: false, tree: baseTree };
    else if (path.startsWith('/git/blobs/') && method === 'GET') { const sha = path.split('/').at(-1)!; data = blobs.has(sha) ? { sha, content: blobs.get(sha) } : {}; if (!blobs.has(sha)) status = 404; }
    else if (path === '/git/blobs') { const bytes = Buffer.from(body.content, 'base64'); const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'); blobs.set(sha, body.content); data = { sha }; }
    else if (path === '/git/trees' || path === '/git/commits') data = { sha: object(body) };
    else if (path === `/git/ref/heads/sf/issue-2/${previousAttempt}`) data = { object: { sha: previousBranch } };
    else if (path === `/git/refs/heads/sf/issue-2/${previousAttempt}` && method === 'PATCH') { previousBranch = body.sha; writes.push({ kind: 'branch-update', body }); data = { object: { sha: previousBranch } }; }
    else if (path.startsWith('/git/ref/heads/sf/')) { data = { object: { sha: collision ? '8'.repeat(40) : branch } }; if (!branch && !collision) status = 404; }
    else if (path === '/git/refs') { branch = body.sha; data = { object: { sha: branch } }; }
    else if (path === '/pulls' && method === 'POST') { pr = { ...body, number: 9, html_url: 'https://github.com/owner/target/pull/9', head: { sha: branch }, user: { login: 'factory[bot]' }, state: 'open', merged_at: null }; data = pr; }
    else if (path === '/pulls' && new URL(String(input)).searchParams.get('head') === `owner:sf/issue-2/${previousAttempt}`) data = new URL(String(input)).searchParams.get('state') === 'open'
      ? [{ number: 5, user: { login: 'factory[bot]' } }, { number: 6, user: { login: 'stranger' } }].filter(p => !closed.includes(p.number)) : [];
    else if (path === '/pulls/5' && method === 'GET') data = { number: 5, state: closed.includes(5) ? 'closed' : 'open', merged_at: null, base: { ref: 'main' }, head: { ref: `sf/issue-2/${previousAttempt}`, repo: { id: 42 } }, user: { login: 'factory[bot]' } };
    else if (path === '/pulls') data = pr ? duplicate ? [pr, pr] : [pr] : [];
    else if (/^\/issues\/[56]\/comments$/.test(path) && method === 'POST') data = { id: 2 };
    else if (path === '/pulls/5' && method === 'PATCH' && body.state === undefined) { writes.push({ kind: 'pr-update', body }); data = { number: 5, html_url: 'https://github.com/owner/target/pull/5', ...body }; }
    else if (/^\/pulls\/[56]$/.test(path) && method === 'PATCH') { closed.push(Number(path.split('/').at(-1))); writes.push({ kind: 'close-pr', body: { ...body, number: Number(path.split('/').at(-1)) } }); data = {}; }
    else if (path === '/issues/9/comments' && method === 'POST') { heldComment = { id: 3, body: body.body, user: { login: 'factory[bot]' } }; data = heldComment; }
    else if (path === '/issues/9/comments') data = heldComment ? [heldComment] : [];
    else if (path === '/issues/2/comments' && method === 'POST') { comment = { id: 1, body: body.body, user: { login: 'factory[bot]' } }; data = comment; }
    else if (path === '/issues/2/comments') data = comment ? [comment] : [];
    else throw new Error(`Unexpected simulated API ${method} ${path}`);
    if (method === 'POST' && lost === kind) { lost = null; throw new Error('Response lost after acceptance'); }
    const response = Response.json(data, { status }); Object.defineProperty(response, 'url', { value: String(input) }); return response;
  };
  const api = new Octokit({ auth: 'test-only', request: { fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  const authorize = vi.fn(async () => {});
  const publisher = (identity?: { name: string; email: string }) => new RuntimeCodingPublisher(api, new RuntimeEffects(store, 42, snapshot.admission.input.executionId, hash(selectedSnapshot)), authorize, ['factory[bot]'], agent, identity, previous);
  const publish = (source = artifact(), validation?: ValidationReport) => publisher().publish(selectedSnapshot, source, '2026-11-09T13:00:00.000Z', validation);
  const publishAs = (identity: { name: string; email: string }) => publisher(identity).publish(selectedSnapshot, artifact(), '2026-11-09T13:00:00.000Z');
  return { publisher, store, writes, object, sameTreeAsHead: (body: unknown) => { headTree = object(body); }, publish, publishAs, authorize, base: (path: string, text: string) => { const content = Buffer.from(text).toString('base64'); const bytes = Buffer.from(text); const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'); blobs.set(sha, content); baseTree.push({ path, type: 'blob', mode: '100644', sha }); }, lose: (key: string) => { lost = key; }, failBefore: (key: string) => { before = key; }, collide: () => { collision = true; }, duplicate: () => { duplicate = true; }, move: (how: 'forward' | 'rewritten' = 'rewritten') => { moved = how; } };
}
it('serializes concurrent publishers, creates exactly one draft and reuses durable receipts', async () => {
  const f = fixture(); const [a, b] = await Promise.all([f.publish(), f.publish()]); expect(a).toEqual(b);
  expect(f.writes.filter(w => w.kind === 'draft-pr')).toHaveLength(1); expect(f.writes.filter(w => w.kind === 'publication-comment')).toHaveLength(1);
  const pr = f.writes.find(w => w.kind === 'draft-pr')!; expect(pr.body.draft).toBe(true); expect(pr.body.body).toContain('＠nobody &lt;untrusted&gt;');
  expect(f.writes.find(w => w.kind === 'commit')!.body.author).toMatchObject({ date: '2026-11-09T13:00:00.000Z' });
});
it('keeps original blocked status and separate validation visible while reconciling a lost review-PR response', async()=>{
  const plan=defaultValidationPlan(),selected=snapshotSchema.parse({...snapshot,validationPlan:plan}),source=artifact();source.result.status='blocked';const validation=reportFor(source,plan);
  const f=fixture(selected);f.lose('draft-pr');await expect(f.publish(source,validation)).rejects.toThrow();await f.publish(source,validation);
  const prs=f.writes.filter(w=>w.kind==='draft-pr');expect(prs).toHaveLength(1);expect(prs[0]!.body.draft).toBe(true);expect(prs[0]!.body.title).toContain('Review');
  expect(prs[0]!.body.body).toContain('Original model status: **blocked**');expect(prs[0]!.body.body).toContain('validation: **passed**');expect(source.result.status).toBe('blocked');
});
it('requires exact independent evidence and marks failed checks as review-required without changing the model result', async()=>{
  const plan=defaultValidationPlan(),selected=snapshotSchema.parse({...snapshot,validationPlan:plan}),source=artifact(),f=fixture(selected);
  await expect(f.publish(source)).rejects.toThrow('VALIDATION_REPORT_REQUIRED');expect(f.writes).toEqual([]);
  const report=reportFor(source,plan,'failed');await f.publish(source,report);const pr=f.writes.find(w=>w.kind==='draft-pr')!;
  expect(pr.body.title).toContain('Review');expect(pr.body.body).toContain('validation: **failed**');expect(source.result.status).toBe('success');
  const forged=fixture(selected);await expect(forged.publish(source,{...report,artifactHash:'f'.repeat(64)})).rejects.toThrow('UNRELATED_VALIDATION_REPORT');expect(forged.writes).toEqual([]);
});
it('replaces the draft of the attempt a rework continues, and no pull request of anybody else', async () => {
  const rework = snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, contextReferences: [`urn:sf-rework:${previousAttempt}`] } } });
  const f = fixture(rework); await f.publish(); await f.publish();
  expect(f.writes.filter(w => w.kind === 'draft-pr')).toHaveLength(1);
  expect(f.writes.filter(w => w.kind === 'close-pr').map(w => w.body)).toEqual([{ state: 'closed', number: 5 }]);
  expect(f.writes.filter(w => w.kind === 'superseded-comment').map(w => w.body.body)).toEqual(['Superseded by #9: a further attempt that continues these changes after the failed validation.']);
  const plain = fixture(); await plain.publish();
  expect(plain.writes.some(w => w.kind === 'close-pr')).toBe(false);
});
it('publishes the complete change of a replacing ops run as one commit on a new branch from the base and closes the replaced pull request', async () => {
  const opsInput = { ...snapshot.admission.input, title: 'Safe change', contextReferences: [`urn:sf-rework:${previousAttempt}`, 'urn:sf-ops-rework'] };
  const replacing = snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: opsInput } });
  const source = artifact(); source.result.summary = 'Replace: an earlier commit held a test password; the current files are clean.';
  const f = fixture(replacing, 'codex', async id => id === previousAttempt ? { number: 5, head: '6'.repeat(40) } : null);
  const pr = await f.publish(source);
  expect(pr.number).toBe(9);
  const commit = f.writes.find(w => w.kind === 'commit')!.body;
  expect(commit.parents).toEqual([snapshot.baseSha]);
  expect(f.writes.filter(w => w.kind === 'commit')).toHaveLength(1);
  expect(f.writes.find(w => w.kind === 'branch')!.body.ref).toBe(`refs/heads/sf/issue-2/${snapshot.admission.input.executionId}`);
  expect(f.writes.find(w => w.kind === 'draft-pr')!.body.body).toContain('Replaces #5');
  expect(f.writes.filter(w => w.kind === 'close-pr').map(w => w.body)).toEqual([{ state: 'closed', number: 5 }]);
  expect(f.writes.filter(w => w.kind === 'superseded-comment').map(w => w.body.body)).toEqual(['Replaced by #9: the ops run published its complete change as one commit on a new branch from the base.']);
  // Without the report the run continues the pull request's branch: the earlier head is the parent, no new branch, nothing replaced.
  const plain = fixture(replacing, 'codex', async () => ({ number: 5, head: '6'.repeat(40) }));
  const continuing = await plain.publish();
  expect(continuing.number).toBe(5);
  expect((plain.writes.find(w => w.kind === 'commit')!.body.parents as string[])[0]).toBe('6'.repeat(40));
  expect(plain.writes.some(w => w.kind === 'branch-update')).toBe(true);
  expect(plain.writes.some(w => w.kind === 'branch' || w.kind === 'draft-pr' || w.kind === 'close-pr')).toBe(false);
  expect(plain.writes.some(w => JSON.stringify(w.body).includes('Replaces'))).toBe(false);
});
const opsReplace = () => {
  const opsInput = { ...snapshot.admission.input, title: 'Safe change', contextReferences: [`urn:sf-rework:${previousAttempt}`, 'urn:sf-ops-rework'] };
  const source = artifact(); source.result.summary = 'Replace: an earlier commit held a test password; the current files are clean.';
  return { selected: snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: opsInput } }), source };
};
const sameHead = async (selected: typeof snapshot) => {
  const probe = fixture(snapshot); await probe.publish();
  const f = fixture(selected, 'codex', async () => ({ number: 5, head: '6'.repeat(40) }));
  f.sameTreeAsHead(probe.writes.find(w => w.kind === 'tree')!.body); return f;
};
it('ends a continuation whose tree equals the continued head as NO_CHANGES without a new head', async () => {
  const rework = snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, title: 'Safe change', contextReferences: [`urn:sf-rework:${previousAttempt}`] } } });
  const f = await sameHead(rework);
  await expect(f.publish()).rejects.toThrow('NO_CHANGES');
  expect(f.writes.some(w => ['commit', 'branch', 'branch-update', 'draft-pr'].includes(w.kind))).toBe(false);
});
it('treats Replace: without a tree change against the replaced pull request as rework on the same pull request', async () => {
  const { selected, source } = opsReplace(), f = await sameHead(selected);
  await expect(f.publish(source)).rejects.toThrow('NO_CHANGES');
  expect(f.writes.some(w => ['commit', 'branch', 'branch-update', 'draft-pr', 'close-pr'].includes(w.kind))).toBe(false);
});
it('accepts Replace: when the tree differs from the replaced pull request', async () => {
  const { selected, source } = opsReplace();
  const f = fixture(selected, 'codex', async () => ({ number: 5, head: '6'.repeat(40) }));
  expect((await f.publish(source)).number).toBe(9);
  expect(f.writes.find(w => w.kind === 'draft-pr')!.body.body).toContain('Replaces #5');
  expect(f.writes.filter(w => w.kind === 'close-pr').map(w => w.body)).toEqual([{ state: 'closed', number: 5 }]);
});
it('finishes a replacing publication whose later effect was lost after the replaced pull request was closed', async () => {
  const opsInput = { ...snapshot.admission.input, title: 'Safe change', contextReferences: [`urn:sf-rework:${previousAttempt}`, 'urn:sf-ops-rework'] };
  const replacing = snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: opsInput } });
  const source = artifact(); source.result.summary = 'Replace: an earlier commit held a test password; the current files are clean.';
  const f = fixture(replacing, 'codex', async id => id === previousAttempt ? { number: 5, head: '6'.repeat(40) } : null);
  f.lose('publication-comment'); await expect(f.publish(source)).rejects.toThrow('Response lost after acceptance');
  // The replaced pull request is closed now: the retry decides the same and neither conflicts nor closes it twice.
  expect(f.writes.filter(w => w.kind === 'close-pr')).toHaveLength(1);
  const pr = await f.publish(source);
  expect(pr.number).toBe(9);
  expect(f.writes.filter(w => w.kind === 'close-pr')).toHaveLength(1);
  expect(f.writes.filter(w => w.kind === 'draft-pr')).toHaveLength(1);
  expect(f.writes.filter(w => w.kind === 'commit')).toHaveLength(1);
});
it('publishes canary changes only against the frozen integration branch', async () => {
  const f = fixture(snapshotSchema.parse({...snapshot,baseRef:'test/temporal-rc'})); await f.publish();
  expect(f.writes.find(w=>w.kind==='draft-pr')!.body.base).toBe('test/temporal-rc');
  const moved=fixture(snapshotSchema.parse({...snapshot,baseRef:'test/temporal-rc'}));moved.move('forward');
  await expect(moved.publish()).rejects.toThrow('BASE_MOVED'); expect(moved.writes).toEqual([]);
});
it('cannot publish a model change outside the frozen canary path scope', async () => {
  const f=fixture(snapshotSchema.parse({...snapshot,allowedPaths:['docs/canary.md']}));
  await expect(f.publish()).rejects.toThrow('ARTIFACT_OUTSIDE_RUNTIME_SCOPE');expect(f.writes).toEqual([]);
  const allowed=fixture(snapshotSchema.parse({...snapshot,allowedPaths:['result.txt']}));await allowed.publish();
  expect(allowed.writes.filter(w=>w.kind==='draft-pr')).toHaveLength(1);
});
it.each(['blob', 'tree', 'commit', 'branch', 'draft-pr', 'publication-comment'])('reconciles lost %s response across a fresh publisher instance', async key => {
  const f = fixture(); f.lose(key); await expect(f.publish()).rejects.toThrow();
  const result = await f.publish(); expect(result.number).toBe(9);
  for (const operation of ['branch', 'draft-pr', 'publication-comment']) expect(f.writes.filter(w => w.kind === operation)).toHaveLength(1);
});
it.each(['branch', 'draft-pr', 'publication-comment'])('recovers GitHub acceptance before the %s database receipt', async key => {
  const f = fixture(); f.store.loseReceipt = key; await expect(f.publish()).rejects.toThrow('Lost database receipt'); await f.publish();
  expect(f.writes.filter(w => w.kind === key)).toHaveLength(1);
});
it('blocks an ambiguous PR request without evidence rather than sending again', async () => {
  const f = fixture(); f.failBefore('draft-pr'); await expect(f.publish()).rejects.toThrow();
  await expect(f.publish()).rejects.toThrow('EFFECT_UNCERTAIN'); expect(f.writes.filter(w => w.kind === 'draft-pr')).toHaveLength(0);
});
it('publishes after the default branch moved forward, but not after it was rewritten', async () => {
  const forward = fixture(); forward.move('forward'); await forward.publish();
  expect(forward.writes.find(w => w.kind === 'commit')!.body.parents).toEqual([snapshot.baseSha]);
  expect(forward.writes.find(w => w.kind === 'draft-pr')!.body.base).toBe('main');
  const rewritten = fixture(); rewritten.move('rewritten'); await expect(rewritten.publish()).rejects.toThrow('BASE_MOVED'); expect(rewritten.writes).toEqual([]);
});
it('rejects changed artifacts, protected paths, base changes, branch collisions and duplicate PR evidence', async () => {
  const f = fixture(); await f.publish(); const changed = artifact(); changed.changes[0]!.content = 'eA=='; await expect(f.publish(changed)).rejects.toThrow('EFFECT_PAYLOAD_CONFLICT');
  const protectedArtifact = artifact(); protectedArtifact.changes[0]!.path = '.github/software-factory.yml'; const p = fixture(); await expect(p.publish(protectedArtifact)).rejects.toThrow('Protected'); expect(p.writes).toEqual([]);
  const moved = fixture(); moved.move(); await expect(moved.publish()).rejects.toThrow('BASE_MOVED'); expect(moved.writes).toEqual([]);
  const collision = fixture(); collision.collide(); await expect(collision.publish()).rejects.toThrow('EXECUTION_BRANCH_CONFLICT');
  const duplicate = fixture(); duplicate.lose('draft-pr'); await expect(duplicate.publish()).rejects.toThrow(); duplicate.duplicate(); await expect(duplicate.publish()).rejects.toThrow('MULTIPLE_EXECUTION_PRS');
});
it('reauthorizes before every new external effect and never writes after revocation', async () => {
  const f = fixture(); f.authorize.mockRejectedValue(new Error('APPROVAL_REVOKED')); await expect(f.publish()).rejects.toThrow('APPROVAL_REVOKED'); expect(f.writes).toEqual([]);
});
it('authorizes refs, pull requests and comments, not every content-addressed object (software-factory#93)', async () => {
  const many = (count: number) => { const source = artifact();
    source.changes = Array.from({ length: count }, (_, i) => ({ path: `file-${i}.txt`, content: Buffer.from(`content ${i}`).toString('base64'), mode: '100644' as const }));
    return source; };
  const one = fixture(); await one.publish(many(1)); const few = one.authorize.mock.calls.length;
  const f = fixture(); await f.publish(many(30));
  expect(f.writes.filter(w => w.kind === 'blob')).toHaveLength(30);
  expect(f.authorize.mock.calls.length).toBe(few);
  expect(few).toBeLessThanOrEqual(6);
});
it('names the agent that wrote the change in commit and title, and keeps the Codex text', async () => {
  const codex = fixture(); await codex.publish();
  expect(codex.writes.find(w => w.kind === 'draft-pr')!.body.title).toBe('Implement #2 with Codex');
  const claude = fixture(snapshot, 'claude'); await claude.publish();
  expect(claude.writes.find(w => w.kind === 'draft-pr')!.body.title).toBe('Implement #2 with Claude');
  expect(claude.writes.find(w => w.kind === 'commit')!.body.message).toMatch(/^Implement #2 with Claude\n/);
});

it('commits as the App bot user, and finishes a publication begun under the earlier identity with that one', async () => {
  const bot = { name: 'factory[bot]', email: '354123657+factory[bot]@users.noreply.github.com' };
  const fresh = fixture(); await fresh.publishAs(bot);
  expect(fresh.writes.find(w => w.kind === 'commit')!.body).toMatchObject({ author: { ...bot, date: '2026-11-09T13:00:00.000Z' }, committer: bot });
  const begun = fixture(); begun.lose('commit');
  await expect(begun.publish()).rejects.toThrow('Response lost after acceptance');
  await begun.publishAs(bot);
  const commits = begun.writes.filter(w => w.kind === 'commit');
  expect(commits.map(w => (w.body.author as { email: string }).email)).toEqual([legacyCommitIdentity.email, legacyCommitIdentity.email]);
  expect(begun.writes.filter(w => w.kind === 'draft-pr')).toHaveLength(1);
});
it('holds GitHub folder files back: not on the branch, shown and carried in one comment, named in the PR text (#320)', async () => {
  const f = fixture(); f.base('.github/workflows/test.yml', 'jobs:\n  test:\n    runs-on: ubuntu-22.04\n');
  const source = artifact(); source.changes.push({ path: '.github/workflows/test.yml', content: Buffer.from('jobs:\n  test:\n    runs-on: ubuntu-latest\n').toString('base64'), mode: '100644' });
  const pr = await f.publish(source);
  const tree = f.writes.find(w => w.kind === 'tree')!.body.tree as { path: string }[];
  expect(tree.map(t => t.path)).toEqual(['result.txt']);
  expect(f.writes.filter(w => w.kind === 'blob')).toHaveLength(1);
  const comment = f.writes.find(w => w.kind === 'held-back-comment')!.body.body as string;
  const data = parseHeldBack(comment)!;
  expect(data.head).toBe(pr.head); expect(data.files.map(x => x.path)).toEqual(['.github/workflows/test.yml']);
  expect(comment).toContain('-    runs-on: ubuntu-22.04\n+    runs-on: ubuntu-latest');
  expect(f.writes.find(w => w.kind === 'draft-pr')!.body.body).toContain(heldBackBodyMarker(data.id));
  // A retry reuses the comment instead of posting it again.
  await f.publish(source); expect(f.writes.filter(w => w.kind === 'held-back-comment')).toHaveLength(1);
});
it('opens a pull request for held-back files alone, keeping the base tree', async () => {
  const f = fixture(); const source = artifact();
  source.changes = [{ path: '.github/dependabot.yml', content: Buffer.from('version: 2\n').toString('base64'), mode: '100644' }];
  await f.publish(source);
  expect(f.writes.some(w => w.kind === 'tree')).toBe(false);
  expect(f.writes.find(w => w.kind === 'commit')!.body.tree).toBe('4'.repeat(40));
  expect(f.writes.some(w => w.kind === 'held-back-comment')).toBe(true);
});
it('refuses to hold back a change to a Factory wrapper of the base, or one too large to show', async () => {
  const f = fixture(); f.base('.github/workflows/factory-manager.yml', 'jobs:\n  run:\n    uses: munichdeveloper/software-factory/.github/workflows/x.yml@abc\n');
  const source = artifact(); source.changes.push({ path: '.github/workflows/factory-manager.yml', content: null, mode: '100644' });
  await expect(f.publish(source)).rejects.toThrow('PROTECTED_PATH_REQUIRED'); expect(f.writes).toEqual([]);
  const big = fixture(); const large = artifact();
  large.changes.push({ path: '.github/workflows/big.yml', content: Buffer.from('x'.repeat(70000)).toString('base64'), mode: '100644' });
  await expect(big.publish(large)).rejects.toThrow('HELD_BACK_TOO_LARGE');
  expect(big.writes.some(w => ['branch', 'draft-pr'].includes(w.kind))).toBe(false);
});
it('tells the gate which npm packages the change adds and publishes nothing when the gate refuses (software-factory#1216)', async () => {
  const f = fixture(); f.base('package.json', JSON.stringify({ dependencies: { zod: '1' } }));
  const source = artifact(); source.changes = [{ path: 'package.json', content: Buffer.from(JSON.stringify({ dependencies: { zod: '2', 'left-pad': '1' } })).toString('base64'), mode: '100644' }];
  const gate = vi.fn(async () => { throw new Error('REFUSED'); });
  await expect(f.publisher().publish(snapshot, source, '2026-11-09T13:00:00.000Z', undefined, gate)).rejects.toThrow('REFUSED');
  expect(gate).toHaveBeenCalledWith({ newPackages: ['left-pad'], pullRequest: null });
  expect(f.writes.filter(w => ['commit', 'branch', 'draft-pr'].includes(w.kind))).toEqual([]);
});
