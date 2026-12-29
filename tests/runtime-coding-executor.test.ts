import { Octokit } from '@octokit/rest';
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { registryAllowlist } from '../src/runtime/coding-context.js';
import { ActionsCodingExecutor, codexBusyKey, codexBusySchema, executorStage, runExhaustion, type CodingHoldPort, type SubscriptionGate, decodeCodingArchive, executorWrapper, executorWrapperMatches, legacyValidationGuidance, noChecksValidationGuidance, untargetedValidationGuidance, routedAgents, routedAccounts, withAccountChoice, storedSelection, validationGuidance, registryValidationGuidance, planChecksGuidance } from '../src/runtime/coding-executor.js';
import type { AgentSelection } from '../src/runtime/agent-selection.js';
import { riskIsolationGuidance, smallPullRequestGuidance, testSecretGuidance } from '../src/workers/coding.js';
import { codingExecutionSchema } from '../src/runtime/coding-contract.js';
import type { EffectPort, EffectRequest } from '../src/runtime/effects.js';
import { snapshotSchema, type RunSnapshot } from '../src/runtime/contract.js';
import { hash } from '../src/state/identity.js';
import { subscriptionApprovalId, subscriptionApprovalMarker } from '../src/state/subscription-approval.js';
import { config } from './helpers.js';
import type { CodingArtifact } from '../src/workers/coding.js';
import { defaultValidationPlan, logCutMarker, type ValidationReport } from '../src/runtime/validation-contract.js';
import { reportFor } from './validation-fixtures.js';
import { ModelRouter, Routing } from '../src/llm/router.js';
import { modelCatalog } from '../src/llm/model-catalog.js';
import type { UsageEntry } from '../src/runtime/usage.js';
import type { Reconciler } from '../src/runtime/reconcile.js';

const snapshot = snapshotSchema.parse({ version: 1, repositoryId: 42, repository: 'owner/target',
  release: { factorySha: 'a'.repeat(40), harnessSha: 'b'.repeat(40), workflowHash: 'c'.repeat(64), deploymentName: 'sf-coding', buildId: 'v1', taskQueue: 'sf-coding', schemaVersion: 1 },
  admission: { actionId: 'd'.repeat(64), policyHash: 'e'.repeat(64), input: { contractVersion: '1.0', repository: 'owner/target', issueNumber: 2, taskVersion: 'f'.repeat(64),
    description: 'Implement a safe change', acceptanceCriteria: ['Tests pass'], contextReferences: [], executionId: '1'.repeat(32), allowedActions: ['publish_result'],
    limits: { timeoutMinutes: 5, maxOutputBytes: 16000 }, operation: 'sha256', worker: 'codex' } },
  baseSha: '2'.repeat(40), specHash: 'f'.repeat(64), configHash: '3'.repeat(64), requireHumanGate: true });
const artifact = ():CodingArtifact => ({ contractVersion: '3.0', baseSha: snapshot.baseSha, result: { contractVersion: '2.0', executionId: snapshot.admission.input.executionId,
  taskId: 'github:owner/target#2', taskVersion: snapshot.specHash, status: 'success', summary: 'Implemented and tested', artifacts: [], error: null },
  changes: [{ path: 'result.txt', content: 'eA==', mode: '100644' }] });
class Effects implements EffectPort {
  claims = new Map<string, { digest: string; receipt?: unknown }>();
  async perform<T>(r: EffectRequest<T>): Promise<T> {
    const previous = this.claims.get(r.key), digest = hash(r.payload);
    if (previous && previous.digest !== digest) throw new Error('EFFECT_PAYLOAD_CONFLICT');
    if (previous?.receipt) return r.validate(previous.receipt);
    await r.authorize(); const evidence = await r.reconcile();
    if (previous && evidence === null) throw new Error('EFFECT_UNCERTAIN_RECONCILIATION_REQUIRED');
    const claim = previous ?? { digest }; this.claims.set(r.key, claim);
    const receipt = evidence ?? await r.apply(); claim.receipt = receipt; return r.validate(receipt);
  }
  async stored<T>(key: string, payload: unknown, validate: (value: unknown) => T): Promise<T | null> {
    const claim = this.claims.get(key);
    if (claim && claim.digest !== hash(payload)) throw new Error('EFFECT_PAYLOAD_CONFLICT');
    return claim?.receipt ? validate(claim.receipt) : null;
  }
}
function fixture(requestSnapshot = snapshot, extra?: (path: string, url: URL) => unknown, previousValidation?: (id: string) => Promise<ValidationReport | null>, onSelection?: (s: RunSnapshot, selection: AgentSelection) => Promise<void>, routing?: Routing, onUsage?: (entry: UsageEntry) => Promise<void>, subscription?: SubscriptionGate, reconciler?: Reconciler, providerHold?: CodingHoldPort, brokerUrl?: string) {
  const requests: { task: { description: string; contextReferences: string[] } }[] = [], calls: string[] = [];
  const cfg = config(); cfg.workers.coding = { enabled: true, agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', validationWorkflow: null, loopback: false, smallPullRequests: true };
  let ref = false, dispatches = 0, lost = false, before = false, complete = false, wrongHead = false, duplicate = false, badWrapper = false;
  let missingValidation=false,forgedValidation=false;
  let source = artifact(); const effects = new Effects(), authorize = vi.fn(async () => {}), workflowPaths:string[]=[];
  const fetcher: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname).replace('/repos/owner/target', ''), method = init?.method ?? 'GET';
    if(path.includes('/actions/workflows/'))workflowPaths.push(path);
    let data: unknown, status = 200; calls.push(path);
    const custom = extra?.(path, new URL(String(input)));
    if (custom instanceof Response) return custom;
    if (custom !== undefined) { if (custom === null) status = 404; data = custom ?? {}; }
    else if (path === '') data = { id: 42, default_branch: 'main' };
    else if (path.startsWith('/contents/')) data = { encoding: 'base64', content: Buffer.from(badWrapper ? 'unapproved' : executorWrapper(snapshot.release.factorySha, snapshot.release.harnessSha,!!requestSnapshot.validationPlan)).toString('base64') };
    else if (path.startsWith('/git/ref/heads/')) { data = { object: { sha: snapshot.baseSha } }; if (!ref) status = 404; }
    else if (path === '/git/refs') { ref = true; data = { object: { sha: snapshot.baseSha } }; }
    else if (path.endsWith('/dispatches')) {
      dispatches++; const body = JSON.parse(String(init?.body)); expect(body.inputs.binding).toBe(hash(requestSnapshot)); requests.push(codingExecutionSchema.parse(JSON.parse(body.inputs.request)));
      if (before) { before = false; throw new Error('Uncertain send'); }
      if (lost) { lost = false; complete = true; throw new Error('Lost response'); }
      data = {}; status = 204;
    } else if (path.endsWith('/runs') && method === 'GET') {
      const run = { id: 12, display_title: `SF Temporal ${snapshot.admission.input.executionId} ${hash(requestSnapshot)}`, head_sha: wrongHead ? '9'.repeat(40) : snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: complete ? 'completed' : 'in_progress', conclusion: complete ? 'success' : null };
      data = { total_count: complete ? duplicate ? 2 : 1 : 0, workflow_runs: complete ? duplicate ? [run, run] : [run] : [] };
    } else if (path === '/actions/runs/12/artifacts') data = { total_count: 2, artifacts: [{ id: 15, name: `coding-result-${snapshot.admission.input.executionId}`, size_in_bytes: 1000, expired: false },...requestSnapshot.validationPlan&&!missingValidation?[{id:16,name:`coding-validation-${snapshot.admission.input.executionId}`,size_in_bytes:1000,expired:false}]:[]] };
    else if (path === '/actions/artifacts/15/zip') return new Response(zipSync({ 'artifact.json': strToU8(JSON.stringify(source)) }) as BodyInit);
    else if (path === '/actions/artifacts/16/zip') {const report=reportFor(source,requestSnapshot.validationPlan!);if(forgedValidation)report.artifactHash='9'.repeat(64);return new Response(zipSync({'validation.json':strToU8(JSON.stringify(report))}) as BodyInit);}
    else throw new Error(`Unexpected executor API ${method} ${path}`);
    const response = status === 204 ? new Response(null, { status }) : Response.json(data, { status }); Object.defineProperty(response, 'url', { value: String(input) }); return response;
  };
  const api = new Octokit({ auth: 'test-only', request: { fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  const executor = new ActionsCodingExecutor(api, () => effects, authorize, async () => ['factory[bot]'], previousValidation, onSelection, routing, onUsage, subscription, reconciler, providerHold, undefined, brokerUrl);
  return { effects, cfg, requests, calls, poll: () => executor.poll(requestSnapshot, hash(requestSnapshot), cfg), cancel: () => executor.cancel(requestSnapshot, hash(requestSnapshot)), workflowPaths, authorize, dispatches: () => dispatches, finish: () => { complete = true; },
    lose: () => { lost = true; }, before: () => { before = true; }, wrong: () => { wrongHead = true; }, duplicate: () => { duplicate = true; },
    badWrapper: () => { badWrapper = true; }, unrelated: () => { source = { ...source, baseSha: '9'.repeat(40) }; },missingValidation:()=>{missingValidation=true;},forgeValidation:()=>{forgedValidation=true;},blocked:()=>{source.result.status='blocked';} };
}
it('dispatches once, validates immutable wrapper/run/ZIP and returns only the correlated coding artifact', async () => {
  const f = fixture(); expect(await f.poll()).toBeNull(); expect(await f.poll()).toBeNull(); f.finish();
  expect(await f.poll()).toEqual({ artifact: artifact() }); expect(f.dispatches()).toBe(1);
});
/** A stack part's world: the default branch `main` moves, only its first head carries the runtime's wrapper. */
function stackFixture() {
  const first = '7'.repeat(40), stacked = snapshotSchema.parse({ ...snapshot, baseRef: 'sf/stack-5' }), title = `SF Temporal ${snapshot.admission.input.executionId} ${hash(stacked)}`;
  const state = { main: first, executorRef: null as string | null, run: null as null | 'in_progress' | 'completed', head: first, wrapperRefs: [] as string[], cancelled: 0,
    pinned: [first] };
  const f = fixture(stacked, (path, url) => {
    if (path.startsWith('/contents/')) {
      const ref = url.searchParams.get('ref') ?? ''; state.wrapperRefs.push(ref);
      // The stack head and a later rollout on main pin other releases than the runtime's.
      return { encoding: 'base64', content: Buffer.from(state.pinned.includes(ref) ? executorWrapper(snapshot.release.factorySha, snapshot.release.harnessSha, false) : 'other release').toString('base64') };
    }
    if (path === '/git/ref/heads/main') return { object: { sha: state.main } };
    if (path.startsWith('/git/ref/heads/sf-temporal-executor/')) return state.executorRef ? { object: { sha: state.executorRef } } : null;
    if (path === '/git/refs') { state.executorRef = state.main; return { object: { sha: state.main } }; }
    if (path.endsWith('/runs')) return { total_count: state.run ? 1 : 0, workflow_runs: state.run ? [{ id: 12, display_title: title, head_sha: state.head,
      actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: state.run, conclusion: state.run === 'completed' ? 'success' : null }] : [] };
    if (path === '/actions/runs/12/cancel') { state.cancelled++; return {}; }
    return undefined;
  });
  return { f, state, first };
}
it('dispatches a stack part from the default branch while the request keeps the stack head as its base', async () => {
  const { f, state, first } = stackFixture();
  expect(await f.poll()).toBeNull();
  expect(f.requests[0]).toMatchObject({ baseSha: snapshot.baseSha });
  expect(f.effects.claims.get('executor-base')!.receipt).toEqual({ sha: first });
  expect(f.effects.claims.get('executor-ref')!.digest).toBe(hash({ ref: `sf-temporal-executor/${snapshot.admission.input.executionId}`, sha: first }));
  expect(state.executorRef).toBe(first);
  // The wrapper is checked at exactly the commit the executor ref is created at, never at the stack head.
  expect(state.wrapperRefs).toEqual([first]);
  state.run = 'completed';
  expect(await f.poll()).toEqual({ artifact: artifact() }); expect(f.dispatches()).toBe(1);
  expect(state.wrapperRefs).toEqual([first, first]);
});
it('keeps a running stack part on its stored executor base when a rollout moves the default branch', async () => {
  const { f, state, first } = stackFixture();
  expect(await f.poll()).toBeNull(); state.run = 'in_progress';
  state.main = '8'.repeat(40);
  expect(await f.poll()).toBeNull();
  state.run = 'completed';
  expect(await f.poll()).toEqual({ artifact: artifact() }); expect(f.dispatches()).toBe(1);
  expect(state.wrapperRefs).toEqual([first, first, first]);
});
it('refuses a stack part whose executor base pins another release before it creates any ref', async () => {
  const { f, state } = stackFixture(); state.main = '8'.repeat(40);
  await expect(f.poll()).rejects.toThrow('EXECUTOR_WRAPPER_RELEASE_MISMATCH');
  expect(state.executorRef).toBeNull(); expect(f.dispatches()).toBe(0);
});
it('cancels a stack part run only at its stored executor base, whatever the executor ref shows now', async () => {
  const { f, state } = stackFixture();
  expect(await f.poll()).toBeNull(); state.run = 'in_progress';
  state.executorRef = '9'.repeat(40);
  await f.cancel(); expect(state.cancelled).toBe(1);
  state.head = '9'.repeat(40);
  await expect(f.cancel()).rejects.toThrow('EXECUTOR_RUN_CONFLICT'); expect(state.cancelled).toBe(1);
});
it('keeps a stack part dispatched before this rollout on its executor ref at the stack head', async () => {
  const { f, state } = stackFixture(), ref = `sf-temporal-executor/${snapshot.admission.input.executionId}`;
  // The old behaviour: the ref was created at the stack head, whose wrapper then matched, and the claim names that commit.
  state.executorRef = snapshot.baseSha; state.head = snapshot.baseSha; state.pinned = [snapshot.baseSha]; state.run = 'in_progress';
  f.effects.claims.set('executor-ref', { digest: hash({ ref, sha: snapshot.baseSha }), receipt: { sha: snapshot.baseSha } });
  expect(await f.poll()).toBeNull();
  expect(f.effects.claims.get('executor-base')!.receipt).toEqual({ sha: snapshot.baseSha });
  expect(f.calls).not.toContain('/git/ref/heads/main'); expect(state.wrapperRefs).toEqual([snapshot.baseSha]);
  state.run = 'completed';
  expect(await f.poll()).toEqual({ artifact: artifact() }); expect(f.dispatches()).toBe(0);
});
it('creates the executor ref of a normal task at its base, as before', async () => {
  const wrapperRefs: string[] = [];
  const f = fixture(snapshot, (path, url) => { if (path.startsWith('/contents/')) wrapperRefs.push(url.searchParams.get('ref') ?? ''); return undefined; });
  expect(await f.poll()).toBeNull();
  expect(f.effects.claims.has('executor-base')).toBe(false);
  expect(f.effects.claims.get('executor-ref')!.digest).toBe(hash({ ref: `sf-temporal-executor/${snapshot.admission.input.executionId}`, sha: snapshot.baseSha }));
  expect(wrapperRefs).toEqual([snapshot.baseSha]); expect(f.calls).not.toContain('/git/ref/heads/main');
});
it('retrieves a separate bound validation report for blocked code and refuses missing or forged evidence',async()=>{
  const selected=snapshotSchema.parse({...snapshot,validationPlan:defaultValidationPlan()}),f=fixture(selected);f.blocked();await f.poll();f.finish();
  const result=await f.poll();expect(result&&'artifact'in result&&result.artifact.result.status).toBe('blocked');expect(result&&'validation'in result&&result.validation?.status).toBe('passed');expect(f.dispatches()).toBe(1);
  const missing=fixture(selected);missing.finish();missing.missingValidation();await expect(missing.poll()).rejects.toThrow('INVALID_VALIDATION_ARTIFACT');
  const forged=fixture(selected);forged.finish();forged.forgeValidation();await expect(forged.poll()).rejects.toThrow('UNRELATED_VALIDATION_REPORT');
});
it('uses only the frozen existing workflow path for branch-isolated canaries', async () => {
  const f=fixture(snapshotSchema.parse({...snapshot,baseRef:'test/temporal-rc',executorWorkflow:'factory-manager.yml'}));
  await f.poll();f.finish();expect(await f.poll()).toEqual({artifact:artifact()});
  expect(f.workflowPaths.length).toBeGreaterThan(0);expect(f.workflowPaths.every(p=>p.includes('/factory-manager.yml/'))).toBe(true);
  expect(()=>snapshotSchema.parse({...snapshot,executorWorkflow:'../unsafe.yml'})).toThrow();
});
it('reconciles a lost Actions dispatch response and blocks an uncertain send without a run', async () => {
  const f = fixture(); f.lose(); await expect(f.poll()).rejects.toThrow(); expect(await f.poll()).toEqual({ artifact: artifact() }); expect(f.dispatches()).toBe(1);
  const uncertain = fixture(); uncertain.before(); await expect(uncertain.poll()).rejects.toThrow(); expect(await uncertain.poll()).toBeNull(); expect(uncertain.dispatches()).toBe(1);
});
it('rejects altered wrappers, wrong heads, duplicate runs, unrelated artifacts and revoked authorization', async () => {
  const wrapper = fixture(); wrapper.badWrapper(); await expect(wrapper.poll()).rejects.toThrow('EXECUTOR_WRAPPER_RELEASE_MISMATCH'); expect(wrapper.dispatches()).toBe(0);
  const head = fixture(); head.finish(); head.wrong(); await expect(head.poll()).rejects.toThrow('EXECUTOR_RUN_CONFLICT');
  const duplicate = fixture(); duplicate.finish(); duplicate.duplicate(); await expect(duplicate.poll()).rejects.toThrow('MULTIPLE_EXECUTOR_RUNS');
  const unrelated = fixture(); unrelated.finish(); unrelated.unrelated(); await expect(unrelated.poll()).rejects.toThrow('UNRELATED_EXECUTOR_ARTIFACT');
  const revoked = fixture(); revoked.authorize.mockRejectedValue(new Error('Revoked')); await expect(revoked.poll()).rejects.toThrow('Revoked'); expect(revoked.dispatches()).toBe(0);
});
it('rejects archive paths, extra entries, unsafe file changes and declared decompression bombs', () => {
  expect(() => decodeCodingArchive(zipSync({ 'nested/artifact.json': strToU8('{}') }))).toThrow('UNEXPECTED_ARTIFACT_ENTRY');
  expect(() => decodeCodingArchive(zipSync({ 'artifact.json': strToU8(JSON.stringify(artifact())), 'extra.txt': strToU8('x') }))).toThrow('UNEXPECTED_ARTIFACT_ENTRY');
  const unsafe = artifact(); unsafe.changes[0]!.path = '.github/software-factory.yml'; expect(() => decodeCodingArchive(zipSync({ 'artifact.json': strToU8(JSON.stringify(unsafe)) }))).toThrow('Protected');
  const bomb = zipSync({ 'artifact.json': strToU8('{}') }); const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength);
  for (let i = 0; i < bomb.length - 28; i++) if (view.getUint32(i, true) === 0x02014b50) { view.setUint32(i + 24, 8000001, true); break; }
  expect(() => decodeCodingArchive(bomb)).toThrow('UNEXPECTED_ARTIFACT_ENTRY');
});

it('hands a rework the previous attempt, its failed checks and their output, and the refs the task names', async () => {
  const previous = '7'.repeat(32), named = '8'.repeat(40), plan = defaultValidationPlan();
  const selected = snapshotSchema.parse({ ...snapshot, validationPlan: plan, admission: { ...snapshot.admission, input: { ...snapshot.admission.input,
    description: `Bring PR #14 and commit ${named} to main, see \`feature/camera\` and \`src/app/page.tsx\`. Related: #99, pull/15, \`main\`, ${'9'.repeat(40)}.`,
    contextReferences: ['https://github.com/owner/target/issues/2', `urn:sf-rework:${previous}`] } } });
  const report = { ...reportFor({ ...artifact(), result: { ...artifact().result, executionId: previous } }, plan, 'failed', 77) };
  const log = `\u001b[31mError:\u001b[0m response.json: Test timeout\r\n${'x'.repeat(3000)}\nat tests/browser/camera-upload.spec.ts:80\u0007`;
  const f = fixture(selected, path => path === `/git/ref/heads/sf/issue-2/${previous}` ? { object: { sha: '5'.repeat(40) } }
    : path === `/git/commits/${named}` ? { sha: named } : path === `/git/commits/${'9'.repeat(40)}` ? null
    : path === '/pulls/14' ? { head: { sha: '6'.repeat(40), repo: { id: 42 } } } : path === '/pulls/15' ? { head: { sha: '4'.repeat(40), repo: { id: 43 } } } : path === '/pulls/99' ? null
    : path === '/branches' ? [{ name: 'main', commit: { sha: snapshot.baseSha } }, { name: 'feature/camera', commit: { sha: '3'.repeat(40) } }]
    : path === '/actions/runs/77/artifacts' ? { total_count: 1, artifacts: [{ id: 30, name: `coding-validation-logs-${previous}`, size_in_bytes: 900, expired: false }] }
    : path === '/actions/artifacts/30/zip' ? new Response(zipSync({ 'test.log': strToU8(log), 'build.log': strToU8('unrelated') }) as BodyInit) : undefined,
  async id => id === previous ? report : null);
  await f.poll(); await f.poll();
  const references = f.requests[0]!.task.contextReferences;
  expect(references.slice(0, 4)).toEqual(['https://github.com/owner/target/issues/2', `urn:sf-rework:${previous}`, `sf-context rework ${'5'.repeat(40)} ${previous}`, 'sf-context validation-failed test:1']);
  const output = references.filter(r => r.startsWith('sf-context validation-output test '));
  expect(output).toHaveLength(3);
  expect(output.at(-1)).toMatch(/^sf-context validation-output test 3\/3: x+\nat tests\/browser\/camera-upload\.spec\.ts:80$/);
  for (const forbidden of [String.fromCharCode(27), String.fromCharCode(7), 'unrelated']) expect(output.join('')).not.toContain(forbidden);
  expect(references.slice(4 + output.length)).toEqual([`sf-context ref ${named} commit ${named.slice(0, 12)}`, `sf-context ref ${'6'.repeat(40)} pull #14`, `sf-context ref ${'3'.repeat(40)} branch feature/camera`,
    `sf-context unavailable commit ${'9'.repeat(12)}`, 'sf-context unavailable pull #15']);
  // Resolved once: the second poll rebuilt the same request from the stored receipt.
  expect(f.calls.filter(c => c === '/branches')).toHaveLength(1); expect(f.dispatches()).toBe(1);
});

it('hands a conflict rework of an attempt whose validation failed its failed checks and their output as well (SF #495)', async () => {
  const previous = '7'.repeat(32), plan = defaultValidationPlan();
  const selected = snapshotSchema.parse({ ...snapshot, validationPlan: plan, admission: { ...snapshot.admission, input: { ...snapshot.admission.input,
    contextReferences: [`urn:sf-rework:${previous}`, 'urn:sf-conflict-rework'] } } });
  const base = reportFor({ ...artifact(), result: { ...artifact().result, executionId: previous } }, plan, 'failed', 77);
  const report = { ...base, checks: base.checks.map(c => c.name === 'test' ? { ...c, output: ' FAIL  tests/a.test.ts > breaks\nAssertionError: expected 1 to be 2' } : c) };
  const f = fixture(selected, path => path === `/git/ref/heads/sf/issue-2/${previous}` ? { object: { sha: '5'.repeat(40) } }
    : path === '/actions/runs/77/artifacts' ? { total_count: 0, artifacts: [] } : undefined,
  async id => id === previous ? report : null);
  await f.poll();
  const references = f.requests[0]!.task.contextReferences;
  expect(references.slice(0, 4)).toEqual([`urn:sf-rework:${previous}`, 'urn:sf-conflict-rework', `sf-context rework ${'5'.repeat(40)} ${previous}`, 'sf-context validation-failed test:1']);
  expect(references.filter(r => r.startsWith('sf-context validation-output test ')).join('')).toContain('AssertionError: expected 1 to be 2');
});
it('hands a rework the report excerpt for a cut log file and the end of a complete one', async () => {
  const previous = '7'.repeat(32), plan = defaultValidationPlan();
  const selected = snapshotSchema.parse({ ...snapshot, validationPlan: plan, admission: { ...snapshot.admission, input: { ...snapshot.admission.input,
    contextReferences: ['https://github.com/owner/target/issues/2', `urn:sf-rework:${previous}`] } } });
  const base = reportFor({ ...artifact(), result: { ...artifact().result, executionId: previous } }, plan, 'failed', 77);
  const report = { ...base, checks: base.checks.map(c => c.name === 'test' ? { ...c, output: 'excerpt end\n FAIL  tests/a.test.ts > breaks\nAssertionError: expected 1 to be 2' } : c) };
  const references = async (log: string) => {
    const f = fixture(selected, path => path === `/git/ref/heads/sf/issue-2/${previous}` ? { object: { sha: '5'.repeat(40) } }
      : path === '/actions/runs/77/artifacts' ? { total_count: 1, artifacts: [{ id: 30, name: `coding-validation-logs-${previous}`, size_in_bytes: 900, expired: false }] }
      : path === '/actions/artifacts/30/zip' ? new Response(zipSync({ 'test.log': strToU8(log) }) as BodyInit) : undefined,
    async id => id === previous ? report : null);
    await f.poll();
    return f.requests[0]!.task.contextReferences.filter(r => r.startsWith('sf-context validation-output test ')).map(r => r.replace(/^[^:]*: /, '')).join('');
  };
  // Complete log file: its end, as before.
  const complete = await references('start of the run\nlog end');
  expect(complete).toContain('log end'); expect(complete).not.toContain('excerpt');
  // Cut log file (also when a later command of the same check appended after the marker): the report's tail excerpt.
  const cut = await references(`${'passing test\n'.repeat(100)}\n${logCutMarker}\nlater command`);
  expect(cut).toContain('FAIL  tests/a.test.ts > breaks'); expect(cut).toContain('AssertionError: expected 1 to be 2');
  expect(cut).not.toContain('passing test'); expect(cut).not.toContain('later command');
});
it('adds nothing for a task that names no refs, and survives a missing previous branch or log', async () => {
  const plain = fixture(); await plain.poll(); expect(plain.requests[0]!.task.contextReferences).toEqual([]);
  const previous = '7'.repeat(32), plan = defaultValidationPlan();
  const selected = snapshotSchema.parse({ ...snapshot, validationPlan: plan, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, contextReferences: [`urn:sf-rework:${previous}`] } } });
  const f = fixture(selected, path => path === `/git/ref/heads/sf/issue-2/${previous}` ? null : path === '/actions/runs/77/artifacts' ? { total_count: 0, artifacts: [] } : undefined,
    async () => reportFor({ ...artifact(), result: { ...artifact().result, executionId: previous } }, plan, 'failed', 77));
  await f.poll();
  expect(f.requests[0]!.task.contextReferences).toEqual([`urn:sf-rework:${previous}`, `sf-context unavailable branch sf/issue-2/${previous}`, 'sf-context validation-failed test:1']);
});

it('leaves the request of an execution dispatched before context existed exactly as it was sent', async () => {
  const selected = snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, description: 'Reuse `feature/camera` and PR #14.' } } });
  // Its executor ref is already there, as an earlier broker release created it before dispatching.
  const f = fixture(selected, path => path === `/git/ref/heads/sf-temporal-executor/${snapshot.admission.input.executionId}` ? { object: { sha: snapshot.baseSha } } : undefined);
  await f.poll();
  expect(f.requests[0]!.task.contextReferences).toEqual([]);
  expect(f.calls.some(c => c === '/branches' || c === '/pulls/14')).toBe(false);
});

it('tells a new validated execution to run the offline checks itself when node_modules exists, without installs or network', async () => {
  const f = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() }));
  await f.poll(); await f.poll();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.task.description).toBe(snapshot.admission.input.description + validationGuidance + smallPullRequestGuidance + testSecretGuidance);
  expect(validationGuidance).toContain('If `node_modules` exists');
  expect(validationGuidance).toContain('at most 5 minutes');
  expect(validationGuidance.length).toBeLessThanOrEqual(2000);
  expect(noChecksValidationGuidance).toContain('Do not install dependencies');
  expect(noChecksValidationGuidance.length).toBeLessThanOrEqual(2000);
});
it('names the plan\'s generated check commands to the worker, and leaves the text alone without them or for an older execution', async () => {
  const withLint = { ...defaultValidationPlan(), generated: [{ command: 'npm run lint', paths: ['dist'] }, { command: 'npm run gen', paths: ['gen'], regenerate: true as const }] };
  const f = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: withLint })); await f.poll(); await f.poll();
  const text = f.requests[0]!.task.description;
  expect(text).toBe(snapshot.admission.input.description + validationGuidance + planChecksGuidance(withLint) + smallPullRequestGuidance + testSecretGuidance);
  expect(text).toContain('`npm run lint`'); expect(text).not.toContain('`npm run gen`'); expect(text).toContain('`timeout`');
  expect(planChecksGuidance(defaultValidationPlan())).toBe('');
  expect(planChecksGuidance({ generated: [{ command: 'npm run gen', regenerate: true }] })).toBe('');
  const old = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: withLint }), path => path === `/git/ref/heads/sf-temporal-executor/${snapshot.admission.input.executionId}` ? { object: { sha: snapshot.baseSha } } : undefined);
  await old.poll();
  expect(old.requests[0]!.task.description).toContain(legacyValidationGuidance);
  expect(old.requests[0]!.task.description).not.toContain('npm run lint');
});
it('tells the worker to build and test with the package registries only after the repository opts in, and leaves the default offline', async () => {
  const plan = snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() });
  const off = fixture(plan); await off.poll();
  expect(off.requests[0]!.task.description).toContain(validationGuidance);
  expect(off.requests[0]!.task.contextReferences).toEqual([]);
  expect(validationGuidance).toContain('not `blocked`');
  const on = fixture(plan); on.cfg.workers.coding = { ...(on.cfg.workers.coding as object), registries: true } as typeof on.cfg.workers.coding;
  await on.poll(); await on.poll();
  expect(on.requests).toHaveLength(1);
  expect(on.requests[0]!.task.description).toBe(snapshot.admission.input.description + registryValidationGuidance + smallPullRequestGuidance + testSecretGuidance);
  expect(on.requests[0]!.task.contextReferences).toEqual([`sf-context sandbox registries ${registryAllowlist.join(',')}`]);
  // Compile and test in a Maven repository, like its CI; a check the worker cannot run is no reason to block.
  for (const text of ['mvn -B test', 'npm ci', 'at most 5 minutes', 'GitHub Packages', 'not `blocked`']) expect(registryValidationGuidance).toContain(text);
  expect(registryValidationGuidance.length).toBeLessThanOrEqual(2000);
  expect([...registryAllowlist]).toEqual(['registry.npmjs.org', 'repo.maven.apache.org', 'repo1.maven.org', 'maven.pkg.github.com', 'npm.pkg.github.com']);
});
it('keeps the fixed rules short and leaves what the harness already says to the harness', () => {
  for (const guidance of [validationGuidance, registryValidationGuidance]) {
    expect((guidance + smallPullRequestGuidance + riskIsolationGuidance + testSecretGuidance).length).toBeLessThan(2000);
    for (const text of ['You may not change', 'PROTECTED_PATH_REQUIRED', 'package-lock.json', 'npm dependency']) expect(guidance).not.toContain(text);
  }
});
it('keeps the earlier guidance for an execution dispatched before it changed', async () => {
  const selected = snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() });
  const f = fixture(selected, path => path === `/git/ref/heads/sf-temporal-executor/${snapshot.admission.input.executionId}` ? { object: { sha: snapshot.baseSha } } : undefined);
  await f.poll();
  expect(f.requests[0]!.task.description).toBe(snapshot.admission.input.description + legacyValidationGuidance);
});
it('keeps the guidance without offline checks for an execution that was sent it', async () => {
  const f = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() }));
  // Dispatched before the worker ran offline checks: its coding-guidance effect stored the earlier text.
  f.effects.claims.set('coding-guidance', { digest: hash({ baseSha: snapshot.baseSha }), receipt: { text: noChecksValidationGuidance } });
  await f.poll(); await f.poll();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.task.description).toBe(snapshot.admission.input.description + noChecksValidationGuidance + smallPullRequestGuidance + testSecretGuidance);
  expect(f.effects.claims.get('coding-guidance')!.receipt).toEqual({ text: noChecksValidationGuidance });
});
it('tells new requests to check only in a targeted way and lets an execution keep the guidance it was first sent', async () => {
  for (const text of ['only the tests that cover your change', 'Do not run the full test suite locally', 'background', '`timeout`']) expect(validationGuidance).toContain(text);
  expect(untargetedValidationGuidance).not.toContain('full test suite');
  expect(untargetedValidationGuidance.length).toBeLessThanOrEqual(2000);
  const fresh = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() }));
  await fresh.poll();
  expect(fresh.requests[0]!.task.description).toContain(validationGuidance);
  const f = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() }));
  f.effects.claims.set('coding-guidance', { digest: hash({ baseSha: snapshot.baseSha }), receipt: { text: untargetedValidationGuidance } });
  await f.poll(); await f.poll();
  expect(f.requests[0]!.task.description).toBe(snapshot.admission.input.description + untargetedValidationGuidance + smallPullRequestGuidance + testSecretGuidance);
  expect(f.effects.claims.get('coding-guidance')!.receipt).toEqual({ text: untargetedValidationGuidance });
});
it('adds only the small pull request rule without a validation plan', async () => {
  const f = fixture(); await f.poll();
  expect(f.requests[0]!.task.description).toBe(snapshot.admission.input.description + smallPullRequestGuidance + testSecretGuidance);
  expect(smallPullRequestGuidance).toContain('no drive-by refactoring');
});
it('leaves the small pull request rule out where the repository switches it off', async () => {
  const f = fixture(snapshotSchema.parse({ ...snapshot, validationPlan: defaultValidationPlan() }));
  f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), smallPullRequests: false } as typeof f.cfg.workers.coding;
  await f.poll();
  expect(f.requests[0]!.task.description).toBe(snapshot.admission.input.description + validationGuidance + testSecretGuidance);
});
it('keeps the rule an execution was first sent when the repository switches it later', async () => {
  const f = fixture(); await f.poll();
  f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), smallPullRequests: false } as typeof f.cfg.workers.coding;
  f.finish(); expect(await f.poll()).toEqual({ artifact: artifact() });
  expect(f.dispatches()).toBe(1);
});
it('passes the repository\'s loopback opt-in to the executor and nothing by default', async () => {
  const f = fixture(); f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), loopback: true } as typeof f.cfg.workers.coding;
  await f.poll(); expect(f.requests[0]!.task.contextReferences).toEqual(['sf-context sandbox loopback']);
});
it('names the repository\'s coding agent, model and effort in the request and passes both agent keys through the wrapper', async () => {
  const f = fixture(); f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'max' } as typeof f.cfg.workers.coding;
  await f.poll();
  expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5', effort: 'max' });
  for (const validated of [false, true]) {
    const wrapper = executorWrapper('a'.repeat(40), 'b'.repeat(40), validated);
    expect(wrapper).toContain('      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}\n      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n');
    // The ChatGPT subscription's OIDC grant at workflow and job level; a wrapper rolled out without it still matches.
    // packages: read in both: the coding job's registry proxy reads GitHub Packages (workers.coding.registries).
    const grants = validated ? 'contents: read\n  actions: read\n  id-token: write\n  packages: read\n' : 'contents: read\n  id-token: write\n  packages: read\n';
    expect(wrapper).toContain(`permissions:\n  ${grants}`);
    expect(wrapper).toContain(`    permissions:\n      ${grants.replaceAll('\n  ', '\n      ')}`);
    const legacy = executorWrapper('a'.repeat(40), 'b'.repeat(40), validated, false);
    expect(legacy).not.toContain('id-token');
    expect(wrapper.replaceAll(/ *id-token: write\n/g, '')).toBe(legacy);
    expect(wrapper.includes('packages: read')).toBe(true);
    for (const content of [wrapper, legacy]) expect(executorWrapperMatches(content, 'a'.repeat(40), 'b'.repeat(40), validated)).toBe(true);
    expect(executorWrapperMatches(wrapper, 'a'.repeat(40), 'c'.repeat(40), validated)).toBe(false);
    expect(executorWrapperMatches(null, 'a'.repeat(40), 'b'.repeat(40), validated)).toBe(false);
  }
});
it('sends a priority list as the first agent with fallbacks and keeps a single agent\'s request unchanged', async () => {
  const f = fixture(); f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined,
    agents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }] } as typeof f.cfg.workers.coding;
  await f.poll();
  expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' }] });
  const single = fixture(); await single.poll(); expect(single.requests[0]).not.toHaveProperty('fallbacks');
});
it('sends the Claude subscription as a fallback with its credential and drops it once the daily cap is reached', async () => {
  const agents = [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' }];
  let allowed = true; const asked: string[] = [];
  const gate = { allowed: async (repository: string) => { asked.push(repository); return allowed; } };
  const f = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, gate);
  f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
  await f.poll(); await f.poll();
  expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5', fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
    { worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', credential: 'subscription' }] });
  expect(f.requests[0]!).not.toHaveProperty('fallbacks.0.credential');
  expect(asked).toEqual(['owner/target']); // decided once per execution
  allowed = false;
  const g = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, gate);
  g.cfg.workers.coding = { ...(g.cfg.workers.coding as object), agent: undefined, agents } as typeof g.cfg.workers.coding;
  await g.poll();
  expect((g.requests[0] as { fallbacks: unknown[] }).fallbacks).toEqual([{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }]);
  const plain = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, gate); await plain.poll();
  expect(asked).toHaveLength(2); // a list without the subscription never asks
});
it('sends retryAgents for an escalated attempt and the regular list otherwise', async () => {
  const lists = { agent: undefined, agents: [{ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }],
    retryAgents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }] };
  const first = fixture(); first.cfg.workers.coding = { ...(first.cfg.workers.coding as object), ...lists } as typeof first.cfg.workers.coding;
  await first.poll();
  expect(first.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  const retried = { ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, contextReferences: [...snapshot.admission.input.contextReferences, `urn:sf-retry:${'c'.repeat(32)}`, 'urn:sf-escalate'] } } };
  const again = fixture(retried); again.cfg.workers.coding = { ...(again.cfg.workers.coding as object), ...lists } as typeof again.cfg.workers.coding;
  await again.poll();
  expect(again.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }] });
});
describe('the executor\'s agent choice', () => {
  const id = snapshot.admission.input.executionId;
  const choice = (selected: boolean): AgentSelection => ({ version: 1, executionId: id, selected: selected ? { worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' } : null,
    skipped: [{ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'exhausted' }] });
  const setup = (selection: AgentSelection, conclusion: 'success' | 'failure') => {
    const seen: AgentSelection[] = [];
    const runs = { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha, actor: { login: 'factory[bot]' },
      run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion }] };
    const f = fixture(snapshot, path => path.endsWith('/runs') ? runs
      : path === '/actions/runs/12/artifacts' ? { total_count: 2, artifacts: [...conclusion === 'success' ? [{ id: 15, name: `coding-result-${id}`, size_in_bytes: 1000, expired: false }] : [],
        { id: 17, name: `coding-agent-${id}`, size_in_bytes: 300, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit) : undefined,
      undefined, async (_s, value) => { seen.push(value); });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined,
      agents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }] } as typeof f.cfg.workers.coding;
    return { f, seen };
  };
  it('stores the choice once, reports it, and lets the publication read it back', async () => {
    const { f, seen } = setup(choice(true), 'success');
    expect(await f.poll()).toEqual({ artifact: artifact() });
    expect(seen).toEqual([choice(true)]);
    expect(await storedSelection(f.effects, id, async () => {}, async () => { throw new Error('read again'); })).toEqual(choice(true));
    expect(await storedSelection(new Effects(), id, async () => {})).toBeNull();
  });
  it('spends no attempt when no agent of the list had credit', async () => {
    const { f, seen } = setup(choice(false), 'failure');
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(seen).toEqual([choice(false)]);
  });
});

describe('routedAccounts', () => {
  it('picks the best candidate per account and leaves providers without candidates out', () => {
    const list = [{ agent: 'claude' as const, model: 'm', reasoningEffort: 'medium' as const }, { agent: 'codex' as const, model: 'x', reasoningEffort: 'high' as const },
      { agent: 'claude' as const, model: 'm', reasoningEffort: 'medium' as const, credential: 'subscription' as const }];
    const candidates = [{ id: 'a', agent: 'claude', model: 'm1', reasoningEffort: 'low' }, { id: 'b', agent: 'claude', model: 'm2', reasoningEffort: 'high' }];
    const accounts = routedAccounts(list, candidates, { a: 0.3, b: 0.7 });
    expect(accounts.map(a => [a.agent, a.credential, a.candidate, a.probability])).toEqual([['claude', undefined, 'b', 0.7], ['claude', 'subscription', 'b', 0.7]]);
    expect(withAccountChoice(list, accounts)).toEqual([{ ...list[0], model: 'm2', reasoningEffort: 'high' }, list[1], { ...list[2], model: 'm2', reasoningEffort: 'high' }]);
  });
});
describe('routedAgents', () => {
  it('puts the routed agent first and keeps three in all while older executors take two fallbacks', () => {
    const sub = { agent: 'claude' as const, model: 'claude-sonnet-5-5', reasoningEffort: 'medium' as const, credential: 'subscription' as const };
    const sonnet = { agent: 'claude' as const, model: 'claude-sonnet-5-5', reasoningEffort: 'medium' as const }, codex = { agent: 'codex' as const, model: 'gpt-6.1-sol', reasoningEffort: 'high' as const };
    const opus = { agent: 'claude' as const, model: 'claude-opus-5-5', reasoningEffort: 'high' as const };
    expect(routedAgents(opus, [sub, sonnet, codex])).toEqual([opus, sub, sonnet]);
    expect(routedAgents(opus, [sub, sonnet, codex, { ...codex, model: 'gpt-6.1-terra' }])).toHaveLength(3);
    expect(routedAgents(null, [sub, sonnet, codex])).toEqual([sub, sonnet, codex]);
  });
});
describe('entries with enabled: false', () => {
  const opus = { agent: 'claude' as const, model: 'claude-opus-5-5', reasoningEffort: 'high' as const }, codex = { agent: 'codex' as const, model: 'gpt-6.1-sol', reasoningEffort: 'high' as const };
  const sub = { ...opus, credential: 'subscription' as const };
  it('sends neither main agent nor fallback for a switched-off entry', async () => {
    const f = fixture(); f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [{ ...opus, enabled: false }, codex] } as typeof f.cfg.workers.coding;
    await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'codex', model: 'gpt-6.1-sol' });
    expect(f.requests[0]).not.toHaveProperty('fallbacks');
    expect(JSON.stringify(f.requests[0])).not.toContain('claude');
  });
  it('lets a router candidate lapse when its API-key entry is switched off or missing', () => {
    expect(routedAgents(opus, [{ ...opus, enabled: false }, codex])).toEqual([codex]);
    expect(routedAgents(opus, [sub, codex])).toEqual([sub, codex]);
    expect(routedAgents(opus, [opus, { ...codex, enabled: false }])).toEqual([opus]);
    expect(routedAgents({ ...opus, model: 'claude-sonnet-5-5' }, [opus, codex])).toEqual([{ ...opus, model: 'claude-sonnet-5-5' }, opus, codex]);
  });
});
describe('the subscription first in a list of four', () => {
  const id = snapshot.admission.input.executionId, approvalId = subscriptionApprovalId('owner/target', 2, snapshot.admission.input.taskVersion, id);
  const sub = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' };
  const agents = [sub, { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    { agent: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'medium' }];
  const dispatch = async (allowed: boolean) => {
    const f = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, { allowed: async () => allowed, usage: async () => ({ runs: 12, max: 12 }) });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
    await f.poll(); return f;
  };
  it('sends the subscription as the main agent and three fallbacks below the cap', async () => {
    const f = await dispatch(true);
    expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', credential: 'subscription' });
    expect((f.requests[0] as { fallbacks: unknown[] }).fallbacks).toHaveLength(3);
  });
  it('drops the subscription at the cap and runs the next entry', async () => {
    const f = await dispatch(false);
    expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5' });
    expect((f.requests[0] as { fallbacks: unknown[] }).fallbacks).toHaveLength(2);
    expect(f.requests[0]).not.toHaveProperty('probe'); expect(f.requests[0]).not.toHaveProperty('credential');
  });
  it('holds for approval only when every other entry is exhausted', async () => {
    const skipped = (list: typeof agents) => list.map(a => ({ worker: a.agent as 'claude' | 'codex', model: a.model, effort: a.reasoningEffort as 'high', reason: 'exhausted' as const }));
    const poll = async (reasons: ('exhausted' | 'missing-key')[]) => {
      const rest = skipped(agents.slice(1)).map((s, i) => ({ ...s, reason: reasons[i]! }));
      const runs = { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha, actor: { login: 'factory[bot]' },
        run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }] };
      const selection = { version: 1, executionId: id, selected: null, skipped: rest };
      const f = fixture(snapshot, path => path.endsWith('/runs') ? runs
        : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 300, expired: false }] }
        : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit) : undefined,
        undefined, undefined, undefined, undefined, { allowed: async () => false, usage: async () => ({ runs: 12, max: 12 }) });
      f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
      return f.poll();
    };
    expect(await poll(['exhausted', 'exhausted', 'exhausted'])).toEqual({ failed: true, subscriptionApproval: { runs: 12, max: 12, approvalId } });
    expect(await poll(['exhausted', 'missing-key', 'exhausted'])).not.toHaveProperty('subscriptionApproval');
  });
  it('holds for approval without a run when the cap removes the only entry', async () => {
    const requested: unknown[] = [];
    const f = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, { allowed: async () => false, usage: async () => ({ runs: 12, max: 12 }),
      approvalRequested: async request => { requested.push(request); } });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [sub] } as typeof f.cfg.workers.coding;
    expect(await f.poll()).toEqual({ failed: true, subscriptionApproval: { runs: 12, max: 12, approvalId } });
    expect(f.requests).toEqual([]);
    expect(requested).toEqual([{ repository: 'owner/target', issueNumber: 2, approvalId, runs: 12, max: 12 }]);
  });
});
describe('a capped run whose list is only the API agent and the subscription', () => {
  const id = snapshot.admission.input.executionId, approvalId = subscriptionApprovalId('owner/target', 2, snapshot.admission.input.taskVersion, id);
  const agents = [{ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' }, { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high', credential: 'subscription' }];
  const api = { worker: 'claude' as const, model: 'claude-sonnet-5-5', effort: 'medium' as const };
  const setup = (allowed: boolean, selection: AgentSelection | null, list: unknown[] = agents, requested: unknown[] = []) => {
    const runs = { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha, actor: { login: 'factory[bot]' },
      run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }] };
    const f = fixture(snapshot, path => path.endsWith('/runs') ? runs
      : path === '/actions/runs/12/artifacts' ? { total_count: selection ? 1 : 0, artifacts: selection ? [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 300, expired: false }] : [] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit) : undefined,
      undefined, undefined, undefined, undefined, { allowed: async () => allowed, usage: async () => ({ runs: 12, max: 12 }),
        approvalRequested: async request => { requested.push(request); } });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: list } as typeof f.cfg.workers.coding;
    return f;
  };
  // A fixture without a finished run, so the executor dispatches and the request can be read.
  const dispatching = (allowed: boolean, list: unknown[] = agents) => {
    const f = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, { allowed: async () => allowed, usage: async () => ({ runs: 12, max: 12 }) });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: list } as typeof f.cfg.workers.coding;
    return f;
  };
  it('asks the executor to probe the remaining agent and holds for approval when its balance is empty', async () => {
    const d = dispatching(false); await d.poll();
    expect(d.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', probe: true });
    expect(d.requests[0]).not.toHaveProperty('fallbacks');
    const requested: unknown[] = [];
    const f = setup(false, { version: 1, executionId: id, selected: null, skipped: [{ ...api, reason: 'exhausted' }] }, agents, requested);
    expect(await f.poll()).toEqual({ failed: true, subscriptionApproval: { runs: 12, max: 12, approvalId } });
    expect(requested).toHaveLength(1);
  });
  it('runs the API agent when it has credit, so nothing is held', async () => {
    const requested: unknown[] = [], f = setup(false, { version: 1, executionId: id, selected: api, skipped: [] }, agents, requested);
    expect(await f.poll()).not.toHaveProperty('subscriptionApproval');
    expect(requested).toEqual([]);
  });
  it('sends no probe to an execution dispatched before probes existed, so its request stays the dispatched one', async () => {
    const f = fixture(snapshot, path => path === `/git/ref/heads/sf-temporal-executor/${id}` ? { object: { sha: snapshot.baseSha } } : undefined,
      undefined, undefined, undefined, undefined, { allowed: async () => false, usage: async () => ({ runs: 12, max: 12 }) });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
    await f.poll(); await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5' }); expect(f.requests[0]).not.toHaveProperty('probe');
  });
  it('sends no probe below the cap or for an uncapped single agent', async () => {
    const below = dispatching(true); await below.poll();
    expect(below.requests[0]).not.toHaveProperty('probe'); expect(below.requests[0]).toHaveProperty('fallbacks');
    const single = fixture(); await single.poll(); expect(single.requests[0]).not.toHaveProperty('probe');
  });
});

describe('a run beyond the Claude subscription cap', () => {
  const id = snapshot.admission.input.executionId, approvalId = subscriptionApprovalId('owner/target', 2, snapshot.admission.input.taskVersion, id);
  const agents = [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' }];
  const exhausted = (reason: 'exhausted' | 'rejected' = 'exhausted'): AgentSelection => ({ version: 1, executionId: id, selected: null,
    skipped: [{ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', reason }, { worker: 'codex', model: 'gpt-6.1-sol', effort: 'high', reason }] });
  const setup = (gate: { allowed: boolean; requested?: unknown[] }, selection: AgentSelection) => {
    const requestSnapshot = snapshot;
    const runs = { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(requestSnapshot)}`, head_sha: snapshot.baseSha, actor: { login: 'factory[bot]' },
      run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }] };
    const f = fixture(requestSnapshot, path => path.endsWith('/runs') ? runs
      : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 300, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit) : undefined,
      undefined, undefined, undefined, undefined, { allowed: async () => gate.allowed,
        usage: async () => ({ runs: 12, max: 12 }), approvalRequested: async request => { gate.requested?.push(request); } });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
    return f;
  };
  it('holds the task for approval when the used-up API agents and the cap leave no agent', async () => {
    const requested: unknown[] = [], f = setup({ allowed: false, requested }, exhausted());
    expect(await f.poll()).toEqual({ failed: true, subscriptionApproval: { runs: 12, max: 12, approvalId } });
    expect(requested).toEqual([{ repository: 'owner/target', issueNumber: 2, approvalId, runs: 12, max: 12 }]);
    expect(approvalId).toMatch(/^[a-f0-9]{64}$/);
  });
  it('holds nothing below the cap, and not when an agent failed for another reason than used-up credit', async () => {
    const requested: unknown[] = [], below = setup({ allowed: true, requested }, exhausted());
    expect(await below.poll()).toEqual({ failed: true, exhausted: true });
    const other = setup({ allowed: false, requested }, exhausted('rejected'));
    expect(await other.poll()).toEqual({ failed: true, beforeAgent: true });
    expect(requested).toEqual([]);
  });
  it('keeps the subscription for the one run an approval released, without asking the cap', async () => {
    const asked: string[] = [], released = { ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, contextReferences: [subscriptionApprovalMarker(approvalId)] } } };
    const f = fixture(released, undefined, undefined, undefined, undefined, undefined, { allowed: async repository => { asked.push(repository); return false; } });
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
    await f.poll();
    expect(asked).toEqual([]);
    expect(f.requests[0]).toMatchObject({ fallbacks: [{ worker: 'codex' }, { worker: 'claude', credential: 'subscription' }] });
    const held = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, { allowed: async repository => { asked.push(repository); return false; } });
    held.cfg.workers.coding = { ...(held.cfg.workers.coding as object), agent: undefined, agents } as typeof held.cfg.workers.coding;
    await held.poll();
    expect(asked).toEqual(['owner/target']);
    expect((held.requests[0] as { fallbacks: unknown[] }).fallbacks).toEqual([{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }]);
  });
});

describe('the model router for coding', () => {
  const lists = { agent: undefined, agents: [{ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }],
    retryAgents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }] };
  const router = { enabled: true, model: 'typesafe/jev-1.14', minConfidence: 0.5, timeoutSeconds: 10, coding: { candidates: [
    { id: 'sonnet-medium', agent: 'claude' as const, model: 'claude-sonnet-5-5', reasoningEffort: 'medium' as const, description: 'Small, well specified changes' },
    { id: 'opus-high', agent: 'claude' as const, model: 'claude-opus-5-5', reasoningEffort: 'high' as const, description: 'Broad or difficult changes' }] } };
  const jev = (choice: string, confidence: number) => {
    const asked: unknown[] = [];
    const routing = new Routing(new ModelRouter('router-key', async (_url, init) => { asked.push(JSON.parse(String(init.body))); return Response.json({ answers: { route: { type: 'choice', choice, confidence } } }); }));
    return { asked, routing };
  };
  const configure = (f: ReturnType<typeof fixture>) => { f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), ...lists } as typeof f.cfg.workers.coding; f.cfg.router = router; };
  it('runs the routed candidate on the configured account, the list otherwise unchanged, and asks once per execution', async () => {
    const { asked, routing } = jev('opus-high', 0.9), f = fixture(snapshot, undefined, undefined, undefined, routing); configure(f);
    await f.poll(); await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5', effort: 'high',
      fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }] });
    expect((f.requests[0] as { fallbacks: unknown[] }).fallbacks).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ model: 'typesafe/jev-1.14', questions: { route: { type: 'choice', criteria: { 'sonnet-medium': 'Model claude-sonnet-5-5, run by the claude coding agent, reasoning effort medium. Small, well specified changes',
      'opus-high': 'Model claude-opus-5-5, run by the claude coding agent, reasoning effort high. Broad or difficult changes' } } } });
    expect(JSON.stringify(asked[0])).toContain('Implement a safe change');
  });
  it('keeps the configured agents below the minimum confidence and without a key', async () => {
    const low = fixture(snapshot, undefined, undefined, undefined, jev('opus-high', 0.3).routing); configure(low); low.cfg.router = { ...router, minConfidence: 0.7 }; await low.poll();
    expect(low.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
    const keyless = fixture(snapshot, undefined, undefined, undefined, new Routing(new ModelRouter(undefined))); configure(keyless); await keyless.poll();
    expect(keyless.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  });
  describe('per account', () => {
    const sonnet = (effort: string, id: string) => ({ id, agent: 'claude' as const, model: 'claude-sonnet-5-5', reasoningEffort: effort as 'medium' });
    const candidates = [sonnet('medium', 'sonnet-medium'), { ...sonnet('high', 'sonnet-high') },
      { id: 'codex-medium', agent: 'codex' as const, model: 'gpt-6.1-sol', reasoningEffort: 'medium' as const }, { id: 'codex-high', agent: 'codex' as const, model: 'gpt-6.1-sol', reasoningEffort: 'high' as const }];
    const chain = [{ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' }];
    const scored = (choice: string, probabilities?: Record<string, number>, confidence = 0.6) => {
      const asked: unknown[] = [];
      return { asked, routing: new Routing(new ModelRouter('router-key', async (_url, init) => { asked.push(JSON.parse(String(init.body)));
        return Response.json({ answers: { route: { type: 'choice', choice, confidence, ...(probabilities ? { probabilities } : {}) } } }); })) };
    };
    const setup = (routing: Routing, list = candidates, over: Partial<typeof router> = {}, subscription?: SubscriptionGate) => {
      const f = fixture(snapshot, undefined, undefined, undefined, routing, undefined, subscription);
      f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: chain } as typeof f.cfg.workers.coding;
      f.cfg.router = { ...router, ...over, coding: { candidates: list } } as typeof router; return f;
    };
    const all = { 'sonnet-medium': 0.1, 'sonnet-high': 0.5, 'codex-medium': 0.25, 'codex-high': 0.15 };
    it('gives every configured account the best candidate of its provider, keeping the subscription', async () => {
      const { routing } = scored('sonnet-high', all), f = setup(routing);
      await f.poll(); await f.poll();
      expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'high',
        fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }, { worker: 'claude', model: 'claude-sonnet-5-5', effort: 'high', credential: 'subscription' }] });
      expect(f.requests[0]).not.toHaveProperty('credential');
    });
    it('runs a provider without a candidate as configured', async () => {
      const { routing } = scored('sonnet-high', { 'sonnet-medium': 0.2, 'sonnet-high': 0.8 }), f = setup(routing, candidates.slice(0, 2));
      await f.poll();
      expect(f.requests[0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, { worker: 'claude', effort: 'high', credential: 'subscription' }] });
    });
    it('keeps the configured chain below the minimum confidence', async () => {
      const { routing } = scored('sonnet-high', { ...all, 'sonnet-high': 0.3 }, 0.3), f = setup(routing, candidates, { minConfidence: 0.7 });
      await f.poll();
      expect(f.requests[0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'medium',
        fallbacks: [{ worker: 'codex', effort: 'high' }, { worker: 'claude', effort: 'medium', credential: 'subscription' }] });
    });
    it('drops the subscription at the daily cap and keeps the others routed', async () => {
      const { routing } = scored('sonnet-high', all), f = setup(routing, candidates, {}, { allowed: async () => false });
      await f.poll();
      expect(f.requests[0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', fallbacks: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }] });
      expect((f.requests[0] as { fallbacks: unknown[] }).fallbacks).toHaveLength(1);
    });
    it('leaves a switched-off entry out and routes the remaining accounts', async () => {
      const { routing } = scored('sonnet-high', all), f = setup(routing);
      f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agents: [{ ...chain[0], enabled: false }, chain[1], chain[2]] } as typeof f.cfg.workers.coding;
      await f.poll();
      expect(f.requests[0]).toMatchObject({ worker: 'codex', model: 'gpt-6.1-sol', effort: 'medium',
        fallbacks: [{ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'high', credential: 'subscription' }] });
      expect((f.requests[0] as { fallbacks: unknown[] }).fallbacks).toHaveLength(1);
      expect((f.effects.claims.get('coding-route')!.receipt as { accounts: unknown[] }).accounts).toHaveLength(2);
    });
    it("uses Jev's choice alone when it gave no scores", async () => {
      const { routing } = scored('sonnet-high'), f = setup(routing);
      await f.poll();
      // Jev gave only its choice: the scores hold that candidate alone, the codex entry stays as configured.
      expect(f.requests[0]).toMatchObject({ effort: 'high', fallbacks: [{ worker: 'codex', effort: 'high' }, { worker: 'claude', effort: 'high', credential: 'subscription' }] });
    });
    it('rebuilds the former request from a decision stored before the per-account choice', async () => {
      const first = setup(scored('sonnet-high', all).routing); await first.poll();
      const stored = first.effects.claims.get('coding-route')!;
      expect(stored.receipt).toMatchObject({ probabilities: all, agent: { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'high' } });
      const old = { ...(stored.receipt as Record<string, unknown>) }; delete old.probabilities; delete old.accounts;
      const { asked, routing } = scored('codex-high', all), f = setup(routing);
      f.effects.claims.set('coding-route', { digest: stored.digest, receipt: old });
      await f.poll();
      expect(asked).toHaveLength(0);
      // The routed agent first, the configured list behind it, three agents in all as before.
      expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'high',
        fallbacks: [{ worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }, { worker: 'codex', model: 'gpt-6.1-sol', effort: 'high' }] });
      expect((f.requests[0] as { fallbacks: unknown[] }).fallbacks).toHaveLength(2);
    });
  });
  it('does not route an escalated attempt: it runs retryAgents', async () => {
    const retried = { ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, contextReferences: [`urn:sf-retry:${'c'.repeat(32)}`, 'urn:sf-escalate'] } } };
    const { asked, routing } = jev('sonnet-medium', 0.9), f = fixture(retried, undefined, undefined, undefined, routing); configure(f);
    await f.poll();
    expect(asked).toHaveLength(0);
    expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5', effort: 'high' });
  });
});

describe('short model names', () => {
  const lists = { agent: undefined, agents: [{ agent: 'claude', model: 'opus', reasoningEffort: 'high' }, { agent: 'codex', model: 'sol', reasoningEffort: 'high' }] };
  const changed = async (poll: () => Promise<unknown>) => {
    const before = { ...modelCatalog };
    modelCatalog.opus = { provider: 'claude', model: 'claude-opus-9' }; modelCatalog.sol = { provider: 'openai', model: 'gpt-9-sol' };
    try { return await poll(); } finally { Object.assign(modelCatalog, before); }
  };
  const configure = (f: ReturnType<typeof fixture>, over: object) => { f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), ...over } as typeof f.cfg.workers.coding; };
  it('sends exact IDs and keeps the request of a running execution when the list changes', async () => {
    const f = fixture(); configure(f, lists);
    await f.poll();
    expect(f.requests[0]).toMatchObject({ model: 'claude-opus-5-6', fallbacks: [{ worker: 'codex', model: 'gpt-6.2-sol' }] });
    // The dispatch effect refuses another payload (EFFECT_PAYLOAD_CONFLICT), so a passing poll rebuilt the same request.
    await changed(f.poll);
    expect(f.requests).toHaveLength(1);
  });
  it('stores exact IDs in the routing decision', async () => {
    const routing = new Routing(new ModelRouter('router-key', async () => Response.json({ answers: { route: { type: 'choice', choice: 'b', confidence: 0.9 } } })));
    const f = fixture(snapshot, undefined, undefined, undefined, routing); configure(f, lists);
    f.cfg.router = { enabled: true, model: 'typesafe/jev-1.14', minConfidence: 0.5, timeoutSeconds: 10, coding: { candidates: [
      { id: 'a', agent: 'claude', model: 'sonnet', reasoningEffort: 'low' }, { id: 'b', agent: 'claude', model: 'fable', reasoningEffort: 'low' }] } };
    await f.poll(); await changed(f.poll);
    expect(f.requests[0]).toMatchObject({ model: 'claude-fable-5-2', fallbacks: [{ model: 'gpt-6.2-sol' }] });
    expect(f.effects.claims.get('coding-route')!.receipt).toMatchObject({ agent: { model: 'claude-fable-5-2' }, accounts: [{ model: 'claude-fable-5-2' }] });
  });
  it('keeps the request of an execution dispatched before the list existed', async () => {
    const before = fixture(); configure(before, { agent: 'claude', model: 'claude-opus-5-5' });
    await before.poll();
    // Such an execution has its effects without the stored names.
    before.effects.claims.delete('coding-models');
    await changed(before.poll);
    expect(before.requests).toHaveLength(1);
    expect(before.requests[0]).toMatchObject({ model: 'claude-opus-5-5' });
  });
});

describe('spend cap and token usage', () => {
  const id = snapshot.admission.input.executionId;
  const usage = (executionId = id) => ({ contractVersion: '1.0', executionId, worker: 'claude', model: 'claude-opus-5-5', effort: 'high', source: 'proxy', requests: 40,
    tokens: { input: 1000, output: 30000, cacheRead: 900000, cacheWrite: 50000 }, costUsd: 3.4, turns: 39, durationMs: 700000, outcome: 'success', budgetUsd: 10, budgetReached: false });
  const withUsage = (record: unknown, conclusion = 'success') => (path: string) => {
    if (path === '/actions/runs/12/artifacts') return { total_count: 2, artifacts: [{ id: 15, name: `coding-result-${id}`, size_in_bytes: 1000, expired: false },
      { id: 17, name: `coding-usage-${id}`, size_in_bytes: 500, expired: false }] };
    if (path === '/actions/artifacts/17/zip') return new Response(zipSync({ 'usage.json': strToU8(JSON.stringify(record)) }) as BodyInit);
    if (conclusion !== 'success' && path.endsWith('/runs')) return { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
      actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion }] };
    if (path === '/actions/runs/12/jobs') return { total_count: 1, jobs: [{ id: 3, name: 'code / code', conclusion: 'failure', steps: [{ name: 'Run ./.runtime/harness', conclusion: 'failure' }] }] };
    return undefined;
  };
  it('caps each new attempt at 10 $ unless the repository sets workers.coding.maxCostUsd', async () => {
    const f = fixture(); await f.poll();
    expect(f.requests[0]!).toMatchObject({ limits: { maxCostUsd: 10 } });
    const g = fixture(); g.cfg.workers.coding!.maxCostUsd = 4; await g.poll();
    expect(g.requests[0]!).toMatchObject({ limits: { maxCostUsd: 4 } });
  });
  it('sends no cap for an execution dispatched before caps existed, and keeps the first value when the configuration changes', async () => {
    const f = fixture(snapshot, path => path === `/git/ref/heads/sf-temporal-executor/${id}` ? { object: { sha: snapshot.baseSha } } : undefined);
    await f.poll();
    expect((f.requests[0] as { limits: object }).limits).toEqual({ timeoutMinutes: 5, maxFiles: 100, maxPatchBytes: 5000000 });
    const g = fixture(); await g.poll(); g.cfg.workers.coding!.maxCostUsd = 2; await g.poll();
    expect(g.requests).toHaveLength(1);
  });
  it('hands the usage record of a finished run to onUsage, also for a failed run, and ignores a foreign one', async () => {
    const seen: UsageEntry[] = [];
    const f = fixture(snapshot, withUsage(usage()), undefined, undefined, undefined, async entry => { seen.push(entry); });
    await f.poll(); f.finish(); expect(await f.poll()).toEqual({ artifact: artifact() });
    // The cost is the price of the run's tokens (usageEntry); the rest of the record is the uploaded one.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ repositoryId: 42, repository: 'owner/target', issueNumber: 2, runId: 12, billing: 'api', agentEstimateUsd: usage().costUsd,
      record: { ...usage(), costUsd: seen[0]!.record.costUsd } });
    const failed: UsageEntry[] = [];
    const g = fixture(snapshot, withUsage(usage(), 'failure'), undefined, undefined, undefined, async entry => { failed.push(entry); });
    expect(await g.poll()).toMatchObject({ failed: true });
    expect(failed).toHaveLength(1);
    const foreign: UsageEntry[] = [];
    const h = fixture(snapshot, withUsage(usage('9'.repeat(32))), undefined, undefined, undefined, async entry => { foreign.push(entry); });
    await h.poll(); h.finish(); expect(await h.poll()).toEqual({ artifact: artifact() });
    expect(foreign).toEqual([]);
  });
  it('reads a usage record with a large insight (harness #19) beyond the old 60 kB entry limit', async () => {
    const insight = { trace: Array.from({ length: 1000 }, (_, i) => ({ turn: i, tool: 'Read', target: `src/components/feature/${'x'.repeat(60)}/file-${i}.tsx`, error: false })),
      traceTruncated: false, firstRequestInputTokens: 17000, outputTokensPerTurn: [1], diff: null, diffTruncated: false };
    expect(JSON.stringify(insight).length).toBeGreaterThan(60000);
    const seen: UsageEntry[] = [];
    const f = fixture(snapshot, withUsage({ ...usage(), insight }), undefined, undefined, undefined, async entry => { seen.push(entry); });
    await f.poll(); f.finish(); await f.poll();
    expect(seen[0]?.record.insight?.trace).toHaveLength(1000);
  });
});

it('adds the survey of related work to a first attempt once and never to a rework (SF #255)', async () => {
  const survey = vi.fn(async () => ({ entries: ['sf-context reconcile 1/1: PR #46 changes the same file.', 'sf-context reconcile-overlap #46: x'], openPulls: 1, overlaps: 1, linkedIssues: 0, related: 1, model: 'used' as const }));
  const reconciler = { survey } as unknown as Reconciler;
  const f = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, undefined, reconciler);
  await f.poll(); await f.poll();
  expect(f.requests[0]!.task.contextReferences).toEqual(['sf-context reconcile 1/1: PR #46 changes the same file.', 'sf-context reconcile-overlap #46: x']);
  expect(survey).toHaveBeenCalledTimes(1);
  expect(survey).toHaveBeenCalledWith('owner/target', { owner: 'owner', repo: 'target' }, snapshot.admission.input);
  const previous = '6'.repeat(32);
  const rework = snapshotSchema.parse({ ...snapshot, admission: { ...snapshot.admission, input: { ...snapshot.admission.input, contextReferences: [`urn:sf-rework:${previous}`] } } });
  const r = fixture(rework, path => path === `/git/ref/heads/sf/issue-2/${previous}` ? null : undefined, undefined, undefined, undefined, undefined, undefined, reconciler);
  await r.poll();
  expect(r.requests[0]!.task.contextReferences.some(e => e.startsWith('sf-context reconcile'))).toBe(false);
  expect(survey).toHaveBeenCalledTimes(1);
});

it('tells the stage of an unfinished executor run from its jobs', () => {
  const job = (name: string, status: string) => ({ name, status });
  expect(executorStage([])).toBe('dispatch wait');
  expect(executorStage([job('code / validate', 'completed'), job('code / code', 'queued')])).toBe('dispatch wait');
  expect(executorStage([job('code / validate', 'completed'), job('code / code', 'in_progress')])).toBe('coding');
  expect(executorStage([job('code / code', 'completed'), job('code / independent-validation / verify', 'queued')])).toBe('validation');
  expect(executorStage([job('code / code', 'completed'), job('code / independent-validation / verify', 'in_progress')])).toBe('validation');
  expect(executorStage([job('code / code', 'completed'), job('code / independent-validation / verify', 'completed')])).toBe('collect');
});
it('reads the stage of the correlated executor run: not there yet, in validation, completed, ambiguous', async () => {
  let runs: unknown[] = [], jobs: unknown[] = [];
  const fetcher: typeof fetch = async input => {
    const path = new URL(String(input)).pathname.replace('/repos/owner/target', '');
    const data = path.endsWith('/runs') ? { total_count: runs.length, workflow_runs: runs } : path === '/actions/runs/12/jobs' ? { total_count: jobs.length, jobs } : null;
    if (!data) throw new Error(`Unexpected executor API ${path}`);
    const response = Response.json(data); Object.defineProperty(response, 'url', { value: String(input) }); return response;
  };
  const api = new Octokit({ auth: 'test-only', request: { fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  const executor = new ActionsCodingExecutor(api, () => new Effects(), vi.fn(async () => {}), ['factory[bot]']), binding = hash(snapshot);
  expect(await executor.stage(snapshot, binding)).toBe('dispatch wait');
  const run = { id: 12, display_title: `SF Temporal ${snapshot.admission.input.executionId} ${binding}`, status: 'in_progress', conclusion: null };
  runs = [run]; jobs = [{ name: 'code / code', status: 'completed' }, { name: 'code / independent-validation / verify', status: 'in_progress' }];
  expect(await executor.stage(snapshot, binding)).toBe('validation');
  runs = [{ ...run, status: 'completed', conclusion: 'success' }];
  expect(await executor.stage(snapshot, binding)).toBe('collect');
  runs = [run, run];
  expect(await executor.stage(snapshot, binding)).toBeNull();
});
describe('the provider hold (SF #393)', () => {
  const id = snapshot.admission.input.executionId;
  const hold = (held = false) => { const seen: Parameters<CodingHoldPort['observe']>[1][] = [];
    return { seen, port: { held: () => held, observe: async (_s, answers) => { seen.push(answers); } } as CodingHoldPort }; };
  /** A failed run of the single configured agent (Codex), whose code job log ends with `log`. */
  const failed = (log: string, port: CodingHoldPort) => fixture(snapshot, path => path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12,
      display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha, actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch',
      status: 'completed', conclusion: 'failure', updated_at: '2026-12-02T01:20:00Z' }] }
    : path === '/actions/runs/12/artifacts' ? { total_count: 0, artifacts: [] }
    : path === '/actions/runs/12/jobs' ? { total_count: 1, jobs: [{ id: 21, name: 'code', conclusion: 'failure', runner_id: 3,
      steps: [{ name: 'Run ./.runtime/harness', conclusion: 'failure' }] }] }
    : path === '/actions/jobs/21/logs' ? new Response(`##[group]Run ./.runtime/harness\n${log}\n`, { headers: { 'content-type': 'text/plain' } }) : undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, port);
  it('spends no attempt and reports the used-up accounts when every probed agent answered exhausted', async () => {
    const selection: AgentSelection = { version: 1, executionId: id, selected: null, skipped: [{ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'exhausted' },
      { worker: 'claude', model: 'claude-opus-5-5', effort: 'high', credential: 'subscription', reason: 'exhausted', resetAt: '2026-12-02T05:00:00.000Z' }] };
    const h = hold();
    const f = fixture(snapshot, path => path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }] }
      : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 400, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit) : undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, h.port);
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' },
      { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high', credential: 'subscription' }] } as typeof f.cfg.workers.coding;
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(h.seen).toEqual([[{ account: 'anthropic', outcome: 'exhausted', resetAt: null }, { account: 'subscription', outcome: 'exhausted', resetAt: '2026-12-02T05:00:00.000Z' }]]);
  });
  it('spends no attempt when the agent ran and its provider answered that the quota is used up', async () => {
    const h = hold();
    const f = failed('stream error: {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"You exceeded your current quota"}}', h.port);
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(h.seen).toEqual([[{ account: 'openai', outcome: 'exhausted', resetAt: null }]]);
  });
  it('counts a timeout as an attempt and reports no exhaustion', async () => {
    const h = hold(), f = failed('stream error: The operation was aborted due to timeout (429 Too Many Requests, retry later)', h.port);
    expect(await f.poll()).toEqual({ failed: true });
    expect(h.seen).toEqual([]);
  });
  it('asks the probe of the single agent for the one start a hold lets through', async () => {
    const f = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, undefined, undefined, hold(true).port);
    await f.poll(); expect(f.requests[0]).toMatchObject({ worker: 'codex', probe: true });
    const open = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, undefined, undefined, hold(false).port);
    await open.poll(); expect(open.requests[0]).not.toHaveProperty('probe');
  });
  it('recognises only the providers\' own exhaustion answers in a run log', () => {
    expect(runExhaustion('API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}', 'anthropic')).toEqual({ resetAt: null });
    expect(runExhaustion('Claude AI usage limit reached|1796194800', 'subscription')).toEqual({ resetAt: '2026-12-02T07:00:00.000Z' });
    expect(runExhaustion('Quota exceeded. Check your plan and billing details.', 'openai')).toEqual({ resetAt: null });
    // The task text naming the messages, a rate limit, an overload or a network error are no such answer.
    expect(runExhaustion('Task: the Anthropic API balance ran out ("Your credit balance is too low") and OpenAI said "Quota exceeded"', 'anthropic')).toBeNull();
    expect(runExhaustion('Task: OpenAI said "Quota exceeded" and `insufficient_quota`', 'openai')).toBeNull();
    expect(runExhaustion('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}', 'anthropic')).toBeNull();
    expect(runExhaustion('API Error: 529 Overloaded', 'anthropic')).toBeNull();
    expect(runExhaustion('fetch failed: ETIMEDOUT', 'subscription')).toBeNull();
    // SF #590: the 5-hour limit without any further text, as Claude Code's own result or error line.
    expect(runExhaustion("##[group]Run ./.runtime/harness\n2026-12-07T18:24:10.1Z You've hit your 5-hour limit\n", 'subscription')).toEqual({ resetAt: null });
    expect(runExhaustion('{"type":"result","is_error":true,"result":"You\'ve hit your 5-hour limit"}', 'subscription')).toEqual({ resetAt: null });
    expect(runExhaustion("Error: You've hit your weekly limit", 'subscription')).toEqual({ resetAt: null });
    expect(runExhaustion("diff: + // the message says You've hit your 5-hour limit when quota is gone", 'subscription')).toBeNull();
  });
});

describe('the ChatGPT subscription entry (codex, credential subscription)', () => {
  const id = snapshot.admission.input.executionId;
  const codexSub = { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', credential: 'subscription' };
  const claudeSub = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' };
  const api = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
  const visible = (isPrivate: boolean) => (path: string) => path === '' ? { id: 42, default_branch: 'main', private: isPrivate } : undefined;
  const make = (agents: unknown[], isPrivate: boolean, gate?: SubscriptionGate, onSelection?: (s: RunSnapshot, selection: AgentSelection) => Promise<void>) => {
    const f = fixture(snapshot, visible(isPrivate), undefined, onSelection, undefined, undefined, gate, undefined, undefined, 'https://broker.example');
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
    return f;
  };
  it('carries the credential and the broker address in a private repository, as main agent and as fallback', async () => {
    const first = make([codexSub, api], true); await first.poll();
    expect(first.requests[0]).toMatchObject({ worker: 'codex', credential: 'subscription', brokerUrl: 'https://broker.example', fallbacks: [{ worker: 'claude', model: 'claude-opus-5-5' }] });
    const later = make([api, codexSub], true); await later.poll();
    expect(later.requests[0]).toMatchObject({ worker: 'claude', brokerUrl: 'https://broker.example', fallbacks: [{ worker: 'codex', credential: 'subscription' }] });
  });
  it('is not subject to the Claude subscription daily cap', async () => {
    const asked: string[] = [];
    const f = make([codexSub, api], true, { allowed: async name => { asked.push(name); return false; } }); await f.poll();
    expect(asked).toEqual([]); expect(f.requests[0]).toMatchObject({ worker: 'codex', credential: 'subscription' });
    const g = make([codexSub, claudeSub], true, { allowed: async () => false }); await g.poll();
    expect(g.requests[0]).toMatchObject({ worker: 'codex', credential: 'subscription' }); expect(g.requests[0]).not.toHaveProperty('fallbacks');
  });
  it('drops out of the request in a public repository', async () => {
    const f = make([codexSub, api], false); await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5' });
    expect(f.requests[0]).not.toHaveProperty('credential'); expect(f.requests[0]).not.toHaveProperty('brokerUrl'); expect(f.requests[0]).not.toHaveProperty('fallbacks');
  });
  it('names the reason in the stored choice when one agent is left and the run uploads none', async () => {
    const shown: AgentSelection[] = [];
    const f = make([codexSub, api], false, undefined, async (_s, selection) => { shown.push(selection); });
    expect(await f.poll()).toBeNull(); f.finish();
    expect(await f.poll()).toEqual({ artifact: artifact() });
    const expected = { version: 1, executionId: id, selected: { worker: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      skipped: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high', credential: 'subscription', reason: 'private-only' }] };
    expect(await storedSelection(f.effects, id, async () => {})).toEqual(expected);
    expect(shown).toEqual([expected]);
  });
  it('adds the reason to the run\'s own choice without changing how the run is judged', async () => {
    const codexApi = { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium' };
    const probed: AgentSelection = { version: 1, executionId: id, selected: null, skipped: [{ worker: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'exhausted' },
      { worker: 'codex', model: 'gpt-6.1-sol', effort: 'medium', reason: 'exhausted' }] };
    const seen: Parameters<CodingHoldPort['observe']>[1][] = [];
    const f = fixture(snapshot, path => path === '' ? { id: 42, default_branch: 'main', private: false }
      : path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }] }
      : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 400, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(probed)) }) as BodyInit) : undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, { held: () => false, observe: async (_s, answers) => { seen.push(answers); } }, 'https://broker.example');
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [codexSub, api, codexApi] } as typeof f.cfg.workers.coding;
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect((await storedSelection(f.effects, id, async () => {}))!.skipped.map(s => s.reason)).toEqual(['exhausted', 'exhausted', 'private-only']);
    expect(seen).toEqual([[{ account: 'anthropic', outcome: 'exhausted', resetAt: null }, { account: 'openai', outcome: 'exhausted', resetAt: null }]]);
  });
  it('names the reason when nothing else is left', async () => {
    const f = make([codexSub], false);
    expect(await f.poll()).toEqual({ failed: true, rejected: 'ChatGPT-Abo nur für private Repos' });
    expect(f.dispatches()).toBe(0);
  });
  it('still waits for the approval of a run beyond the daily cap when the cap removed the Claude subscription in a public repository', async () => {
    const f = make([claudeSub, codexSub], false, { allowed: async () => false, usage: async () => ({ runs: 12, max: 12 }) });
    expect(await f.poll()).toEqual({ failed: true, subscriptionApproval: { runs: 12, max: 12, approvalId: subscriptionApprovalId(snapshot.repository, 2, snapshot.admission.input.taskVersion, id) } });
    expect(f.dispatches()).toBe(0);
  });
  it('stores the broker address once per execution', async () => {
    const f = make([codexSub, api], true); await f.poll(); await f.poll();
    expect(f.effects.claims.get('coding-broker')?.receipt).toEqual({ url: 'https://broker.example' });
    expect(f.dispatches()).toBe(1);
  });
  it('names no broker address for an execution dispatched before, nor an invalid one', async () => {
    const f = fixture(snapshot, path => path === '' ? { id: 42, default_branch: 'main', private: true }
      : path === `/git/ref/heads/sf-temporal-executor/${id}` ? { object: { sha: snapshot.baseSha } } : undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'https://broker.example');
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [codexSub, api] } as typeof f.cfg.workers.coding;
    await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'codex', credential: 'subscription' }); expect(f.requests[0]).not.toHaveProperty('brokerUrl');
    const g = fixture(snapshot, visible(true), undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'not a url');
    g.cfg.workers.coding = { ...(g.cfg.workers.coding as object), agent: undefined, agents: [codexSub, api] } as typeof g.cfg.workers.coding;
    await g.poll();
    expect(g.requests[0]).toMatchObject({ worker: 'codex', credential: 'subscription' }); expect(g.requests[0]).not.toHaveProperty('brokerUrl');
  });
});
describe('a ChatGPT subscription run at its usage limit', () => {
  const id = snapshot.admission.input.executionId;
  const codexSub = { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', credential: 'subscription' };
  const api = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
  /** A failed run in a private repository whose choice is `selection` and whose code job log ends with `log`. */
  const failed = (selection: AgentSelection, log: string) => {
    const seen: Parameters<CodingHoldPort['observe']>[1][] = [], marked: [string, string | null][] = [];
    const port: CodingHoldPort = { held: () => false, observe: async (_s, answers) => { seen.push(answers); }, runExhausted: async (account, resetAt) => { marked.push([account, resetAt]); } };
    const f = fixture(snapshot, path => path === '' ? { id: 42, default_branch: 'main', private: true }
      : path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', updated_at: '2026-12-02T01:20:00Z' }] }
      : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 400, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit)
      : path === '/actions/runs/12/jobs' ? { total_count: 1, jobs: [{ id: 21, name: 'code', conclusion: 'failure', runner_id: 3, steps: [{ name: 'Run ./.runtime/harness', conclusion: 'failure' }] }] }
      : path === '/actions/jobs/21/logs' ? new Response(`##[group]Run ./.runtime/harness\n${log}\n`, { headers: { 'content-type': 'text/plain' } }) : undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, port, 'https://broker.example');
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [codexSub, api] } as typeof f.cfg.workers.coding;
    return { f, seen, marked };
  };
  const limit = "stream error: You've hit your usage limit. Upgrade to Pro or try again at Dec 9th, 2026 3:15 PM.";
  it('ends as provider exhaustion and marks the account used up in the broker', async () => {
    const { f, seen, marked } = failed({ version: 1, executionId: id, selected: { worker: 'codex', model: 'gpt-6.1-sol', effort: 'high', credential: 'subscription' }, skipped: [] }, limit);
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(seen).toEqual([[{ account: 'chatgpt', outcome: 'working', resetAt: null }, { account: 'chatgpt', outcome: 'exhausted', resetAt: '2026-12-09T15:15:00.000Z' }]]);
    expect(marked).toEqual([['chatgpt', '2026-12-09T15:15:00.000Z']]);
  });
  it('never marks the account for a probe answer (busy or exhausted)', async () => {
    const { f, seen, marked } = failed({ version: 1, executionId: id, selected: { worker: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      skipped: [{ worker: 'codex', model: 'gpt-6.1-sol', effort: 'high', credential: 'subscription', reason: 'exhausted' }] }, 'error: tests failed');
    expect(await f.poll()).toEqual({ failed: true });
    expect(seen).toEqual([[{ account: 'chatgpt', outcome: 'exhausted', resetAt: null }, { account: 'anthropic', outcome: 'working', resetAt: null }]]);
    expect(marked).toEqual([]);
  });
  it('does not mistake the task text for the usage limit', () => {
    expect(runExhaustion('##[group]Run ./.runtime/harness\nTask: handle the usage limit of the subscription (usage_limit_reached)\n', 'chatgpt')).toBeNull();
    expect(runExhaustion('##[group]Run ./.runtime/harness\n{"error":{"type":"usage_limit_reached","resets_in_seconds":600}}\n', 'chatgpt')).not.toBeNull();
    // The phrase quoted in the task, in a file the agent printed or in a test's output is not Codex's own error.
    const phrase = "You've hit your usage limit. Upgrade to Pro or try again at Dec 9th, 2026 3:15 PM.";
    for (const quoted of [`Task: treat "stream error: ${phrase}" as provider exhaustion`, `  const limit = "stream error: ${phrase}";`,
      `2026-12-02T01:19:00.1234567Z +  const limit = "ERROR: ${phrase}";`, `AssertionError: expected 'ERROR: ${phrase}' to be null`, `- ${phrase}`])
      expect(runExhaustion(`##[group]Run ./.runtime/harness\n${quoted}\n`, 'chatgpt')).toBeNull();
    for (const own of [`2026-12-02T01:19:00.1234567Z ERROR: ${phrase}`, `[2026-12-02T01:19:00] ERROR: ${phrase}`, `stream error: ${phrase}`,
      `{"type":"error","message":"${phrase}"}`])
      expect(runExhaustion(`##[group]Run ./.runtime/harness\n${own}\n`, 'chatgpt')).not.toBeNull();
  });
});
describe('runExhaustion of the ChatGPT subscription', () => {
  it('reads the usage limit of a Codex run with its reset time', async () => {
    const { runExhaustion } = await import('../src/runtime/coding-executor.js');
    const log = `##[group]Run ./.runtime/harness\nstream error: You've hit your usage limit. Upgrade to Pro or try again at Dec 9th, 2026 3:15 PM.\n`;
    expect(runExhaustion(log, 'chatgpt')).toEqual({ resetAt: '2026-12-09T15:15:00.000Z' });
    expect(runExhaustion('##[group]Run ./.runtime/harness\nall fine\n', 'chatgpt')).toBeNull();
    expect(runExhaustion(log, 'openai')).toBeNull();
  });
});

describe('a Claude subscription run that ends at the limit (SF #590)', () => {
  const id = snapshot.admission.input.executionId;
  const claudeSub = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' };
  it('counts as exhaustion, not as a rejected specification, whatever the run did before', async () => {
    const seen: Parameters<CodingHoldPort['observe']>[1][] = [], marked: [string, string | null][] = [];
    const port: CodingHoldPort = { held: () => false, observe: async (_s, answers) => { seen.push(answers); }, runExhausted: async (account, resetAt) => { marked.push([account, resetAt]); } };
    const log = `##[group]Run ./.runtime/harness\n2026-12-07T18:24:10Z You've hit your 5-hour limit\n2026-12-07T18:24:11Z Coding request or artifact rejected: result is an error, please shorten the request\n`;
    const f = fixture(snapshot, path => path === '' ? { id: 42, default_branch: 'main', private: true }
      : path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', updated_at: '2026-12-07T18:24:30Z' }] }
      : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 400, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify({ version: 1, executionId: id,
        selected: { worker: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', credential: 'subscription' }, skipped: [] })) }) as BodyInit)
      : path === '/actions/runs/12/jobs' ? { total_count: 1, jobs: [{ id: 21, name: 'code', conclusion: 'failure', runner_id: 3, steps: [{ name: 'Run ./.runtime/harness', conclusion: 'failure' }] }] }
      : path === '/actions/jobs/21/logs' ? new Response(log, { headers: { 'content-type': 'text/plain' } }) : undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, port);
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [claudeSub] } as typeof f.cfg.workers.coding;
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(seen[0]).toContainEqual({ account: 'subscription', outcome: 'exhausted', resetAt: null });
    expect(marked).toEqual([['subscription', null]]);
  });
  it('counts a run of an API account that ends at its balance after real work as exhaustion as well', async () => {
    const seen: Parameters<CodingHoldPort['observe']>[1][] = [], marked: [string, string | null][] = [];
    const port: CodingHoldPort = { held: () => false, observe: async (_s, answers) => { seen.push(answers); }, runExhausted: async (account, resetAt) => { marked.push([account, resetAt]); } };
    const log = `##[group]Run ./.runtime/harness\n2026-12-07T18:24:10Z API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}\n`;
    const usage = { contractVersion: '1.0', executionId: id, worker: 'claude', model: 'claude-opus-5-5', effort: 'high', source: 'proxy', requests: 30, tokens: { input: 1000, output: 30000, cacheRead: 9000, cacheWrite: 500 },
      costUsd: 1.2, turns: 30, durationMs: 600000, outcome: 'error', budgetUsd: 10, budgetReached: false };
    const f = fixture(snapshot, path => path === '' ? { id: 42, default_branch: 'main', private: true }
      : path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', updated_at: '2026-12-07T18:24:30Z' }] }
      : path === '/actions/runs/12/artifacts' ? { total_count: 2, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 400, expired: false },
        { id: 18, name: `coding-usage-${id}`, size_in_bytes: 400, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify({ version: 1, executionId: id,
        selected: { worker: 'claude', model: 'claude-opus-5-5', effort: 'high' }, skipped: [] })) }) as BodyInit)
      : path === '/actions/artifacts/18/zip' ? new Response(zipSync({ 'coding-usage.json': strToU8(JSON.stringify(usage)) }) as BodyInit)
      : path === '/actions/runs/12/jobs' ? { total_count: 1, jobs: [{ id: 21, name: 'code', conclusion: 'failure', runner_id: 3, steps: [{ name: 'Run ./.runtime/harness', conclusion: 'failure' }] }] }
      : path === '/actions/jobs/21/logs' ? new Response(log, { headers: { 'content-type': 'text/plain' } }) : undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, port);
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents: [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }] } as typeof f.cfg.workers.coding;
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(seen[0]).toContainEqual({ account: 'anthropic', outcome: 'exhausted', resetAt: null });
    expect(marked).toEqual([['anthropic', null]]);
  });
  it('reads a limit only in the agent\'s own lines, never in text it printed', () => {
    const phrase = "You've hit your 5-hour limit";
    const own = [`${phrase}`, `2026-12-07T18:24:10Z ${phrase}`, `{"type":"result","subtype":"success","is_error":true,"duration_ms":5,"result":"${phrase}"}`];
    for (const line of own) expect(runExhaustion(`##[group]Run ./.runtime/harness\n${line}\n`, 'subscription')).toEqual({ resetAt: null });
    const quoted = [`  "message": "${phrase}",`, `{"id":1,"message":"${phrase}"}`, `{"type":"result","is_error":false,"result":"${phrase}"}`, `{"type":"user","content":"\\"result\\": \\"${phrase}\\""}`, `test: expects "${phrase}"`];
    for (const line of quoted) expect(runExhaustion(`##[group]Run ./.runtime/harness\n${line}\n`, 'subscription')).toBeNull();
    const credit = 'Your credit balance is too low to access the Anthropic API.';
    expect(runExhaustion(`##[group]Run ./.runtime/harness\n  "error": "${credit}"\n{"id":1,"message":"${credit}"}\n`, 'anthropic')).toBeNull();
    expect(runExhaustion(`##[group]Run ./.runtime/harness\n{"type":"result","is_error":true,"result":"API Error: 400 ${credit}"}\n`, 'anthropic')).toEqual({ resetAt: null });
    expect(runExhaustion('##[group]Run ./.runtime/harness\n    "code": "insufficient_quota",\n{"quota":"insufficient_quota"}\n', 'openai')).toBeNull();
    expect(runExhaustion('##[group]Run ./.runtime/harness\nERROR: {"error":{"type":"insufficient_quota","code":"insufficient_quota"}}\n', 'openai')).toEqual({ resetAt: null });
  });
  it('leaves out the accounts the global limit state marks as used up, unless all are', async () => {
    const api = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
    const port = (skipped: ('subscription' | 'anthropic')[]): CodingHoldPort => ({ held: () => false, observe: async () => {}, skipped: () => skipped });
    const some = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, undefined, undefined, port(['subscription']));
    some.cfg.workers.coding = { ...(some.cfg.workers.coding as object), agent: undefined, agents: [claudeSub, api] } as typeof some.cfg.workers.coding;
    await some.poll();
    expect(some.requests[0]).toMatchObject({ worker: 'claude', model: 'claude-opus-5-5' });
    expect(some.requests[0]).not.toHaveProperty('credential'); expect(some.requests[0]).not.toHaveProperty('fallbacks');
    const all = fixture(snapshot, undefined, undefined, undefined, undefined, undefined, undefined, undefined, port(['subscription', 'anthropic']));
    all.cfg.workers.coding = { ...(all.cfg.workers.coding as object), agent: undefined, agents: [claudeSub, api] } as typeof all.cfg.workers.coding;
    await all.poll();
    // Where all are out, the start is a probe: the subscription stays to be asked, a deactivated API account never comes back by itself.
    expect(all.requests[0]).toMatchObject({ worker: 'claude', credential: 'subscription' });
    expect(all.requests[0]).not.toHaveProperty('fallbacks');
  });
});

describe('a busy ChatGPT subscription', () => {
  const id = snapshot.admission.input.executionId;
  const codexSub = { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', credential: 'subscription' };
  const claude = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
  const entry = { worker: 'codex' as const, model: 'gpt-6.1-sol', effort: 'high' as const, credential: 'subscription' as const };
  const setup = (agents: unknown[], options: { inUse?: boolean; skipped?: ('anthropic' | 'chatgpt')[]; selection?: AgentSelection } = {}) => {
    const seen: Parameters<CodingHoldPort['observe']>[1][] = [], alerts: AgentSelection[] = [], asked: string[] = [];
    const port: CodingHoldPort = { held: () => false, observe: async (_s, answers) => { seen.push(answers); }, skipped: () => options.skipped ?? [],
      chatgptInUse: async executionId => { asked.push(executionId); return options.inUse ?? false; } };
    const selection = options.selection;
    const f = fixture(snapshot, path => path === '' ? { id: 42, default_branch: 'main', private: true } : !selection ? undefined
      : path.endsWith('/runs') ? { total_count: 1, workflow_runs: [{ id: 12, display_title: `SF Temporal ${id} ${hash(snapshot)}`, head_sha: snapshot.baseSha,
        actor: { login: 'factory[bot]' }, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }] }
      : path === '/actions/runs/12/artifacts' ? { total_count: 1, artifacts: [{ id: 17, name: `coding-agent-${id}`, size_in_bytes: 400, expired: false }] }
      : path === '/actions/artifacts/17/zip' ? new Response(zipSync({ 'coding-agent.json': strToU8(JSON.stringify(selection)) }) as BodyInit)
      : path === '/actions/runs/12/jobs' ? { total_count: 0, jobs: [] } : undefined,
      undefined, async (_s, value) => { alerts.push(value); }, undefined, undefined, undefined, undefined, port, 'https://broker.example');
    f.cfg.workers.coding = { ...(f.cfg.workers.coding as object), agent: undefined, agents } as typeof f.cfg.workers.coding;
    const busy = () => f.effects.perform({ key: codexBusyKey, payload: { executionId: id }, authorize: async () => {}, reconcile: async () => null,
      apply: async () => ({ busy: true as const }), validate: codexBusySchema.parse });
    return { f, seen, alerts, asked, busy };
  };
  it('leaves the entry out of the request when another account is usable', async () => {
    const { f, asked } = setup([codexSub, claude], { inUse: true });
    await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'claude' });
    expect(f.requests[0]).not.toHaveProperty('fallbacks'); expect(f.requests[0]).not.toHaveProperty('brokerUrl');
    expect(asked).toEqual([id]);
    expect(f.effects.claims.get('coding-assignment')!.receipt).toEqual({ codexSubscription: false });
  });
  it.each([
    ['no other account is configured', [codexSub], []],
    ['the other account is used up', [codexSub, claude], ['anthropic' as const]],
  ])('keeps the entry when %s', async (_n, agents, skipped) => {
    const { f } = setup(agents, { inUse: true, skipped });
    await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'codex', credential: 'subscription' });
  });
  it('keeps the entry while the lease is free', async () => {
    const { f } = setup([codexSub, claude]);
    await f.poll();
    expect(f.requests[0]).toMatchObject({ worker: 'codex', fallbacks: [{ worker: 'claude' }] });
  });
  it('the race of two starts: the busy answer costs no attempt and marks nothing', async () => {
    const { f, seen, alerts, busy } = setup([codexSub], { selection: { version: 1, executionId: id, selected: null, skipped: [{ ...entry, reason: 'exhausted' }] } });
    await busy();
    expect(await f.poll()).toEqual({ failed: true, exhausted: true, busy: true });
    expect(seen).toEqual([]);
    expect(alerts.flatMap(a => a.skipped)).toEqual([]);
  });
  it('still reports the other accounts that are really used up beside a busy one', async () => {
    const { f, seen, busy } = setup([codexSub, claude], { selection: { version: 1, executionId: id, selected: null,
      skipped: [{ ...entry, reason: 'exhausted' }, { worker: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'exhausted' }] } });
    await busy();
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(seen).toEqual([[{ account: 'anthropic', outcome: 'exhausted', resetAt: null }]]);
  });
  it('leaves a real usage limit of the token route (no busy answer) as it was, with its reset time', async () => {
    const resetAt = '2026-12-26T10:00:00.000Z';
    const { f, seen, alerts } = setup([codexSub], { selection: { version: 1, executionId: id, selected: null, skipped: [{ ...entry, reason: 'exhausted', resetAt }] } });
    expect(await f.poll()).toEqual({ failed: true, exhausted: true });
    expect(seen).toEqual([[{ account: 'chatgpt', outcome: 'exhausted', resetAt }]]);
    expect(alerts.flatMap(a => a.skipped)).toHaveLength(1);
  });
});
