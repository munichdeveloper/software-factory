import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain JavaScript module of the remote pool (operations/runner-pool, #360)
import { cause, createAgent, tokenPattern } from '../operations/runner-pool/agent.mjs';

type Call = { path: string; slot: string; auth: string };
function broker(answers: Record<string, () => Response>) {
  const calls: Call[] = [];
  const call = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const path = new URL(url).pathname, slot = JSON.parse(init.body).slot as string;
    calls.push({ path, slot, auth: init.headers.Authorization });
    return (answers[`${path}:${slot}`] ?? answers[path] ?? (() => new Response(null, { status: 204 })))();
  };
  return { calls, call };
}
async function slotsDir(...names: string[]) {
  const root = await mkdtemp(join(tmpdir(), 'sf-pool-'));
  for (const name of names) await mkdir(join(root, name));
  return root;
}
const token = 't'.repeat(32), quiet = () => {};

describe('remote pool agent (#360)', () => {
  it('claims for idle slots only and writes the configuration where the runner takes it', async () => {
    const root = await slotsDir('1', '2');
    await writeFile(join(root, '2', 'busy'), '');
    const b = broker({ '/v1/runner-pool/claim:1': () => Response.json({ jitconfig: 'jit-1' }) });
    const agent = createAgent({ root, url: 'https://broker.example.test/', token, call: b.call, log: quiet });
    expect(await agent.pass()).toBe(1);
    expect(await readFile(join(root, '1', 'jitconfig'), 'utf8')).toBe('jit-1');
    expect(b.calls).toEqual([{ path: '/v1/runner-pool/claim', slot: '1', auth: `Bearer ${token}` }]);
    // Slot 1 now holds a configuration: no further claim for it.
    expect(await agent.pass()).toBe(0);
    expect(b.calls).toHaveLength(1);
  });
  it('releases a slot once its runner finished, then claims again', async () => {
    const root = await slotsDir('1');
    const b = broker({ '/v1/runner-pool/claim': () => Response.json({ jitconfig: 'jit' }), '/v1/runner-pool/release': () => Response.json({ ok: true }) });
    const agent = createAgent({ root, url: 'https://broker.example.test', token, call: b.call, log: quiet });
    await agent.pass();
    // The runner took the configuration and ran its job; afterwards the slot is empty again.
    await rm(join(root, '1', 'jitconfig'));
    await agent.pass();
    expect(b.calls.map(c => c.path)).toEqual(['/v1/runner-pool/claim', '/v1/runner-pool/release', '/v1/runner-pool/claim']);
  });
  it('writes nothing when no job waits or the broker refuses', async () => {
    const root = await slotsDir('1', '2');
    const lines: Record<string, unknown>[] = [];
    const b = broker({ '/v1/runner-pool/claim:2': () => new Response(null, { status: 401 }) });
    const agent = createAgent({ root, url: 'https://broker.example.test', token, call: b.call, log: (l: Record<string, unknown>) => lines.push(l) });
    expect(await agent.pass()).toBe(0);
    await expect(readFile(join(root, '1', 'jitconfig'))).rejects.toThrow();
    expect(lines).toContainEqual({ event: 'pool-agent-claim-failed', slot: '2', status: 401 });
  });
  it('logs why a call failed when fetch only reports a TypeError', async () => {
    const root = await slotsDir('1');
    const lines: Record<string, unknown>[] = [];
    const call = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND host'), { code: 'ENOTFOUND' }) }); };
    await createAgent({ root, url: 'https://broker.example.test', token, call, log: (l: Record<string, unknown>) => lines.push(l) }).pass();
    expect(lines).toEqual([{ event: 'pool-agent-failed', slot: '1', error: 'TypeError', cause: 'ENOTFOUND' }]);
    // Once the broker answers again the agent says so once, then stays quiet while there is no work.
    const b = broker({});
    let calls = 0;
    const agent = createAgent({ root, url: 'https://broker.example.test', token, call: async (u: string, i: never) => (++calls === 1 ? call() : b.call(u, i)), log: (l: Record<string, unknown>) => lines.push(l) });
    await agent.pass(); await agent.pass(); await agent.pass();
    expect(lines.slice(1)).toEqual([{ event: 'pool-agent-failed', slot: '1', error: 'TypeError', cause: 'ENOTFOUND' }, { event: 'pool-agent-recovered', slot: '1', status: 204 }]);
    expect(cause(new TypeError('fetch failed', { cause: new DOMException('timed out', 'TimeoutError') }))).toBe('TimeoutError');
    expect(cause(new Error('plain'))).toBeUndefined();
  });
  it('refuses tokens with pasted control characters', () => {
    expect(tokenPattern.test('a1'.repeat(32))).toBe(true);
    expect(tokenPattern.test(`\u001b[200~${'a1'.repeat(32)}\u001b[201~`)).toBe(false);
  });
  it('ignores directories that are not slot names', async () => {
    const root = await slotsDir('1', 'Bad Name');
    const b = broker({});
    await createAgent({ root, url: 'https://broker.example.test', token, call: b.call, log: quiet }).pass();
    expect(b.calls.map(c => c.slot)).toEqual(['1']);
  });
});

describe('runner version in claims (#1151)', () => {
  const answering = (status: number) => {
    const bodies: unknown[] = [];
    const call = async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return new Response(null, { status: body.runnerVersion ? status : 204 });
    };
    return { bodies, call };
  };
  it('sends the version the slot wrote, and nothing for a missing, malformed or linked file', async () => {
    const root = await slotsDir('1', '2', '3', '4');
    await writeFile(join(root, '1', 'version'), '2.339.1\n');
    await writeFile(join(root, '2', 'version'), 'not a version\n');
    await symlink(join(root, '1', 'version'), join(root, '4', 'version'));
    const b = answering(204);
    await createAgent({ root, url: 'https://broker.example.test', token, call: b.call, log: quiet }).pass();
    expect(b.bodies).toEqual([{ slot: '1', runnerVersion: '2.339.1' }, { slot: '2' }, { slot: '3' }, { slot: '4' }]);
  });
  it('repeats a claim without the field when an older broker answers 400', async () => {
    const root = await slotsDir('1');
    await writeFile(join(root, '1', 'version'), '2.339.1');
    const b = answering(400), lines: unknown[] = [];
    await createAgent({ root, url: 'https://broker.example.test', token, call: b.call, log: (l: unknown) => lines.push(l) }).pass();
    expect(b.bodies).toEqual([{ slot: '1', runnerVersion: '2.339.1' }, { slot: '1' }]);
    expect(lines).toEqual([]);
  });
});
