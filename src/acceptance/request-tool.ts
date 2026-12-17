import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A small MCP server (stdio, JSON-RPC) with the tool `http_request` for the pentest role (software-factory#823).
 * All methods, free headers (Host, Cookie and Authorization are set by this server), body up to 64 KB, only the origins of the app and the test API,
 * no redirect to another origin, 15 s limit, answer cut to 200 KB. Sessions per account: the server signs in itself and keeps cookies and tokens per session;
 * passwords and tokens never reach the agent and are masked in answers and evidence files (http-<n>.json). Hard limits in code: 5 requests per second,
 * 1,500 requests per run, 10 answers 401/403 to sign-in requests per run.
 */
export const requestLimits = { timeoutMs: 15000, bodyBytes: 200 * 1024, requestBodyBytes: 64 * 1024, evidenceChars: 20000, maxRedirects: 3, perSecond: 5, maxRequests: 1500, maxLoginDenials: 10 } as const;
export const requestMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const serverSetHeaders = new Set(['host', 'cookie', 'authorization']);
const blockedHeaders = new Set([...serverSetHeaders, 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'expect']);
const tokenFields = ['access_token', 'accessToken', 'token', 'id_token', 'jwt'];

export interface RequestAccount { username: string; password: string }
export interface RequestToolOptions {
  baseUrl: string; apiUrl?: string | undefined; outputDir: string;
  /** Configured logins by session name: `DEFAULT` for the base login, the `name` of an additional account otherwise. */
  accounts: Record<string, RequestAccount>;
  fetch?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void>;
}
export interface RequestCallResult { ok: boolean; text: string; file?: string }
export interface LoginSpec { path: string; kind: 'form' | 'json'; usernameField: string; passwordField: string }
interface Session { cookies: Map<string, Map<string, string>>; token?: string }

export function createRequestTool(options: RequestToolOptions) {
  const origins = [new URL(options.baseUrl).origin, ...(options.apiUrl ? [new URL(options.apiUrl).origin] : [])];
  const appOrigin = origins[0] as string;
  const doFetch = options.fetch ?? fetch, now = options.now ?? Date.now, sleep = options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const sessions = new Map<string, Session>();
  const secrets = new Set<string>();
  for (const account of Object.values(options.accounts)) addSecret(account.password);
  let counter = 0, sent = 0, loginDenials = 0, nextSlot = 0;

  function addSecret(value: string | undefined) {
    if (!value) return;
    for (const v of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) if (v) secrets.add(v);
  }
  const mask = (value: string) => [...secrets].sort((a, b) => b.length - a.length).reduce((text, s) => text.split(s).join('***'), value);
  const jarOf = (s: Session, origin: string) => { let j = s.cookies.get(origin); if (!j) { j = new Map(); s.cookies.set(origin, j); } return j; };

  /** One real HTTP request under the rate and count limits; returns null with a reason when the limit forbids it. */
  async function send(url: URL, init: RequestInit): Promise<Response | string> {
    if (sent >= requestLimits.maxRequests) return `Run limit reached: at most ${requestLimits.maxRequests} requests per run.`;
    sent++;
    const t = now(), slot = Math.max(t, nextSlot);
    nextSlot = slot + 1000 / requestLimits.perSecond;
    if (slot > t) await sleep(slot - t);
    return doFetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(requestLimits.timeoutMs) });
  }

  function storeCookies(s: Session, url: URL, response: Response) {
    const jar = jarOf(s, url.origin);
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair = '', ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      const maxAge = attrs.map(a => a.trim().match(/^max-age=(-?\d+)$/i)?.[1]).find(Boolean);
      if (!value || (maxAge !== undefined && Number(maxAge) <= 0)) { jar.delete(name); continue; }
      jar.set(name, value); addSecret(value);
    }
  }
  const cookieHeader = (s: Session | undefined, origin: string, extra: Record<string, string>) => {
    const all = new Map([...(s?.cookies.get(origin) ?? []), ...Object.entries(extra)]);
    return [...all].map(([k, v]) => `${k}=${v}`).join('; ');
  };

  interface Outcome { status: number; headers: Record<string, string>; body: string; truncated: boolean; error?: string; finalPath: string }
  async function perform(method: string, target: URL, headers: Record<string, string>, body: string | undefined, session: Session | undefined, extraCookies: Record<string, string>, token: string | undefined): Promise<Outcome> {
    let url = target, m = method, b = body, hop = 0;
    const out: Outcome = { status: 0, headers: {}, body: '', truncated: false, finalPath: target.pathname + target.search };
    try {
      for (;;) {
        const h: Record<string, string> = { ...headers };
        const cookie = cookieHeader(session, url.origin, extraCookies);
        if (cookie) h.Cookie = cookie;
        if (token) h.Authorization = `Bearer ${token}`;
        const response = await send(url, { method: m, headers: h, ...(b !== undefined ? { body: b } : {}) });
        if (typeof response === 'string') { out.error = response; return out; }
        if (session) storeCookies(session, url, response);
        const location = response.headers.get('location');
        out.status = response.status; out.finalPath = url.pathname + url.search;
        if (response.status >= 300 && response.status < 400 && location) {
          let next: URL;
          try { next = new URL(location, url); } catch { out.error = 'Invalid redirect.'; return out; }
          if (next.origin !== url.origin) { out.error = 'Redirect to another origin blocked.'; return out; }
          if (next.username || next.password) { out.error = 'Redirect with user data blocked.'; return out; }
          if (hop >= requestLimits.maxRedirects) { out.error = 'Too many redirects (at most 3).'; return out; }
          hop++; url = next;
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && m === 'POST')) { m = m === 'HEAD' ? 'HEAD' : 'GET'; b = undefined; delete headers['Content-Type']; }
          continue;
        }
        for (const [k, v] of response.headers) if (k !== 'set-cookie') out.headers[k] = v;
        const cookies = response.headers.getSetCookie?.() ?? [];
        if (cookies.length) out.headers['set-cookie'] = cookies.map(c => c.replace(/^([^=;]+)=[^;]*/, '$1=***')).join('\n');
        if (m !== 'HEAD' && response.body) {
          const chunks: Buffer[] = []; let size = 0;
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length; chunks.push(Buffer.from(value));
            if (size > requestLimits.bodyBytes) { out.truncated = true; await reader.cancel().catch(() => undefined); break; }
          }
          out.body = Buffer.concat(chunks).subarray(0, requestLimits.bodyBytes).toString('utf8');
          if (out.body.length > 0) { const t = Buffer.concat(chunks); out.truncated = out.truncated || t.length > requestLimits.bodyBytes; }
        }
        return out;
      }
    } catch (e) { out.error = (e instanceof Error && e.name === 'TimeoutError') ? 'Timeout after 15 s.' : 'Request failed.'; return out; }
  }

  async function save(evidence: Record<string, unknown>, bodyForAnswer: string, truncated: boolean): Promise<RequestCallResult> {
    const n = ++counter, file = `http-${n}.json`;
    const body = mask(String(evidence.body ?? ''));
    const saved = { ...evidence, body: body.slice(0, requestLimits.evidenceChars), truncated: truncated || body.length > requestLimits.evidenceChars };
    await writeFile(join(options.outputDir, file), JSON.stringify(saved, null, 2));
    const text = JSON.stringify({ file, ...saved, body: mask(bodyForAnswer), truncated });
    return { ok: !evidence.error, text, file };
  }
  const reject = (text: string): RequestCallResult => ({ ok: false, text });

  async function signIn(name: string, spec: LoginSpec): Promise<string | undefined> {
    const account = options.accounts[name] as RequestAccount;
    if (loginDenials >= requestLimits.maxLoginDenials) return `Sign-in refused: ${requestLimits.maxLoginDenials} sign-in requests were answered 401/403 in this run.`;
    let loginUrl: URL;
    try { loginUrl = new URL(spec.path, appOrigin + '/'); } catch { return 'Invalid login path.'; }
    if (loginUrl.origin !== appOrigin || loginUrl.username || loginUrl.password) return `The login path must be on ${appOrigin}.`;
    const s: Session = { cookies: new Map() };
    const json = spec.kind === 'json';
    const payload = json ? JSON.stringify({ [spec.usernameField]: account.username, [spec.passwordField]: account.password })
      : new URLSearchParams({ [spec.usernameField]: account.username, [spec.passwordField]: account.password }).toString();
    const headers = { 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded', Accept: 'application/json, text/html, */*' };
    const out = await perform('POST', loginUrl, headers, payload, s, {}, undefined);
    if (out.status === 401 || out.status === 403) loginDenials++;
    let token: string | undefined;
    try { const parsed = JSON.parse(out.body) as Record<string, unknown>; const holder = (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed) as Record<string, unknown>; token = tokenFields.map(f => holder[f]).find((v): v is string => typeof v === 'string' && v.length > 0); } catch { /* no JSON body */ }
    if (token) { addSecret(token); s.token = token; }
    await save({ session: name, method: 'POST', path: loginUrl.pathname, kind: 'login', requestHeaders: { 'Content-Type': headers['Content-Type'] }, requestBody: '[credentials omitted]', status: out.status, headers: out.headers, ...(out.error ? { error: out.error } : {}), body: out.body }, '', out.truncated);
    if (out.error || out.status === 0 || out.status >= 400) return `Sign-in of session ${name} failed (${out.error ?? `status ${out.status}`}).`;
    if (!token && ![...s.cookies.values()].some(j => j.size)) return `Sign-in of session ${name} gave neither a cookie nor a token.`;
    sessions.set(name, s);
    return undefined;
  }

  return async function httpRequest(input: Record<string, unknown>): Promise<RequestCallResult> {
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
    if (!(requestMethods as readonly string[]).includes(method)) return reject(`Method not allowed; use one of ${requestMethods.join(', ')}.`);
    if (typeof input.path !== 'string' || !input.path.length || input.path.length > 2000) return reject('path is required (at most 2000 characters).');
    let target: URL;
    try { target = new URL(input.path, appOrigin + '/'); } catch { return reject('Invalid path.'); }
    if (!origins.includes(target.origin) || target.username || target.password) return reject(`Only the origin${origins.length > 1 ? 's' : ''} ${origins.join(' and ')} ${origins.length > 1 ? 'are' : 'is'} allowed, without user data in the URL.`);
    const headers: Record<string, string> = {};
    if (input.headers !== undefined) {
      if (typeof input.headers !== 'object' || input.headers === null || Array.isArray(input.headers)) return reject('headers must be an object of strings.');
      for (const [k, v] of Object.entries(input.headers)) {
        if (typeof v !== 'string' || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k) || /[\r\n]/.test(v)) return reject(`Invalid header ${k}.`);
        if (blockedHeaders.has(k.toLowerCase())) return reject(`Header ${k} is set by the server and cannot be chosen.`);
        headers[k] = v;
      }
    }
    let body: string | undefined;
    if (input.body !== undefined && input.body !== null && input.body !== '') {
      if (typeof input.body !== 'string') return reject('body must be a string.');
      if (method === 'GET' || method === 'HEAD') return reject(`${method} takes no body.`);
      if (Buffer.byteLength(input.body) > requestLimits.requestBodyBytes) return reject('Body too large: at most 64 KB.');
      body = input.body;
    }
    const extraCookies: Record<string, string> = {};
    if (input.cookies !== undefined) {
      if (typeof input.cookies !== 'object' || input.cookies === null || Array.isArray(input.cookies)) return reject('cookies must be an object of strings.');
      for (const [k, v] of Object.entries(input.cookies)) {
        if (typeof v !== 'string' || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k) || /[\r\n;]/.test(v)) return reject(`Invalid cookie ${k}.`);
        extraCookies[k] = v;
      }
    }
    const token = typeof input.token === 'string' && input.token && !/[\r\n]/.test(input.token) ? input.token : undefined;
    if (input.token !== undefined && !token) return reject('token must be a non-empty string.');
    const sessionName = typeof input.session === 'string' && input.session ? input.session : 'anonymous';
    if ((Object.keys(extraCookies).length || token) && sessionName !== 'anonymous') return reject('Own cookies and tokens belong to the session "anonymous"; a configured login keeps its own.');
    let session: Session | undefined, sessionToken: string | undefined;
    if (sessionName !== 'anonymous') {
      if (!options.accounts[sessionName]) return reject(`Unknown session ${sessionName}; use anonymous${Object.keys(options.accounts).map(n => `, ${n}`).join('')}.`);
      if (!sessions.has(sessionName)) {
        const login = input.login as Record<string, unknown> | undefined;
        if (!login || typeof login !== 'object' || typeof login.path !== 'string' || !login.path) return reject(`Session ${sessionName} is not signed in yet: pass login {path, kind: "form"|"json", usernameField?, passwordField?} once (found as in the browser login).`);
        const kind = login.kind === 'json' ? 'json' : login.kind === 'form' || login.kind === undefined ? 'form' : null;
        if (!kind) return reject('login.kind must be form or json.');
        const field = (v: unknown, d: string) => typeof v === 'string' && /^[A-Za-z0-9_.-]{1,50}$/.test(v) ? v : d;
        const reason = await signIn(sessionName, { path: login.path, kind, usernameField: field(login.usernameField, 'username'), passwordField: field(login.passwordField, 'password') });
        if (reason) return reject(reason);
      }
      session = sessions.get(sessionName); sessionToken = session?.token;
    } else session = { cookies: new Map() };
    if (sessionName === 'anonymous') session = undefined;
    const out = await perform(method, target, { Accept: 'application/json, text/plain, */*', ...headers }, body, session, extraCookies, token ?? sessionToken);
    const evidence = { session: sessionName, method, path: mask(target.pathname + target.search), requestHeaders: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, mask(v)])),
      ...(Object.keys(extraCookies).length ? { ownCookies: Object.keys(extraCookies) } : {}), ...(token ? { ownToken: true } : {}), ...(body !== undefined ? { requestBody: mask(body).slice(0, 2000) } : {}),
      status: out.status, ...(out.finalPath !== target.pathname + target.search ? { finalPath: mask(out.finalPath) } : {}),
      headers: Object.fromEntries(Object.entries(out.headers).map(([k, v]) => [k, mask(v)])), ...(out.error ? { error: out.error } : {}), body: out.body };
    return save(evidence, out.body, out.truncated);
  };
}

const tool = { name: 'http_request', description: 'HTTP request (GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS) against the test app or its API, for penetration tests. Choose the session: "anonymous" or the name of a configured login (DEFAULT is the base account); the server signs in itself and keeps cookies and tokens per session. Every call is stored as evidence file http-<n>.json; name it in the finding.',
  inputSchema: { type: 'object', properties: {
    path: { type: 'string', description: 'Path and query on the app or test API, e.g. /api/orders/1' },
    method: { type: 'string', enum: [...requestMethods] },
    session: { type: 'string', description: 'anonymous (default), DEFAULT or the name of an additional login' },
    headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Own headers (not Host, Cookie, Authorization)' },
    body: { type: 'string', description: 'Request body, up to 64 KB' },
    login: { type: 'object', description: 'Only for the first call of a configured session: how the app signs in', properties: { path: { type: 'string' }, kind: { type: 'string', enum: ['form', 'json'] }, usernameField: { type: 'string' }, passwordField: { type: 'string' } }, required: ['path'] },
    cookies: { type: 'object', additionalProperties: { type: 'string' }, description: 'Own cookies of a self-registered throwaway account (session anonymous only)' },
    token: { type: 'string', description: 'Own bearer token of a self-registered throwaway account (session anonymous only)' } }, required: ['path'] } };

/** Handles one JSON-RPC message; returns the answer or null for notifications. */
export async function handleRequestMessage(httpRequest: ReturnType<typeof createRequestTool>, message: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  if (message.id === undefined) return null;
  switch (message.method) {
    case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sf-http', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: [tool] });
    case 'tools/call': {
      if (message.params?.name !== 'http_request') return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } };
      const r = await httpRequest(message.params.arguments ?? {});
      return reply({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function main() {
  const [baseUrl, apiUrl, outputDir] = process.argv.slice(2);
  if (!baseUrl || !outputDir) throw new Error('REQUEST_TOOL_ARGUMENTS_MISSING');
  const accounts = JSON.parse(process.env.SF_HTTP_ACCOUNTS ?? '{}') as Record<string, RequestAccount>;
  const httpRequest = createRequestTool({ baseUrl, ...(apiUrl && apiUrl !== '-' ? { apiUrl } : {}), outputDir, accounts });
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    try {
      const answer = await handleRequestMessage(httpRequest, JSON.parse(line));
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(1));
