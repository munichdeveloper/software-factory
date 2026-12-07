/* global process, console, fetch, AbortSignal, URL, Buffer */
// Public entrance of the remote runner pool (software-factory#361). Traefik routes the pool's host name here; this
// gateway forwards exactly three routes, POST /v1/runner-pool/claim and POST /v1/runner-pool/release, and the ChatGPT
// subscription's token route for coding jobs (POST /v1/codex-subscription/token, bearer = the job's GitHub OIDC token,
// #544), to the broker on the runtime API network and answers 404 for everything else. It holds no token: the pool's bearer token passes through
// and the broker checks it. The broker itself stays unreachable from the proxy network.
import { createServer } from 'node:http';

const routes = new Set(['/v1/runner-pool/claim', '/v1/runner-pool/release', '/v1/codex-subscription/token']);
const bodyLimit = 1024;

export function gateway(broker, call = fetch) {
  return createServer(async (request, response) => {
    const reply = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(body === undefined ? undefined : JSON.stringify(body)); };
    try {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (path === '/health' && request.method === 'GET') { reply(200, { alive: true }); return; }
      if (!routes.has(path) || request.method !== 'POST' || (request.url ?? '').includes('?')) { reply(404, { code: 'NOT_FOUND' }); return; }
      const chunks = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > bodyLimit) { reply(413, { code: 'BODY_LIMIT' }); return; } chunks.push(chunk); }
      const upstream = await call(`${broker}${path}`, {
        method: 'POST', body: Buffer.concat(chunks),
        headers: { 'Content-Type': 'application/json', Authorization: String(request.headers.authorization ?? '') },
        // The token route may renew the ChatGPT login with the Codex CLI first, which can take longer.
        signal: AbortSignal.timeout(path === '/v1/codex-subscription/token' ? 90000 : 30000),
      });
      const text = await upstream.text();
      response.writeHead(upstream.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(text || undefined);
    } catch (error) {
      console.warn(JSON.stringify({ event: 'runner-pool-gateway-failed', error: error instanceof Error ? error.name : 'Error' }));
      if (!response.headersSent) reply(502, { code: 'BROKER_UNREACHABLE' });
    }
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const broker = process.env.SF_BROKER_URL ?? 'http://runtime-broker:8095';
  gateway(broker).listen(8096, '0.0.0.0', () => console.log(JSON.stringify({ event: 'runner-pool-gateway-started' })));
}
