import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { githubDeployRunPort, uploadConnectTimedOut } from '../src/runtime/deploy-rerun.js';
import { scopedRuntimeGitHub } from '../src/runtime/github-app.js';

const ssh = 'ssh: connect to host deploy.example.test port 22: Connection timed out';
const ended = '{"error":"Deployment upload failed (exit 255)"}';

describe('upload connect timeout', () => {
  it('needs the ssh line right before the upload error', () => {
    expect(uploadConnectTimedOut(`2026-12-27T09:14:20.1Z ${ssh}\r\n2026-12-27T09:14:20.2Z ${ended}\r\n`)).toBe(true);
    expect(uploadConnectTimedOut(ssh)).toBe(false);
    expect(uploadConnectTimedOut(ended)).toBe(false);
    expect(uploadConnectTimedOut([ssh, 'a', 'b', 'c', ended].join('\n'))).toBe(false);
    expect(uploadConnectTimedOut(`expected "${ssh}"\n${ended}`)).toBe(false);
  });
});

describe('GitHub deploy run port', () => {
  const port = (runs: { id: number; conclusion: string | null }[]) => {
    const paginate = vi.fn(async () => runs);
    const api = { paginate, actions: { listWorkflowRuns: () => undefined } } as unknown as Octokit;
    return { paginate, port: githubDeployRunPort('o/r', api) };
  };
  const run = { repositoryId: 1, workflowId: 3, attempt: 1, status: 'completed', createdAt: '2026-12-27T09:00:00Z' };

  it('counts newer runs of the workflow, running or finished, but no skipped or older ones', async () => {
    const quiet = port([{ id: 5, conclusion: 'failure' }, { id: 4, conclusion: 'success' }, { id: 6, conclusion: 'skipped' }]);
    expect(await quiet.port.newerRun(5, run)).toBe(false);
    expect(quiet.paginate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workflow_id: 3, created: `>=${run.createdAt}` }));
    expect(await port([{ id: 6, conclusion: null }]).port.newerRun(5, run)).toBe(true);
    expect(await port([{ id: 6, conclusion: 'success' }]).port.newerRun(5, run)).toBe(true);
  });
  it('reads the workflow runs fresh, so a deploy started since the last read is seen', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    let runs = [{ id: 5, conclusion: 'failure' }];
    // A GitHub whose ETag does not change when a run is added.
    const api = scopedRuntimeGitHub({ appId: '1', privateKey, installationId: 123, repositoryId: 1040 }, async (input, init) => {
      if (String(input).endsWith('/access_tokens')) return Response.json({ token: 'test-token', expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: {}, repository_selection: 'selected' }, { status: 201 });
      const response = new Headers(init?.headers).get('if-none-match') === '"same"' ? new Response(null, { status: 304, headers: { etag: '"same"' } })
        : Response.json({ total_count: runs.length, workflow_runs: runs }, { headers: { etag: '"same"' } });
      // Pagination reads the address of the answer.
      return Object.defineProperty(response, 'url', { value: String(input) });
    });
    const port = githubDeployRunPort('o/r', api);
    expect(await port.newerRun(5, run)).toBe(false);
    runs = [{ id: 6, conclusion: 'success' }, ...runs];
    expect(await port.newerRun(5, run)).toBe(true);
  });
});
