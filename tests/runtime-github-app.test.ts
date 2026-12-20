import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appCommitIdentity, appInstallationId, scopedRuntimeGitHub } from '../src/runtime/github-app.js';
import { Octokit } from '@octokit/rest';

describe('runtime GitHub App scope', () => {
  it('requests only one numeric repository and minimal permissions for every scoped client', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const scopes: unknown[] = [], authorizations: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/app/installations/123/access_tokens')) {
        const scope = JSON.parse(String(init?.body)) as { repository_ids: number[] }; scopes.push(scope);
        expect(new Headers(init?.headers).get('authorization')).toMatch(/^bearer /i);
        return Response.json({ token: `scope-${scope.repository_ids[0]}`, expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: {}, repository_selection: 'selected' }, { status: 201 });
      }
      authorizations.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json({ id: url.endsWith('/repo-a') ? 42 : 43 });
    };
    for (const [id, repo] of [[42, 'repo-a'], [43, 'repo-b']] as const) {
      const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: id }, fetcher);
      await api.repos.get({ owner: 'test', repo });
      await api.repos.get({ owner: 'test', repo });
    }
    expect(scopes).toEqual([42, 43].map(id => ({ repository_ids: [id], permissions: { contents: 'write', issues: 'write', pull_requests: 'write', actions: 'write' } })));
    expect(authorizations).toEqual(['token scope-42', 'token scope-42', 'token scope-43', 'token scope-43']);
  });
  it('rejects missing or unsafe numeric installation/repository identity', () => {
    for (const repositoryId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => scopedRuntimeGitHub({ appId: '1', privateKey: 'unused', installationId: 123, repositoryId })).toThrow('INVALID_APP_SCOPE');
  });
  it('never falls back to an installation-wide token when scoped authorization fails', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    let requests = 0;
    const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: 42 }, async (_input, init) => {
      requests++; expect(JSON.parse(String(init?.body))).toHaveProperty('repository_ids', [42]);
      return Response.json({ message: 'Repository not allowed' }, { status: 403 });
    });
    await expect(api.repos.get({ owner: 'test', repo: 'repo-a' })).rejects.toThrow(); expect(requests).toBe(1);
  });
  it('finds a repository\'s installation with the App JWT and creates no installation token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const urls: string[] = [];
    const id = await appInstallationId({ appId: '1', privateKey }, 'test', 'repo-a', async (input, init) => {
      urls.push(String(input)); expect(new Headers(init?.headers).get('authorization')).toMatch(/^bearer /i);
      return Response.json({ id: 77 });
    });
    expect(id).toBe(77);
    expect(urls).toEqual(['https://api.github.com/repos/test/repo-a/installation']);
  });
  it('asks with the last ETag and serves an unchanged answer from the cache, as a copy', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const sent: (string | null)[] = [];
    let body = { id: 42, name: 'first' };
    const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: 4242 }, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/access_tokens')) return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: {}, repository_selection: 'selected' }, { status: 201 });
      if (init?.method === 'POST') return Response.json({ data: { ok: true } });
      const match = new Headers(init?.headers).get('if-none-match'); sent.push(match);
      const etag = `"${body.name}"`;
      return match === etag ? new Response(null, { status: 304, headers: { etag } }) : Response.json(body, { headers: { etag } });
    });
    const first = await api.repos.get({ owner: 'test', repo: 'cached' });
    (first.data as { name: string }).name = 'changed by a caller';
    const second = await api.repos.get({ owner: 'test', repo: 'cached' });
    expect(second.data).toEqual({ id: 42, name: 'first' });
    body = { id: 42, name: 'second' };
    expect((await api.repos.get({ owner: 'test', repo: 'cached' })).data).toEqual({ id: 42, name: 'second' });
    expect(sent).toEqual([null, '"first"', '"first"']);
    await api.graphql('query { viewer { login } }');
    expect(sent).toHaveLength(3);
  });
  it('reads the run list fresh, so a run created after the first read is listed (#780)', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const sent: (string | null)[] = [];
    let runs: { id: number }[] = [];
    // A GitHub whose ETag does not change when a run is added: with a cached answer the new run stays hidden.
    const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: 7801 }, async (input, init) => {
      if (String(input).endsWith('/access_tokens')) return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: {}, repository_selection: 'selected' }, { status: 201 });
      const match = new Headers(init?.headers).get('if-none-match'); sent.push(match);
      return match === '"same"' ? new Response(null, { status: 304, headers: { etag: '"same"' } }) : Response.json({ total_count: runs.length, workflow_runs: runs }, { headers: { etag: '"same"' } });
    });
    expect((await api.actions.listWorkflowRunsForRepo({ owner: 'o', repo: 'r', status: 'queued' })).data.workflow_runs).toEqual([]);
    runs = [{ id: 9 }];
    expect((await api.actions.listWorkflowRunsForRepo({ owner: 'o', repo: 'r', status: 'queued' })).data.workflow_runs).toEqual([{ id: 9 }]);
    expect(sent).toEqual([null, null]);
  });
  it('never caches a full list page without a next link, so a new page is found (controla#133)', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const comments = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, body: `c${i + 1}`, user: { login: 'bot' }, created_at: '2026-11-19T20:00:00Z' }));
    const sent: (string | null)[] = [];
    const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: 4444 }, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/access_tokens')) return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: {}, repository_selection: 'selected' }, { status: 201 });
      const match = new Headers(init?.headers).get('if-none-match'); sent.push(match);
      const page = Number(url.searchParams.get('page') ?? 1), items = comments.slice((page - 1) * 2, page * 2), etag = `"${items.map(c => c.id).join('-')}"`;
      // Like GitHub: the ETag covers the items only, so page 1 stays "unchanged" when a third comment adds page 2.
      if (match === etag) return new Response(null, { status: 304, headers: { etag } });
      const next = page * 2 < comments.length ? `<https://api.github.com${url.pathname}?per_page=2&page=${page + 1}>; rel="next"` : '';
      return Response.json(items, { headers: { etag, ...(next ? { link: next } : {}) } });
    });
    const list = () => api.paginate(api.issues.listComments, { owner: 'test', repo: 'repo', issue_number: 133, per_page: 2 });
    comments.length = 2;
    expect((await list()).map(c => c.id)).toEqual([1, 2]);
    comments.push({ id: 3, body: 'c3', user: { login: 'bot' }, created_at: '2026-11-19T20:01:00Z' });
    expect((await list()).map(c => c.id)).toEqual([1, 2, 3]);
    expect(sent[1]).toBeNull();
  });
  it('downloads artifacts as a stream, without the conditional cache (controla#124)', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const sent: (string | null)[] = [];
    const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: 4343 }, async (input, init) => {
      if (String(input).endsWith('/access_tokens')) return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: {}, repository_selection: 'selected' }, { status: 201 });
      sent.push(new Headers(init?.headers).get('if-none-match'));
      return new Response(new Uint8Array([80, 75, 3, 4]), { headers: { etag: '"blob"', 'content-type': 'application/zip' } });
    });
    for (let i = 0; i < 2; i++) {
      const response = await api.actions.downloadArtifact({ owner: 'test', repo: 'repo', artifact_id: 7, archive_format: 'zip', request: { parseSuccessResponseBody: false } });
      const bytes = new Uint8Array(await new Response(response.data as ReadableStream<Uint8Array>).arrayBuffer());
      expect([...bytes]).toEqual([80, 75, 3, 4]);
    }
    expect(sent).toEqual([null, null]);
  });
});

describe('commit identity of the App', () => {
  it('resolves the bot user from the App slug and its user id, once, and again after a failure', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const calls: string[] = []; let fail = true;
    const fetcher: typeof fetch = async input => {
      const path = new URL(String(input)).pathname; calls.push(decodeURIComponent(path));
      if (path === '/app') return fail ? (fail = false, Response.json({ message: 'down' }, { status: 502 })) : Response.json({ slug: 'sf-manager' });
      return Response.json({ id: 354123657, login: 'sf-manager[bot]' });
    };
    const api = new Octokit({ auth: 'test-only', request: { fetch: fetcher, retries: 0 }, log: { debug() {}, info() {}, warn() {}, error() {} } });
    await expect(appCommitIdentity('1', privateKey, api, fetcher)).rejects.toBeTruthy();
    const identity = await appCommitIdentity('1', privateKey, api, fetcher);
    expect(identity).toEqual({ name: 'sf-manager[bot]', email: '354123657+sf-manager[bot]@users.noreply.github.com' });
    expect(await appCommitIdentity('1', privateKey, api, fetcher)).toBe(identity);
    expect(calls).toEqual(['/app', '/app', '/users/sf-manager[bot]']);
  });
});
