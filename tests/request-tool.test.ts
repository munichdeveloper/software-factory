import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeArgs } from '../src/acceptance/service.js';
import { createRequestTool, handleRequestMessage, requestLimits } from '../src/acceptance/request-tool.js';

const secretPassword = 'not-a-real-password', sessionCookie = 'dummy-session-value', jwt = 'dummy-token-value';
type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function setup(handler: (call: Call) => Response, extra: { apiUrl?: string } = {}) {
  const calls: Call[] = [], sleeps: number[] = [];
  let t = 0;
  const fetchFn = (async (url: URL, init: RequestInit) => { const call = { url: String(url), method: String(init.method), headers: { ...(init.headers as Record<string, string>) }, ...(init.body ? { body: String(init.body) } : {}) }; calls.push(call); return handler(call); }) as unknown as typeof fetch;
  return mkdtemp(join(tmpdir(), 'sf-http-')).then(outputDir => ({ outputDir, calls, sleeps,
    tool: createRequestTool({ baseUrl: 'https://app.example.test/x', ...extra, outputDir, accounts: { DEFAULT: { username: 'alice', password: secretPassword }, BOB: { username: 'bob', password: 'dummy-bob-password' } },
      fetch: fetchFn, now: () => t, sleep: async ms => { sleeps.push(ms); t += ms; } }) }));
}
const ok = () => new Response('{"ok":true}', { status: 200 });
const login = { path: '/login', kind: 'form' as const };
const loginHandler = (call: Call) => call.url.endsWith('/login')
  ? new Response(JSON.stringify({ token: jwt }), { status: 200, headers: [['set-cookie', `sid=${sessionCookie}; HttpOnly`]] })
  : new Response(`cookie=${call.headers.Cookie} auth=${call.headers.Authorization} pw=${secretPassword}`, { status: 200 });

describe('http_request origin and redirects', () => {
  it('blocks other origins and user data', async () => {
    const { tool, calls } = await setup(ok);
    expect((await tool({ path: 'https://evil.example.test/' })).text).toMatch(/Only the origin/);
    expect((await tool({ path: 'https://u:p@app.example.test/' })).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
  it('allows the api origin when configured', async () => {
    const { tool, calls } = await setup(ok, { apiUrl: 'https://api.example.test/v1' });
    expect((await tool({ path: 'https://api.example.test/v1/a' })).ok).toBe(true);
    expect(calls[0]?.url).toBe('https://api.example.test/v1/a');
  });
  it('blocks a redirect to another origin and limits redirects to 3', async () => {
    const a = await setup(() => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/' } }));
    expect((await a.tool({ path: '/r' })).text).toMatch(/another origin/);
    const b = await setup(() => new Response(null, { status: 302, headers: { location: '/again' } }));
    const r = await b.tool({ path: '/r' });
    expect(r.text).toMatch(/Too many redirects/); expect(b.calls).toHaveLength(4);
  });
  it('follows a same-origin redirect', async () => {
    const { tool } = await setup(c => c.url.endsWith('/b') ? ok() : new Response(null, { status: 302, headers: { location: '/b' } }));
    const r = JSON.parse((await tool({ path: '/a' })).text); expect(r.status).toBe(200); expect(r.finalPath).toBe('/b');
  });
});

describe('http_request methods, headers, body', () => {
  it('supports all methods and sends header and body', async () => {
    const { tool, calls } = await setup(ok);
    for (const m of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) expect((await tool({ path: '/m', method: m, ...(m === 'GET' || m === 'HEAD' ? {} : { body: 'x=1' }), headers: { 'X-Test': '1' } })).ok).toBe(true);
    expect(calls.map(c => c.method)).toEqual(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
    expect(calls[2]?.body).toBe('x=1'); expect(calls[2]?.headers['X-Test']).toBe('1');
    expect((await tool({ path: '/m', method: 'TRACE' })).ok).toBe(false);
  });
  it('rejects server-set headers and oversized bodies', async () => {
    const { tool } = await setup(ok);
    for (const h of ['Host', 'cookie', 'Authorization']) expect((await tool({ path: '/', headers: { [h]: 'x' } })).text).toMatch(/set by the server/);
    expect((await tool({ path: '/', method: 'POST', body: 'a'.repeat(64 * 1024 + 1) })).text).toMatch(/64 KB/);
    expect((await tool({ path: '/', method: 'POST', body: 'a'.repeat(64 * 1024) })).ok).toBe(true);
  });
  it('cuts the answer body to 200 KB', async () => {
    const { tool } = await setup(() => new Response('a'.repeat(300 * 1024)));
    const r = JSON.parse((await tool({ path: '/big' })).text); expect(r.truncated).toBe(true); expect(r.body.length).toBe(200 * 1024);
  });
});

describe('http_request sessions and masking', () => {
  it('signs in once, keeps cookie and token per session and masks secrets', async () => {
    const { tool, calls, outputDir } = await setup(loginHandler);
    expect((await tool({ path: '/me', session: 'DEFAULT' })).text).toMatch(/not signed in yet/);
    const r = await tool({ path: '/me', session: 'DEFAULT', login });
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain(secretPassword); expect(r.text).not.toContain(sessionCookie); expect(r.text).not.toContain(jwt);
    expect(r.text).toContain('sid=***');
    const loginCall = calls[0]!; expect(loginCall.body).toBe(`username=alice&password=${secretPassword}`);
    expect(calls[1]?.headers.Cookie).toBe(`sid=${sessionCookie}`); expect(calls[1]?.headers.Authorization).toBe(`Bearer ${jwt}`);
    await tool({ path: '/me', session: 'DEFAULT' });
    expect(calls.filter(c => c.url.endsWith('/login'))).toHaveLength(1);
    for (const f of ['http-1.json', 'http-2.json', 'http-3.json']) { const text = await readFile(join(outputDir, f), 'utf8'); expect(text).not.toContain(secretPassword); expect(text).not.toContain(sessionCookie); expect(text).not.toContain(jwt); }
  });
  it('signs in with JSON and keeps sessions apart; anonymous sends nothing', async () => {
    const { tool, calls } = await setup(loginHandler);
    await tool({ path: '/me', session: 'DEFAULT', login: { path: '/login', kind: 'json', usernameField: 'email' } });
    expect(calls[0]?.body).toBe(JSON.stringify({ email: 'alice', password: secretPassword }));
    await tool({ path: '/me', session: 'anonymous' });
    expect(calls.at(-1)?.headers.Cookie).toBeUndefined(); expect(calls.at(-1)?.headers.Authorization).toBeUndefined();
    expect((await tool({ path: '/me', session: 'NOBODY' })).text).toMatch(/Unknown session/);
  });
  it('accepts own cookie and token for anonymous only', async () => {
    const { tool, calls, outputDir } = await setup(ok);
    expect((await tool({ path: '/', cookies: { sid: 'throwaway' }, token: 'throwaway-token' })).ok).toBe(true);
    expect(calls[0]?.headers.Cookie).toBe('sid=throwaway'); expect(calls[0]?.headers.Authorization).toBe('Bearer throwaway-token');
    expect(await readFile(join(outputDir, 'http-1.json'), 'utf8')).not.toContain('throwaway-token');
    expect((await tool({ path: '/', session: 'DEFAULT', token: 'x', login })).ok).toBe(false);
  });
});

describe('http_request limits', () => {
  it('waits to keep 5 requests per second', async () => {
    const { tool, sleeps } = await setup(ok);
    for (let i = 0; i < 6; i++) await tool({ path: '/' });
    expect(sleeps).toHaveLength(5); expect(sleeps.every(ms => ms === 200)).toBe(true);
  });
  it('refuses requests beyond 1,500 per run with the reason', async () => {
    const { tool, calls } = await setup(ok);
    for (let i = 0; i < requestLimits.maxRequests; i++) await tool({ path: '/' });
    const r = await tool({ path: '/' });
    expect(r.ok).toBe(false); expect(r.text).toMatch(/1500 requests per run/); expect(calls).toHaveLength(1500);
  }, 30000);
  it('stops sign-in after 10 answers 401/403', async () => {
    const { tool, calls } = await setup(() => new Response('no', { status: 401 }));
    for (let i = 0; i < 10; i++) expect((await tool({ path: '/', session: 'DEFAULT', login })).text).toMatch(/failed/);
    const r = await tool({ path: '/', session: 'DEFAULT', login });
    expect(r.text).toMatch(/Sign-in refused/); expect(calls).toHaveLength(10);
  });
});

describe('http_request evidence and wiring', () => {
  it('stores each request as http-<n>.json', async () => {
    const { tool, outputDir } = await setup(ok);
    const r = await tool({ path: '/a?x=1', method: 'POST', body: 'b', headers: { 'X-A': 'v' } });
    expect(JSON.parse(r.text).file).toBe('http-1.json');
    await tool({ path: '/b' });
    const e = JSON.parse(await readFile(join(outputDir, 'http-1.json'), 'utf8'));
    expect(e).toMatchObject({ method: 'POST', path: '/a?x=1', status: 200, requestHeaders: { 'X-A': 'v' }, body: '{"ok":true}' });
    expect(JSON.parse(await readFile(join(outputDir, 'http-2.json'), 'utf8')).path).toBe('/b');
  });
  it('speaks MCP and is only allowed when asked for', async () => {
    const { tool } = await setup(ok);
    const list = await handleRequestMessage(tool, { id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
    expect(list.result.tools[0]?.name).toBe('http_request');
    const base = { schema: '{}', systemFile: 's', mcpConfig: 'm', budgetUsd: 1 };
    expect(claudeArgs({ ...base, http: true })).toContain('mcp__http');
    expect(claudeArgs(base)).not.toContain('mcp__http');
  });
});
