import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { serviceResponseSchema, type ServiceRequest, type ServiceResponse } from '../acceptance/contract.js';

/**
 * The broker's call to the acceptance service. Not `fetch`: Node's built-in fetch (undici) ends a request after 300 seconds without
 * response headers, and the service answers only after the whole Claude Code run (up to 15 minutes). Here only `timeoutMs` ends the call.
 */
export function postJson(url: string, body: unknown, timeoutMs: number, socketPath?: string): Promise<{ status: number; json: () => unknown }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const payload = Buffer.from(JSON.stringify(body));
    const req = send(target, { method: 'POST', ...(socketPath ? { socketPath } : {}), headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length }, signal: AbortSignal.timeout(timeoutMs) }, response => {
      const chunks: Buffer[] = []; let size = 0;
      response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 5_000_000) req.destroy(new Error('RESPONSE_TOO_LARGE')); else chunks.push(chunk); });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * The service's response, checked against the contract. One that does not fit is logged with the field paths and messages of the check and
 * becomes `invalid` with reason `response-rejected`; the cost the service reported still counts, else the run's budget.
 */
export function readServiceResponse(body: unknown, request: Pick<ServiceRequest, 'runId' | 'maxCostUsd'>, log: (line: string) => void = line => console.error(line)): ServiceResponse {
  const parsed = serviceResponseSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const reported = (body as { costUsd?: unknown } | null | undefined)?.costUsd;
  const costUsd = typeof reported === 'number' && Number.isFinite(reported) && reported >= 0 ? reported : request.maxCostUsd;
  log(JSON.stringify({ service: 'factory-runtime', event: 'acceptance-response-rejected', runId: request.runId, costUsd,
    issues: parsed.error.issues.slice(0, 10).map(i => ({ path: i.path.join('.') || '(response)', message: i.message.slice(0, 300) })) }));
  return { status: 'invalid', reason: 'response-rejected', costUsd };
}
