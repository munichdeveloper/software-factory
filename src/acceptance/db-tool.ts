import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * A small MCP server (stdio, JSON-RPC) with read-only database tools, `sql_query` and `list_tables`, for the acceptance agent (software-factory#709).
 * Every call runs in BEGIN READ ONLY with a 5 s statement timeout and the allowed schemas as search_path and ends with ROLLBACK. One statement per call,
 * starting with SELECT, WITH or EXPLAIN; at most 200 rows, cells cut to 1000 characters. The connection URL is set by this server; the agent never sees it
 * and it is masked in answers and evidence files (db-<n>.json). The database role itself should only have SELECT on the allowed schemas.
 */
export const dbLimits = { rows: 200, cellChars: 1000, statementTimeout: '5s', sqlChars: 20000 } as const;

export interface DbQuery { text: string; values?: unknown[]; queryMode?: 'extended' }
export interface DbClient { query(query: string | DbQuery): Promise<{ rows: Record<string, unknown>[]; fields?: { name: string }[] }>; end(): Promise<void> }
export interface DbToolOptions { url: string; schemas: string[]; outputDir: string; connect?: () => Promise<DbClient> }
export interface DbCallResult { ok: boolean; text: string; file?: string }

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Replaces the URL and its secret parts (password, user) in a text. */
export function maskUrl(value: string, url: string): string {
  const secrets = [url];
  try { const u = new URL(url); for (const part of [u.password, decodeURIComponent(u.password), u.username, decodeURIComponent(u.username)]) if (part.length > 2) secrets.push(part); } catch { /* not a URL */ }
  return [...new Set(secrets)].sort((a, b) => b.length - a.length).reduce((text, secret) => text.split(secret).join('***'), value);
}

const identChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(c);

/**
 * The SQL without comments and string literals (identifiers in double quotes stay), or null when a comment, string, dollar quote or quoted
 * identifier is not closed: then the text cannot be checked reliably and the statement is refused.
 */
export function stripSql(sql: string): string | null {
  let out = '';
  for (let i = 0; i < sql.length;) {
    const c = sql[i]!, rest = sql.slice(i);
    let m: RegExpMatchArray | null;
    if (rest.startsWith('--')) { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end; out += ' '; }
    else if (rest.startsWith('/*')) {
      let depth = 1, j = i + 2;
      while (j < sql.length && depth > 0) { if (sql.startsWith('/*', j)) { depth++; j += 2; } else if (sql.startsWith('*/', j)) { depth--; j += 2; } else j++; }
      if (depth > 0) return null;
      i = j; out += ' ';
    }
    else if (c === "'") {
      // E'...' strings take backslash escapes; after a possible E prefix the previous character must not belong to an identifier.
      const escapes = /^[eE]$/.test(sql[i - 1] ?? '') && !identChar(sql[i - 2]);
      let j = i + 1, closed = false;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } closed = true; break; }
        j++;
      }
      if (!closed) return null;
      i = j + 1; out += "''";
    }
    else if (c === '$' && !identChar(sql[i - 1]) && (m = rest.match(/^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/))) {
      const end = sql.indexOf(m[0], i + m[0].length);
      if (end < 0) return null;
      i = end + m[0].length; out += "''";
    }
    else if (c === '"') {
      let j = i + 1, closed = false;
      while (j < sql.length) { if (sql[j] === '"') { if (sql[j + 1] === '"') { j += 2; continue; } closed = true; break; } j++; }
      if (!closed) return null;
      out += sql.slice(i, j + 1); i = j + 1;
    }
    else out += sql[i++];
  }
  return out;
}

/** Why a statement is refused, or null. `foreignSchemas` are the schemas of the database that are not allowed. */
export function checkSql(sql: string, foreignSchemas: string[] = []): string | null {
  if (!sql.trim() || sql.length > dbLimits.sqlChars) return 'sql is required (at most 20000 characters).';
  const stripped = stripSql(sql);
  if (stripped === null) return 'The statement has an unclosed comment, string, dollar quote or quoted identifier.';
  const code = stripped.trim().replace(/;\s*$/, '');
  if (code.includes(';')) return 'Only one statement per call is allowed.';
  if (!/^(select|with|explain)\b/i.test(code) && !/^\(\s*select\b/i.test(code)) return 'Only statements starting with SELECT, WITH or EXPLAIN are allowed.';
  const foreign = new Set(foreignSchemas.map(s => s.toLowerCase()));
  for (const m of code.matchAll(/(?:"((?:[^"]|"")+)"|\b([A-Za-z_][A-Za-z0-9_$]*))\s*\./g)) {
    const name = m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]!.toLowerCase();
    if (foreign.has(name.toLowerCase()) || /^(pg_catalog|information_schema|pg_toast)$/i.test(name)) return `Schema ${name} is not allowed.`;
  }
  return null;
}

const cell = (value: unknown): unknown => {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  const text = typeof value === 'string' ? value : value instanceof Date ? value.toISOString() : typeof value === 'bigint' ? value.toString() : JSON.stringify(value);
  return text.length > dbLimits.cellChars ? text.slice(0, dbLimits.cellChars) + '…' : text;
};

export function createDbTool(options: DbToolOptions) {
  const schemas = options.schemas.map(s => s.toLowerCase());
  const connect = options.connect ?? (async () => { const client = new pg.Client({ connectionString: options.url, connectionTimeoutMillis: 5000 }); await client.connect(); return client as unknown as DbClient; });
  let counter = 0;
  const mask = (v: string) => maskUrl(v, options.url);

  async function run(sql: string, values: unknown[] | undefined, internal: boolean): Promise<DbCallResult> {
    let error: string | undefined, rows: Record<string, unknown>[] = [], total = 0, columns: string[] = [];
    let client: DbClient | undefined;
    try {
      client = await connect();
      await client.query('BEGIN READ ONLY');
      try {
        await client.query(`SET LOCAL statement_timeout = '${dbLimits.statementTimeout}'`);
        await client.query('SET LOCAL standard_conforming_strings = on');
        await client.query(`SET LOCAL search_path = ${schemas.map(quoteIdent).join(', ')}`);
        if (!internal) {
          const all = await client.query('SELECT nspname FROM pg_namespace');
          const foreign = all.rows.map(r => String(r.nspname)).filter(n => !schemas.includes(n.toLowerCase()));
          error = checkSql(sql, foreign) ?? undefined;
        }
        if (!error) {
          const result = await client.query({ text: sql, values: values ?? [], queryMode: 'extended' });
          total = result.rows.length;
          columns = result.fields?.map(f => f.name) ?? Object.keys(result.rows[0] ?? {});
          rows = result.rows.slice(0, dbLimits.rows).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)])));
        }
      } finally { await client.query('ROLLBACK').catch(() => undefined); }
    } catch (e) { error = 'Query failed: ' + (e instanceof Error ? e.message : 'unknown error'); }
    finally { await client?.end().catch(() => undefined); }
    const n = ++counter, file = `db-${n}.json`;
    const evidence = { sql: mask(sql), rowCount: total, returnedRows: rows.length, truncated: total > rows.length, ...(error ? { error: mask(error) } : {}), columns, rows };
    const text = mask(JSON.stringify(evidence, null, 2));
    await writeFile(join(options.outputDir, file), text);
    return { ok: !error, text: mask(JSON.stringify({ file, ...evidence })), file };
  }

  return {
    async sqlQuery(input: { sql?: unknown }): Promise<DbCallResult> {
      if (typeof input.sql !== 'string') return { ok: false, text: 'sql is required.' };
      const early = checkSql(input.sql);
      if (early) return { ok: false, text: early };
      return run(input.sql, undefined, false);
    },
    async listTables(): Promise<DbCallResult> {
      return run('SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = ANY($1) ORDER BY table_schema, table_name, ordinal_position', [schemas], true);
    }
  };
}
export type DbTool = ReturnType<typeof createDbTool>;

const tools = [
  { name: 'sql_query', description: 'Read-only SQL against the test database (one SELECT, WITH or EXPLAIN statement; at most 200 rows). Test data only. The result is stored as evidence file db-<n>.json; name that file in the criterion.',
    inputSchema: { type: 'object', properties: { sql: { type: 'string', description: 'One read-only statement' } }, required: ['sql'] } },
  { name: 'list_tables', description: 'Lists the tables and columns of the allowed schemas. Stored as evidence file db-<n>.json.', inputSchema: { type: 'object', properties: {} } }
];

/** Handles one JSON-RPC message; returns the answer or null for notifications. */
export async function handleMessage(tool: DbTool, message: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  if (message.id === undefined) return null;
  switch (message.method) {
    case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sf-db', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools });
    case 'tools/call': {
      const name = message.params?.name;
      if (name !== 'sql_query' && name !== 'list_tables') return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } };
      const r = name === 'sql_query' ? await tool.sqlQuery(message.params?.arguments ?? {}) : await tool.listTables();
      return reply({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function main() {
  const [schemaList, outputDir] = process.argv.slice(2), url = process.env.SF_DATABASE_URL;
  if (!schemaList || !outputDir || !url) throw new Error('DB_TOOL_ARGUMENTS_MISSING');
  const tool = createDbTool({ url, schemas: schemaList.split(',').filter(Boolean), outputDir });
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    try {
      const answer = await handleMessage(tool, JSON.parse(line));
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(1));
