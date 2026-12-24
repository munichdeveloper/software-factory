import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serviceRequestSchema, serviceResponseSchema } from '../src/acceptance/contract.js';
import { acceptanceRun } from '../src/acceptance/service.js';
import type { ProcessRunner } from '../src/llm/claude-code.js';
import { readServiceResponse } from '../src/runtime/acceptance-client.js';
import { AcceptanceRunner, type AcceptancePort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';

const answer = { outcome: 'passed', summary: 's', criteria: [{ criterion: 'c', result: 'passed', observed: 'o', screenshots: ['zz-shot.png'], evidenceFiles: ['zz-api-1.json'] }] };
const request = serviceRequestSchema.parse({ runId: '20261224-1-abcd1234', repositoryId: 1, url: 'https://app.example.test', usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD',
  maxCostUsd: 2, timeoutMs: 600000, task: { issue: { number: 1, title: 't', body: 'b' }, pullRequest: { number: 2, title: 't', body: 'b', files: [] } } });

async function play(written: string[]) {
  const dataDir = await mkdtemp(join(tmpdir(), 'acc-evidence-'));
  const run: ProcessRunner = async () => {
    for (const name of written) {
      const path = join(dataDir, request.runId, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'x');
    }
    return { code: 0, stdout: JSON.stringify({ is_error: false, subtype: 'success', total_cost_usd: 0.5, structured_output: answer }) };
  };
  const response = await acceptanceRun({ dataDir, claudeBin: '/claude', mcpCommand: ['node', '/mcp.js'], credentials: [{ ANTHROPIC_API_KEY: 'test-key' }],
    env: { SF_ACCEPTANCE_1_USERNAME: 'test-user', SF_ACCEPTANCE_1_PASSWORD: 'not-a-real-password' }, run }, request);
  if (response.status !== 'ok') throw new Error(`unexpected ${response.status}`);
  return response;
}
const numbered = (count: number, name: (i: number) => string) => Array.from({ length: count }, (_, i) => name(i));

describe('evidence list of the acceptance service', () => {
  it('stays valid with 600 trace files and lists screenshots, video and text logs, not the trace', async () => {
    const response = await play([...numbered(600, i => `traces/resources/page-${i}.jpeg`), 'traces/trace.trace', 'chromium/traces/trace.network', 'zz-shot.png', 'session.webm', 'zz-api-1.json']);
    expect(serviceResponseSchema.safeParse(response).success).toBe(true);
    expect([...response.files].sort()).toEqual(['anmeldung.txt', 'session.webm', 'zz-api-1.json', 'zz-shot.png']);
  });
  it('cuts more than 500 files and keeps the files the answer names', async () => {
    const response = await play([...numbered(600, i => `shot-${i}.png`), 'sub/zz-shot.png', 'zz-api-1.json']);
    expect(serviceResponseSchema.safeParse(response).success).toBe(true);
    expect(response.files).toHaveLength(500);
    expect(response.files).toEqual(expect.arrayContaining(['sub/zz-shot.png', 'zz-api-1.json']));
  });
});

describe('a response the broker rejects', () => {
  const body = (costUsd: unknown) => ({ status: 'ok', answer, costUsd, files: numbered(501, i => `shot-${i}.png`) });

  it('gives the reason response-rejected, a log line with path and message, and the reported cost in the run record', async () => {
    const lines: string[] = [];
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
    const now = new Date('2026-12-09T05:00:00Z');
    const port: AcceptancePort = { repository: 'o/r', repositoryId: 1,
      config: async () => ({ acceptance: { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 1 } }),
      candidates: async () => [{ issue: { number: 1, title: 't', body: 'b', labels: ['harness:done'] }, pullRequest: { number: 2, title: 't', body: 'b', mergedAt: '2026-12-08T05:00:00Z', mergeSha: 'sha' } }],
      deployed: async () => true, files: async () => ['src/a.ts'], comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 3 };
    await new AcceptanceRunner({ ports: () => [port], store, service: async r => readServiceResponse(body(0.7), r, line => lines.push(line)), now: () => now, log: () => {} }).runDaily();
    expect(await store.list(3, now)).toMatchObject([{ status: 'invalid', reason: 'response-rejected', costUsd: 0.7 }]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'acceptance-response-rejected', issues: [{ path: 'files', message: expect.stringContaining('500') as unknown }] });
  });
  it('counts the run budget when the reported cost is not readable', () => {
    for (const value of [body(undefined), body('1'), body(-1), null, 'text']) {
      expect(readServiceResponse(value, request, () => {})).toEqual({ status: 'invalid', reason: 'response-rejected', costUsd: 2 });
    }
  });
});
