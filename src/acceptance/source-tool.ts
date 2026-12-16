import { open, readdir, realpath, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A small MCP server (stdio, JSON-RPC) with read and search tools on exactly one directory, the source text of the deployed commit
 * for the bug-hunt role (software-factory#716): `list_dir`, `read_file` and `search` (literal text). No shell, nothing is written,
 * nothing outside the directory is reachable (paths are resolved and their real path must stay inside), nothing uses the network.
 */
export const sourceToolLimits = { entries: 300, readLines: 400, readBytes: 400 * 1024, lineChars: 400, matches: 80, scanFiles: 20000, scanBytes: 1024 * 1024, fileBytes: 2 * 1024 * 1024, needleChars: 200 } as const;
export interface SourceToolResult { ok: boolean; text: string }

export function createSourceTool(rootInput: string) {
  const root = resolve(rootInput);
  /** The real path of `input` below the root, or null. */
  async function inside(input: unknown): Promise<string | null> {
    if (input !== undefined && typeof input !== 'string') return null;
    const raw = (input ?? '').replace(/^\/+/, '');
    if (raw.includes('\0') || raw.length > 500) return null;
    const target = resolve(root, raw);
    if (target !== root && !target.startsWith(root + sep)) return null;
    try {
      const real = await realpath(target), realRoot = await realpath(root);
      return real === realRoot || real.startsWith(realRoot + sep) ? real : null;
    } catch { return null; }
  }
  const shown = (path: string) => relative(root, path).split(sep).join('/') || '.';

  async function listDir(input: { path?: unknown }): Promise<SourceToolResult> {
    const dir = await inside(input.path);
    if (!dir || !(await stat(dir)).isDirectory()) return { ok: false, text: 'Not a directory inside the source.' };
    const entries = (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() || e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
    const lines = await Promise.all(entries.slice(0, sourceToolLimits.entries).map(async e => e.isDirectory() ? `${e.name}/` : `${e.name} (${(await stat(join(dir, e.name))).size} bytes)`));
    return { ok: true, text: [...lines, ...(entries.length > sourceToolLimits.entries ? [`… ${entries.length - sourceToolLimits.entries} more entries`] : [])].join('\n') || '(empty)' };
  }

  async function readText(path: string): Promise<{ text: string; truncated: boolean } | null> {
    const handle = await open(path, 'r');
    try {
      const size = (await handle.stat()).size;
      const buffer = Buffer.alloc(Math.min(size, sourceToolLimits.fileBytes));
      await handle.read(buffer, 0, buffer.length, 0);
      if (buffer.includes(0)) return null; // binary
      return { text: buffer.toString('utf8'), truncated: size > buffer.length };
    } finally { await handle.close(); }
  }

  async function readFile(input: { path?: unknown; offset?: unknown; limit?: unknown }): Promise<SourceToolResult> {
    if (typeof input.path !== 'string' || !input.path) return { ok: false, text: 'path is required.' };
    const file = await inside(input.path);
    if (!file || !(await stat(file)).isFile()) return { ok: false, text: 'Not a file inside the source.' };
    const content = await readText(file);
    if (!content) return { ok: false, text: 'Binary file.' };
    const lines = content.text.split('\n');
    const offset = Math.max(1, Math.floor(typeof input.offset === 'number' ? input.offset : 1));
    const limit = Math.min(sourceToolLimits.readLines, Math.max(1, Math.floor(typeof input.limit === 'number' ? input.limit : sourceToolLimits.readLines)));
    let text = lines.slice(offset - 1, offset - 1 + limit).map((line, i) => `${offset + i}\t${line.slice(0, sourceToolLimits.lineChars)}`).join('\n');
    if (text.length > sourceToolLimits.readBytes) text = text.slice(0, sourceToolLimits.readBytes);
    const end = Math.min(lines.length, offset - 1 + limit);
    return { ok: true, text: `${shown(file)} (lines ${offset}-${end} of ${lines.length}${content.truncated ? ', file cut' : ''})\n${text}` };
  }

  async function search(input: { pattern?: unknown; path?: unknown; ignoreCase?: unknown }): Promise<SourceToolResult> {
    if (typeof input.pattern !== 'string' || !input.pattern || input.pattern.length > sourceToolLimits.needleChars) return { ok: false, text: 'pattern is required (literal text, at most 200 characters).' };
    const start = await inside(input.path);
    if (!start) return { ok: false, text: 'Not a path inside the source.' };
    const ignoreCase = input.ignoreCase === true, needle = ignoreCase ? input.pattern.toLowerCase() : input.pattern;
    const matches: string[] = [];
    let scanned = 0;
    const visit = async (path: string): Promise<void> => {
      if (matches.length >= sourceToolLimits.matches || scanned >= sourceToolLimits.scanFiles) return;
      const info = await stat(path);
      if (info.isDirectory()) {
        for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isDirectory() || entry.isFile()) await visit(join(path, entry.name));
          if (matches.length >= sourceToolLimits.matches) return;
        }
        return;
      }
      if (!info.isFile() || info.size > sourceToolLimits.fileBytes) return;
      scanned++;
      const content = await readText(path);
      if (!content) return;
      const lines = content.text.split('\n');
      for (let i = 0; i < lines.length && matches.length < sourceToolLimits.matches; i++) {
        const line = lines[i] ?? '';
        if ((ignoreCase ? line.toLowerCase() : line).includes(needle)) matches.push(`${shown(path)}:${i + 1}: ${line.trim().slice(0, sourceToolLimits.lineChars)}`);
      }
    };
    await visit(start);
    return { ok: true, text: matches.length ? matches.join('\n') + (matches.length >= sourceToolLimits.matches ? '\n(match limit reached)' : '') : 'No match.' };
  }

  return { listDir, readFile, search };
}
export type SourceTool = ReturnType<typeof createSourceTool> & { /** Names of the roots; set when the tool serves several named roots (each call then names its `root`). */ roots?: string[] };

/** Several named, read-only roots (doc-check: `code`, `doc`); every call names its root, and a path never leaves that root. */
export const sourceRootName = /^[a-z][a-z0-9-]{0,19}$/;
export function createNamedSourceTool(roots: Record<string, string>): SourceTool {
  const names = Object.keys(roots);
  for (const name of names) if (!sourceRootName.test(name)) throw new Error('SOURCE_ROOT_NAME_INVALID');
  const tools = new Map(names.map(name => [name, createSourceTool(roots[name] as string)]));
  const pick = (input: { root?: unknown }) => typeof input.root === 'string' && Object.hasOwn(roots, input.root) ? tools.get(input.root) ?? null : null;
  const unknown = { ok: false, text: `root is required: ${names.join(' or ')}.` };
  return {
    roots: names,
    listDir: async input => pick(input as { root?: unknown })?.listDir(input) ?? unknown,
    readFile: async input => pick(input as { root?: unknown })?.readFile(input) ?? unknown,
    search: async input => pick(input as { root?: unknown })?.search(input) ?? unknown
  };
}

const baseTools = [
  { name: 'list_dir', description: 'List a directory of the app\'s source text (read-only). path is relative to the source root; default the root.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'read_file', description: 'Read a text file of the source with line numbers (at most 400 lines per call; use offset and limit to page).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number', description: 'First line, 1-based' }, limit: { type: 'number' } }, required: ['path'] } },
  { name: 'search', description: 'Search the source text for a literal string (no regular expression); returns file:line: text. path limits the search to a directory or file.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, ignoreCase: { type: 'boolean' } }, required: ['pattern'] } }
];

const toolsFor = (roots?: string[]) => !roots ? baseTools : baseTools.map(t => ({ ...t, inputSchema: { ...t.inputSchema,
  properties: { root: { type: 'string', enum: roots, description: 'Which source to read' }, ...t.inputSchema.properties }, required: ['root', ...((t.inputSchema as { required?: string[] }).required ?? [])] } }));

/** Handles one JSON-RPC message; returns the answer or null for notifications. */
export async function handleMessage(tool: SourceTool, message: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
  if (message.id === undefined) return null;
  switch (message.method) {
    case 'initialize': return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sf-source', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: toolsFor(tool.roots) });
    case 'tools/call': {
      const name = message.params?.name, args = message.params?.arguments ?? {};
      const handler = name === 'list_dir' ? tool.listDir : name === 'read_file' ? tool.readFile : name === 'search' ? tool.search : null;
      if (!handler) return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } };
      const result = await handler(args).catch(() => ({ ok: false, text: 'The tool failed.' }));
      return reply({ content: [{ type: 'text', text: result.text }], isError: !result.ok });
    }
    default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length) throw new Error('SOURCE_TOOL_ARGUMENTS_MISSING');
  // One directory, or several named ones as name=directory (e.g. code=/a doc=/b).
  const named = args.every(a => /^[a-z][a-z0-9-]{0,19}=./.test(a));
  const tool: SourceTool = named ? createNamedSourceTool(Object.fromEntries(args.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]))) : createSourceTool(args[0] as string);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    try {
      const answer = await handleMessage(tool, JSON.parse(line));
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(1));
