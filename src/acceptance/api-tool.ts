import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A small MCP server (stdio, JSON-RPC) with one read-only tool, `http_get`, for the acceptance agent (software-factory#708).
 * Only GET and HEAD, only paths on the origin of the configured base URL, no redirect to another origin, 15 s limit, body cut to 200 KB.
 * The token is set as a header by this server; the agent never sees it and it is masked in answers and evidence files (api-<n>.json).
 * With `login` (acceptance.api.login) the server signs in itself with the test login: one POST with JSON {username, password} (the name of the first field is
 * `usernameField` if set) to the login path on the origin, the token is the string field `tokenField` of the answer. That POST is the only non-GET request and is not reachable by the agent; after a 401
 * the server signs in once more and repeats the call. Username, password and token are masked like a fixed token.
 */
export const apiLimits = { timeoutMs: 15000, bodyBytes: 200 * 1024, evidenceChars: 20000, maxRedirects: 3 } as const;

export interface ApiLoginOptions { path: string; tokenField: string; usernameField?: string | undefined; username: string; password: string }
export interface ApiToolOptions { baseUrl: string; token?: string | undefined; login?: ApiLoginOptions | undefined; outputDir: string; /** Prefix of the evidence files (default `api`); one per test instance, so they never overwrite each other. */ filePrefix?: string | undefined; fetch?: typeof fetch }
export interface ApiCallResult { ok: boolean; text: string; file?: string }

const mask = (value: string, secrets: (string | undefined)[]) => secrets.reduce<string>((text, secret) => secret ? text.split(secret).join('***') : text, value);

export async function readBody(response: Response): Promise<{ body: string; truncated: boolean }> {
  if (!response.body) return { body: '', truncated: false };
  const chunks: Buffer[] = []; let size = 0, truncated = false;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length; chunks.push(Buffer.from(value));
    if (size > apiLimits.bodyBytes) { truncated = true; await reader.cancel().catch(() => undefined); break; }
  }
  return { body: Buffer.concat(chunks).subarray(0, apiLimits.bodyBytes).toString('utf8'), truncated };
}

export function createApiTool(options: ApiToolOptions) {
  const origin = new URL(options.baseUrl).origin;
  const doFetch = options.fetch ?? fetch;
  let counter = 0;
  let token = options.token;
  const login = options.login;
  // The login failed at the start: the agent gets the same message again instead of the login being hammered.
  let loginFailure: string | undefined;
  let loggedIn = false;
  const secrets = () => [token, options.token, login?.username, login?.password];
  /** Signs in once; returns an error text for the agent or undefined. Never throws, never contains a secret. */
  const signIn = async (): Promise<string | undefined> => {
    if (!login) return undefined;
    const fail = (status: number, detail = '') => `API-Login fehlgeschlagen, Status ${status}${detail}`;
    try {
      const response = await doFetch(new URL(login.path, origin + '/'), { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(apiLimits.timeoutMs),
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ [login.usernameField ?? 'username']: login.username, password: login.password }) });
      if (response.status < 200 || response.status >= 300) { await response.body?.cancel().catch(() => undefined); return fail(response.status); }
      let field: unknown;
      try { field = (JSON.parse((await readBody(response)).body) as Record<string, unknown> | null)?.[login.tokenField]; } catch { return fail(response.status, ' (keine JSON-Antwort)'); }
      if (typeof field !== 'string' || !field.length || field.length > 8192 || /[\r\n]/.test(field)) return fail(response.status, ' (kein Token im Antwortfeld)');
      token = field; loggedIn = true;
      return undefined;
    } catch { return fail(0, ' (keine Antwort)'); }
  };
  return async function httpGet(input: { method?: unknown; path?: unknown }): Promise<ApiCallResult> {
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
    if (method !== 'GET' && method !== 'HEAD') return { ok: false, text: 'Only GET and HEAD are allowed.' };
    if (typeof input.path !== 'string' || !input.path.length || input.path.length > 2000) return { ok: false, text: 'path is required.' };
    let target: URL;
    try { target = new URL(input.path, origin + '/'); } catch { return { ok: false, text: 'Invalid path.' }; }
    if (target.origin !== origin || target.username || target.password) return { ok: false, text: `Only the origin ${origin} is allowed.` };
    if (login && !loggedIn && loginFailure === undefined) loginFailure = await signIn() ?? '';
    if (login && !loggedIn) return { ok: false, text: loginFailure || 'API-Login fehlgeschlagen' };
    let status = 0, body = '', truncated = false, error: string | undefined, relogin = false;
    try {
      let url = target;
      for (let hop = 0; ; hop++) {
        const headers: Record<string, string> = { Accept: 'application/json, text/plain, */*' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await doFetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(apiLimits.timeoutMs) });
        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {
          const next = new URL(location, url);
          if (next.origin !== origin) { error = 'Redirect to another origin blocked.'; status = response.status; break; }
          if (hop >= apiLimits.maxRedirects) { error = 'Too many redirects.'; status = response.status; break; }
          url = next; continue;
        }
        if (response.status === 401 && login && !relogin) {
          // The token expired: sign in once more for this call and repeat it; a second 401 is the answer.
          relogin = true; await response.body?.cancel().catch(() => undefined);
          const failure = await signIn();
          if (failure) return { ok: false, text: failure };
          continue;
        }
        status = response.status;
        if (method === 'GET') ({ body, truncated } = await readBody(response));
        break;
      }
    } catch (e) { error = (e instanceof Error && e.name === 'TimeoutError') ? 'Timeout after 15 s.' : 'Request failed.'; }
    const n = ++counter, file = `${options.filePrefix ?? 'api'}-${n}.json`;
    const evidence = { method, path: mask(target.pathname + target.search, secrets()), status, ...(error ? { error } : {}),
      body: mask(body, secrets()).slice(0, apiLimits.evidenceChars), truncated: truncated || body.length > apiLimits.evidenceChars };
    await writeFile(join(options.outputDir, file), JSON.stringify(evidence, null, 2));
    const text = JSON.stringify({ file, ...evidence, body: mask(body, secrets()), truncated });
    return { ok: !error, text, file };
  };
}

const tool = (prefix: string) => ({ name: 'http_get', description: `Read-only HTTP call (GET or HEAD) against the test API. The response is stored as evidence file ${prefix}-<n>.json; name that file in the criterion.`,
  inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Path and query on the test API, e.g. /health' }, method: { type: 'string', enum: ['GET', 'HEAD'] } }, required: ['path'] } });

/** Handles one JSON-RPC message; returns the answer or null for notifications. */
export async function handleMessage(httpGet: ReturnType<typeof createApiTool>, message: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }, filePrefix = 'api') {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  if (message.id === undefined) return null;
  switch (message.method) {
    case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sf-api', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: [tool(filePrefix)] });
    case 'tools/call': {
      if (message.params?.name !== 'http_get') return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } };
      const r = await httpGet(message.params.arguments ?? {});
      return reply({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
  }
}

/** The login (path, tokenField, optional usernameField, username, password) from the service as JSON in SF_API_LOGIN; undefined without it. */
function parseLogin(raw: string | undefined): ApiLoginOptions | undefined {
  if (!raw) return undefined;
  const login = JSON.parse(raw) as Partial<ApiLoginOptions>;
  if (typeof login.path !== 'string' || typeof login.tokenField !== 'string' || typeof login.username !== 'string' || typeof login.password !== 'string') throw new Error('API_TOOL_LOGIN_INVALID');
  if (login.usernameField !== undefined && typeof login.usernameField !== 'string') throw new Error('API_TOOL_LOGIN_INVALID');
  return { path: login.path, tokenField: login.tokenField, usernameField: login.usernameField, username: login.username, password: login.password };
}

async function main() {
  const [baseUrl, outputDir, filePrefix = 'api'] = process.argv.slice(2);
  if (!baseUrl || !outputDir) throw new Error('API_TOOL_ARGUMENTS_MISSING');
  const httpGet = createApiTool({ baseUrl, outputDir, filePrefix, token: process.env.SF_API_TOKEN || undefined, login: parseLogin(process.env.SF_API_LOGIN) });
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    try {
      const answer = await handleMessage(httpGet, JSON.parse(line), filePrefix);
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(1));
