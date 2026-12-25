import { Octokit } from '@octokit/rest';
import { expect, it } from 'vitest';
import { heldBackId, heldBackTrailer } from '../src/merge/held-back.js';
import { dispatchTrigger, GitHubMergePort, textPatch } from '../src/merge/github.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40);
function fixture(options: { approval?: boolean; tooManyThreads?: boolean; noPatch?: boolean; largeFile?: boolean; failMerge?: boolean; forbidden?: boolean;
  files?: { filename: string; status: string; changes: number; patch?: string }[]; basePlan?: string; headPlan?: string; baseText?: string; compare?: Record<string, unknown> } = {}) {
  let currentHead = head;
  const calls: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (input, init) => {
    const url = new URL(String(input)), path = decodeURIComponent(url.pathname), method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {}; calls.push({ path, method, body });
    let value: unknown;
    if (options.forbidden) return new Response('{"message":"Forbidden"}', { status: 403, headers: { 'content-type': 'application/json' } });
    if (path === '/graphql') value = { data: { repository: { pullRequest: { mergeStateStatus: 'CLEAN', reviewDecision: null, mergedBy: null,
      reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [{ body: 'Please check authorization' }] } }], pageInfo: { hasNextPage: !!options.tooManyThreads } } } } } };
    else if (path.endsWith('/rules/branches/main')) value = [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'test-backend' }] } }];
    else if (path.endsWith('/pulls/52/merge')) {
      expect(body.sha).toBe(head); expect(body.merge_method).toBe('squash'); expect(body).not.toHaveProperty('force');
      value = { merged: !options.failMerge, sha: 'd'.repeat(40) };
    } else if (path.endsWith('/pulls/52/update-branch')) {
      expect(body.expected_head_sha).toBe(head); currentHead = 'c'.repeat(40); value = { message: 'Updating' };
    } else if (path.endsWith('/pulls/52')) value = { number: 52, title: 'Feature', body: '', state: 'open', draft: false, labels: [{ name: 'sf:automerge' }], merged: false,
      head: { sha: currentHead, ref: 'feature', repo: { full_name: 'owner/target' } }, base: { ref: 'main' } };
    else if (path.endsWith('/pulls')) value = [
      { number: 52, labels: [{ name: 'sf:automerge' }], head: { ref: 'feature' } },
      { number: 46, labels: [], head: { ref: 'sf/issue-44/run' } }, { number: 1, labels: [], head: { ref: 'unrelated' } }];
    else if (path.endsWith('/comments')) value = method === 'GET' ? [{ id: 1, user: { login: 'maintainer' }, body: 'comment', created_at: '2026-11-07T00:00:00Z' }] : {};
    else if (path.endsWith('/git/ref/heads/main')) value = { object: { sha: base } };
    else if (path.endsWith('/check-runs')) value = { total_count: 1, check_runs: [{ name: 'test-backend', status: 'completed', conclusion: 'success' }] };
    else if (path.endsWith('/statuses')) value = [{ context: 'Vercel', state: 'success' }, { context: 'Vercel', state: 'failure' }];
    else if (path.endsWith('/actions/runs')) value = { total_count: 3, workflow_runs: options.approval ? [
      { head_sha: head, conclusion: 'action_required', name: 'Test', html_url: 'https://github.com/owner/target/actions/runs/1', pull_requests: [{ number: 52 }] },
      { head_sha: base, conclusion: 'action_required', name: 'Stale', pull_requests: [{ number: 52 }] },
      { head_sha: head, conclusion: 'action_required', name: 'Unrelated', pull_requests: [{ number: 99 }] }
    ] : [] };
    else if (path.includes('/compare/')) {
      expect(path).toContain(`${base}...${head}`);
      value = { files: options.files ?? [{ filename: 'file.txt', status: 'modified', patch: options.noPatch ? undefined : '-old\n+new' }], ...options.compare };
    } else if (path.includes('/actions/workflows/')) {
      const name = path.split('/').at(-1)!;
      if (name === 'missing.yml') return new Response('{"message":"Not Found"}', { status: 404, headers: { 'content-type': 'application/json' } });
      value = { id: 1, name, path: `.github/workflows/${name}` };
    } else if (path.includes('/contents/.github/workflows/')) {
      const triggers = path.endsWith('/test.yml') ? 'on:\n  pull_request:\n  push:\n' : 'on:\n  workflow_dispatch:\n  push:\n';
      value = { type: 'file', encoding: 'base64', size: triggers.length, content: Buffer.from(`name: CI\n${triggers}jobs: {}\n`).toString('base64') };
    } else if (path.endsWith('/contents/.github/software-factory.validation.json')) {
      const plan = url.searchParams.get('ref') === base ? options.basePlan : options.headPlan;
      if (plan === undefined) return new Response('{"message":"Not Found"}', { status: 404, headers: { 'content-type': 'application/json' } });
      value = { encoding: 'base64', size: plan.length, content: Buffer.from(plan).toString('base64') };
    } else if (path.endsWith('/contents/bundle/factory.cjs')) value = { encoding: 'base64', size: 3200000, content: '' };
    else if (path.includes('/contents/')) {
      const text = options.baseText !== undefined && url.searchParams.get('ref') === base ? options.baseText : 'new';
      value = { encoding: 'base64', size: options.largeFile ? 999999 : text.length, content: Buffer.from(text).toString('base64') };
    }
    else if (path.includes('/collaborators/')) value = { permission: 'write' };
    else if (path.endsWith('/dispatches')) return new Response(null, { status: 204 });
    else value = { default_branch: 'main' };
    const response = new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href }); return response;
  }) as typeof fetch;
  return { api: new GitHubMergePort('owner/target', 'fixture-token', 'Community', 'sf:automerge', fetcher), calls };
}
it('reads effective rules, native review discussions, exact-head CI and default-branch SHA; narrows candidates before review', async () => {
  const x = fixture(); expect(await x.api.candidates()).toEqual([52, 46]);
  const facts = await x.api.facts(52);
  expect(facts.strictChecks).toBe(true); expect(facts.base).toBe(base); expect(facts.head).toBe(head);
  expect(facts.unresolvedThreads).toEqual(['Please check authorization']);
  expect(facts.checks.filter(c => c.name === 'Vercel')).toEqual([{ name: 'Vercel', state: 'success' }]);
  expect(x.calls.some(c => c.path.includes(`/commits/${head}/check-runs`))).toBe(true);
});
it('loads immutable full source context, binds update and merge mutations to expected SHA, and uses explicit workflow dispatch', async () => {
  const x = fixture(); const facts = await x.api.facts(52);
  const context = await x.api.context(facts, 60, 250000); expect(context.changes[0]!.content).toBe('new');
  expect(await x.api.update(52, head)).toBe('c'.repeat(40)); expect(await x.api.merge(52, head, 'squash')).toBe('d'.repeat(40));
  await x.api.dispatch('test.yml', 'feature'); await x.api.comment(52, 'Explanation'); expect(await x.api.canApprove('maintainer')).toBe(true);
  expect(await x.api.workflowAvailable('publish.yml')).toBe(true);
});
it.each(['threads', 'patch', 'size', 'count', 'context'])('refuses incomplete evidence: %s', async kind => {
  const x = fixture({ tooManyThreads: kind === 'threads', noPatch: kind === 'patch', largeFile: kind === 'size' });
  if (kind === 'threads') { await expect(x.api.facts(52)).rejects.toThrow('threads'); return; }
  const facts = await x.api.facts(52);
  await expect(x.api.context(facts, kind === 'count' ? 0 : 60, kind === 'context' ? 10 : 250000)).rejects.toThrow();
});
it('tells an empty comparison (change already on the base) apart from the file limit and closes such a pull request (software-factory#384)', async () => {
  const empty = fixture({ files: [] });
  await expect(empty.api.context(await empty.api.facts(52), 60, 250000)).rejects.toThrow('Change set is empty');
  await expect(empty.api.context(await empty.api.facts(52), 60, 250000, true)).resolves.toMatchObject({ changes: [] });
  const one = fixture();
  await expect(one.api.context(await one.api.facts(52), 1, 250000)).resolves.toBeDefined();
  await expect(one.api.context(await one.api.facts(52), 0, 250000)).rejects.toThrow('Change set exceeds review file limit');
  await empty.api.closePullRequest(52);
  expect(empty.calls.find(c => c.method === 'PATCH' && c.path.endsWith('/pulls/52'))?.body).toEqual({ state: 'closed' });
});
it('does not treat an HTTP-success merge response with merged=false as completion', async () => {
  await expect(fixture({ failMerge: true }).api.merge(52, head, 'squash')).rejects.toThrow('did not confirm');
});
it('reports only approval-required PR workflows on the exact head alongside green dispatch checks', async () => {
  const x = fixture({ approval: true }); const facts = await x.api.facts(52);
  expect(facts.checks.filter(c => c.state === 'action_required')).toEqual([
    { name: 'Workflow-Freigabe erforderlich: Test (https://github.com/owner/target/actions/runs/1)', state: 'action_required' }
  ]);
  expect(facts.checks).toContainEqual({ name: 'test-backend', state: 'success' });
  expect(x.calls.some(c => c.method !== 'GET' && c.path !== '/graphql')).toBe(false);
});
it('fails closed for unavailable collaborator permission', async () => {
  expect(await fixture({ forbidden: true }).api.canApprove('maintainer')).toBe(false);
});

function routes(table: Record<string, (body: Record<string, unknown>, method: string) => unknown>) {
  const calls: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (input, init) => {
    const url = new URL(String(input)), path = decodeURIComponent(url.pathname), method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {}; calls.push({ path, method, body });
    const key = Object.keys(table).find(k => path.endsWith(k) || path.includes(k));
    if (!key) throw new Error(`unexpected ${method} ${path}`);
    const value = table[key]!(body, method);
    if (value instanceof Response) return value;
    const response = new Response(JSON.stringify(value ?? {}), { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href }); return response;
  }) as typeof fetch;
  return { calls, fetcher };
}
it('treats branch rules unavailable on the plan as absent and reads how far the head is behind the current base', async () => {
  const x = routes({
    '/graphql': () => ({ data: { repository: { pullRequest: { mergeStateStatus: 'CLEAN', reviewDecision: null, mergedBy: null, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }),
    '/rules/branches/main': () => new Response('{"message":"Upgrade to GitHub Pro"}', { status: 403, headers: { 'content-type': 'application/json' } }),
    '/pulls/52': () => ({ number: 52, title: 'F', body: '', state: 'open', draft: false, labels: [], merged: false, head: { sha: head, ref: 'sf/issue-7/x', repo: { full_name: 'owner/target' } }, base: { ref: 'main' } }),
    '/comments': () => [], '/git/ref/heads/main': () => ({ object: { sha: base } }),
    '/check-runs': () => ({ total_count: 0, check_runs: [] }), '/statuses': () => [], '/actions/runs': () => ({ total_count: 0, workflow_runs: [] }),
    [`/compare/${base}...${head}`]: () => ({ behind_by: 3, files: [] }), '/repos/owner/target': () => ({ default_branch: 'main' }) });
  const facts = await new GitHubMergePort('owner/target', 'token', 'Community', 'sf:automerge', x.fetcher).facts(52);
  expect(facts.strictChecks).toBe(false); expect(facts.nativeRequiredChecks).toEqual([]); expect(facts.behindBy).toBe(3);
});
it('lists only open or recently updated pull requests for the broker', async () => {
  const now = Date.parse('2026-11-13T12:00:00Z');
  const x = routes({ '/pulls': () => [
    { number: 3, state: 'open', updated_at: '2026-01-01T00:00:00Z', labels: [], head: { ref: 'sf/issue-1/a' } },
    { number: 4, state: 'closed', updated_at: '2026-11-13T11:00:00Z', labels: [], head: { ref: 'sf/issue-2/b' } },
    { number: 5, state: 'closed', updated_at: '2026-11-01T00:00:00Z', labels: [], head: { ref: 'sf/issue-3/c' } }] });
  expect(await new GitHubMergePort('owner/target', 'token', 'C', 'sf:automerge', x.fetcher, 48 * 3600000, () => now).candidates()).toEqual([3, 4]);
});
it('marks a draft ready only while its head is unchanged', async () => {
  let sha = head;
  const x = routes({ '/pulls/52': () => ({ number: 52, state: 'open', draft: true, node_id: 'PR_node', head: { sha } }),
    '/graphql': body => { expect(body.variables).toEqual({ id: 'PR_node' }); return { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }; } });
  const api = new GitHubMergePort('owner/target', 'token', 'C', 'sf:automerge', x.fetcher);
  await api.ready(52, head); expect(x.calls.filter(c => c.path === '/graphql')).toHaveLength(1);
  sha = 'f'.repeat(40); await expect(api.ready(52, head)).rejects.toThrow('changed'); expect(x.calls.filter(c => c.path === '/graphql')).toHaveLength(1);
});
it('reads check states from the Actions jobs of the exact head where the token has no checks or statuses access', async () => {
  const denied = () => new Response('{"message":"Resource not accessible by integration"}', { status: 403, headers: { 'content-type': 'application/json' } });
  const x = routes({
    '/graphql': () => ({ data: { repository: { pullRequest: { mergeStateStatus: 'CLEAN', reviewDecision: null, mergedBy: null, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }),
    '/rules/branches/main': () => [], '/check-runs': denied, '/statuses': denied,
    '/pulls/52': () => ({ number: 52, title: 'F', body: '', state: 'open', draft: false, labels: [], merged: false, head: { sha: head, ref: 'sf/issue-7/x', repo: { full_name: 'owner/target' } }, base: { ref: 'main' } }),
    '/comments': () => [], '/git/ref/heads/main': () => ({ object: { sha: base } }),
    '/actions/runs/7/jobs': () => ({ total_count: 2, jobs: [{ name: 'test-and-build (24)', status: 'completed', conclusion: 'success' }, { name: 'docker', status: 'in_progress', conclusion: null }] }),
    '/actions/runs': () => ({ total_count: 2, workflow_runs: [{ id: 7, head_sha: head }, { id: 8, head_sha: base }] }),
    [`/compare/${base}...${head}`]: () => ({ behind_by: 0, files: [] }), '/repos/owner/target': () => ({ default_branch: 'main' }) });
  const facts = await new GitHubMergePort('owner/target', 'token', 'Community', 'sf:automerge', x.fetcher).facts(52);
  expect(facts.checks).toEqual([{ name: 'test-and-build (24)', state: 'success' }, { name: 'docker', state: 'in_progress' }]);
  expect(x.calls.some(c => c.path.endsWith('/actions/runs/8/jobs'))).toBe(false);
});
it.each([
  ['ahead', ['maintainer', 'web-flow-person', '']],
  ['diverged', null]
] as const)('lists the authors of commits pushed after a published head (%s)', async (status, expected) => {
  const paths: string[] = [];
  const fetcher = (async input => {
    const path = decodeURIComponent(new URL(String(input)).pathname); paths.push(path);
    return new Response(JSON.stringify({ status, total_commits: 3, commits: [
      { author: { login: 'maintainer' }, committer: { login: 'web-flow' } },
      { author: null, committer: { login: 'web-flow-person' } },
      { author: null, committer: null }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  expect(await new GitHubMergePort('owner/target', 'token', 'Community', 'sf:automerge', fetcher).pushedSince(base, head)).toEqual(expected);
  expect(paths).toEqual([`/repos/owner/target/compare/${base}...${head}`]);
});
it('adds and removes the hand-over label, tolerating a label that is already gone', async () => {
  const calls: string[] = [];
  const fetcher = (async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname); calls.push(`${init?.method ?? 'GET'} ${path}`);
    if (init?.method === 'DELETE') return new Response('{"message":"Label does not exist"}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const api = new GitHubMergePort('owner/target', 'token', 'Community', 'sf:automerge', fetcher);
  await api.needsHuman(52, true); await api.needsHuman(52, false);
  expect(calls).toEqual(['POST /repos/owner/target/issues/52/labels', 'DELETE /repos/owner/target/issues/52/labels/sf:needs-human']);
});
it('starts only workflows that declare workflow_dispatch on the dispatched ref (issue #195)', async () => {
  const x = fixture();
  expect(await x.api.workflowAvailable('publish.yml', 'feature')).toBe(true);
  expect(x.calls.find(c => c.path.endsWith('/contents/.github/workflows/publish.yml'))).toBeDefined();
  expect(await x.api.workflowAvailable('test.yml', 'feature')).toBe(false);
  expect(await x.api.workflowAvailable('missing.yml')).toBe(false);
});
it.each([
  ['on: workflow_dispatch', true], ['on: [push, workflow_dispatch]', true], ['on:\n  workflow_dispatch:\n    inputs: {}', true],
  ['on:\n  workflow_dispatch:', true], ['on: [push, pull_request]', false], ['on:\n  pull_request:\n  push:', false], ['name: x', false], ['on: [', false]
])('reads the workflow_dispatch trigger of %j', (source, expected) => { expect(dispatchTrigger(source)).toBe(expected); });
const own = { body: '<!-- sf-review-finding v1 -->\n**Warnung:** x', author: { login: 'sf-app', __typename: 'Bot' } };
const thread = (comments: unknown[]) => ({ isResolved: false, comments: { nodes: comments } });
/** Facts routes with the given review-thread pages (cursor = page index) and branch rules. */
function threadRoutes(pages: unknown[][], rules: unknown[] = [], extra: Record<string, (body: Record<string, unknown>, method: string) => unknown> = {}) {
  const page = (i: number) => ({ nodes: pages[i], pageInfo: { hasNextPage: i < pages.length - 1, endCursor: String(i + 1) } });
  return routes({ ...extra,
    '/graphql': body => {
      const after = (body.variables as { after?: string }).after;
      return after ? { data: { repository: { pullRequest: { reviewThreads: page(Number(after)) } } } }
        : { data: { repository: { pullRequest: { mergeStateStatus: 'CLEAN', reviewDecision: null, mergedBy: null, reviewThreads: page(0) } } } };
    },
    '/rules/branches/main': () => rules,
    '/pulls/52': () => ({ number: 52, title: 'F', body: '', state: 'open', draft: false, labels: [], merged: false, head: { sha: head, ref: 'sf/issue-7/x', repo: { full_name: 'owner/target' } }, base: { ref: 'main' } }),
    '/comments': () => [], '/git/ref/heads/main': () => ({ object: { sha: base } }),
    '/check-runs': () => ({ total_count: 0, check_runs: [] }), '/statuses': () => [], '/actions/runs': () => ({ total_count: 0, workflow_runs: [] }),
    [`/compare/${base}...${head}`]: () => ({ behind_by: 0, files: [] }), '/repos/owner/target': () => ({ default_branch: 'main' }) });
}
it('ignores unresolved threads of the Factory\'s own inline findings, but not when someone else replied or the author is not trusted', async () => {
  const x = threadRoutes([[
    thread([own]),
    thread([own, { body: 'Stimmt nicht, bitte ändern', author: { login: 'maintainer', __typename: 'User' } }]),
    thread([{ ...own, author: { login: 'other-app', __typename: 'Bot' } }]),
    thread([{ body: 'Please check', author: { login: 'maintainer', __typename: 'User' } }])]]);
  const facts = await new GitHubMergePort('owner/target', 'token', 'C', 'sf:automerge', x.fetcher, undefined, Date.now, ['sf-app[bot]']).facts(52);
  expect(facts.unresolvedThreads).toHaveLength(3);
  expect(facts.unresolvedThreads.some(t => t.includes('Stimmt nicht'))).toBe(true);
  expect(facts.unresolvedThreads).toContain('Please check');
});
it('reads every page of review threads, so an open human thread behind 100 Factory threads still counts', async () => {
  const x = threadRoutes([Array.from({ length: 100 }, () => thread([own])), [thread([{ body: 'Bitte Rechte prüfen', author: { login: 'maintainer', __typename: 'User' } }])]]);
  const facts = await new GitHubMergePort('owner/target', 'token', 'C', 'sf:automerge', x.fetcher, undefined, Date.now, ['sf-app[bot]']).facts(52);
  expect(facts.unresolvedThreads).toEqual(['Bitte Rechte prüfen']);
  expect(x.calls.filter(c => c.path === '/graphql').map(c => (c.body.variables as { after?: string }).after)).toEqual([undefined, '1']);
});
it('posts the AI review as a COMMENT review with inline comments and falls back to the body when GitHub refuses a line', async () => {
  let refuse = false;
  const x = threadRoutes([[]], [{ type: 'pull_request', parameters: { required_review_thread_resolution: false } }], { '/pulls/52/reviews': () => refuse
    ? new Response('{"message":"Unprocessable Entity","errors":["Line could not be resolved"]}', { status: 422, headers: { 'content-type': 'application/json' } })
    : { id: 1 } });
  const api = new GitHubMergePort('owner/target', 'token', 'C', 'sf:automerge', x.fetcher);
  await api.facts(52); x.calls.length = 0;
  await api.review(52, head, 'body', [{ path: 'src/a.ts', line: 3, body: 'finding' }], 'fallback');
  expect(x.calls[0]!.body).toEqual({ commit_id: head, event: 'COMMENT', body: 'body', comments: [{ path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'finding' }] });
  refuse = true; await expect(api.review(52, head, 'body', [{ path: 'src/a.ts', line: 3, body: 'finding' }], 'fallback')).rejects.toThrow();
  // The refused inline review was followed by one plain review with the fallback body (refused here too, so it throws).
  expect(x.calls.slice(1).map(c => c.body)).toEqual([expect.objectContaining({ comments: expect.any(Array) }), { commit_id: head, event: 'COMMENT', body: 'fallback' }]);
  x.calls.length = 0; refuse = false; await api.review(52, head, 'only body', [], 'fallback');
  expect(x.calls).toHaveLength(1); expect(x.calls[0]!.body).toEqual({ commit_id: head, event: 'COMMENT', body: 'only body' });
});
it.each([
  ['a ruleset requires resolved conversations', [{ type: 'pull_request', parameters: { required_review_thread_resolution: true } }], true],
  ['the pull request was not read', null, true],
  ['no rule requires it', [{ type: 'pull_request', parameters: { required_review_thread_resolution: false } }], false]
] as const)('posts no inline comment where %s', async (_case, rules, bodyOnly) => {
  const x = threadRoutes([[]], rules ? [...rules] : [], { '/pulls/52/reviews': () => ({ id: 1 }) });
  const api = new GitHubMergePort('owner/target', 'token', 'C', 'sf:automerge', x.fetcher);
  if (rules) await api.facts(52);
  x.calls.length = 0;
  await api.review(52, head, 'body', [{ path: 'src/a.ts', line: 3, body: 'finding' }], 'fallback');
  expect(x.calls).toHaveLength(1);
  expect(x.calls[0]!.body).toEqual(bodyOnly ? { commit_id: head, event: 'COMMENT', body: 'fallback' }
    : expect.objectContaining({ body: 'body', comments: [expect.objectContaining({ line: 3 })] }));
});
it('pushes held-back files with the workflows client only, on top of the head, and refuses a stale branch (#320)', async () => {
  const published = 'a'.repeat(40), later = 'c'.repeat(40);
  const file = { path: '.github/workflows/test.yml', mode: '100644' as const, content: Buffer.from('on: push\n').toString('base64') };
  const data = { version: 1 as const, id: heldBackId([file]), head: published, files: [file] };
  const make = (heldSha: { [commit: string]: string }, message = 'Implement #7') => {
    const reads: string[] = [], writes: { path: string; body: Record<string, unknown> }[] = [];
    const respond = (value: unknown) => Response.json(value);
    const reader = (async (input, init) => {
      const path = decodeURIComponent(new URL(String(input)).pathname); reads.push(`${init?.method ?? 'GET'} ${path}`);
      const commit = path.match(/\/git\/commits\/([a-f0-9]{40})$/)?.[1];
      if (commit) return respond({ sha: commit, message, tree: { sha: `t${commit.slice(1)}` } });
      const tree = path.match(/\/git\/trees\/t([a-f0-9]{39})$/)?.[1];
      if (tree) return respond({ truncated: false, tree: [{ path: file.path, mode: '100644', type: 'blob', sha: heldSha[`a${tree}`] ?? heldSha[`c${tree}`] }] });
      if (path.includes('/compare/')) return respond({ status: 'ahead', commits: [] });
      throw new Error(`unexpected read ${path}`);
    }) as typeof fetch;
    const writer = (async (input, init) => {
      const path = decodeURIComponent(new URL(String(input)).pathname), body = init?.body ? JSON.parse(String(init.body)) : {};
      writes.push({ path, body });
      if (path.endsWith('/git/blobs')) return respond({ sha: '1'.repeat(40) });
      if (path.endsWith('/git/trees')) return respond({ sha: '2'.repeat(40) });
      if (path.endsWith('/git/commits')) return respond({ sha: '3'.repeat(40) });
      if (path.includes('/git/refs/heads/')) return respond({ object: { sha: '3'.repeat(40) } });
      throw new Error(`unexpected write ${path}`);
    }) as typeof fetch;
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    const port = new GitHubMergePort('owner/target', new Octokit({ request: { fetch: reader }, log: silent }), 'scope', 'sf:automerge', reader, undefined, Date.now, [],
      new Octokit({ request: { fetch: writer }, log: silent }));
    return { port, reads, writes };
  };
  const facts = (headSha: string) => ({ number: 52, head: headSha, headBranch: 'sf/issue-7/x' }) as Parameters<GitHubMergePort['pushHeldBack']>[0];
  const ok = make({ [published]: 'old', [later]: 'old' });
  expect(await ok.port.pushHeldBack(facts(later), data, 'maintainer')).toBe('3'.repeat(40));
  expect(ok.writes.map(w => w.path.split('/git/')[1])).toEqual(['blobs', 'trees', 'commits', 'refs/heads/sf/issue-7/x']);
  expect(ok.writes[2]!.body).toMatchObject({ parents: [later] });
  expect(String(ok.writes[2]!.body.message)).toContain(heldBackTrailer(data.id));
  expect(ok.writes[3]!.body).toMatchObject({ sha: '3'.repeat(40), force: false });
  const stale = make({ [published]: 'old', [later]: 'changed' });
  await expect(stale.port.pushHeldBack(facts(later), data, 'maintainer')).rejects.toThrow('HELD_BACK_STALE'); expect(stale.writes).toEqual([]);
  const done = make({}, `Add\n\n${heldBackTrailer(data.id)}`);
  expect(await done.port.pushHeldBack(facts(later), data, 'maintainer')).toBe(later); expect(done.writes).toEqual([]);
});

const plan = JSON.stringify({ version: 1, generated: [{ command: 'npm run bundle', paths: ['bundle'], regenerate: true }, { command: 'npm run lint', paths: ['src'] }] });
const bundleFiles = [{ filename: 'src/a.ts', status: 'modified', changes: 2, patch: '-old\n+new' },
  { filename: 'bundle/factory.cjs', status: 'modified', changes: 900, patch: undefined }];
it('summarizes a regenerated file without loading it, even when it exceeds maxContextBytes', async () => {
  const x = fixture({ files: bundleFiles, basePlan: plan }); const facts = await x.api.facts(52);
  const context = await x.api.context(facts, 60, 250000);
  expect(context.changes[0]!.content).toBe('new');
  expect(context.changes[1]).toMatchObject({ path: 'bundle/factory.cjs', status: 'modified', content: null, contentScope: 'generated' });
  expect(context.changes[1]!.patch).toContain('900'); expect(context.changes[1]!.patch).toContain('npm run bundle');
  expect(x.calls.some(c => c.path.endsWith('/contents/bundle/factory.cjs'))).toBe(false);
});
it('loads files outside the regenerated paths in full', async () => {
  const x = fixture({ files: [{ filename: 'src/a.ts', status: 'modified', changes: 2, patch: '-old\n+new' }], basePlan: plan });
  const context = await x.api.context(await x.api.facts(52), 60, 250000);
  expect(context.changes[0]).toMatchObject({ content: 'new', patch: '-old\n+new' }); expect(context.changes[0]!.contentScope).toBeUndefined();
});
const driz = JSON.stringify({ version: 1, generated: [{ command: 'npx drizzle-kit generate', paths: ['drizzle/meta'], summarize: true }, { command: 'npm run lint', paths: ['src'] }] });
const drizFiles = [{ filename: 'src/a.ts', status: 'modified', changes: 2, patch: '-old\n+new' },
  { filename: 'drizzle/meta/0001_snapshot.json', status: 'added', changes: 2600, patch: undefined }];
it('summarizes the paths of a check-only entry with summarize: true', async () => {
  const x = fixture({ files: drizFiles, basePlan: driz });
  const context = await x.api.context(await x.api.facts(52), 60, 250000);
  expect(context.changes[0]).toMatchObject({ content: 'new', patch: '-old\n+new' });
  expect(context.changes[1]).toMatchObject({ content: null, contentScope: 'generated' });
  expect(context.changes[1]!.patch).toContain('npx drizzle-kit generate'); expect(context.changes[1]!.patch).toContain('2600');
  expect(context.changes[1]!.patch).toContain('schlägt fehl'); expect(context.changes[1]!.patch).not.toContain('neu');
});
it('reviews a check-only entry without summarize in full', async () => {
  const x = fixture({ files: [drizFiles[0]!], basePlan: JSON.stringify({ version: 1, generated: [{ command: 'npm run lint', paths: ['src'] }] }) });
  const context = await x.api.context(await x.api.facts(52), 60, 250000);
  expect(context.changes[0]).toMatchObject({ content: 'new' }); expect(context.changes[0]!.contentScope).toBeUndefined();
});
it('ignores a summarize flag added by the pull request head', async () => {
  const x = fixture({ files: [drizFiles[0]!, { ...drizFiles[1]!, filename: 'out/gen/0001.json' }], headPlan: JSON.stringify({ version: 1, generated: [{ command: 'gen', paths: ['out/gen'], summarize: true }] }) });
  // Reviewed in full instead: GitHub's missing patch is rebuilt from the file itself (#518).
  const context = await x.api.context(await x.api.facts(52), 60, 250000);
  expect(context.changes[1]).toMatchObject({ path: 'out/gen/0001.json', content: 'new', patch: '@@ -0,0 +1,1 @@\n+new\n\\ No newline at end of file' });
  expect(context.changes[1]!.contentScope).toBeUndefined();
});
it('summarizes drizzle/meta without any plan entry: path, size and hint only, nothing read', async () => {
  const x = fixture({ files: drizFiles, basePlan: JSON.stringify({ version: 1, generated: [{ command: 'npm run lint', paths: ['src'] }] }) });
  const context = await x.api.context(await x.api.facts(52), 60, 250000);
  expect(context.changes[1]).toMatchObject({ path: 'drizzle/meta/0001_snapshot.json', content: null, contentScope: 'generated' });
  expect(context.changes[1]!.patch).toContain('2600'); expect(context.changes[1]!.patch).toContain('Inhalt und Diff sind nicht enthalten');
  expect(x.calls.some(c => c.path.endsWith('/contents/drizzle/meta/0001_snapshot.json'))).toBe(false);
});
it('reads the plan from the base commit, not the head', async () => {
  const x = fixture({ files: bundleFiles, headPlan: plan });
  await expect(x.api.context(await x.api.facts(52), 60, 250000)).rejects.toThrow(/cannot be reviewed completely|incomplete/);
});
it.each([undefined, 'not json', '{"version":2}'])('keeps full loading without a usable plan (%s)', async basePlan => {
  const x = fixture({ files: bundleFiles, basePlan });
  await expect(x.api.context(await x.api.facts(52), 60, 250000)).rejects.toThrow(/cannot be reviewed completely|incomplete/);
});

// Issue #352: the diff since an earlier reviewed head must be complete and a real descendant diff, or it is marked.
it('changesSince returns the complete diff of a descendant head', async () => {
  const x = fixture({ compare: { status: 'ahead', merge_base_commit: { sha: base } } });
  expect(await x.api.changesSince(base, head)).toEqual({ files: [{ path: 'file.txt', status: 'modified', patch: '-old\n+new' }], incomplete: [] });
});
it('changesSince marks a cut-off patch as incomplete', async () => {
  const x = fixture({ files: [{ filename: 'big.ts', status: 'modified', changes: 1, patch: 'x'.repeat(20001) }], compare: { status: 'ahead' } });
  expect((await x.api.changesSince(base, head))!.incomplete).toEqual(['big.ts']);
});
it('changesSince marks a missing patch as incomplete', async () => {
  const x = fixture({ noPatch: true, compare: { status: 'ahead' } });
  expect((await x.api.changesSince(base, head))!.incomplete).toEqual(['file.txt']);
});
it.each([{ status: 'diverged' }, { status: 'ahead', merge_base_commit: { sha: 'c'.repeat(40) } }])('changesSince is null for diverging heads (%j)', async compare => {
  const x = fixture({ compare });
  expect(await x.api.changesSince(base, head)).toBeNull();
});

it('builds the patch itself when GitHub leaves it out of a large text diff (#518)', async () => {
  const x = fixture({ noPatch: true, baseText: 'old' });
  const context = await x.api.context(await x.api.facts(52), 60, 250000);
  expect(context.changes[0]).toMatchObject({ path: 'file.txt', content: 'new' });
  expect(context.changes[0]!.patch).toBe('@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file');
});
it('still refuses a missing patch of an oversized file', async () => {
  const x = fixture({ noPatch: true, baseText: 'old', largeFile: true });
  await expect(x.api.context(await x.api.facts(52), 60, 250000)).rejects.toThrow(/cannot be reviewed completely/);
});
it('formats hunks like GitHub patches', () => {
  expect(textPatch('a\nb\nc\n', 'a\nB\nc\n')).toBe('@@ -1,3 +1,3 @@\n a\n-b\n+B\n c');
  expect(textPatch('same\n', 'same\n')).toBe('');
  expect(textPatch('', 'x\n')).toBe('@@ -0,0 +1,1 @@\n+x');
});

it('reads the base status from runs of the base branch only, newest run per name (executor branches do not count)', async () => {
  const check = (id: number, name: string, conclusion: string, branch: string) => ({ id, name, status: 'completed', conclusion, check_suite: { head_branch: branch } });
  const fetcher = (async (input) => { const response = new Response(JSON.stringify({ total_count: 4, check_runs: [
    check(1, 'test-docker', 'failure', 'sf-temporal-executor/abc'), check(2, 'test-docker', 'failure', 'main'),
    check(3, 'test-docker', 'success', 'main'), check(4, 'lint', 'failure', 'sf/issue-1/run')] }), { status: 200, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: String(input) }); return response; }) as typeof fetch;
  const port = new GitHubMergePort('owner/target', 'test-token', 'Community', 'sf:automerge', fetcher);
  expect(await port.baseChecks(base, 'main')).toEqual([{ name: 'test-docker', state: 'success' }]);
});
it('treats a pull request on a configured side branch like one on the default branch and ignores one on an unconfigured branch', async () => {
  const side = (baseRef: string, configured: string[]) => {
    const x = routes({
      '/graphql': () => ({ data: { repository: { pullRequest: { mergeStateStatus: 'CLEAN', reviewDecision: null, mergedBy: null, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }),
      '/rules/branches/premium/backend': () => [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'test-docker' }] } }],
      '/rules/branches/main': () => [],
      '/pulls/52': () => ({ number: 52, title: 'F', body: '', state: 'open', draft: false, labels: [{ name: 'sf:automerge' }], merged: false, head: { sha: head, ref: 'promote/x', repo: { full_name: 'owner/target' } }, base: { ref: baseRef } }),
      '/comments': () => [], '/git/ref/heads/main': () => ({ object: { sha: base } }), [`/git/ref/heads/${baseRef}`]: () => ({ object: { sha: base } }),
      '/check-runs': () => ({ total_count: 0, check_runs: [] }), '/statuses': () => [], '/actions/runs': () => ({ total_count: 0, workflow_runs: [] }),
      [`/compare/${base}...${head}`]: () => ({ behind_by: 0, files: [] }), '/repos/owner/target': () => ({ default_branch: 'main' }) });
    return new GitHubMergePort('owner/target', 'token', 'Community', 'sf:automerge', x.fetcher, undefined, Date.now, [], undefined, configured).facts(52);
  };
  const merged = await side('premium/backend', ['premium/backend']);
  expect(merged.sameRepository).toBe(true); expect(merged.baseBranch).toBe('premium/backend'); expect(merged.base).toBe(base);
  expect(merged.nativeRequiredChecks).toEqual(['test-docker']); expect(merged.strictChecks).toBe(true);
  const ignored = await side('premium/backend', []);
  expect(ignored.sameRepository).toBe(false);
});
it('lists only the file paths of the base commit and nothing for a truncated tree', async () => {
  for (const truncated of [false, true]) {
    const asked: string[] = [];
    const fetcher = (async input => {
      const path = new URL(String(input)).pathname; asked.push(path);
      const value = path.includes('/git/commits/') ? { tree: { sha: 'e'.repeat(40) } }
        : { truncated, tree: [{ path: 'src', type: 'tree' }, { path: 'src/a.ts', type: 'blob' }, { path: 'vendor', type: 'commit' }] };
      return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const api = new GitHubMergePort('owner/target', 'fixture-token', 'Community', 'sf:automerge', fetcher);
    expect(await api.basePaths({ base } as Parameters<GitHubMergePort['basePaths']>[0])).toEqual(truncated ? null : ['src/a.ts']);
    expect(asked[0]).toContain(`/git/commits/${base}`);
  }
});
