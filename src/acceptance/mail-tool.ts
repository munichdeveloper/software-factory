import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiLimits, readBody } from './api-tool.js';

/**
 * A small MCP server (stdio, JSON-RPC) with two read-only tools, `mail_search` and `mail_read`, for the test mailbox (Mailpit) of the
 * acceptance agent (`acceptance.mailbox`, software-factory#1194). Only GET, only the search, list and message paths on the origin of the
 * configured base URL (also after a redirect), the time and body limits of the API tool. The Basic auth header is set by this server; the
 * agent never sees the credentials and they are masked in answers and evidence files (mail-<n>.json).
 */
export const mailLimits = { searchDefault: 10, searchMax: 20, textBytes: 50 * 1024, links: 50 } as const;

export interface MailToolOptions { baseUrl: string; /** `user:password` */ auth: string; outputDir: string; fetch?: typeof fetch }
export interface MailCallResult { ok: boolean; text: string; file?: string }

const messageId = /^[A-Za-z0-9-]{1,200}$/;
const allowedPath = /^\/api\/v1\/(?:search|messages|message\/[A-Za-z0-9-]+)$/;

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown) => typeof value === 'string' ? value : '';
const address = (value: unknown) => { const { Name, Address } = record(value); return str(Name) ? `${str(Name)} <${str(Address)}>` : str(Address); };

/** A body cut at the size limit usually ends inside a long string (text or HTML): close the string and the open brackets. */
function parseJson(body: string, truncated: boolean): unknown {
  if (!truncated) return JSON.parse(body);
  const open: string[] = [];
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; }
    else if (c === '"') inString = true;
    else if (c === '{' || c === '[') open.push(c === '{' ? '}' : ']');
    else if (c === '}' || c === ']') open.pop();
  }
  const cut = inString ? `${body.replace(/(?<!\\)((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?$/, '$1')}"` : body;
  return JSON.parse(cut + open.reverse().join(''));
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (value: string) => value.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (all, name: string) => {
  if (name[0] !== '#') return entities[name] ?? all;
  const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

/** A URL found in running text ends before punctuation of the sentence and before a closing parenthesis without an opening one. */
function trimUrl(url: string): string {
  let out = url;
  for (;;) {
    const next = /[.,;:!?\]}*]$/.test(out) || out.endsWith(')') && out.split(')').length > out.split('(').length ? out.slice(0, -1) : out;
    if (next === out) return out;
    out = next;
  }
}

/** All http/https URLs of the text and of the HTML `href` attributes, without duplicates. */
export function mailLinks(text: string, html: string): string[] {
  const fromText = (text.match(/https?:\/\/[^\s<>"'`]+/gi) ?? []).map(trimUrl);
  const fromHtml = [...html.matchAll(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi)].map(m => decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim());
  return [...new Set([...fromText, ...fromHtml].filter(url => /^https?:\/\//i.test(url) && URL.canParse(url)))].slice(0, mailLimits.links);
}

export function createMailTool(options: MailToolOptions) {
  const origin = new URL(options.baseUrl).origin;
  const doFetch = options.fetch ?? fetch;
  const encoded = Buffer.from(options.auth, 'utf8').toString('base64');
  // The user name alone is not masked: a common word as user name would destroy the links of the mails.
  const secrets = [options.auth, encoded, options.auth.slice(options.auth.indexOf(':') + 1)].filter(Boolean);
  const mask = (value: string) => secrets.reduce((text, secret) => text.split(secret).join('***'), value);
  let counter = 0;

  /** One GET, evaluated by `shape`; every request is stored as mail-<n>.json. */
  async function call(target: URL, shape: (json: unknown) => Record<string, unknown>): Promise<MailCallResult> {
    let status = 0, truncated = false, error: string | undefined, result: Record<string, unknown> | undefined;
    try {
      let url = target;
      for (let hop = 0; ; hop++) {
        const response = await doFetch(url, { method: 'GET', headers: { Accept: 'application/json', Authorization: `Basic ${encoded}` }, redirect: 'manual', signal: AbortSignal.timeout(apiLimits.timeoutMs) });
        status = response.status;
        const location = response.headers.get('location');
        if (status >= 300 && status < 400 && location) {
          const next = new URL(location, url);
          if (next.origin !== origin || next.username || next.password || !allowedPath.test(next.pathname)) { error = 'Redirect to another origin or path blocked.'; break; }
          if (hop >= apiLimits.maxRedirects) { error = 'Too many redirects.'; break; }
          url = next; continue;
        }
        if (status < 200 || status >= 300) { await response.body?.cancel().catch(() => undefined); error = `Mailbox answered with status ${status}.`; break; }
        const read = await readBody(response);
        truncated = read.truncated;
        try { result = shape(parseJson(read.body, truncated)); } catch { error = truncated ? 'Response too large.' : 'Response is not valid JSON.'; }
        break;
      }
    } catch (e) { error = (e instanceof Error && e.name === 'TimeoutError') ? 'Timeout after 15 s.' : 'Request failed.'; }
    const n = ++counter, file = `mail-${n}.json`;
    const evidence = { request: { method: 'GET', path: mask(target.pathname + target.search) }, status, ...(error ? { error } : {}), ...(result ? { result } : {}), truncated };
    await writeFile(join(options.outputDir, file), JSON.stringify(evidence, null, 2));
    return { ok: !error, text: JSON.stringify({ file, ...evidence }), file };
  }

  const refused = (text: string): MailCallResult => ({ ok: false, text });
  const unknownArgument = (input: Record<string, unknown>, known: string[]) => Object.keys(input).find(key => !known.includes(key));
  /** Masked before any cut, so no rest of a secret stays behind. */
  const clean = (value: unknown) => mask(str(value));
  const addresses = (value: unknown) => list(value).map(a => mask(address(a)));

  return {
    async search(input: Record<string, unknown>): Promise<MailCallResult> {
      const unknown = unknownArgument(input, ['to', 'subject', 'limit']);
      if (unknown) return refused(`Unknown argument: ${unknown.slice(0, 50)}`);
      const limit = typeof input.limit === 'number' && input.limit >= 1 ? Math.min(Math.floor(input.limit), mailLimits.searchMax) : mailLimits.searchDefault;
      // Quotes and control characters would end the term and add filters of their own.
      const query = (['to', 'subject'] as const).flatMap(key => {
        const value = str(input[key]).replace(/["\p{Cc}]/gu, '').trim().slice(0, 300);
        return value ? [`${key}:"${value}"`] : [];
      }).join(' ');
      const target = new URL(query ? '/api/v1/search' : '/api/v1/messages', origin);
      if (query) target.searchParams.set('query', query);
      target.searchParams.set('limit', String(limit));
      return call(target, json => {
        const { messages } = record(json);
        if (!Array.isArray(messages)) throw new Error('MAIL_LIST_INVALID');
        return { messages: messages.slice(0, limit).map(entry => { const m = record(entry); return { id: clean(m.ID), from: mask(address(m.From)), to: addresses(m.To), subject: clean(m.Subject), created: clean(m.Created) }; }) };
      });
    },
    async read(input: Record<string, unknown>): Promise<MailCallResult> {
      const unknown = unknownArgument(input, ['id']);
      if (unknown) return refused(`Unknown argument: ${unknown.slice(0, 50)}`);
      const id = str(input.id);
      if (!messageId.test(id)) return refused('id must consist of letters, digits and "-" only.');
      return call(new URL(`/api/v1/message/${id}`, origin), json => {
        const m = record(json), text = clean(m.Text), bytes = Buffer.from(text, 'utf8');
        const textTruncated = bytes.length > mailLimits.textBytes;
        return { subject: clean(m.Subject), from: mask(address(m.From)), to: addresses(m.To), date: clean(m.Date),
          text: textTruncated ? bytes.subarray(0, mailLimits.textBytes).toString('utf8').replace(/\uFFFD+$/, '') : text, textTruncated,
          links: mailLinks(text, clean(m.HTML)) };
      });
    }
  };
}

const tools = [
  { name: 'mail_search', description: 'Read-only search of the test mailbox, newest mails first. Without "to" and "subject" the newest mails. The answer is stored as evidence file mail-<n>.json; name that file in the criterion.',
    inputSchema: { type: 'object', properties: { to: { type: 'string', description: 'Recipient address' }, subject: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: mailLimits.searchMax } }, additionalProperties: false } },
  { name: 'mail_read', description: 'Read one mail of the test mailbox (text and links). The answer is stored as evidence file mail-<n>.json; name that file in the criterion.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id from mail_search' } }, required: ['id'], additionalProperties: false } }
];

/** Handles one JSON-RPC message; returns the answer or null for notifications. */
export async function handleMessage(mail: ReturnType<typeof createMailTool>, message: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  if (message.id === undefined) return null;
  switch (message.method) {
    case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sf-mail', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools });
    case 'tools/call': {
      const name = message.params?.name;
      if (name !== 'mail_search' && name !== 'mail_read') return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } };
      const args = message.params?.arguments ?? {};
      const r = await (name === 'mail_search' ? mail.search(args) : mail.read(args));
      return reply({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function main() {
  const [baseUrl, outputDir] = process.argv.slice(2), auth = process.env.SF_MAILBOX_AUTH;
  if (!baseUrl || !outputDir || !auth) throw new Error('MAIL_TOOL_ARGUMENTS_MISSING');
  const mail = createMailTool({ baseUrl, outputDir, auth });
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    try {
      const answer = await handleMessage(mail, JSON.parse(line));
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(1));
