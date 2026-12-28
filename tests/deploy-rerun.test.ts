import { describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { githubDeployRunPort, uploadConnectTimedOut } from '../src/runtime/deploy-rerun.js';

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
});
