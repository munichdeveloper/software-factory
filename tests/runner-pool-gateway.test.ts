import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
// @ts-expect-error plain JavaScript module of the runtime stack (#361)
import { gateway } from '../operations/temporal-runtime/runner-pool-gateway.mjs';

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve())))); });
async function start(answer: () => Response) {
  const calls: { url: string; auth: string; body: string }[] = [];
  const call = vi.fn(async (url: string, init: { headers: Record<string, string>; body: Buffer }) => {
    calls.push({ url, auth: init.headers.Authorization, body: init.body.toString() }); return answer();
  });
  const server: Server = gateway('http://broker.internal:8095', call);
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No listener');
  const request = (path: string, method = 'POST', body = '{"slot":"r1"}') => fetch(`http://127.0.0.1:${address.port}${path}`,
    { method, headers: { Authorization: 'Bearer pool' }, ...(method === 'GET' ? {} : { body }) });
  return { calls, request };
}

describe('runner pool gateway (#361)', () => {
  it('forwards claim and release with the pool token and passes the answer through', async () => {
    const g = await start(() => Response.json({ jitconfig: 'jit' }));
    const response = await g.request('/v1/runner-pool/claim');
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ jitconfig: 'jit' });
    expect(g.calls).toEqual([{ url: 'http://broker.internal:8095/v1/runner-pool/claim', auth: 'Bearer pool', body: '{"slot":"r1"}' }]);
    const empty = await start(() => new Response(null, { status: 204 }));
    expect((await empty.request('/v1/runner-pool/release')).status).toBe(204);
  });
  it('forwards the ChatGPT subscription token route with the job token', async () => {
    const g = await start(() => Response.json({ accessToken: 'a', accountId: 'b', expiresAt: 'c' }));
    const response = await g.request('/v1/codex-subscription/token', 'POST', '{"executionId":"x"}');
    expect(response.status).toBe(200);
    expect(g.calls.map(c => c.url)).toEqual(['http://broker.internal:8095/v1/codex-subscription/token']);
  });
  it('answers 404 for every other route and method without asking the broker', async () => {
    const g = await start(() => Response.json({}));
    for (const [path, method] of [['/v1/queue', 'GET'], ['/v1/repositories/1/reconcile', 'POST'], ['/v1/runner-pool/claim', 'GET'], ['/v1/runner-pool/claim?x=1', 'POST'], ['/v1/worker/gate', 'POST']])
      expect((await g.request(path, method)).status).toBe(404);
    expect(g.calls).toEqual([]);
  });
  it('limits the body size', async () => {
    const g = await start(() => Response.json({}));
    expect((await g.request('/v1/runner-pool/claim', 'POST', 'x'.repeat(2000))).status).toBe(413);
    expect(g.calls).toEqual([]);
  });
});

describe('runtime stack exposure (#361)', () => {
  const compose = parse(readFileSync(new URL('../operations/temporal-runtime/compose.production.yaml', import.meta.url), 'utf8'), { merge: true }) as {
    services: Record<string, { networks?: string[] | Record<string, unknown>; labels?: Record<string, string>; network_mode?: string;
      privileged?: boolean; cap_add?: string[]; environment?: Record<string, string>; volumes?: string[] }> };
  it('puts only the gateway into the proxy network, routed to the pool paths', () => {
    const inFront = Object.entries(compose.services).filter(([, s]) => Array.isArray(s.networks) ? s.networks.includes('front') : !!s.networks && 'front' in s.networks).map(([n]) => n);
    expect(inFront).toEqual(['runner-pool-gateway']);
    expect(compose.services['runner-pool-gateway'].labels?.['traefik.http.routers.sf-runner-pool.rule']).toContain('PathPrefix(`/v1/runner-pool/`)');
  });
  it('runs no runners on the runtime host: no privileged service, no runner capabilities, no local slots', () => {
    for (const [name, service] of Object.entries(compose.services)) {
      expect(name).not.toMatch(/^runner-(docker-)?\d+$/);
      expect(service.privileged ?? false).toBe(false);
      expect(service.cap_add ?? []).not.toContain('SYS_ADMIN');
      expect(service.cap_add ?? []).not.toContain('NET_ADMIN');
    }
    const broker = compose.services['runtime-broker'];
    expect(broker.environment?.FACTORY_RUNNER_SLOTS_DIR).toBeUndefined();
    expect((broker.volumes ?? []).filter(v => v.includes('runner'))).toEqual([]);
  });
});
