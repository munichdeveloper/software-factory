import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A small MCP server (stdio, JSON-RPC) with one read-only tool, `http_get`, for the acceptance agent (software-factory#708).
 * Only GET and HEAD, only paths on the origin of the configured base URL, no redirect to another origin, 15 s limit, body cut to 200 KB.
 * The token is set as a header by this server; the agent never sees it and it is masked in answers and evidence files (api-<n>.json).
 */
export const apiLimits = { timeoutMs: 15000, bodyBytes: 200 * 1024, evidenceChars: 20000, maxRedirects: 3 } as const;

export interface ApiToolOptions { baseUrl: string; token?: string | undefined; outputDir: string; fetch?: typeof fetch }
export interface ApiCallResult { ok: boolean; text: string; file?: string }

const mask = (value: string, token?: string) => token ? value.split(token).join('***') : value;

export function createApiTool(options: ApiToolOptions) {
  const origin = new URL(options.baseUrl).origin;
  const doFetch = options.fetch ?? fetch;
  let counter = 0;
  return async function httpGet(input: { method?: unknown; path?: unknown }): Promise<ApiCallResult> {
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
    if (method !== 'GET' && method !== 'HEAD') return { ok: false, text: 'Only GET and HEAD are allowed.' };
    if (typeof input.path !== 'string' || !input.path.length || input.path.length > 2000) return { ok: false, text: 'path is required.' };
    let target: URL;
    try { target = new URL(input.path, origin + '/'); } catch { return { ok: false, text: 'Invalid path.' }; }
    if (target.origin !== origin || target.username || target.password) return { ok: false, text: `Only the origin ${origin} is allowed.` };
    const headers: Record<string, string> = { Accept: 'application/json, text/plain, */*' };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let status = 0, body = '', truncated = false, error: string | undefined;
    try {
      let url = target;
      for (let hop = 0; ; hop++) {
        const response = await doFetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(apiLimits.timeoutMs) });
        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {
          const next = new URL(location, url);
          if (next.origin !== origin) { error = 'Redirect to another origin blocked.'; status = response.status; break; }
          if (hop >= apiLimits.maxRedirects) { error = 'Too many redirects.'; status = response.status; break; }
          url = next; continue;
        }
        status = response.status;
        if (method === 'GET' && response.body) {
          const chunks: Buffer[] = []; let size = 0;
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length; chunks.push(Buffer.from(value));
            if (size > apiLimits.bodyBytes) { truncated = true; await reader.cancel().catch(() => undefined); break; }
          }
          body = Buffer.concat(chunks).subarray(0, apiLimits.bodyBytes).toString('utf8');
        }
        break;
      }
    } catch (e) { error = (e instanceof Error && e.name === 'TimeoutError') ? 'Timeout after 15 s.' : 'Request failed.'; }
    const n = ++counter, file = `api-${n}.json`;
    const evidence = { method, path: mask(target.pathname + target.search, options.token), status, ...(error ? { error } : {}),
      body: mask(body, options.token).slice(0, apiLimits.evidenceChars), truncated: truncated || body.length > apiLimits.evidenceChars };
    await writeFile(join(options.outputDir, file), JSON.stringify(evidence, null, 2));
    const text = JSON.stringify({ file, ...evidence, body: mask(body, options.token), truncated });
    return { ok: !error, text, file };
  };
}

const tool = { name: 'http_get', description: 'Read-only HTTP call (GET or HEAD) against the test API. The response is stored as evidence file api-<n>.json; name that file in the criterion.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Path and query on the test API, e.g. /health' }, method: { type: 'string', enum: ['GET', 'HEAD'] } }, required: ['path'] } };

/** Handles one JSON-RPC message; returns the answer or null for notifications. */
export async function handleMessage(httpGet: ReturnType<typeof createApiTool>, message: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  if (message.id === undefined) return null;
  switch (message.method) {
    case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sf-api', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: [tool] });
    case 'tools/call': {
      if (message.params?.name !== 'http_get') return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } };
      const r = await httpGet(message.params.arguments ?? {});
      return reply({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function main() {
  const [baseUrl, outputDir] = process.argv.slice(2);
  if (!baseUrl || !outputDir) throw new Error('API_TOOL_ARGUMENTS_MISSING');
  const httpGet = createApiTool({ baseUrl, outputDir, token: process.env.SF_API_TOKEN || undefined });
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    try {
      const answer = await handleMessage(httpGet, JSON.parse(line));
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(1));
