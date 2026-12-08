import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mcpArgs } from '../src/acceptance/service.js';

/**
 * The real Playwright MCP server with Chromium against a small local app (software-factory#602). It runs where the acceptance image's
 * tools exist (PLAYWRIGHT_MCP_BIN points at the server's cli.js, as in the `acceptance` Docker stage, which also has Chromium) and is
 * skipped everywhere else; the offline validation has neither. CI (job `checks`, a required check) installs both and sets
 * ACCEPTANCE_BROWSER_REQUIRED=1, where a missing server fails instead of skipping. Run it with `PLAYWRIGHT_MCP_BIN=<path> npx vitest run
 * tests/acceptance-browser.test.ts`. The agent is replaced by direct tool calls; the server gets exactly the arguments the service
 * uses (mcpArgs). It also shows whether the video is complete when the CLI just ends the server (stdin closed) instead of calling
 * browser_close.
 */
const mcpBin = process.env.PLAYWRIGHT_MCP_BIN;
type Rpc = { id?: number; result?: { isError?: boolean; content?: { type: string; text?: string }[] }; error?: { message: string } };

async function files(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) out.push(...await files(join(dir, entry.name), `${prefix}${entry.name}/`)); else out.push(`${prefix}${entry.name}`);
  }
  return out;
}

it.runIf(process.env.ACCEPTANCE_BROWSER_REQUIRED === '1')('has the Playwright MCP server where the browser check is required', () => {
  expect(mcpBin, 'PLAYWRIGHT_MCP_BIN must point at the pinned @playwright/mcp cli.js').toBeTruthy();
  expect(existsSync(mcpBin!), `PLAYWRIGHT_MCP_BIN ${mcpBin} does not exist`).toBe(true);
});

describe.skipIf(!mcpBin)('playwright MCP server with the service arguments', () => {
  async function session(closeWith: 'browser_close' | 'stdin') {
    const app = createServer((_q, s) => { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end('<title>Letters</title><h1 id="greeting">Hello letters</h1>'); });
    await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
    const out = await mkdtemp(join(tmpdir(), 'acc-browser-')), secrets = join(out, '..', `secrets-${Date.now()}.env`);
    await writeFile(secrets, 'USERNAME=tester\nPASSWORD=not-a-real-password\n');
    const child = spawn('node', [mcpBin!, ...mcpArgs(origin, out, secrets)], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buffer = ''; const waiting = new Map<number, (r: Rpc) => void>();
    child.stdout.on('data', (d: Buffer) => { buffer += d.toString('utf8'); let i: number; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); if (line) { const msg = JSON.parse(line) as Rpc; if (msg.id !== undefined) waiting.get(msg.id)?.(msg); } } });
    let id = 0;
    const rpc = (method: string, params: unknown) => new Promise<Rpc>((resolve, reject) => { const n = ++id; const t = setTimeout(() => reject(new Error(`${method} timed out`)), 60000); waiting.set(n, r => { clearTimeout(t); resolve(r); }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`); });
    const tool = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });
    const exited = new Promise<void>(resolve => child.on('close', () => resolve()));
    try {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'acceptance-test', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const nav = await tool('browser_navigate', { url: origin });
      const shot = await tool('browser_take_screenshot', { filename: 'shot-1.png' });
      const foreign = await tool('browser_navigate', { url: 'https://example.org/' });
      if (closeWith === 'browser_close') { await tool('browser_close', {}); child.stdin.end(); } else child.stdin.end();
      await Promise.race([exited, new Promise<void>(resolve => setTimeout(() => { child.kill('SIGTERM'); resolve(); }, 20000))]);
      await exited;
      return { nav, shot, foreign, written: await files(out), out };
    } finally { child.kill('SIGKILL'); app.close(); }
  }

  it.each(['browser_close', 'stdin'] as const)('loads the app, writes screenshot and video into the run directory, blocks other origins (end: %s)', async closeWith => {
    const { nav, shot, foreign, written, out } = await session(closeWith);
    expect(nav.error).toBeUndefined(); expect(nav.result?.isError).not.toBe(true);
    expect(shot.result?.isError).not.toBe(true);
    // Other origins are blocked, not loaded.
    expect(foreign.result?.isError === true || /block|not allowed|forbidden/i.test(JSON.stringify(foreign.result))).toBe(true);
    expect(written.find(f => f.endsWith('shot-1.png'))).toBeDefined();
    const video = written.find(f => f.endsWith('.webm'));
    expect(video, `no video in ${written.join(', ')}`).toBeDefined();
    expect((await stat(join(out, video!))).size).toBeGreaterThan(0);
    expect(written.some(f => /trace/i.test(f))).toBe(true);
  }, 120000);
});
