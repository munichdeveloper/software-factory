import { Pool, type PoolClient } from 'pg';
import { NoChangesOnContinuation } from '../src/runtime/publisher.js';
import { opsActionOf } from '../src/runtime/ops-agent.js';
import type { PublicationGate } from '../src/runtime/publisher.js';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { admissionFor, RuntimeController, workflowFailure, type RuntimeRepository } from '../src/runtime/controller.js';
import { executorWrapper } from '../src/runtime/coding-executor.js';
import { RuntimeStore, type StoredRun } from '../src/runtime/store.js';
import { type Admission, type RuntimeRelease } from '../src/runtime/contract.js';
import { Manager } from '../src/manager/index.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { clock, config, issue, MemoryGitHub } from './helpers.js';
import { hash } from '../src/state/identity.js';
import type { WorkerResult } from '../src/workers/contract.js';
import { createActivities } from '../src/runtime/worker.js';
import type { CodingArtifact } from '../src/workers/coding.js';
import { defaultValidationPlan, type ValidationReport } from '../src/runtime/validation-contract.js';
import { reportFor } from './validation-fixtures.js';
import type { NewOpsAuditEntry } from '../src/runtime/ops-audit.js';

class MemoryStore extends RuntimeStore {
  row: StoredRun | null = null; effect = false; private tail = Promise.resolve();
  codingArtifact: CodingArtifact | null = null;
  validationState: ValidationReport | null = null;
  constructor() { super(new Pool()); }
  override async get() { return this.row; }
  override async insert(snapshot: StoredRun['snapshot'], binding: string, workflowId: string) {
    if (this.row && this.row.binding !== binding) throw new Error('SNAPSHOT_CONFLICT');
    return this.row ??= { snapshot, binding, workflowId, runId: null, createdAt: clock.toISOString(), approved: false, cancelled: false, terminal: false, result: null };
  }
  override async started(_repositoryId: number, _executionId: string, runId: string) { this.row!.runId = runId; }
  override async complete(_repositoryId: number, _executionId: string, result: WorkerResult) { this.row!.result = result; this.row!.terminal = true; }
  override async terminal() { this.row!.terminal = true; }
  claims = new Map<string, number | null>();
  override async opsClaim(a: { kind: string; key: string; pullRequest: number | null }) { const key = `${a.kind}:${a.key}`; if (this.claims.has(key)) return false; this.claims.set(key, a.pullRequest); return true; }
  override async opsFind(_repository: string, kind: string, key: string) { return this.claims.has(`${kind}:${key}`) ? { at: clock.toISOString(), result: null } : null; }
  override async artifact() { return this.codingArtifact; }
  override async saveArtifact(_repo: number, _id: string, artifact: CodingArtifact) { this.codingArtifact = artifact; }
  override async validation() { return this.validationState; }
  routeReceipt: unknown = null;
  usageRecord: unknown = null;
  override async usage() { if (this.usageRecord === 'broken') throw new Error('db down'); return this.usageRecord as never; }
  override async effectReceipt(_repo: number, _id: string, effect: string) { return effect === 'coding-route' ? this.routeReceipt : null; }
  override async effectClaimed() { return false; }
  override async saveValidation(_repo: number, _id: string, report: ValidationReport) { this.validationState = report; }
  audit: NewOpsAuditEntry[] = []; auditFails = false;
  override async opsAuditAdd(e: NewOpsAuditEntry) { if (this.auditFails) throw new Error('db down'); this.audit.push(e); }
  override async cancel() { this.row!.cancelled = true; this.row!.approved = false; }
  override async gate(_repositoryId: number, _executionId: string, binding: string, _actor: string, approved: boolean) {
    if (this.row?.binding !== binding || this.row.terminal || this.row.cancelled) throw new Error('STALE_APPROVAL'); this.row.approved = approved;
  }
  override async locked<T>(_repositoryId: number, _executionId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const previous = this.tail; let unlock!: () => void; this.tail = new Promise<void>(resolve => { unlock = resolve; }); await previous;
    try { return await work({ query: async (sql: string) => {
      if (sql.startsWith('SELECT')) return { rows: this.effect ? [{ payload_hash: 'recorded', phase: 'attempted' }] : [] };
      if (sql.startsWith('INSERT')) this.effect = true;
      return { rows: [] };
    } } as unknown as PoolClient); } finally { unlock(); }
  }
}
const release: RuntimeRelease = { factorySha: 'a'.repeat(40), harnessSha: 'b'.repeat(40), workflowHash: 'c'.repeat(64), deploymentName: 'factory-runtime', buildId: 'v1', taskQueue: 'factory-runtime', schemaVersion: 1 };
async function fixture(requireHumanGate = true, coding = false, extraBody = '') {
  const cfg = config(), github = new MemoryGitHub(); cfg.execution.engine = 'temporal'; const task = issue(); task.body += extraBody; github.state.issues.push(task);
  if (coding) cfg.workers.coding = { enabled: true, agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', validationWorkflow: null };
  let admission!: Admission;
  await new Manager(github, cfg, new StaticPlanner(), { correlationId: 'prepare', now: () => clock,
    workerRuntime: { observations: async () => [], cancel: async () => {}, start: async value => { admission = value; throw new Error('test captures admission'); } } }).run();
  const store = new MemoryStore(), runId = '00000000-0000-4000-8000-000000000001';
  let status = 'RUNNING';
  const signal = vi.fn(async () => {});
  const handle = { firstExecutionRunId: runId, describe: async () => ({ runId, status: { name: status } }),
    query: async () => ({ phase: 'awaiting-approval', binding: store.row!.binding, result: null }), signal,
    fetchHistory: async () => ({ events: [{ workflowExecutionStartedEventAttributes: { input: { payloads: [{}, { data: Buffer.from(JSON.stringify(store.row!.binding)) }] } } }] }) };
  const deployment = vi.fn(async () => ({ workerDeploymentVersionInfo: { deploymentVersion: { deploymentName: release.deploymentName, buildId: release.buildId } } }));
  const start = vi.fn(async () => handle), client = { options: { namespace: 'test' }, workflowService: { describeWorkerDeploymentVersion: deployment }, workflow: { start, getHandle: () => handle } } as unknown as Client;
  const repo: RuntimeRepository = { repositoryId: 42, repository: github.repository, release, github, requireHumanGate, config: async () => cfg, baseSha: async () => 'd'.repeat(40) };
  const controller = new RuntimeController(repo, store, client);
  const result: WorkerResult = { contractVersion: '1.0', executionId: admission.input.executionId, issueNumber: 1, status: 'success', summary: 'Verified result', artifacts: [], error: null, proposedActions: [] };
  return { cfg, github, store, start, deployment, signal, handle, repo, controller, admission, result, status: (value: string) => { status = value; } };
}
describe('Temporal admission, identity and approval', () => {
  it('requires an actual successful health workflow pinned to the selected package', async () => {
    const f = await fixture(false);
    const execute = vi.fn(async () => 'sf-runtime-ready-v1');
    const controller = new RuntimeController(f.repo, f.store, { workflow: { execute } } as unknown as Client);
    expect((await controller.deployment()).workerReady).toBe(true);
    expect(execute).toHaveBeenCalledWith('factoryHealth', expect.objectContaining({ taskQueue: release.taskQueue,
      workflowExecutionTimeout: '10 seconds', versioningOverride: { pinnedTo: { deploymentName: release.deploymentName, buildId: release.buildId } } }));
    execute.mockRejectedValueOnce(new Error('unavailable'));
    await expect(controller.deployment()).rejects.toThrow('unavailable');
    execute.mockResolvedValueOnce('wrong-package'); await expect(controller.deployment()).rejects.toThrow('WORKER_READINESS_FAILED');
  });
  it('freezes authenticated ready-label evidence and runs without a second manual gate', async () => {
    const f=await fixture(false),proof={eventId:123,actor:'maintainer',createdAt:clock.toISOString()};
    f.repo.readyApproval=vi.fn(async()=>proof);await f.controller.start(f.admission);
    const row=f.store.row!;expect(row.snapshot.readyApproval).toEqual(proof);expect(row.snapshot.requireHumanGate).toBe(false);expect(row.approved).toBe(false);
    await expect(f.controller.authorize(row.snapshot,row.binding)).resolves.toBeTruthy();
    f.repo.readyApproval=async()=>{throw new Error('READY_APPROVAL_REVOKED');};
    await expect(f.controller.authorize(row.snapshot,row.binding)).rejects.toThrow('READY_APPROVAL_REVOKED');
  });
  it('does not admit an unapproved ready-label task and cannot switch approval modes on an existing run', async () => {
    const f=await fixture(false);f.repo.readyApproval=async()=>{throw new Error('READY_ACTOR_NOT_AUTHORIZED');};
    await expect(f.controller.start(f.admission)).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');expect(f.store.row).toBeNull();expect(f.start).not.toHaveBeenCalled();
    delete f.repo.readyApproval;await f.controller.start(f.admission);const row=f.store.row!;
    f.repo.readyApproval=async()=>({eventId:123,actor:'maintainer',createdAt:clock.toISOString()});
    await expect(f.controller.authorize(row.snapshot,row.binding)).rejects.toThrow('APPROVAL_MODE_CHANGED');
  });
  it('leaves the issue title out of the snapshot for a worker release whose input schema predates it (SF #484)', async () => {
    const f = await fixture(false); expect(f.admission.input.title).toBeTruthy();
    f.repo.release = { ...release, factorySha: '0c4558e9641369ed4ea9ac89abd1ced2d4ecc021' };
    await f.controller.start(f.admission);
    expect(f.store.row!.snapshot.admission.input).not.toHaveProperty('title');
    expect(f.store.row!.snapshot.admission.input.executionId).toBe(f.admission.input.executionId);
    // The same intent presented again (recovery) matches the stored run instead of conflicting with it.
    await expect(f.controller.start(f.admission)).resolves.toBeTruthy();
    // The run authorizes against the journaled intent, which still carries the title.
    await expect(f.controller.authorize(f.store.row!.snapshot, f.store.row!.binding)).resolves.toBeTruthy();
    expect(admissionFor(release, f.admission)).toBe(f.admission);
    expect(f.controller.issueTitles).toBe(false);
    // The Manager leaves the title out of new intents for such a release.
    const github = new MemoryGitHub(), cfg = config(); cfg.execution.engine = 'temporal'; github.state.issues.push(issue());
    let admission!: Admission;
    await new Manager(github, cfg, new StaticPlanner(), { correlationId: 'prepare', now: () => clock, workerRuntime: { issueTitles: false, observations: async () => [], cancel: async () => {},
      start: async value => { admission = value; throw new Error('test captures admission'); } } }).run();
    expect(admission.input).not.toHaveProperty('title');
  });
  it('freezes canary branch/workflow and rejects later target changes', async () => {
    const f = await fixture(); f.repo.baseRef = 'test/temporal-rc'; f.repo.executorWorkflow = 'factory-manager.yml';
    await f.controller.start(f.admission); expect(f.store.row!.snapshot).toMatchObject({baseRef:'test/temporal-rc',executorWorkflow:'factory-manager.yml'});
    f.repo.baseRef = 'main'; await expect(f.controller.gate(f.result.executionId,f.store.row!.binding,'maintainer',true)).rejects.toThrow('STALE_SNAPSHOT');
  });
  it('builds a stack part on its stack branch and invalidates the run when that branch moves', async () => {
    const f = await fixture(true, false, '\nStack: #60 (1/2)\n'); let stack = '9'.repeat(40);
    const stackRef = vi.fn(async () => stack); f.repo.stackRef = stackRef;
    await f.controller.start(f.admission);
    expect(f.store.row!.snapshot).toMatchObject({ baseRef: 'sf/stack-60', baseSha: '9'.repeat(40) });
    expect(stackRef).toHaveBeenCalledWith('sf/stack-60');
    stack = '8'.repeat(40);
    await expect(f.controller.gate(f.result.executionId, f.store.row!.binding, 'maintainer', true)).rejects.toThrow('STALE_SNAPSHOT');
    const plain = await fixture(); plain.repo.stackRef = vi.fn(async () => stack);
    await plain.controller.start(plain.admission); expect(plain.store.row!.snapshot.baseRef).toBeUndefined();
  });
  it('cannot cancel, observe or approve unrelated persisted runs through a canary binding', async () => {
    const f = await fixture(); await f.controller.start(f.admission); f.repo.issueNumbers = [2];
    await expect(f.controller.cancel(f.result.executionId)).rejects.toThrow('ISSUE_OUTSIDE_RUNTIME_SCOPE');
    await expect(f.controller.observations([f.result.executionId])).rejects.toThrow('ISSUE_OUTSIDE_RUNTIME_SCOPE');
    await expect(f.controller.gate(f.result.executionId,f.store.row!.binding,'maintainer',true)).rejects.toThrow('ISSUE_OUTSIDE_RUNTIME_SCOPE');
    expect(f.store.row!.cancelled).toBe(false); expect(f.store.row!.approved).toBe(false);
  });
  it('does not persist or start admission for an unknown deployment or unavailable Temporal', async () => {
    const f = await fixture(); f.deployment.mockRejectedValueOnce(new Error('Unknown version'));
    await expect(f.controller.start(f.admission)).rejects.toThrow('Unknown version'); expect(f.store.row).toBeNull(); expect(f.start).not.toHaveBeenCalled();
    f.deployment.mockResolvedValueOnce({ workerDeploymentVersionInfo: { deploymentVersion: { deploymentName: release.deploymentName, buildId: 'unknown' } } });
    await expect(f.controller.start(f.admission)).rejects.toThrow('UNKNOWN_WORKER_DEPLOYMENT_VERSION'); expect(f.store.row).toBeNull();
  });
  it('starts one pinned execution and reuses the exact run on repeat', async () => {
    const f = await fixture(); const first = await f.controller.start(f.admission), repeat = await f.controller.start(f.admission);
    expect(first).toEqual(repeat); expect(f.start).toHaveBeenCalledOnce(); expect(f.start.mock.calls[0]![1]).toMatchObject({ versioningOverride: { pinnedTo: { deploymentName: release.deploymentName, buildId: release.buildId } } });
  });
  it('blocks altered admissions, unknown intents and cross-repository requests', async () => {
    const f = await fixture(); await expect(f.controller.start({ ...f.admission, actionId: 'e'.repeat(64) })).rejects.toThrow('NO_MATCHING_INTENT');
    await expect(f.controller.start({ ...f.admission, input: { ...f.admission.input, repository: 'other/repo' } })).rejects.toThrow('REPOSITORY_MISMATCH');
    await f.controller.start(f.admission); await expect(f.controller.start({ ...f.admission, policyHash: 'f'.repeat(64) })).rejects.toThrow('ADMISSION_CONFLICT');
  });
  it('reconciles a lost Temporal start receipt by checking the recorded input binding', async () => {
    const f = await fixture(); await f.controller.start(f.admission); f.store.row!.runId = null;
    f.start.mockRejectedValueOnce(new WorkflowExecutionAlreadyStartedError('duplicate', 'existing', 'factoryExecution'));
    const result = await f.controller.start(f.admission); expect(result.runId).toBe(f.handle.firstExecutionRunId);
  });
  it('blocks a name collision with different immutable input', async () => {
    const f = await fixture(); await f.controller.start(f.admission); f.store.row!.runId = null;
    f.start.mockRejectedValueOnce(new WorkflowExecutionAlreadyStartedError('duplicate', 'existing', 'factoryExecution'));
    f.handle.fetchHistory = async () => ({ events: [{ workflowExecutionStartedEventAttributes: { input: { payloads: [{}, { data: Buffer.from('"forged"') }] } } }] });
    await expect(f.controller.start(f.admission)).rejects.toThrow('WORKFLOW_BINDING_CONFLICT');
  });
  it('rejects a forged actor, stale approval and changed task before execution', async () => {
    const f = await fixture(); await f.controller.start(f.admission); const row = f.store.row!;
    await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('APPROVAL_REQUIRED');
    await expect(f.controller.gate(f.result.executionId, row.binding, 'attacker', true)).rejects.toThrow('ACTOR_NOT_AUTHORIZED');
    await expect(f.controller.gate(f.result.executionId, 'f'.repeat(64), 'maintainer', true)).rejects.toThrow('STALE_APPROVAL');
    await f.controller.gate(f.result.executionId, row.binding, 'maintainer', true); await expect(f.controller.authorize(row.snapshot, row.binding)).resolves.toBeTruthy();
    f.github.state.issues[0]!.body += '\nChanged scope'; await expect(f.controller.authorize(row.snapshot, row.binding)).resolves.toBeTruthy();
    f.github.state.issues[0]!.state = 'closed'; await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('DELEGATION_REVOKED');
  });
  it('preserves a retained old release, but blocks unreviewed release/config/base changes', async () => {
    const f = await fixture(false); await f.controller.start(f.admission); const row = f.store.row!;
    f.repo.release = { ...release, buildId: 'v2' };
    await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('STALE_SNAPSHOT');
    Object.assign(f.repo, { retainedReleases: [release] }); await expect(f.controller.authorize(row.snapshot, row.binding)).resolves.toBeTruthy();
    f.cfg.execution.maxRetries++; await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('STALE_SNAPSHOT'); f.cfg.execution.maxRetries--;
    f.repo.baseSha = async () => 'e'.repeat(40); await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('STALE_SNAPSHOT');
  });
  it('keeps a run whose default branch only moved forward, but not after a rewrite or on a frozen base ref', async () => {
    const f = await fixture(false); await f.controller.start(f.admission); const row = f.store.row!;
    f.repo.baseSha = async () => 'e'.repeat(40);
    f.repo.baseContains = async sha => sha === row.snapshot.baseSha; await expect(f.controller.authorize(row.snapshot, row.binding)).resolves.toBeTruthy();
    f.repo.baseContains = async () => false; await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('STALE_SNAPSHOT');
    f.repo.baseContains = async () => true; f.cfg.execution.maxRetries++;
    await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('STALE_SNAPSHOT'); f.cfg.execution.maxRetries--;
    const canary = await fixture(false); canary.repo.baseRef = 'test/temporal-rc'; await canary.controller.start(canary.admission);
    const frozen = canary.store.row!; expect(frozen.snapshot.baseRef).toBe('test/temporal-rc');
    await expect(canary.controller.authorize(frozen.snapshot, frozen.binding)).resolves.toBeTruthy();
    canary.repo.baseSha = async () => 'e'.repeat(40); canary.repo.baseContains = async () => true;
    await expect(canary.controller.authorize(frozen.snapshot, frozen.binding)).rejects.toThrow('STALE_SNAPSHOT');
  });
  it('revokes approval and preserves cancellation independently of wake-up signal delivery', async () => {
    const f = await fixture(); await f.controller.start(f.admission); const row = f.store.row!;
    await f.controller.gate(f.result.executionId, row.binding, 'maintainer', true); await f.controller.gate(f.result.executionId, row.binding, 'maintainer', false);
    expect(await f.controller.gateApproved(row.snapshot, row.binding)).toBe(false); await f.controller.cancel(f.result.executionId);
    await expect(f.controller.authorize(row.snapshot, row.binding)).rejects.toThrow('UNKNOWN_OR_CANCELLED_RUN');
    f.status('COMPLETED'); expect((await f.controller.observations([f.result.executionId]))[0]!.status).toBe('cancelled');
  });
});
describe('durable result outbox', () => {
  it.each([['passed', 'success'], ['failed', 'blocked'], ['unsupported', 'blocked']] as const)('publishes original blocked code after %s independent validation as %s', async (status, expected) => {
    const f=await fixture(false,true),plan=defaultValidationPlan();f.repo.validationPlan=async()=>plan;
    await f.controller.start(f.admission);const row=f.store.row!;
    const artifact:CodingArtifact={contractVersion:'3.0',baseSha:row.snapshot.baseSha,result:{contractVersion:'2.0',executionId:f.admission.input.executionId,taskId:`github:${f.github.repository}#1`,taskVersion:f.admission.input.taskVersion,status:'blocked',summary:'Implementation exists; manual acceptance remains open',artifacts:[],error:null},changes:[{path:'result.txt',content:'eA==',mode:'100644'}]};
    const report=reportFor(artifact,plan,status),poll=vi.fn(async()=>({artifact,validation:report})),publish=vi.fn(async()=>({url:'https://github.com/owner/target/pull/3'}));
    f.repo.coding={executor:{poll,cancel:async()=>{}},publish};
    const result=(await f.controller.executeCoding(row.snapshot,row.binding))!;expect(result.status).toBe(expected);
    expect(result.summary).toContain(`Original model status: blocked. Independent automated validation: ${status}.`);
    expect(await f.controller.executeCoding(row.snapshot,row.binding)).toEqual(result);expect(poll).toHaveBeenCalledOnce();
    const final=await f.controller.publish(row.snapshot,row.binding,result);expect(final.status).toBe(expected);expect(final.artifacts[0]).toBe('https://github.com/owner/target/pull/3');
    expect(publish).toHaveBeenCalledWith(row.snapshot,row.binding,artifact,row.createdAt,report);expect(f.store.codingArtifact?.result.status).toBe('blocked');
    expect(await f.controller.publish(row.snapshot,row.binding,result)).toEqual(final);expect(publish).toHaveBeenCalledOnce();
  });
  it('keeps a run blocked that stopped at a protected path, although its validation passed (controla#123)', async () => {
    const f=await fixture(false,true),plan=defaultValidationPlan();f.repo.validationPlan=async()=>plan;
    await f.controller.start(f.admission);const row=f.store.row!;
    const artifact:CodingArtifact={contractVersion:'3.0',baseSha:row.snapshot.baseSha,result:{contractVersion:'2.0',executionId:f.admission.input.executionId,taskId:`github:${f.github.repository}#1`,taskVersion:f.admission.input.taskVersion,status:'blocked',summary:'Blocker: the CI job must go in .github/workflows/test.yml, and I am not allowed to edit .github/.',artifacts:[],error:null},changes:[{path:'result.txt',content:'eA==',mode:'100644'}]};
    f.repo.coding={executor:{poll:async()=>({artifact,validation:reportFor(artifact,plan,'passed')}),cancel:async()=>{}},publish:vi.fn(async()=>({url:'https://github.com/owner/target/pull/3'}))};
    expect((await f.controller.executeCoding(row.snapshot,row.binding))!.status).toBe('blocked');
  });
  it('blocks missing independent evidence before storing or publishing new-mode code', async()=>{
    const f=await fixture(false,true);f.repo.validationPlan=async()=>defaultValidationPlan();await f.controller.start(f.admission);const row=f.store.row!;
    const artifact:CodingArtifact={contractVersion:'3.0',baseSha:row.snapshot.baseSha,result:{contractVersion:'2.0',executionId:f.admission.input.executionId,taskId:`github:${f.github.repository}#1`,taskVersion:f.admission.input.taskVersion,status:'success',summary:'Code',artifacts:[],error:null},changes:[{path:'result.txt',content:'eA==',mode:'100644'}]};
    f.repo.coding={executor:{poll:async()=>({artifact}),cancel:async()=>{}},publish:vi.fn()};
    await expect(f.controller.executeCoding(row.snapshot,row.binding)).rejects.toThrow('VALIDATION_REPORT_REQUIRED');expect(f.store.codingArtifact).toBeNull();expect(f.repo.coding.publish).not.toHaveBeenCalled();
  });
  it('reports which validation checks failed with a blocked result, and nothing extra otherwise', async () => {
    const f = await fixture(false, true), plan = defaultValidationPlan(); f.repo.validationPlan = async () => plan;
    await f.controller.start(f.admission); const row = f.store.row!, id = f.admission.input.executionId;
    const artifact: CodingArtifact = { contractVersion: '3.0', baseSha: row.snapshot.baseSha, result: { contractVersion: '2.0', executionId: id, taskId: `github:${f.github.repository}#1`,
      taskVersion: f.admission.input.taskVersion, status: 'success', summary: 'Code', artifacts: [], error: null }, changes: [{ path: 'result.txt', content: 'eA==', mode: '100644' }] };
    f.store.validationState = reportFor(artifact, plan, 'failed', 4711);
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('validation');
    row.result = { ...f.result, status: 'blocked' }; row.terminal = true; f.status('COMPLETED');
    expect((await f.controller.observations([id]))[0]!.validation).toEqual({ status: 'failed', reason: 'CHECK_FAILED', runId: 4711, failed: [{ name: 'test', exitCode: 1 }] });
    row.result = { ...f.result, status: 'success' };
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('validation');
  });
  it('reports the model router\'s stored decision of a coding run, and nothing when it was not routed', async () => {
    const f = await fixture(false, true); await f.controller.start(f.admission); const id = f.admission.input.executionId;
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('route');
    f.store.routeReceipt = { route: null, agent: null };
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('route');
    const record = { used: true, purpose: 'coding', choice: 'opus-high', confidence: 0.82, model: 'typesafe/jev-1.14' }, agent = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' };
    f.store.routeReceipt = { route: record, agent };
    expect((await f.controller.observations([id]))[0]!.route).toEqual({ record, agent });
    f.store.routeReceipt = { route: { used: 'maybe' }, agent };
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('route');
  });
  it('reports the recorded token usage of a run, and leaves it out when none is stored or the store fails', async () => {
    const f = await fixture(false, true); await f.controller.start(f.admission); const id = f.admission.input.executionId;
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('usage');
    f.store.usageRecord = { record: { executionId: id, costUsd: 2 }, billing: 'subscription' };
    expect((await f.controller.observations([id]))[0]).toMatchObject({ usage: { executionId: id, costUsd: 2 }, billing: 'subscription' });
    f.store.usageRecord = 'broken';
    expect((await f.controller.observations([id]))[0]).not.toHaveProperty('usage');
  });
  it('persists a correlated coding artifact, publishes a draft result and reuses it after restart', async () => {
    const f = await fixture(true, true); await f.controller.start(f.admission); const row = f.store.row!;
    const artifact: CodingArtifact = { contractVersion: '3.0', baseSha: row.snapshot.baseSha,
      result: { contractVersion: '2.0', executionId: f.admission.input.executionId, taskId: `github:${f.github.repository}#1`, taskVersion: f.admission.input.taskVersion,
        status: 'success', summary: 'Implemented and tested', artifacts: [], error: null }, changes: [{ path: 'result.txt', content: 'eA==', mode: '100644' }] };
    const poll = vi.fn(async () => ({ artifact })), publish = vi.fn(async () => ({ url: 'https://github.com/owner/target/pull/3' }));
    Object.assign(f.repo, { coding: { executor: { poll, cancel: vi.fn(async () => {}) }, publish } });
    await expect(f.controller.executeCoding(row.snapshot, row.binding)).rejects.toThrow('APPROVAL_REQUIRED');
    await f.controller.gate(f.result.executionId, row.binding, 'maintainer', true);
    const result = (await f.controller.executeCoding(row.snapshot, row.binding))!;
    expect(await f.controller.executeCoding(row.snapshot, row.binding)).toEqual(result); expect(poll).toHaveBeenCalledOnce();
    await expect(f.controller.publish(row.snapshot, row.binding, { ...result, summary: 'forged' })).rejects.toThrow('RESULT_CONFLICT');
    const final = await f.controller.publish(row.snapshot, row.binding, result); expect(final.artifacts).toEqual(['https://github.com/owner/target/pull/3']);
    f.github.state.issues[0]!.body += '\nLater task change';
    expect(await f.controller.publish(row.snapshot, row.binding, result)).toEqual(final); expect(publish).toHaveBeenCalledOnce();
  });
  it('rejects an executor artifact belonging to a different base before persisting it', async () => {
    const f = await fixture(false, true); await f.controller.start(f.admission); const row = f.store.row!;
    Object.assign(f.repo, { coding: { executor: { poll: async () => ({ artifact: { baseSha: 'f'.repeat(40), result: {} } }) } } });
    await expect(f.controller.executeCoding(row.snapshot, row.binding)).rejects.toThrow('UNRELATED_EXECUTOR_ARTIFACT'); expect(f.store.codingArtifact).toBeNull();
  });
  it('reconciles after GitHub accepted a write but its response was lost', async () => {
    const f = await fixture(false); await f.controller.start(f.admission); const row = f.store.row!;
    const original = f.github.writeEvent.bind(f.github); let lose = true;
    vi.spyOn(f.github, 'writeEvent').mockImplementation(async (issue, event) => { await original(issue, event); if (event.data.type === 'result' && lose) { lose = false; throw new Error('lost response'); } });
    await expect(f.controller.publish(row.snapshot, row.binding, f.result)).rejects.toThrow('lost response');
    expect(await f.controller.publish(row.snapshot, row.binding, f.result)).toEqual(f.result);
    expect((f.github.state.comments.get(1) ?? []).filter(c => c.body.includes('Verified result'))).toHaveLength(1);
    f.github.state.issues[0]!.body += '\nLater changed task';
    expect(await f.controller.publish(row.snapshot, row.binding, f.result)).toEqual(f.result);
  });
  it('does not blindly repeat an uncertain publication without evidence', async () => {
    const f = await fixture(false); await f.controller.start(f.admission); const row = f.store.row!;
    vi.spyOn(f.github, 'writeEvent').mockRejectedValue(new Error('uncertain request'));
    await expect(f.controller.publish(row.snapshot, row.binding, f.result)).rejects.toThrow('uncertain request');
    await expect(f.controller.publish(row.snapshot, row.binding, f.result)).rejects.toThrow('PUBLICATION_UNCERTAIN');
  });
  it('serializes concurrent publications and rejects unrelated or conflicting results', async () => {
    const f = await fixture(false); await f.controller.start(f.admission); const row = f.store.row!;
    await Promise.all([f.controller.publish(row.snapshot, row.binding, f.result), f.controller.publish(row.snapshot, row.binding, f.result)]);
    expect((f.github.state.comments.get(1) ?? []).filter(c => c.body.includes('Verified result'))).toHaveLength(1);
    await expect(f.controller.publish(row.snapshot, row.binding, { ...f.result, summary: 'conflict' })).rejects.toThrow('RESULT_CONFLICT');
    await expect(f.controller.publish(row.snapshot, row.binding, { ...f.result, executionId: 'f'.repeat(32) })).rejects.toThrow('RESULT_MISMATCH');
  });
  it('correlates worker calls with the exact built release before broker access', async () => {
    const f = await fixture(false); await f.controller.start(f.admission); const row = f.store.row!, broker = vi.fn(async () => true);
    const activities = createActivities({ release, bundlePath: '/unused', harnessEntrypoint: '/unused', harnessEntrypointHash: 'a'.repeat(64) }, broker);
    expect(await activities.gateApproved(row.snapshot, row.binding)).toBe(true); await activities.authorize(row.snapshot, row.binding);
    await expect(activities.authorize({ ...row.snapshot, release: { ...release, buildId: 'forged' } }, row.binding)).rejects.toThrow('WORKER_RELEASE_MISMATCH');
    expect(hash(row.snapshot)).toBe(row.binding);
  });
});

describe('why a run failed (software-factory#93)', () => {
  it('names the code a failed workflow ended with instead of a generic failure', async () => {
    const f = await fixture(false); await f.controller.start(f.admission);
    const failure = Object.assign(new Error('Workflow execution failed'), { cause: Object.assign(new Error('Activity task failed'), { cause: new Error('STALE_SNAPSHOT') }) });
    Object.assign(f.handle, { result: async () => { throw failure; } }); f.status('FAILED');
    const observed = (await f.controller.observations([f.result.executionId]))[0]!;
    expect(observed.status).toBe('failed');
    expect(observed.result).toMatchObject({ status: 'failed', error: 'STALE_SNAPSHOT', artifacts: [] });
    expect(observed.result!.summary).toContain('stopped before a result was committed (STALE_SNAPSHOT)');
  });
  it('says when the executor was never dispatched', async () => {
    const f = await fixture(false); await f.controller.start(f.admission);
    Object.assign(f.handle, { result: async () => { throw Object.assign(new Error('failed'), { cause: new Error('EXECUTOR_WRAPPER_RELEASE_MISMATCH') }); } }); f.status('FAILED');
    const observed = (await f.controller.observations([f.result.executionId]))[0]!;
    expect(observed.result!.summary).toMatch(/^dispatch_failed: the executor run was not dispatched \(EXECUTOR_WRAPPER_RELEASE_MISMATCH\)/);
    expect(observed.result!.error).toBe('EXECUTOR_WRAPPER_RELEASE_MISMATCH');
  });
  it('keeps a committed result and reports timeouts and unknown failures by status', async () => {
    expect(await workflowFailure({ result: async () => { throw new Error('private text'); } }, 'failed')).toBe('WORKFLOW_FAILED');
    expect(await workflowFailure({ result: async () => null }, 'timed_out')).toBe('WORKFLOW_TIMED_OUT');
    const f = await fixture(false); await f.controller.start(f.admission);
    f.store.row!.result = f.result; f.status('FAILED');
    expect((await f.controller.observations([f.result.executionId]))[0]!.result).toEqual(f.result);
  });
  it('refuses a start before the intent when the executor workflow pins another release', async () => {
    const f = await fixture(false, true);
    const wrapper = vi.fn(async (): Promise<string | null> => executorWrapper('0'.repeat(40), release.harnessSha));
    Object.assign(f.repo, { executorWrapper: wrapper, coding: { executor: { poll: vi.fn(), cancel: vi.fn() }, publish: vi.fn() } });
    await expect(f.controller.preflight(1)).rejects.toMatchObject({ code: 'EXECUTOR_WRAPPER_RELEASE_MISMATCH' });
    wrapper.mockResolvedValue(null);
    await expect(f.controller.preflight(1)).rejects.toMatchObject({ code: 'EXECUTOR_WRAPPER_RELEASE_MISMATCH' });
    wrapper.mockResolvedValue(executorWrapper(release.factorySha, release.harnessSha));
    await expect(f.controller.preflight(1)).resolves.toBeUndefined();
    f.cfg.workers.coding = false; wrapper.mockResolvedValue(null);
    await expect(f.controller.preflight(1)).resolves.toBeUndefined();
  });
  it('admits a start on the previous release when the repository wrapper pins it and the host is pinned to the new one (software-factory#894)', async () => {
    const f = await fixture(false, true);
    const previous = { ...release, factorySha: '1'.repeat(40), taskQueue: 'runtime-worker-previous' };
    const wrapper = vi.fn(async (): Promise<string | null> => executorWrapper(previous.factorySha, release.harnessSha));
    Object.assign(f.repo, { executorWrapper: wrapper, coding: { executor: { poll: vi.fn(), cancel: vi.fn() }, publish: vi.fn() } });
    await expect(f.controller.preflight(1)).rejects.toMatchObject({ code: 'EXECUTOR_WRAPPER_RELEASE_MISMATCH' });
    Object.assign(f.repo, { retainedReleases: [previous] });
    await expect(f.controller.preflight(1)).resolves.toBeUndefined();
    await f.controller.start(f.admission);
    expect(f.store.row!.snapshot.release).toEqual(previous);
    wrapper.mockResolvedValue(executorWrapper(release.factorySha, release.harnessSha));
    expect(await f.controller.startRelease()).toEqual(release);
  });
});

it('authorizes a coding poll once and hands the executor that configuration (software-factory#93)', async () => {
  const f = await fixture(false, true); await f.controller.start(f.admission); const row = f.store.row!;
  const poll = vi.fn(async () => null); Object.assign(f.repo, { coding: { executor: { poll, cancel: vi.fn() }, publish: vi.fn() } });
  const config = vi.spyOn(f.repo, 'config');
  expect(await f.controller.executeCoding(row.snapshot, row.binding)).toBeNull();
  expect(config).toHaveBeenCalledOnce(); expect(poll).toHaveBeenCalledWith(row.snapshot, row.binding, f.cfg);
});

describe('a dispatch that outlives its worker request (software-factory#663)', () => {
  it('reads the GitHub state once per worker call, however many effects authorize', async () => {
    const f = await fixture(false, true); await f.controller.start(f.admission); const row = f.store.row!;
    const poll = vi.fn(async () => { for (let i = 0; i < 15; i++) await f.controller.authorize(row.snapshot, row.binding); return null; });
    Object.assign(f.repo, { coding: { executor: { poll, cancel: vi.fn() }, publish: vi.fn() } });
    const config = vi.spyOn(f.repo, 'config');
    expect(await f.controller.executeCoding(row.snapshot, row.binding)).toBeNull();
    expect(config).toHaveBeenCalledOnce();
  });
  it('dispatches nothing for a request the worker gave up on, and a retry creates at most one run', async () => {
    const f = await fixture(false, true); await f.controller.start(f.admission); const row = f.store.row!;
    const runs: string[] = [];
    // Like the executor: the run is found again when it exists; a dispatch authorizes first, so an abandoned request never reaches it.
    const poll = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      await f.controller.authorize(row.snapshot, row.binding);
      if (!runs.length) runs.push('dispatched');
      return null;
    });
    Object.assign(f.repo, { coding: { executor: { poll, cancel: vi.fn() }, publish: vi.fn() } });
    const gone = new AbortController(), first = f.controller.executeCoding(row.snapshot, row.binding, gone.signal);
    gone.abort();
    await expect(first).rejects.toThrow('WORKER_REQUEST_ABORTED');
    expect(runs).toHaveLength(0);
    for (let i = 0; i < 3; i++) await f.controller.executeCoding(row.snapshot, row.binding);
    expect(runs).toHaveLength(1);
  });
});

describe('ops audit log: the result of a run the ops agent ordered (software-factory#802)', () => {
  /** The stored run is marked as an ops rework (the Manager writes the marker into the intent); its binding follows. */
  async function opsRun(marker = 'urn:sf-ops-rework') {
    const f = await fixture(false, true); await f.controller.start(f.admission); const row = f.store.row!;
    row.snapshot.admission.input.contextReferences.push(marker, ...(marker === 'urn:sf-ops-rework' ? [`urn:sf-rework:${'9'.repeat(32)}`] : [])); row.binding = hash(row.snapshot);
    return { f, row };
  }
  const artifactOf = (f: Awaited<ReturnType<typeof fixture>>, summary: string): CodingArtifact => ({ contractVersion: '3.0', baseSha: f.store.row!.snapshot.baseSha,
    result: { contractVersion: '2.0', executionId: f.admission.input.executionId, taskId: `github:${f.github.repository}#1`, taskVersion: f.admission.input.taskVersion, status: 'success', summary, artifacts: [], error: null },
    changes: [{ path: 'src/a.ts', content: 'eA==', mode: '100644' }, { path: 'src/b.ts', content: null, mode: '100644' }] });
  it('records the published result with files, branch, replaced pull request, runtime, model and cost, the summary cut and marked untrusted', async () => {
    const { f, row } = await opsRun();
    vi.spyOn(f.controller, 'authorize').mockResolvedValue({} as never);
    const artifact = artifactOf(f, `Replace: ${'x'.repeat(1900)}`);
    f.store.codingArtifact = artifact;
    f.store.usageRecord = { record: { model: 'claude-test', costUsd: 1.25 }, billing: 'api' };
    f.repo.coding = { executor: { poll: vi.fn(), cancel: vi.fn() }, publish: vi.fn(async () => ({ url: 'https://github.com/owner/target/pull/9', number: 9, head: 'e'.repeat(40),
      audit: { branch: `sf/issue-1/${'f'.repeat(32)}`, mode: 'replaced' as const, replacedPullRequest: 4 } })) };
    const result = (f.controller as unknown as { codingResult(s: unknown, a: CodingArtifact, v: null): WorkerResult }).codingResult(row.snapshot, artifact, null);
    await f.controller.publish(row.snapshot, row.binding, result);
    expect(f.store.audit).toMatchObject([{ action: 'ops-run-result', repository: f.github.repository, issueNumber: 1, prNumber: 9, executionId: f.admission.input.executionId,
      details: { status: 'published', marker: 'urn:sf-ops-rework', newHead: 'e'.repeat(40), files: ['src/a.ts', 'src/b.ts'], branch: `sf/issue-1/${'f'.repeat(32)}`,
        pullRequest: { mode: 'replaced', number: 9, replacedNumber: 4 }, model: 'claude-test', costUsd: 1.25, minutes: expect.any(Number), runSummary: { untrusted: true } } }]);
    expect((f.store.audit[0]!.details.runSummary as { text: string }).text).toHaveLength(1500);
    expect(f.store.audit[0]!.summary).toContain('PR #4');
  });
  it.each([
    ['continued', undefined, 'Ops-Lauf hat neue Commits in PR #9 geschoben.'],
    ['replaced', 4, 'Ops-Lauf hat PR #9 als Ersatz für PR #4 veröffentlicht.'],
    ['opened', undefined, 'Ops-Lauf hat PR #9 neu geöffnet.'],
  ] as const)('words the published result as a whole sentence for mode %s', async (mode, replaced, text) => {
    const { f, row } = await opsRun();
    vi.spyOn(f.controller, 'authorize').mockResolvedValue({} as never);
    const artifact = artifactOf(f, 'done');
    f.store.codingArtifact = artifact;
    f.repo.coding = { executor: { poll: vi.fn(), cancel: vi.fn() }, publish: vi.fn(async () => ({ url: 'https://github.com/owner/target/pull/9', number: 9, head: 'e'.repeat(40),
      audit: { branch: `sf/issue-1/${'f'.repeat(32)}`, mode, replacedPullRequest: replaced ?? null } })) } as never;
    const result = (f.controller as unknown as { codingResult(s: unknown, a: CodingArtifact, v: null): WorkerResult }).codingResult(row.snapshot, artifact, null);
    await f.controller.publish(row.snapshot, row.binding, result);
    expect(f.store.audit[0]!.summary).toBe(text);
  });
  it('records a blocked result without a publication', async () => {
    const { f, row } = await opsRun('urn:sf-ops-run');
    vi.spyOn(f.controller, 'authorize').mockResolvedValue({} as never);
    f.store.codingArtifact = { ...artifactOf(f, 'Blocker: needs a decision'), result: { ...artifactOf(f, 'x').result, status: 'blocked', summary: 'Blocker: needs a decision' }, changes: [] };
    const result: WorkerResult = { ...f.result, status: 'blocked', summary: 'Blocker: needs a decision' };
    vi.spyOn(f.controller as unknown as { codingResult: () => WorkerResult }, 'codingResult').mockReturnValue(result);
    await f.controller.publish(row.snapshot, row.binding, result);
    expect(f.store.audit).toMatchObject([{ action: 'ops-run-result', prNumber: null, details: { status: 'blocked', marker: 'urn:sf-ops-run', files: [], pullRequest: null, runSummary: { untrusted: true, text: 'Blocker: needs a decision' } } }]);
  });
  it.each(['Action: wait\nChecks are still running.', 'Action: ask\nQuestion: A or B?'])('journals the own summary of a run that left the continued pull request unchanged (#974): %s', async summary => {
    const { f, row } = await opsRun('urn:sf-ops-run');
    vi.spyOn(f.controller, 'authorize').mockResolvedValue({} as never);
    const artifact = artifactOf(f, summary);
    f.store.codingArtifact = artifact;
    const publish = vi.fn(async () => { throw new NoChangesOnContinuation(); });
    f.repo.coding = { executor: { poll: vi.fn(), cancel: vi.fn() }, publish } as never;
    const result = (f.controller as unknown as { codingResult(s: unknown, a: CodingArtifact, v: null): WorkerResult }).codingResult(row.snapshot, artifact, null);
    const final = await f.controller.publish(row.snapshot, row.binding, result);
    expect(publish).toHaveBeenCalledOnce();
    expect(final.status).toBe('success'); expect(final.summary).toBe(result.summary); expect(final.summary).not.toContain('NO_CHANGES'); expect(final.artifacts).toEqual(result.artifacts);
    expect(opsActionOf(final.summary)).toBe(summary.slice(8, 12).trim());
    expect(f.store.audit).toMatchObject([{ details: { status: 'success', pullRequest: null, files: [], runSummary: { text: expect.stringContaining('Action:') } } }]);
  });
  describe('a change is published only with a valid decision (software-factory#1216)', () => {
    const block = (over: Record<string, string> = {}) => ['Fixed.', 'Decision:', ...Object.entries({ Rule: '1', 'Rule reason': 'free of charge and easy to reverse', Occasion: 'the @team test job timed out',
      'Options considered': '\n- raise the timeout\n- split the test', Choice: 'raise the timeout', Reason: 'smallest change', Cost: '0', Rollback: 'revert the commit', ...over }).map(([k, v]) => `${k}: ${v}`)].join('\n');
    async function published(summary: string, newPackages: string[] = []) {
      const { f, row } = await opsRun('urn:sf-ops-run');
      vi.spyOn(f.controller, 'authorize').mockResolvedValue({} as never);
      const artifact = artifactOf(f, summary), order: string[] = [];
      f.store.codingArtifact = artifact;
      f.repo.coding = { executor: { poll: vi.fn(), cancel: vi.fn() }, publish: vi.fn(async (...args: unknown[]) => {
        await (args[5] as PublicationGate)({ newPackages, pullRequest: null });
        order.push(f.store.audit.map(e => e.action).join());
        return { url: 'https://github.com/owner/target/pull/9', number: 9, head: 'e'.repeat(40), audit: { branch: 'b', mode: 'opened' as const, replacedPullRequest: null } };
      }) } as never;
      const result = (f.controller as unknown as { codingResult(s: unknown, a: CodingArtifact, v: null): WorkerResult }).codingResult(row.snapshot, artifact, null);
      const final = await f.controller.publish(row.snapshot, row.binding, result);
      await f.controller.publish(row.snapshot, row.binding, result);
      const reports = f.github.state.comments.get(1)!.filter(c => c.body.startsWith('<!-- sf:ops-decision -->'));
      return { f, final, order, reports };
    }
    it('rule 1: writes the entry before publishing, publishes and reports once on the task with everything of rule 4', async () => {
      const { f, final, order, reports } = await published(block());
      expect(order).toEqual(['ops-decision']);
      expect(final.artifacts).toContain('https://github.com/owner/target/pull/9');
      expect(f.store.audit.filter(e => e.action === 'ops-decision')).toMatchObject([{ issueNumber: 1, details: { kind: 'decision', rule: 1, costEur: 0 } }]);
      expect(reports).toHaveLength(1);
      for (const part of ['**Ursache:**', 'test job timed out', 'https://github.com/owner/target/pull/9', '> raise the timeout', '**Rückweg:**', 'revert the commit', '**Weitere Optionen:**', '> - split the test',
        'Regel 1', 'free of charge and easy to reverse', 'mit `Veto` beginnt']) expect(reports[0]!.body).toContain(part);
      expect(reports[0]!.body).not.toContain('@team');
      expect([...f.store.claims]).toContainEqual([`ops-decision-pr:${f.admission.input.executionId}:1`, 9]);
    });
    it.each([
      ['no block', 'Fixed.', [], 'missing'],
      ['an unclear rule', block({ Rule: 'unclear' }), [], 'incomplete'],
      ['rule 1 with a cost above 0', block({ Cost: '12 EUR' }), [], 'cost'],
      ['a new package built in as the solution', block(), ['left-pad'], 'package'],
      ['a new package named as rule 3 but built in', block({ Rule: '3' }), ['left-pad'], 'rule3'],
    ])('publishes nothing with %s', async (_name, summary, packages, problem) => {
      const { f, final, order, reports } = await published(summary, packages);
      expect(order).toEqual([]); expect(reports).toEqual([]);
      expect(final.status).toBe('blocked'); expect(final.artifacts).toContain(`urn:sf-ops-decision-refused:${problem}`);
      expect(f.store.audit.filter(e => e.action === 'ops-decision')).toEqual([]);
      expect(f.store.audit.filter(e => e.action === 'order-failed')).toMatchObject([{ details: { kind: 'decision', problem } }]);
    });
  });
  it('records a run that was lost or timed out', async () => {
    for (const [workflow, status] of [['FAILED', 'lost'], ['TIMED_OUT', 'timed_out']] as const) {
      const { f, row } = await opsRun('urn:sf-ops-run');
      Object.assign(f.handle, { result: async () => { throw new Error('x'); } }); f.status(workflow);
      await f.controller.observations([f.result.executionId]); await f.controller.observations([f.result.executionId]);
      expect(f.store.audit).toMatchObject([{ action: 'ops-run-result', executionId: row.snapshot.admission.input.executionId, details: { status, runSummary: null, files: [], pullRequest: null } }, expect.anything()]);
    }
  });
  it('names the reason of a run that ended without a result', async () => {
    const { f, row } = await opsRun('urn:sf-ops-run');
    Object.assign(f.handle, { result: async () => { throw new Error('WORKFLOW_FAILED'); } }); f.status('FAILED');
    await f.controller.observations([f.result.executionId]);
    expect(f.store.audit).toMatchObject([{ action: 'ops-run-result', executionId: row.snapshot.admission.input.executionId, summary: 'Ops-Lauf endete ohne Ergebnis (WORKFLOW_FAILED).',
      details: { status: 'lost', error: { code: 'WORKFLOW_FAILED', summary: { untrusted: true, text: expect.stringContaining('WORKFLOW_FAILED') } } } }]);
  });
  it('names the error code of a failed result', async () => {
    const { f, row } = await opsRun('urn:sf-ops-run');
    vi.spyOn(f.controller, 'authorize').mockResolvedValue({} as never);
    const result: WorkerResult = { ...f.result, status: 'failed', summary: 'The run broke', error: 'EXECUTION_BRANCH_MOVED' };
    vi.spyOn(f.controller as unknown as { codingResult: () => WorkerResult }, 'codingResult').mockReturnValue(result);
    f.store.codingArtifact = { ...artifactOf(f, 'x'), changes: [] };
    await f.controller.publish(row.snapshot, row.binding, result);
    expect(f.store.audit).toMatchObject([{ summary: 'Ops-Lauf endete mit Status failed (EXECUTION_BRANCH_MOVED).', details: { status: 'failed', error: { code: 'EXECUTION_BRANCH_MOVED' } } }]);
  });
  it('records nothing for a run the ops agent did not order, and a failed audit write does not fail the publication', async () => {
    const plain = await fixture(false, true); await plain.controller.start(plain.admission);
    Object.assign(plain.handle, { result: async () => { throw new Error('x'); } }); plain.status('FAILED');
    await plain.controller.observations([plain.result.executionId]);
    expect(plain.store.audit).toEqual([]);
    const { f, row } = await opsRun();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    f.store.auditFails = true; Object.assign(f.handle, { result: async () => { throw new Error('x'); } }); f.status('FAILED');
    const observed = (await f.controller.observations([row.snapshot.admission.input.executionId]))[0]!;
    expect(observed.status).toBe('failed');
    expect(log.mock.calls.map(c => String(c[0]))).toContain(JSON.stringify({ event: 'factory-ops-audit-failed', code: 'AUDIT_NOT_WRITTEN', repository: f.github.repository, action: 'ops-run-result' }));
    log.mockRestore();
  });
});
