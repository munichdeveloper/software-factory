import { Octokit } from '@octokit/rest';
import { describe, expect, it, vi } from 'vitest';
import { codingExecutionSchema, fitContextReferences, harnessRequestLimits, requestLimitViolation } from '../src/runtime/coding-contract.js';
import { ActionsCodingExecutor, executorWrapper, harnessRejection } from '../src/runtime/coding-executor.js';
import type { EffectPort, EffectRequest } from '../src/runtime/effects.js';
import { snapshotSchema } from '../src/runtime/contract.js';
import type { Reconciler } from '../src/runtime/reconcile.js';
import { hash } from '../src/state/identity.js';
import { harnessRejectedCode, harnessRejectedSummary } from '../src/state/reconstruct.js';
import { config } from './helpers.js';
import { World } from './scenario-world.js';

const limits = harnessRequestLimits;
const body = (criteria: string[]) => `Implement the feature.\n\n## Acceptance criteria\n${criteria.map(c => `- ${c}`).join('\n')}\n`;
const intents = (w: World, n = 1) => w.events(n).filter(e => e.type === 'intent');

describe('the harness request limits', () => {
  it('are the ones of the harness request contract, and the coding contract enforces them', () => {
    expect(limits).toEqual({ descriptionChars: 20000, acceptanceCriteria: 20, acceptanceCriterionChars: 1000, contextReferences: 30, contextReferenceChars: 1000 });
    const request = { contractVersion: '3.0', executionId: '1'.repeat(32), worker: 'codex',
      task: { id: 'github:owner/target#1', version: 'f'.repeat(64), description: 'Implement', acceptanceCriteria: ['ok'], contextReferences: [] },
      baseSha: '2'.repeat(40), allowedActions: ['edit_workspace', 'run_commands'], model: 'gpt-6.1-sol', effort: 'high',
      limits: { timeoutMinutes: 5, maxFiles: 100, maxPatchBytes: 5000000 } };
    const withTask = (task: Partial<typeof request.task>) => codingExecutionSchema.safeParse({ ...request, task: { ...request.task, ...task } }).success;
    expect(withTask({})).toBe(true);
    expect(withTask({ acceptanceCriteria: ['x'.repeat(limits.acceptanceCriterionChars)] })).toBe(true);
    expect(withTask({ acceptanceCriteria: ['x'.repeat(limits.acceptanceCriterionChars + 1)] })).toBe(false);
    expect(withTask({ acceptanceCriteria: Array.from({ length: limits.acceptanceCriteria + 1 }, (_, i) => `criterion ${i}`) })).toBe(false);
    expect(withTask({ description: 'x'.repeat(limits.descriptionChars + 1) })).toBe(false);
    expect(withTask({ contextReferences: ['x'.repeat(limits.contextReferenceChars + 1)] })).toBe(false);
    expect(withTask({ contextReferences: Array.from({ length: limits.contextReferences + 1 }, () => 'ref') })).toBe(false);
  });
  it('name the limit and the offending item', () => {
    const criteria = [...Array.from({ length: 5 }, (_, i) => `criterion ${i}`), 'x'.repeat(1214)];
    expect(requestLimitViolation({ description: 'Implement', acceptanceCriteria: criteria }))
      .toBe('Akzeptanzkriterium 6 ist 1214 Zeichen lang (höchstens 1000). Bitte kürzen oder aufteilen');
    expect(requestLimitViolation({ description: 'Implement', acceptanceCriteria: Array.from({ length: 21 }, (_, i) => `c${i}`) }))
      .toBe('Die Aufgabe hat 21 Akzeptanzkriterien (höchstens 20). Bitte kürzen oder aufteilen');
    expect(requestLimitViolation({ description: 'x'.repeat(20001), acceptanceCriteria: ['ok'] }))
      .toBe('Die Aufgabenbeschreibung ist 20001 Zeichen lang (höchstens 20000). Bitte kürzen oder aufteilen');
    expect(requestLimitViolation({ description: 'Implement', acceptanceCriteria: ['ok'], contextReferences: ['x'.repeat(1001)] }))
      .toBe('Kontextverweis 1 ist 1001 Zeichen lang (höchstens 1000). Bitte kürzen oder aufteilen');
    expect(requestLimitViolation({ description: 'x'.repeat(limits.descriptionChars), acceptanceCriteria: ['x'.repeat(limits.acceptanceCriterionChars)] })).toBeUndefined();
  });
});

describe('a task text beyond the harness request limits', () => {
  it('an over-long acceptance criterion blocks at intake without dispatch or attempt', async () => {
    const w = new World({ readyLabel: true }); w.open(1);
    w.issue(1).body = body([...Array.from({ length: 5 }, (_, i) => `Criterion ${i + 1}`), 'x'.repeat(1214)]);
    w.grant(1); await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(0);
    expect(w.store.rows.size).toBe(0);
    expect(intents(w)).toHaveLength(0);
    expect(w.status(1)).toEqual(['blocked']);
    const [comment] = w.statusComments(1);
    expect(comment).toContain('**Blocked: Akzeptanzkriterium 6 ist 1214 Zeichen lang (höchstens 1000). Bitte kürzen oder aufteilen.**');
    expect(comment).toContain('Shorten the task text or split it');
    // The shortened text is a new task version and starts.
    w.issue(1).body = body([...Array.from({ length: 5 }, (_, i) => `Criterion ${i + 1}`), 'x'.repeat(900)]);
    await w.tick(); w.grant(1); await w.tick();
    expect(w.running()).toHaveLength(1);
    expect(intents(w)).toHaveLength(1);
  });
  it('an issue with 21 acceptance criteria blocks at intake without dispatch', async () => {
    const w = new World({ readyLabel: true }); w.open(1);
    w.issue(1).body = body(Array.from({ length: 21 }, (_, i) => `Criterion ${i + 1}`));
    w.grant(1); await w.tick(); await w.tick();
    expect(w.store.rows.size).toBe(0);
    expect(intents(w)).toHaveLength(0);
    expect(w.status(1)).toEqual(['blocked']);
    expect(w.statusComments(1)[0]).toContain('**Blocked: Die Aufgabe hat 21 Akzeptanzkriterien (höchstens 20). Bitte kürzen oder aufteilen.**');
  });
});

describe('context references the broker adds', () => {
  it('are trimmed to the reference limit and capped in number', () => {
    const long = `sf-context reconcile-overlap #364: ${'x'.repeat(1500)}`;
    const fitted = fitContextReferences([long, 'short', ...Array.from({ length: 40 }, (_, i) => `ref ${i}`)]);
    expect(fitted).toHaveLength(limits.contextReferences);
    expect(fitted[0]).toHaveLength(limits.contextReferenceChars);
    expect(fitted[0]!.startsWith('sf-context reconcile-overlap #364: xxx')).toBe(true);
    expect(fitted[0]!.endsWith('…')).toBe(true);
    expect(fitted[1]).toBe('short');
    // A surrogate pair at the cut is never split.
    const emoji = fitContextReferences([`${'x'.repeat(998)}😀${'y'.repeat(10)}`])[0]!;
    expect(emoji.length).toBeLessThanOrEqual(limits.contextReferenceChars);
    expect(emoji).toBe(`${'x'.repeat(998)}…`);
  });
  it('never make the request break the harness limits', async () => {
    const input = { contractVersion: '1.0', repository: 'owner/target', issueNumber: 2, taskVersion: 'f'.repeat(64), description: 'Implement a safe change',
      acceptanceCriteria: ['Tests pass'], contextReferences: Array.from({ length: 27 }, (_, i) => `urn:sf-ref:${i}`), executionId: '1'.repeat(32),
      allowedActions: ['publish_result'], limits: { timeoutMinutes: 5, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'codex' };
    const survey = vi.fn(async () => ({ entries: [`sf-context reconcile-overlap #364: ${'x'.repeat(1500)}`, 'sf-context reconcile 1/1', 'sf-context reconcile 2/2', 'sf-context reconcile 3/3'],
      openPulls: 1, overlaps: 1, linkedIssues: 0, related: 1, model: 'used' as const }));
    const { poll, requests } = executorFixture(input, { survey } as unknown as Reconciler);
    expect(await poll()).toBeNull();
    const refs = requests[0]!.task.contextReferences;
    expect(refs).toHaveLength(limits.contextReferences);
    expect(refs.every(r => r.length <= limits.contextReferenceChars)).toBe(true);
    // The registries entry takes the first free slot; the survey's long entry follows and is trimmed.
    expect(refs[27]).toMatch(/^sf-context sandbox registries /);
    expect(refs[28]).toHaveLength(limits.contextReferenceChars);
  });
});

describe('a run the harness rejected', () => {
  const rejectionLog = [
    '2026-12-02T00:19:40.1000000Z ##[group]Run ./.runtime/harness',
    '2026-12-02T00:19:41.2000000Z Coding request or artifact rejected: task.acceptanceCriteria.5: Too big: expected string to have <=1000 characters',
    '2026-12-02T00:19:41.3000000Z ##[end-action id=agent.prepare;outcome=failure;conclusion=failure;duration_ms=70]',
    '2026-12-02T00:19:41.4000000Z ##[end-action id=agent.__openai_codex-action;outcome=skipped;conclusion=skipped;duration_ms=0]',
  ].join('\n');
  it('reads the rejection from the job log', () => {
    expect(harnessRejection(rejectionLog)).toBe('task.acceptanceCriteria.5: Too big: expected string to have <=1000 characters');
    expect(harnessRejection(`x ${String.fromCharCode(27)}[31mCoding request or artifact rejected: \`a\`${String.fromCharCode(27)}[0m`)).toBe('a');
    expect(harnessRejection('##[end-action id=agent.account;outcome=failure;')).toBeNull();
  });
  it('is reported as a rejection, not as a failure before the agent started', async () => {
    const { poll, finishFailed } = executorFixture(undefined, undefined, rejectionLog);
    expect(await poll()).toBeNull(); finishFailed();
    expect(await poll()).toEqual({ failed: true, rejected: 'task.acceptanceCriteria.5: Too big: expected string to have <=1000 characters' });
  });
  it('is not retried: the task is blocked with the rejection text until the issue is edited', async () => {
    const w = new World({ readyLabel: true }); w.open(1); w.grant(1); await w.tick();
    const id = w.running()[0]!.snapshot.admission.input.executionId;
    await w.finish(id, 'blocked', harnessRejectedCode, `${harnessRejectedSummary}: task.acceptanceCriteria.5: Too big: expected string to have <=1000 characters`);
    await w.tick(); await w.tick(); await w.tick();
    expect(w.running()).toHaveLength(0);
    expect(intents(w)).toHaveLength(1);
    expect(w.status(1)).toEqual(['blocked']);
    expect(w.statusComments(1)[0]).toContain('**Blocked: Der Coding-Harness hat die Anfrage abgelehnt (`task.acceptanceCriteria.5: Too big: expected string to have <=1000 characters`). Bitte kürzen oder aufteilen.**');
    // A new task version starts again.
    w.revise(1); await w.tick(); w.grant(1); await w.tick();
    expect(w.running()).toHaveLength(1);
    expect(intents(w)).toHaveLength(2);
  });
});

class Effects implements EffectPort {
  claims = new Map<string, unknown>();
  async perform<T>(r: EffectRequest<T>): Promise<T> {
    if (this.claims.has(r.key)) return r.validate(this.claims.get(r.key));
    await r.authorize(); const receipt = await r.reconcile() ?? await r.apply(); this.claims.set(r.key, receipt); return r.validate(receipt);
  }
}
/** A minimal Actions API for the coding executor: dispatch, one run (in progress, or failed with a job log). */
function executorFixture(input?: Record<string, unknown>, reconciler?: Reconciler, log = '') {
  const base = { contractVersion: '1.0', repository: 'owner/target', issueNumber: 2, taskVersion: 'f'.repeat(64), description: 'Implement a safe change',
    acceptanceCriteria: ['Tests pass'], contextReferences: [], executionId: '1'.repeat(32), allowedActions: ['publish_result'],
    limits: { timeoutMinutes: 5, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'codex' };
  const snapshot = snapshotSchema.parse({ version: 1, repositoryId: 42, repository: 'owner/target',
    release: { factorySha: 'a'.repeat(40), harnessSha: 'b'.repeat(40), workflowHash: 'c'.repeat(64), deploymentName: 'sf-coding', buildId: 'v1', taskQueue: 'sf-coding', schemaVersion: 1 },
    admission: { actionId: 'd'.repeat(64), policyHash: 'e'.repeat(64), input: input ?? base },
    baseSha: '2'.repeat(40), specHash: 'f'.repeat(64), configHash: '3'.repeat(64), requireHumanGate: true });
  const cfg = config(); cfg.workers.coding = { enabled: true, agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', validationWorkflow: null, loopback: false, smallPullRequests: true };
  const requests: { task: { contextReferences: string[] } }[] = [];
  let ref = false, failed = false;
  const binding = hash(snapshot);
  const fetcher: typeof fetch = async (target, init) => {
    const path = decodeURIComponent(new URL(String(target)).pathname).replace('/repos/owner/target', ''), method = init?.method ?? 'GET';
    let data: unknown, status = 200;
    if (path === '') data = { id: 42, default_branch: 'main' };
    else if (path.startsWith('/contents/')) data = { encoding: 'base64', content: Buffer.from(executorWrapper(snapshot.release.factorySha, snapshot.release.harnessSha)).toString('base64') };
    else if (path.startsWith('/git/ref/heads/')) { data = { object: { sha: snapshot.baseSha } }; if (!ref) status = 404; }
    else if (path === '/git/refs') { ref = true; data = { object: { sha: snapshot.baseSha } }; }
    else if (path.endsWith('/dispatches')) { requests.push(codingExecutionSchema.parse(JSON.parse(JSON.parse(String(init?.body)).inputs.request))); status = 204; }
    else if (path.endsWith('/runs') && method === 'GET') {
      const run = { id: 12, display_title: `SF Temporal ${snapshot.admission.input.executionId} ${binding}`, head_sha: snapshot.baseSha, actor: { login: 'factory[bot]' },
        run_attempt: 1, event: 'workflow_dispatch', status: failed ? 'completed' : 'in_progress', conclusion: failed ? 'failure' : null };
      data = { total_count: requests.length ? 1 : 0, workflow_runs: requests.length ? [run] : [] };
    } else if (path === '/actions/runs/12/artifacts') data = { total_count: 0, artifacts: [] };
    else if (path === '/actions/runs/12/jobs') data = { total_count: 1, jobs: [{ id: 77, name: 'code / code', conclusion: 'failure', runner_id: 3,
      steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Run ./.runtime/harness', conclusion: 'failure' }] }] };
    else if (path === '/actions/jobs/77/logs') return new Response(log, { status: 200, headers: { 'content-type': 'text/plain' } });
    else throw new Error(`Unexpected executor API ${method} ${path}`);
    const response = status === 204 ? new Response(null, { status }) : Response.json(data, { status }); Object.defineProperty(response, 'url', { value: String(target) }); return response;
  };
  const api = new Octokit({ auth: 'test-only', request: { fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  // One effect store per execution, as the broker keeps it.
  const effects = new Effects();
  const executor = new ActionsCodingExecutor(api, () => effects, async () => {}, async () => ['factory[bot]'], undefined, undefined, undefined, undefined, undefined, reconciler);
  return { requests, poll: () => executor.poll(snapshot, binding, cfg), finishFailed: () => { failed = true; } };
}
