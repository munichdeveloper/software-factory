import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { codingExecutionSchema } from '../src/runtime/coding-contract.js';
import { logExcerpt, capturedLog, materializeCodingArtifact, runCodingValidation, runnerDockerHost, spawnCaptured } from '../src/runtime/validation.js';
import { bindValidation, defaultValidationPlan, logCutMarker, validationPlanSchema } from '../src/runtime/validation-contract.js';
import type { CodingArtifact } from '../src/workers/coding.js';
import { reportFor } from './validation-fixtures.js';
const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) { if (dirname(path) !== resolve(tmpdir()) || !basename(path).startsWith('sf-validation-')) throw new Error('Unsafe fixture cleanup'); await rm(path, { recursive: true, force: true }); } });
async function fixture() {
  const root = await mkdtemp(join(resolve(tmpdir()), 'sf-validation-')); directories.push(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', `core.hooksPath=${root}/.git/no-hooks`, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q'); await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node test.mjs', build: 'node build.mjs' } }));
  await writeFile(join(root, 'package-lock.json'), '{}'); await writeFile(join(root, 'source.txt'), 'base'); git('add', '.'); git('commit', '-qm', 'base');
  const sha = git('rev-parse', 'HEAD');
  const artifact: CodingArtifact = { contractVersion: '3.0', baseSha: sha, result: { contractVersion: '2.0', executionId: 'a'.repeat(32), taskId: 'github:owner/target#1', taskVersion: 'b'.repeat(64), status: 'blocked', summary: 'Implementation ready; human acceptance remains open.', artifacts: [], error: null }, changes: [{ path: 'source.txt', mode: '100644', content: Buffer.from('implemented').toString('base64') }] };
  const request = codingExecutionSchema.parse({ contractVersion: '3.0', executionId: artifact.result.executionId, worker: 'codex', task: { id: artifact.result.taskId, version: artifact.result.taskVersion, description: 'Implement task', acceptanceCriteria: ['Tests pass'], contextReferences: [] }, baseSha: sha, allowedActions: ['edit_workspace', 'run_commands'], model: 'test-model', effort: 'high', limits: { timeoutMinutes: 5, maxFiles: 100, maxPatchBytes: 5000000 } });
  return { root, git, artifact, request };
}
it('validates a blocked implementation without changing its original result and passes only real required stages', async () => {
  const f = await fixture(), plan = defaultValidationPlan(); const original = JSON.stringify(f.artifact.result);
  await materializeCodingArtifact(f.root, f.artifact, f.request); const commands: string[] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 12, hosted: false,
    command: async (name, _args, _seconds, environment) => { commands.push(name); expect(environment).toEqual({ CI: 'true', COMPOSE_PROJECT_NAME: 'sf-validation-12' }); return 0; } });
  expect(report.status).toBe('passed'); expect(commands).toEqual(['install', 'test', 'build']); expect(JSON.stringify(f.artifact.result)).toBe(original);
  expect(bindValidation(report, f.artifact, plan, 12)).toEqual(report); expect(await readFile(join(f.root, 'source.txt'), 'utf8')).toBe('implemented');
});
it('preserves failed checks, still attempts independent stages and always tears down the isolated Docker project', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ profile: 'npm-docker', composeProjectPrefix: 'application-ci' }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const commands: string[] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 15, hosted: true,
    command: async (name, args, _seconds, env) => { commands.push(name); expect(env.COMPOSE_PROJECT_NAME).toBe('application-ci-15'); if (name === 'docker-start') { expect(args).toContain('--project-name'); return 1; } return name === 'test' ? 1 : 0; } });
  expect(report.status).toBe('failed'); expect(commands).toEqual(['install', 'test', 'build', 'compose-config', 'docker-start', 'docker-stop']);
  expect(report.checks.find(c => c.name === 'docker-stop')?.status).toBe('passed');
});
it('never reports a passing artifact after a command changes source, even if every command exits zero', async () => {
  const f = await fixture(); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: defaultValidationPlan(), workflowRunId: 12, hosted: false,
    command: async name => { if (name === 'build') await writeFile(join(f.root, 'source.txt'), 'untested replacement'); return 0; } });
  expect(report.status).toBe('failed'); expect(report.reason).toBe('SOURCE_CHANGED'); expect(report.workspaceUnchanged).toBe(false);
});
it('rejects foreign artifacts, dirty bases and protected changes before running target commands', async () => {
  const f = await fixture(); await expect(materializeCodingArtifact(f.root, { ...f.artifact, baseSha: 'f'.repeat(40) }, f.request)).rejects.toThrow('UNRELATED');
  await expect(materializeCodingArtifact(f.root, { ...f.artifact, changes: [{ path: '.github/software-factory.validation.json', mode: '100644', content: 'eA==' }] }, f.request)).rejects.toThrow('Protected');
  await writeFile(join(f.root, 'source.txt'), 'uncommitted'); await expect(materializeCodingArtifact(f.root, f.artifact, f.request)).rejects.toThrow('VALIDATION_BASE_MISMATCH');
});
it.skipIf(process.platform === 'win32')('rejects symlink destinations without writing through them', async () => {
  const f = await fixture(), outside = await mkdtemp(join(resolve(tmpdir()), 'sf-validation-')); directories.push(outside);
  await symlink(outside, join(f.root, 'link')); f.git('add', '.'); f.git('commit', '-qm', 'link'); f.artifact.baseSha = f.git('rev-parse', 'HEAD'); f.request.baseSha = f.artifact.baseSha;
  f.artifact.changes = [{ path: 'link/file.txt', mode: '100644', content: 'eA==' }]; await expect(materializeCodingArtifact(f.root, f.artifact, f.request)).rejects.toThrow('NON_REGULAR');
});
it('hands the validation account only the loopback Docker daemon of a runner pool slot', () => {
  expect(runnerDockerHost({ DOCKER_HOST: 'tcp://127.0.0.1:2375' })).toBe('tcp://127.0.0.1:2375');
  // A hosted runner names no daemon: its validation account uses the default socket.
  expect(runnerDockerHost({})).toBeUndefined();
  for (const other of ['', 'tcp://10.0.0.5:2375', 'tcp://127.0.0.1:2375/extra', 'tcp://127.0.0.1:0', 'tcp://localhost:2375', 'unix:///var/run/docker.sock',
    'ssh://deploy@host', 'tcp://127.0.0.1:2375 --tlsverify', 'tcp://127.0.0.1:2375\nOPENAI_API_KEY=x']) expect(runnerDockerHost({ DOCKER_HOST: other })).toBeUndefined();
});
it('rejects credential/control environment injection, production-like Compose names and forged validation evidence', async () => {
  for (const key of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'NODE_OPTIONS', 'PATH', 'DOCKER_HOST', 'COMPOSE_PROJECT_NAME']) expect(() => validationPlanSchema.parse({ environment: { [key]: 'untrusted' } })).toThrow();
  expect(() => validationPlanSchema.parse({ composeProjectPrefix: 'production' })).toThrow();
  const f = await fixture(), plan = defaultValidationPlan(), report = reportFor(f.artifact, plan);
  for (const changed of [{ artifactHash: 'c'.repeat(64) }, { planHash: 'd'.repeat(64) }, { workflowRunId: 13 }, { sourceRunId: 13 }]) expect(() => bindValidation({ ...report, ...changed }, f.artifact, plan, 12)).toThrow('UNRELATED');
  expect(() => bindValidation({ ...report, checks: report.checks.filter(c => c.name !== 'build') }, f.artifact, plan)).toThrow('INCONSISTENT');
  expect(() => bindValidation({ ...report, modelSecretPresent: true } as unknown as typeof report, f.artifact, plan)).toThrow();
});
it('validates a Maven project with validate, package and verify, preferring its executable wrapper', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ profile: 'maven', javaVersion: '17', timeoutMinutes: 30 });
  await writeFile(join(f.root, 'pom.xml'), '<project/>'); f.git('add', '.'); f.git('commit', '-qm', 'maven');
  f.artifact.baseSha = f.request.baseSha = f.git('rev-parse', 'HEAD'); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const calls: string[][] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 21, hosted: true,
    command: async (name, args) => { calls.push([name, ...args]); return 0; } });
  expect(calls.map(c => c[0])).toEqual(['install', 'build', 'test']);
  expect(calls.map(c => c.slice(1).join(' '))).toEqual(['mvn --batch-mode --no-transfer-progress validate',
    'mvn --batch-mode --no-transfer-progress -DskipTests package', 'mvn --batch-mode --no-transfer-progress verify']);
  expect(report.status).toBe('passed'); expect(bindValidation(report, f.artifact, plan, 21)).toEqual(report);

  await writeFile(join(f.root, 'mvnw'), '#!/bin/sh\n'); execFileSync('chmod', ['+x', join(f.root, 'mvnw')]); f.git('add', '.'); f.git('commit', '-qm', 'wrapper');
  f.artifact.baseSha = f.request.baseSha = f.git('rev-parse', 'HEAD'); calls.length = 0;
  await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 22, hosted: true, command: async (name, args) => { calls.push([name, ...args]); return 0; } });
  expect(calls.every(c => c[1] === './mvnw')).toBe(true);
});
it('does not pass a Maven project whose tests fail or that has no POM, and keeps javaVersion to Maven', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ profile: 'maven' }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  expect((await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 23, hosted: true, command: async () => 0 })).status).toBe('unsupported');
  await writeFile(join(f.root, 'pom.xml'), '<project/>');
  const failed = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 24, hosted: true, command: async name => name === 'test' ? 1 : 0 });
  expect(failed.status).toBe('failed'); expect(failed.reason).toBe('CHECK_FAILED');
  // A report that claims a pass without verify is not accepted.
  const forged = { ...failed, status: 'passed' as const, reason: 'CHECKS_COMPLETED' as const, checks: failed.checks.filter(c => c.name !== 'test') };
  expect(() => bindValidation(forged, f.artifact, plan, 24)).toThrow('INCONSISTENT_VALIDATION_REPORT');
  expect(() => validationPlanSchema.parse({ profile: 'npm', javaVersion: '21' })).toThrow();
  expect(() => validationPlanSchema.parse({ profile: 'maven', javaVersion: '11' })).toThrow();
});
it('gives every check step the rest of the plan time, so a step may run longer than 300 seconds', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ profile: 'npm-docker', composeProjectPrefix: 'application-ci', timeoutMinutes: 20 }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const limits = new Map<string, number>();
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 25, hosted: true,
    command: async (name, _args, seconds) => { limits.set(name, seconds); return name === 'test' ? 124 : 0; } });
  for (const name of ['install', 'test', 'build', 'compose-config', 'docker-start', 'docker-smoke']) {
    expect(limits.get(name)).toBeGreaterThan(1100); expect(limits.get(name)).toBeLessThanOrEqual(1200);
  }
  expect(report.checks.find(c => c.name === 'test')).toMatchObject({ status: 'failed', exitCode: 124, cause: 'timeout' });
});
// The named command uses up the whole plan time, so every later step finds none left.
async function exhaustedRun(last: string, exit: number, output = '') {
  const f = await fixture(); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const commands: string[] = [], real = Date.now.bind(Date); let passed = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + passed);
  try {
    const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: generatedPlan(), workflowRunId: 26, hosted: false,
      command: async (name, _args, seconds, _env, capture) => { commands.push(name); if (name !== last) return 0; passed += seconds * 1000 + 1000; capture?.(output); return exit; } });
    return { report, commands };
  } finally { clock.mockRestore(); }
}
it('records a step that no plan time is left to start as a time limit, so a hanging step orders no rework', async () => {
  const { report, commands } = await exhaustedRun('test', 124);
  expect(commands).toEqual(['install', 'test']); expect(report.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
  for (const name of ['test', 'build']) expect(report.checks.find(c => c.name === name)).toMatchObject({ status: 'failed', exitCode: 124, cause: 'timeout' });
});
it('keeps a red test a finding when it used up the plan time', async () => {
  const { report } = await exhaustedRun('test', 124, 'Tests  1 failed | 9 passed\n');
  expect(report.reason).toBe('CHECK_FAILED'); expect(report.checks.find(c => c.name === 'test')?.cause).toBeUndefined();
});
it('records a generated check that no plan time is left to start as a time limit', async () => {
  const { report, commands } = await exhaustedRun('build', 0);
  expect(commands).toEqual(['install', 'test', 'build']); expect(report.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
  expect(report.checks.find(c => c.name === 'generated')).toMatchObject({ status: 'failed', exitCode: 124, cause: 'timeout', command: 'npm run bundle' });
});
const generatedPlan = () => validationPlanSchema.parse({ generated: [{ command: 'npm run bundle', paths: ['bundle'] }] });
it('fails a plan whose generated files differ after regeneration, restores them and names command and paths', async () => {
  const f = await fixture(); await materializeCodingArtifact(f.root, f.artifact, f.request); const notes: string[] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: generatedPlan(), workflowRunId: 12, hosted: false, note: async (_n, text) => { notes.push(text); },
    command: async (name, args) => { if (name === 'generated') { expect(args).toEqual(['npm', 'run', 'bundle']); await mkdir(join(f.root, 'bundle'), { recursive: true }); await writeFile(join(f.root, 'bundle/factory.cjs'), 'new'); } return 0; } });
  expect(report.status).toBe('failed'); expect(report.reason).toBe('CHECK_FAILED'); expect(report.checks.find(c => c.name === 'generated')?.status).toBe('failed');
  expect(notes.join()).toContain('generated files out of date: run `npm run bundle`'); expect(notes.join()).toContain('bundle/factory.cjs');
  await expect(readFile(join(f.root, 'bundle/factory.cjs'), 'utf8')).rejects.toThrow();
});
it('restores generated files through the writable hook and keeps the note when the restore fails', async () => {
  const run = async (writable: (work: () => Promise<void>) => Promise<void>) => {
    const f = await fixture(); await materializeCodingArtifact(f.root, f.artifact, f.request); const notes: string[] = [];
    const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: generatedPlan(), workflowRunId: 12, hosted: false, writable, note: async (_n, text) => { notes.push(text); },
      command: async name => { if (name === 'generated') { await mkdir(join(f.root, 'bundle'), { recursive: true }); await writeFile(join(f.root, 'bundle/factory.cjs'), 'new'); } return 0; } });
    return { report, notes: notes.join() };
  };
  let wrapped = 0;
  const restored = await run(async work => { wrapped++; await work(); });
  expect(wrapped).toBe(1); expect(restored.report.reason).toBe('CHECK_FAILED');
  const denied = await run(async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  expect(denied.report.status).toBe('failed'); expect(denied.report.checks.find(c => c.name === 'generated')?.status).toBe('failed');
  expect(denied.notes).toContain('generated files out of date: run `npm run bundle`'); expect(denied.notes).toContain('could not be restored');
});
it('passes the generated check when the command leaves its paths unchanged', async () => {
  const f = await fixture(); await materializeCodingArtifact(f.root, f.artifact, f.request); const plan = generatedPlan(); const calls: string[] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 12, hosted: false, command: async name => { calls.push(name); return 0; } });
  expect(report.status).toBe('passed'); expect(calls).toEqual(['install', 'test', 'build', 'generated']);
  expect(bindValidation(report, f.artifact, plan, 12)).toEqual(report);
});
it('keeps plans without generated unchanged and rejects invalid generated entries', () => {
  expect(JSON.stringify(validationPlanSchema.parse({}))).not.toContain('generated');
  for (const entry of [{ command: 'npm run bundle; rm -rf /', paths: ['bundle'] }, { command: 'npm run $(x)', paths: ['bundle'] }, { command: 'npm run bundle', paths: ['/etc'] },
    { command: 'npm run bundle', paths: ['../x'] }, { command: 'npm run bundle', paths: ['a/../b'] }, { command: 'npm run bundle', paths: [] }]) expect(() => validationPlanSchema.parse({ generated: [entry] })).toThrow();
  expect(() => validationPlanSchema.parse({ generated: Array(4).fill({ command: 'npm run bundle', paths: ['bundle'] }) })).toThrow();
});
it('starts no database without services.postgres and rejects a reserved or repeated variable name', () => {
  expect(defaultValidationPlan().services).toBeUndefined();
  expect(() => validationPlanSchema.parse({ services: { postgres: { version: 16, env: 'DATABASE_URL' } } })).toThrow('Reserved');
  expect(() => validationPlanSchema.parse({ services: { postgres: { version: 16, env: 'TEST_DATABASE_URL' } }, environment: { TEST_DATABASE_URL: 'x' } })).toThrow('must not repeat');
  expect(() => validationPlanSchema.parse({ profile: 'maven', services: { postgres: { version: 16, env: 'TEST_DATABASE_URL' } } })).toThrow('npm profiles');
});
it('starts a loopback Postgres before install, hands its URL to the tests and always removes it', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ services: { postgres: { version: 16, env: 'TEST_DATABASE_URL' } } }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const commands: string[] = [], urls: Record<string, string | undefined> = {}, runs: string[][] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 21, hosted: true,
    command: async (name, args, _s, env) => { commands.push(name); urls[name] = env.TEST_DATABASE_URL; if (args[0] === 'docker' && ['run', 'rm'].includes(args[1]!)) runs.push(args); return 0; } });
  expect(report.status).toBe('passed'); expect(commands).toEqual(['database-start', 'database-start', 'install', 'test', 'build', 'database-stop']);
  expect(urls.test).toMatch(/^postgresql:\/\/test@127\.0\.0\.1:\d+\/test$/); expect(urls.install).toBe(urls.test);
  expect(runs[0]).toContain('postgres:16'); expect(runs[0]!.join(' ')).toMatch(/--publish 127\.0\.0\.1:\d+:5432/);
  expect(runs[1]).toEqual(['docker', 'rm', '--force', '--volumes', 'sf-validation-21-postgres']);
  expect(bindValidation(report, f.artifact, plan, 21)).toEqual(report);
});
it('reports a database that does not start as its own check, runs nothing else and still cleans up', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ services: { postgres: { version: 16, env: 'TEST_DATABASE_URL' } } }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const commands: string[] = [];
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 22, hosted: true,
    command: async name => { commands.push(name); return name === 'database-start' ? 125 : 0; } });
  expect(commands).toEqual(['database-start', 'database-stop']);
  expect(report.status).toBe('failed'); expect(report.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
  expect(report.checks.map(c => `${c.name}:${c.status}`)).toEqual(['database-start:failed', 'database-stop:passed', 'source-integrity:passed']);
  expect(report.checks.some(c => ['test', 'browser'].includes(c.name))).toBe(false);
});
async function browserFixture() {
  const f = await fixture(); await writeFile(join(f.root, 'package.json'), JSON.stringify({ scripts: { test: 'node test.mjs', build: 'node build.mjs', 'test:e2e': 'playwright test' } }));
  await mkdir(join(f.root, 'node_modules/playwright'), { recursive: true }); await writeFile(join(f.root, 'node_modules/playwright/cli.js'), '');
  f.git('add', '-f', '.'); f.git('commit', '-qm', 'browser'); f.artifact.baseSha = f.git('rev-parse', 'HEAD'); f.request.baseSha = f.artifact.baseSha;
  await materializeCodingArtifact(f.root, f.artifact, f.request); return f;
}
const browserCommand = (options: { installExit?: number; browserExit?: number; browserOutput?: string; path?: string; seen?: Record<string, string | undefined> } = {}) =>
  async (name: string, _args: string[], _s: number, env: Record<string, string>, capture?: (text: string) => void) => {
    if (options.seen && name === 'browser') options.seen.CHROMIUM_PATH = env.CHROMIUM_PATH;
    if (name === 'browser-path') { capture?.(`${options.path ?? '/opt/browsers/chrome linux/chrome'}\n`); return 0; }
    if (name === 'browser-install') return options.installExit ?? 0;
    if (name === 'browser') { capture?.(options.browserOutput ?? ''); return options.browserExit ?? 0; }
    return 0;
  };
it('hands the path of the installed Chromium to the browser check, accepting spaces', async () => {
  const f = await browserFixture(), seen: Record<string, string | undefined> = {};
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: defaultValidationPlan(), workflowRunId: 31, hosted: true, command: browserCommand({ seen }) });
  expect(seen.CHROMIUM_PATH).toBe('/opt/browsers/chrome linux/chrome'); expect(report.status).toBe('passed');
});
it('lets a CHROMIUM_PATH of the plan win over the installed browser', async () => {
  const f = await browserFixture(), seen: Record<string, string | undefined> = {};
  await runCodingValidation({ target: f.root, artifact: f.artifact, plan: validationPlanSchema.parse({ environment: { CHROMIUM_PATH: '/usr/bin/chromium' } }), workflowRunId: 32, hosted: true, command: browserCommand({ seen }) });
  expect(seen.CHROMIUM_PATH).toBe('/usr/bin/chromium');
});
it('ends as a test-infrastructure failure without running the browser check when browser-install fails', async () => {
  const f = await browserFixture(), commands: string[] = [], run = browserCommand({ installExit: 1 });
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: defaultValidationPlan(), workflowRunId: 33, hosted: true, command: (name, ...rest) => { commands.push(name); return run(name, ...rest); } });
  expect(commands).not.toContain('browser'); expect(report.checks.find(c => c.name === 'browser')).toMatchObject({ status: 'skipped', exitCode: null });
  expect(report.status).toBe('failed'); expect(report.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
});
it('classifies a browser that cannot be launched as test infrastructure, but a failing e2e test as a failed check', async () => {
  const f = await browserFixture();
  const launch = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: defaultValidationPlan(), workflowRunId: 34, hosted: true,
    command: browserCommand({ browserExit: 1, browserOutput: "browserType.launch: Failed to launch chromium because executable doesn't exist at /usr/bin/chromium\n" }) });
  expect(launch.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
  const ordinary = await runCodingValidation({ target: f.root, artifact: f.artifact, plan: defaultValidationPlan(), workflowRunId: 35, hosted: true,
    command: browserCommand({ browserExit: 1, browserOutput: '1 failed\n  expected 2 received 3\n' }) });
  expect(ordinary.status).toBe('failed'); expect(ordinary.reason).toBe('CHECK_FAILED');
});
it('keeps the last 50 lines of a failed check with secrets masked, and none for passed checks', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ environment: { SERVICE_TOKEN: 'not-a-real-token-value' } }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const report = await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 36, hosted: false,
    command: async (name, _a, _s, _e, capture) => { capture?.(Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n') + '\nfailed with not-a-real-token-value\n'); return name === 'test' ? 1 : 0; } });
  const test = report.checks.find(c => c.name === 'test')!, lines = test.output!.split('\n');
  expect(lines).toHaveLength(50); expect(lines.at(-1)).toBe('failed with ***'); expect(lines[0]).toBe('line 52'); expect(report.checks.find(c => c.name === 'install')?.output).toBeUndefined();
});
it('writes the masked last 50 lines of a failed check to the job log, without lines that act as workflow commands', async () => {
  const f = await fixture(), plan = validationPlanSchema.parse({ environment: { SERVICE_TOKEN: 'not-a-real-token-value' } }); await materializeCodingArtifact(f.root, f.artifact, f.request);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await runCodingValidation({ target: f.root, artifact: f.artifact, plan, workflowRunId: 37, hosted: false,
      command: async (name, _a, _s, _e, capture) => { capture?.(['::stop-commands::abc', '  ::add-mask::x', '##[error]boom', ...Array.from({ length: 60 }, (_, i) => `line ${i + 1}`), '::error::injected', 'failed with not-a-real-token-value'].join('\n')); return name === 'test' ? 1 : 0; } });
    const text = log.mock.calls.map(c => String(c[0])).join('\n'), lines = text.split('\n');
    expect(lines[0]).toBe('test failed (exit 1), last 50 lines of its output (masked):');
    expect(lines.slice(1)).toHaveLength(50); expect(lines.slice(1).every(line => line.startsWith('| '))).toBe(true);
    expect(lines.at(-1)).toBe('| failed with ***'); expect(text).not.toContain('not-a-real-token-value');
    expect(lines.some(line => /^\s*(::|##\[)/.test(line))).toBe(false); expect(text).toContain('| ::error::injected');
    expect(text).not.toContain('install failed');
  } finally { log.mockRestore(); }
  expect(logExcerpt('build', null, '::endgroup::\nok')).toBe('build failed (exit none), last 50 lines of its output (masked):\n| ::endgroup::\n| ok');
});
it('captures output that arrives after the process exited', async () => {
  const result = await spawnCaptured('sh', ['-c', `node -e "setTimeout(() => console.log('late launch error'), 300)" & exit 3`], { cwd: tmpdir(), env: { PATH: process.env.PATH } });
  expect(result.code).toBe(3); expect(result.tail).toContain('late launch error');
});
it('reports whether the captured start of the output was cut', async () => {
  const run = (bytes: number) => spawnCaptured('node', ['-e', `process.stdout.write('x'.repeat(${bytes}) + 'END')`], { cwd: tmpdir(), env: { PATH: process.env.PATH } });
  const short = await run(100), long = await run(70000);
  expect(short.cut).toBe(false); expect(long.cut).toBe(true);
  expect(long.text.endsWith('END')).toBe(false); expect(long.tail.endsWith('END')).toBe(true);
});
it('marks a log file whose output went on past the stored start', async () => {
  const run = (bytes: number) => spawnCaptured('node', ['-e', `process.stdout.write('x'.repeat(${bytes}) + 'END')`], { cwd: tmpdir(), env: { PATH: process.env.PATH } });
  const short = capturedLog(await run(100)), long = capturedLog(await run(70000));
  expect(short).toBe(`${'x'.repeat(100)}END`); expect(short).not.toContain(logCutMarker);
  expect(long.startsWith('x'.repeat(64000))).toBe(true); expect(long.endsWith(`\n${logCutMarker}\n`)).toBe(true);
});
const docsArtifact = (f: Awaited<ReturnType<typeof fixture>>, paths: string[]): CodingArtifact => ({ ...f.artifact, changes: paths.map(path => ({ path, mode: '100644' as const, content: Buffer.from('doc').toString('base64') })) });
const docsRun = async (paths: string[], docPaths?: string[]) => {
  const f = await fixture(), artifact = docsArtifact(f, paths), commands: string[] = [], plan = generatedPlan();
  const report = await runCodingValidation({ target: f.root, artifact, plan, docPaths, workflowRunId: 12, hosted: false, command: async name => { commands.push(name); return 0; } });
  return { report, commands, artifact, plan };
};
it('skips install, test, build and generated checks when every changed file lies under a document path', async () => {
  const { report, commands, artifact, plan } = await docsRun(['docs/a.md', 'docs/operations/b.md'], ['docs']);
  expect(commands).toEqual([]); expect(report.status).toBe('passed'); expect(report.reason).toBe('DOCS_ONLY');
  expect(bindValidation(report, artifact, plan, 12)).toEqual(report);
});
it('runs the full validation when one changed file lies outside the document paths', async () => {
  const { report, commands } = await docsRun(['docs/a.md', 'src/code.ts'], ['docs']);
  expect(commands).toEqual(['install', 'test', 'build', 'generated']); expect(report.reason).toBe('CHECKS_COMPLETED');
});
it('runs the full validation without document paths', async () => {
  for (const docPaths of [undefined, []]) { const { report, commands } = await docsRun(['docs/a.md'], docPaths); expect(commands).toEqual(['install', 'test', 'build', 'generated']); expect(report.reason).toBe('CHECKS_COMPLETED'); }
});
async function environmentRun(exit: number, output: string) {
  const f = await fixture(); await materializeCodingArtifact(f.root, f.artifact, f.request);
  return runCodingValidation({ target: f.root, artifact: f.artifact, plan: defaultValidationPlan(), workflowRunId: 40, hosted: true,
    command: async (name, _args, _s, _env, capture) => { if (name !== 'test') return 0; capture?.(output); return exit; } });
}
it('treats a time limit without a failed test as an environment failure that orders no rework', async () => {
  const report = await environmentRun(124, ' ✓ a.test.ts (3 tests)\n Test Files  10 passed\n');
  expect(report.status).toBe('failed'); expect(report.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
  expect(report.checks.find(c => c.name === 'test')).toMatchObject({ status: 'failed', exitCode: 124, cause: 'timeout', command: 'npm test' });
});
it('keeps a time limit with a failed test a failed check', async () => {
  const report = await environmentRun(124, ' FAIL a.test.ts > adds\nTests  1 failed | 9 passed\n');
  expect(report.reason).toBe('CHECK_FAILED'); expect(report.checks.find(c => c.name === 'test')?.cause).toBeUndefined();
});
it('treats a missing program as an environment failure', async () => {
  const report = await environmentRun(127, 'sh: 1: vitest: not found\n');
  expect(report.reason).toBe('TEST_INFRASTRUCTURE_FAILED'); expect(report.checks.find(c => c.name === 'test')?.cause).toBe('tool-missing');
  const timeout = await environmentRun(127, "timeout: failed to run command 'mvn': No such file or directory\n");
  expect(timeout.reason).toBe('TEST_INFRASTRUCTURE_FAILED');
});
it('keeps an ordinary red test a failed check', async () => {
  const report = await environmentRun(1, 'Tests  2 failed | 8 passed\n');
  expect(report.reason).toBe('CHECK_FAILED');
  expect((await environmentRun(1, 'plain\n')).reason).toBe('CHECK_FAILED');
});
