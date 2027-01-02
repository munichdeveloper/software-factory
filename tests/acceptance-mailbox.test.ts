import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import { acceptanceMailboxBound, serviceRequestSchema, type ServiceRequest } from '../src/acceptance/contract.js';
import { acceptanceRun, systemPrompt, systemPromptFor, type ServiceSettings } from '../src/acceptance/service.js';
import { createMailTool, handleMessage, mailLimits, mailLinks } from '../src/acceptance/mail-tool.js';
import { AcceptanceRunner, type AcceptancePort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';

const password = ['not', 'a', 'real', 'password'].join('-');
const auth = `catcher:${password}`;
const encoded = Buffer.from(auth).toString('base64');
const mailbox = { kind: 'mailpit' as const, baseUrl: 'https://mail.example.test', authEnv: 'SF_ACCEPTANCE_1_MAILBOX_AUTH' };
const acceptance = { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5 };

describe('acceptance.mailbox: configuration', () => {
  const yaml = (box?: Record<string, unknown>) => `version: 1\nfactory:\n  scope: test\nacceptance: ${JSON.stringify({ ...acceptance, ...(box ? { mailbox: box } : {}) })}\n`;
  it('accepts mailpit over https with the bound name form and rejects everything else', () => {
    expect(loadConfig(yaml(mailbox)).acceptance!.mailbox).toEqual(mailbox);
    for (const bad of [{ authEnv: 'SF_ACCEPTANCE_1_API_TOKEN' }, { authEnv: 'GITHUB_TOKEN' }, { authEnv: 'SF_ACCEPTANCE_MAILBOX_AUTH' }, { baseUrl: 'http://mail.example.test' }, { kind: 'other' }, { extra: 1 }])
      expect(() => loadConfig(yaml({ ...mailbox, ...bad })), JSON.stringify(bad)).toThrow();
  });
  it('adds nothing to a configuration without mailbox, so its hash stays', () => {
    expect(JSON.stringify(loadConfig(yaml()).acceptance)).toBe(JSON.stringify(acceptance));
  });
  it('binds the name to the repository id', () => {
    expect(acceptanceMailboxBound(1, 'SF_ACCEPTANCE_1_MAILBOX_AUTH')).toBe(true);
    expect(acceptanceMailboxBound(1, 'SF_ACCEPTANCE_12_MAILBOX_AUTH')).toBe(false);
  });
});

describe('acceptance.mailbox: broker', () => {
  const now = new Date('2026-12-09T05:00:00Z');
  const requests = async (config: Record<string, unknown>) => {
    const sent: ServiceRequest[] = [];
    const port: AcceptancePort = { repository: 'o/app', repositoryId: 1, config: async () => ({ acceptance: { ...acceptance, ...config } }),
      candidates: async () => [{ issue: { number: 1, title: 't', body: 'b', labels: ['harness:done'] }, pullRequest: { number: 2, title: 'p', body: 'b', mergedAt: new Date(now.getTime() - 86400000).toISOString(), mergeSha: 'sha' } }],
      deployed: async () => true, files: async () => ['src/a.ts'], comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 1 };
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'mail-acc-')));
    await new AcceptanceRunner({ ports: () => [port], store, service: async r => { sent.push(serviceRequestSchema.parse(r)); return { status: 'limit', reason: 'usage', costUsd: 0 }; }, now: () => now, log: () => {} }).runDaily();
    return sent;
  };
  it('passes the mailbox of the repository, also to a run on another instance, and nothing without it', async () => {
    expect((await requests({ mailbox }))[0]!.mailbox).toEqual(mailbox);
    const instances = [{ id: 'PREMIUM', url: 'https://premium.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_PREMIUM_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PREMIUM_PASSWORD' }, match: { paths: ['src/**'] } }];
    expect((await requests({ mailbox, instances }))[0]).toMatchObject({ instance: 'PREMIUM', mailbox });
    expect((await requests({}))[0]).not.toHaveProperty('mailbox');
  });
  it('starts no run with a name of another repository', async () => {
    expect(await requests({ mailbox: { ...mailbox, authEnv: 'SF_ACCEPTANCE_2_MAILBOX_AUTH' } })).toEqual([]);
  });
});

describe('acceptance.mailbox: service run', () => {
  const env = { SF_ACCEPTANCE_1_USERNAME: 'user', SF_ACCEPTANCE_1_PASSWORD: 'not-a-real-login' };
  const request = (extra: Record<string, unknown> = {}) => serviceRequestSchema.parse({ runId: 'run-mail-0001', repositoryId: 1, url: acceptance.url, ...acceptance.login, maxCostUsd: 1, timeoutMs: 60000,
    task: { issue: { number: 1, title: 't', body: 'b' }, pullRequest: { number: 2, title: 'p', body: 'b', files: [] } }, ...extra });
  const run = async (input: ServiceRequest, mailAuth?: string) => {
    const seen = { args: [] as string[], stdin: '', system: '', mcp: {} as Record<string, { args: string[]; env: Record<string, string> }>, env: {} as Record<string, string> };
    const settings: ServiceSettings = { dataDir: await mkdtemp(join(tmpdir(), 'mail-svc-')), claudeBin: '/claude', mcpCommand: ['node', '/mcp.js'], mailToolCommand: ['node', '/mail.js'], credentials: [{ ANTHROPIC_API_KEY: 'test-key' }],
      env: { ...env, ...(mailAuth === undefined ? {} : { SF_ACCEPTANCE_1_MAILBOX_AUTH: mailAuth }) },
      run: async (_bin, args, options) => {
        const after = (flag: string) => args[args.indexOf(flag) + 1]!;
        Object.assign(seen, { args, stdin: options.stdin, env: options.env, system: await readFile(after('--system-prompt-file'), 'utf8'),
          mcp: (JSON.parse(await readFile(after('--mcp-config'), 'utf8')) as { mcpServers: typeof seen.mcp }).mcpServers });
        return { code: 0, stdout: JSON.stringify({ is_error: false, total_cost_usd: 0.1, structured_output: { outcome: 'passed', summary: 's', criteria: [{ criterion: 'c', result: 'passed', observed: 'o', screenshots: [] }] } }) };
      } };
    const response = await acceptanceRun(settings, input);
    const dir = join(settings.dataDir, input.runId);
    const files = await Promise.all((await readdir(dir, { withFileTypes: true })).filter(f => f.isFile()).map(f => readFile(join(dir, f.name), 'utf8')));
    return { response, seen, files: files.join('\n') };
  };
  const origins = (mcp: Record<string, { args: string[] }>) => mcp.playwright!.args[mcp.playwright!.args.indexOf('--allowed-origins') + 1];

  it('gives the credentials only to the mail server and keeps the browser origins', async () => {
    const plain = await run(request()), withBox = await run(request({ mailbox }), auth);
    expect(withBox.response.status).toBe('ok');
    expect(withBox.seen.mcp.mail).toMatchObject({ command: 'node', args: ['/mail.js', mailbox.baseUrl, expect.any(String)], env: { SF_MAILBOX_AUTH: auth } });
    expect(withBox.seen.args).toContain('mcp__mail');
    expect(withBox.seen.system).toContain('mail_search');
    expect(origins(withBox.seen.mcp)).toBe(origins(plain.seen.mcp));
    const { mail: _mail, ...others } = withBox.seen.mcp; void _mail;
    for (const text of [withBox.seen.stdin, withBox.seen.system, withBox.seen.args.join(' '), JSON.stringify(withBox.seen.env), JSON.stringify(others), withBox.files]) {
      expect(text).not.toContain(password);
      expect(text).not.toContain(encoded);
    }
  });
  it.each([undefined, '', 'no-colon', ':only-password', 'only-user:'])('runs without the tool when the value is %j', async value => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const plain = await run(request()), skipped = await run(request({ mailbox }), value);
      expect(skipped.response.status).toBe('ok');
      expect(Object.keys(skipped.seen.mcp)).toEqual(Object.keys(plain.seen.mcp));
      expect(skipped.seen.system).toBe(plain.seen.system);
      expect(skipped.seen.stdin).toBe(plain.seen.stdin);
      expect(skipped.seen.args).not.toContain('mcp__mail');
      expect(warn.mock.calls.map(c => JSON.parse(String(c[0])) as unknown)).toContainEqual(expect.objectContaining({ service: 'factory-acceptance', event: 'mailbox-skipped', reason: 'missing-credentials' }));
    } finally { warn.mockRestore(); }
  });
  it('changes nothing without mailbox', async () => {
    const plain = await run(request(), auth);
    expect(Object.keys(plain.seen.mcp)).toEqual(['playwright']);
    expect(plain.seen.system).toBe(systemPromptFor({}));
    expect(plain.seen.system).not.toContain('mail_search');
    expect(plain.seen.system.startsWith(systemPrompt)).toBe(true);
  });
  it('refuses a mailbox of another repository', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { expect((await run(request({ mailbox: { ...mailbox, authEnv: 'SF_ACCEPTANCE_2_MAILBOX_AUTH' } }), auth)).response).toMatchObject({ status: 'invalid', reason: 'invalid-request' }); }
    finally { warn.mockRestore(); }
  });
});

describe('acceptance mail tool', () => {
  type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
  const setup = async (reply: (url: URL) => Reply) => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-out-'));
    const seen: { method: string; url: URL; auth: string; redirect: string }[] = [];
    const fake = (async (url: URL, init: RequestInit) => {
      seen.push({ method: init.method!, url, auth: (init.headers as Record<string, string>).Authorization!, redirect: init.redirect! });
      const r = reply(url);
      return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers });
    }) as unknown as typeof fetch;
    return { mail: createMailTool({ baseUrl: 'https://mail.example.test', auth, outputDir: dir, fetch: fake }), dir, seen };
  };
  const person = (Address: string, Name = '') => ({ Name, Address });

  it('searches with GET on the search or list path only', async () => {
    const { mail, seen, dir } = await setup(() => ({ body: { total: 1, messages: [{ ID: 'a1', From: person('app@example.test', 'App'), To: [person('u@example.test')], Subject: `Hello ${password}`, Created: '2026-12-31T10:00:00Z', Snippet: 'x' }] } }));
    const found = await mail.search({ to: 'u@example.test" from:"x', subject: 'Bestätigung', limit: 99 });
    await mail.search({});
    expect(seen.map(s => [s.method, s.url.origin, s.url.pathname, s.redirect])).toEqual([['GET', 'https://mail.example.test', '/api/v1/search', 'manual'], ['GET', 'https://mail.example.test', '/api/v1/messages', 'manual']]);
    expect(seen[0]!.url.searchParams.get('query')).toBe('to:"u@example.test from:x" subject:"Bestätigung"');
    expect(seen.map(s => s.url.searchParams.get('limit'))).toEqual([String(mailLimits.searchMax), String(mailLimits.searchDefault)]);
    expect(seen[0]!.auth).toBe(`Basic ${encoded}`);
    expect((JSON.parse(found.text) as { result: unknown }).result).toEqual({ messages: [{ id: 'a1', from: 'App <app@example.test>', to: ['u@example.test'], subject: 'Hello ***', created: '2026-12-31T10:00:00Z' }] });
    const file = await readFile(join(dir, 'mail-1.json'), 'utf8');
    for (const text of [file, found.text]) { expect(text).not.toContain(password); expect(text).not.toContain(encoded); }
  });
  it('refuses other paths, methods, origins and redirects', async () => {
    const { mail, seen } = await setup(() => ({ body: {} }));
    for (const id of ['../messages', 'a/release', 'a?x=1', 'https://evil.example.test', '']) expect((await mail.read({ id })).ok, id).toBe(false);
    for (const extra of [{ method: 'DELETE' }, { path: '/api/v1/send' }, { url: 'https://evil.example.test' }]) {
      expect((await mail.search(extra)).ok).toBe(false);
      expect((await mail.read({ id: 'a1', ...extra })).ok).toBe(false);
    }
    expect(seen).toEqual([]);
    for (const location of ['https://evil.example.test/api/v1/messages', '/api/v1/send']) {
      const redirected = await setup(() => ({ status: 302, headers: { location } }));
      expect((await redirected.mail.search({})).ok).toBe(false);
      expect(redirected.seen).toHaveLength(1);
    }
  });
  it('reads a mail with deduplicated links and writes the evidence', async () => {
    const html = '<a href="https://app.example.test/confirm?a=1&amp;b=2">x</a> <a href=\'https://app.example.test/help\'>h</a> <a href="mailto:a@example.test">m</a> <a href="/relative">r</a>';
    const { mail, dir, seen } = await setup(() => ({ body: { ID: 'a1', From: person('app@example.test'), To: [person('u@example.test', 'U')], Subject: 'Confirm', Date: '2026-12-31T10:00:00Z',
      Text: 'Open (https://app.example.test/confirm?a=1&b=2). Or http://app.example.test/reset.', HTML: html } }));
    const r = await mail.read({ id: 'a1' });
    expect(seen.map(s => `${s.method} ${s.url.href}`)).toEqual(['GET https://mail.example.test/api/v1/message/a1']);
    const evidence = JSON.parse(await readFile(join(dir, 'mail-1.json'), 'utf8')) as { status: number; result: Record<string, unknown> };
    expect(evidence.status).toBe(200);
    expect(evidence.result).toMatchObject({ subject: 'Confirm', from: 'app@example.test', to: ['U <u@example.test>'], date: '2026-12-31T10:00:00Z', textTruncated: false,
      links: ['https://app.example.test/confirm?a=1&b=2', 'http://app.example.test/reset', 'https://app.example.test/help'] });
    expect(r.file).toBe('mail-1.json');
  });
  it('cuts the text, the links and an oversized body', async () => {
    expect(mailLinks(Array.from({ length: 60 }, (_, i) => `https://example.test/${i}`).join(' '), '')).toHaveLength(mailLimits.links);
    const long = await setup(() => ({ body: { Subject: 's', Text: 'x'.repeat(60 * 1024) } }));
    const result = (JSON.parse((await long.mail.read({ id: 'a1' })).text) as { result: { text: string; textTruncated: boolean } }).result;
    expect([Buffer.byteLength(result.text), result.textTruncated]).toEqual([mailLimits.textBytes, true]);
    const huge = await setup(() => ({ body: { Subject: 'big', Text: 'https://app.example.test/c', HTML: '<p>"\\'.repeat(60000) } }));
    const cut = JSON.parse((await huge.mail.read({ id: 'a1' })).text) as { truncated: boolean; result: { subject: string; links: string[] } };
    expect(cut).toMatchObject({ truncated: true, result: { subject: 'big', links: ['https://app.example.test/c'] } });
  });
  it('reports an error status and answers MCP requests', async () => {
    const { mail } = await setup(() => ({ status: 401 }));
    expect((await mail.search({})).text).toContain('status 401');
    const list = await handleMessage(mail, { id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map(t => t.name)).toEqual(['mail_search', 'mail_read']);
    expect(await handleMessage(mail, { id: 2, method: 'tools/call', params: { name: 'mail_delete' } })).toMatchObject({ error: { code: -32602 } });
  });
});
