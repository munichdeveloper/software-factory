import { readFile, writeFile, appendFile, mkdir, lstat, realpath, unlink, chmod } from 'node:fs/promises';
import { resolve, dirname, relative, isAbsolute, join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { codingArtifactSchema, validateChanges, type CodingArtifact } from '../workers/coding.js';
import { codingExecutionSchema } from './coding-contract.js';
import { hash } from '../state/identity.js';
import { underDocPath } from './docs-prefilter.js';
import { validationPlanSchema, logCutMarker, validationReportSchema, type ValidationPlan, type ValidationReport } from './validation-contract.js';

async function regularPath(root: string, path: string) {
  const full = resolve(root, path), part = relative(root, full);
  if (!part || part.startsWith('..') || isAbsolute(part)) throw new Error('INVALID_VALIDATION_PATH');
  for (let current = full; current !== root; current = dirname(current)) {
    try { const stat = await lstat(current); if (stat.isSymbolicLink() || current !== full && !stat.isDirectory()) throw new Error('NON_REGULAR_VALIDATION_PATH'); }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')) throw e; }
  }
  return full;
}
export async function materializeCodingArtifact(target: string, source: unknown, request: unknown): Promise<CodingArtifact> {
  const artifact = codingArtifactSchema.parse(source), input = codingExecutionSchema.parse(request); validateChanges(artifact);
  if (artifact.baseSha !== input.baseSha || artifact.result.executionId !== input.executionId || artifact.result.taskId !== input.task.id || artifact.result.taskVersion !== input.task.version) throw new Error('UNRELATED_CODING_ARTIFACT');
  const root = await realpath(resolve(target));
  const current = execFileSync('git', ['-c', `safe.directory=${root}`, 'rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['-c', `safe.directory=${root}`, 'status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim();
  if (current !== input.baseSha || dirty) throw new Error('VALIDATION_BASE_MISMATCH');
  for (const change of artifact.changes) {
    const full = await regularPath(root, change.path);
    try { if (!(await lstat(full)).isFile()) throw new Error('NON_REGULAR_VALIDATION_PATH'); }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')) throw e; }
    if (change.content === null) await unlink(full);
    else { await mkdir(dirname(full), { recursive: true }); await writeFile(full, Buffer.from(change.content, 'base64')); await chmod(full, change.mode === '100755' ? 0o755 : 0o644); }
  }
  return artifact;
}
// Runs a write of the validator itself. On a hosted runner the tree belongs to sf-validator, so the runner user
// takes it over for the write and hands it back afterwards (hostedWritable).
export type Writable = (work: () => Promise<void>) => Promise<void>;
export function hostedWritable(target: string): Writable {
  return async work => {
    execFileSync('sudo', ['-n', 'chown', '-R', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, target]);
    try { await work(); } finally { execFileSync('sudo', ['-n', 'chown', '-R', 'sf-validator:sf-validator', target]); }
  };
}
/**
 * Runs one command and resolves with its exit code. `capture` receives the command's complete output once it is finished
 * (all pipes drained), so the validation can keep an excerpt of it in the report.
 */
export type ValidationCommand = (name: string, args: string[], seconds: number, environment: Record<string, string>, capture?: (text: string) => void) => Promise<number>;
const excerptLines = 50, excerptChars = 3000;
/** The last lines of a check's output, without terminal sequences and with secrets masked. */
export function outputExcerpt(text: string, secrets: string[] = []): string {
  const escape = String.fromCharCode(27), printable = (c: string) => c === '\n' || c === '\t' || c >= ' ' && c !== String.fromCharCode(127);
  let plain = [...text.replace(new RegExp(`${escape}\\[[0-9;?]*[ -/]*[@-~]`, 'g'), '').replace(/\r\n?/g, '\n')].filter(printable).join('');
  for (const secret of secrets) if (secret.length >= 4) plain = plain.split(secret).join('***');
  plain = plain.replace(/\b(Bearer\s+)\S+/gi, '$1***').replace(/\b(?:gh[pousr]_|github_pat_)\w+/g, '***')
    .replace(/((?:token|secret|password|passwd|api[_-]?key)\w*\s*[=:]\s*)\S+/gi, '$1***');
  return plain.split('\n').map(line => line.trimEnd()).join('\n').trim().split('\n').slice(-excerptLines).join('\n').slice(-excerptChars);
}
/**
 * The job-log form of a failed check's excerpt. The text is program output of the code under test: a line that starts
 * with `::` (or `##[`) would run as a workflow command (`::stop-commands::`, `::add-mask::`, `::error::`, ...), and the
 * runner ignores leading whitespace when it looks for one. Every line therefore gets a visible `| ` prefix.
 */
export function logExcerpt(name: string, exitCode: number | null, output: string): string {
  return `${name} failed (exit ${exitCode ?? 'none'}), last ${excerptLines} lines of its output (masked):\n${output.split('\n').map(line => `| ${line}`).join('\n')}`;
}
const testFailure = /\b[1-9]\d* (?:failed|failing)\b|\bFAIL(?:ED|URE)?\b|[✗✘×]|AssertionError|Tests run:.*(?:Failures|Errors): [1-9]|error TS\d+|BUILD FAILURE/;
const missingProgram = /(?:^|[:\s'])[\w./+-]+'?: (?:command not found|not found|No such file or directory)\s*$/m;
/**
 * Why a failed check is the environment's and not the change's: it ran into its time limit (exit 124 of `timeout`) or a program it calls
 * is missing (exit 127), and its output reports no failed test, build or type error. Null for every other failure.
 */
export function environmentCause(exitCode: number, output: string): 'timeout' | 'tool-missing' | null {
  if (testFailure.test(output)) return null;
  if (exitCode === 124) return 'timeout';
  return exitCode === 127 && missingProgram.test(output) ? 'tool-missing' : null;
}
const launchFailure = /Failed to launch|executable doesn't exist|browserType\.launch/i;
const absolutePath = /^\/[^\n\0]+$/;
async function fingerprint(root: string, paths: string[]) {
  const entries = [];
  for (const path of [...new Set(paths)].sort()) {
    const full = await regularPath(root, path);
    try { const stat = await lstat(full); if (!stat.isFile()) throw new Error('NON_REGULAR_VALIDATION_PATH'); entries.push([path, hash((await readFile(full)).toString('base64')), stat.mode & 0o111]); }
    catch (e) { if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') entries.push([path, null]); else throw e; }
  }
  return hash(entries);
}
type Snapshot = Map<string, { data: Buffer; mode: number }>;
async function snapshot(root: string, paths: string[]): Promise<Snapshot> {
  const listed = execFileSync('git', ['-c', `safe.directory=${root}`, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths], { cwd: root, encoding: 'utf8', maxBuffer: 10000000 });
  const files: Snapshot = new Map();
  for (const path of listed.split('\0').filter(Boolean)) {
    const full = await regularPath(root, path);
    try { const stat = await lstat(full); if (stat.isFile()) files.set(path, { data: await readFile(full), mode: stat.mode & 0o111 }); }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')) throw e; }
  }
  return files;
}
// The generating step only checks: a difference is reported and the files are put back, never adopted.
async function restore(root: string, before: Snapshot, after: Snapshot) {
  for (const path of after.keys()) if (!before.has(path)) await unlink(await regularPath(root, path));
  for (const [path, file] of before) {
    const now = after.get(path);
    if (now && now.data.equals(file.data) && now.mode === file.mode) continue;
    const full = await regularPath(root, path); await mkdir(dirname(full), { recursive: true }); await writeFile(full, file.data); await chmod(full, file.mode ? 0o755 : 0o644);
  }
}
// Postgres bound to loopback on a free port, empty, with a fixed test user that needs no password (trust auth on a
// container only this host can reach). Removed with its volumes by `database-stop`.
const databaseUser = 'test', databaseName = 'test';
async function freeLoopbackPort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer(); server.once('error', fail);
    server.listen(0, '127.0.0.1', () => { const address = server.address(); server.close(() => typeof address === 'object' && address ? done(address.port) : fail(new Error('NO_PORT'))); });
  });
}
async function startDatabase(name: string, service: { version: number; env: string }, environment: Record<string, string>,
  run: (args: string[], limit: number) => Promise<number>): Promise<number> {
  let port: number;
  try { port = await freeLoopbackPort(); } catch { return -1; }
  const start = await run(['docker', 'run', '--detach', '--name', name, '--publish', `127.0.0.1:${port}:5432`, '--env', `POSTGRES_USER=${databaseUser}`, '--env', `POSTGRES_DB=${databaseName}`,
    '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', `postgres:${service.version}`], 300);
  if (start !== 0) return start;
  // Probing over TCP: the image's initialisation server listens on its socket only.
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await run(['docker', 'exec', name, 'pg_isready', '--host', '127.0.0.1', '--username', databaseUser, '--dbname', databaseName], 10) === 0) {
      environment[service.env] = `postgresql://${databaseUser}@127.0.0.1:${port}/${databaseName}`; return 0;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  return 1;
}
export async function runCodingValidation(options: { target: string; artifact: CodingArtifact; plan: ValidationPlan; workflowRunId: number; sourceRunId?: number; docPaths?: readonly string[];
  command: ValidationCommand; hosted: boolean; note?: (name: string, text: string) => Promise<void>; writable?: Writable }): Promise<ValidationReport> {
  const { artifact, command } = options, plan = validationPlanSchema.parse(options.plan), root = await realpath(resolve(options.target));
  const report: ValidationReport = { version: 1, executionId: artifact.result.executionId, taskId: artifact.result.taskId, taskVersion: artifact.result.taskVersion,
    baseSha: artifact.baseSha, artifactHash: hash(artifact), planHash: hash(plan), workflowRunId: options.workflowRunId, sourceRunId: options.sourceRunId ?? options.workflowRunId, runAttempt: 1,
    status: 'invalid', checks: [], reason: 'VALIDATION_SETUP_FAILED', modelSecretPresent: false, workspaceUnchanged: false };
  if (!['success', 'blocked'].includes(artifact.result.status) || !artifact.changes.length) return { ...report, status: 'unsupported', reason: 'NO_PUBLISHABLE_CHANGES' };
  // Only documentation changed (every file under a document path of the repository): no install, test, build, browser, Docker or generated check can differ from the base.
  if (options.docPaths?.length && artifact.changes.every(c => options.docPaths!.some(p => underDocPath(c.path, p))))
    return validationReportSchema.parse({ ...report, status: 'passed', reason: 'DOCS_ONLY', checks: [{ name: 'source-integrity', status: 'passed', exitCode: 0 }], workspaceUnchanged: true });
  const started = Date.now(), budget = plan.timeoutMinutes * 60;
  const check = async (name: ValidationReport['checks'][number]['name'], args: string[], limit = budget) => {
    const remaining = Math.floor(budget - (Date.now() - started) / 1000);
    // No plan time left: the step is not started and counts as run into its time limit, like one `timeout` ended.
    const exitCode = remaining > 0 ? await command(name, args, Math.min(limit, remaining), environment, capture(name)).catch(() => -1) : 124;
    const cause = exitCode === 0 ? null : environmentCause(exitCode, outputs.get(name) ?? '');
    if (cause) causes.set(name, { cause, command: args.join(' ').slice(0, 300) });
    record(name, exitCode); return exitCode === 0;
  };
  const causes = new Map<string, { cause: 'timeout' | 'tool-missing'; command: string }>();
  // Output of every command, by check name (several commands of one check append), kept as an excerpt for failed checks only.
  const outputs = new Map<string, string>();
  const capture = (name: string) => (text: string) => { outputs.set(name, (outputs.get(name) ?? '') + text); };
  const record = (name: ValidationReport['checks'][number]['name'], exitCode: number | null, passed = exitCode === 0) => {
    const output = passed ? '' : outputExcerpt(outputs.get(name) ?? '', Object.values(plan.environment));
    report.checks.push({ name, status: passed ? 'passed' : 'failed', exitCode, ...(output ? { output } : {}), ...(passed ? {} : causes.get(name) ?? {}) });
    // The masked tail goes to the job log too, so a failure is readable without downloading the artifact.
    if (output) console.error(logExcerpt(name, exitCode, output));
  };
  const environment = { ...plan.environment, CI: 'true', COMPOSE_PROJECT_NAME: `${plan.composeProjectPrefix}-${options.workflowRunId}` };
  let paths: string[] = [], before = '', docker = false, database = '';
  try {
    if (plan.services?.postgres && !options.hosted) return { ...report, status: 'unsupported', reason: 'UNSUPPORTED_PROJECT' };
    if (plan.profile === 'npm-docker' && !options.hosted) return { ...report, status: 'unsupported', reason: 'UNSUPPORTED_PROJECT' };
    if (plan.profile === 'maven') {
      if (!(await lstat(join(root, 'pom.xml'))).isFile()) return { ...report, status: 'unsupported', reason: 'UNSUPPORTED_PROJECT' };
      // The project's own wrapper pins its Maven version; without one the runner's Maven is used.
      const wrapper = await lstat(join(root, 'mvnw')).then(s => s.isFile() && (s.mode & 0o100) !== 0, () => false);
      const mvn = [wrapper ? './mvnw' : 'mvn', '--batch-mode', '--no-transfer-progress'];
      const listed = execFileSync('git', ['-c', `safe.directory=${root}`, 'ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1000000 });
      paths = [...listed.split('\0').filter(Boolean), ...artifact.changes.map(c => c.path)]; before = await fingerprint(root, paths);
      report.status = 'failed'; report.reason = 'CHECK_FAILED';
      // validate resolves the project model; package builds every module without tests; verify runs unit and
      // integration tests (Testcontainers reach the disposable runner's Docker).
      if (await check('install', [...mvn, 'validate'])) {
        await check('build', [...mvn, '-DskipTests', 'package']);
        await check('test', [...mvn, 'verify']);
      }
    } else {
      const packageFile = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
      await lstat(join(root, 'package-lock.json'));
      if (!packageFile.scripts?.test || !packageFile.scripts?.build) return { ...report, status: 'unsupported', reason: 'UNSUPPORTED_PROJECT' };
      const listed = execFileSync('git', ['-c', `safe.directory=${root}`, 'ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1000000 });
      paths = [...listed.split('\0').filter(Boolean), ...artifact.changes.map(c => c.path)]; before = await fingerprint(root, paths);
      report.status = 'failed'; report.reason = 'CHECK_FAILED';
      // The test database starts before install and test; a failed start is its own check and ends the run as a
      // test-infrastructure failure, which is not the change's fault and never triggers rework.
      let databaseReady = true;
      if (plan.services?.postgres) {
        database = `${plan.composeProjectPrefix}-${options.workflowRunId}-postgres`;
        const exitCode = await startDatabase(database, plan.services.postgres, environment, (args, limit) => {
          const remaining = Math.floor(budget - (Date.now() - started) / 1000);
          return remaining > 0 ? command('database-start', args, Math.min(limit, remaining), environment, capture('database-start')).catch(() => -1) : Promise.resolve(-1);
        });
        databaseReady = exitCode === 0; record('database-start', exitCode);
        if (!databaseReady) report.reason = 'TEST_INFRASTRUCTURE_FAILED';
      }
      const installed = databaseReady && await check('install', ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
      if (installed) {
        await check('test', ['npm', 'test']);
        const built = await check('build', ['npm', 'run', 'build']);
        if (packageFile.scripts['test:e2e']) {
          if (built) {
            const playwright = await lstat(join(root, 'node_modules/playwright/cli.js')).then(() => true, () => false); // Other browser runners prepare through their project script.
            const browserReady = !playwright || await check('browser-install', ['node', 'node_modules/playwright/cli.js', 'install', 'chromium'], 180);
            if (!browserReady) {
              // The browser could not be set up: that is the runner's problem, not the change's, and the tests cannot run.
              report.checks.push({ name: 'browser', status: 'skipped', exitCode: null }); report.reason = 'TEST_INFRASTRUCTURE_FAILED';
            } else {
              // The project's own playwright package says where the browser it just installed is; projects that read CHROMIUM_PATH use it.
              if (playwright && !plan.environment.CHROMIUM_PATH) {
                const seconds = Math.min(60, Math.floor(budget - (Date.now() - started) / 1000));
                let printed = '';
                const resolved = seconds > 0 ? await command('browser-path', ['node', '-e', "process.stdout.write(require('playwright').chromium.executablePath())"], seconds, environment, text => { printed = text; }).catch(() => -1) : -1;
                const path = printed.trim().split('\n').at(-1)?.trim() ?? '';
                if (resolved === 0 && absolutePath.test(path)) Object.assign(environment, { CHROMIUM_PATH: path });
              }
              const browserPassed = await check('browser', ['npm', 'run', 'test:e2e']);
              if (!browserPassed && launchFailure.test(outputs.get('browser') ?? '')) report.reason = 'TEST_INFRASTRUCTURE_FAILED';
            }
          }
          else report.checks.push({ name: 'browser', status: 'skipped', exitCode: null });
        } else report.checks.push({ name: 'browser', status: 'skipped', exitCode: null });
        if (plan.profile === 'npm-docker') {
          const compose = ['docker', 'compose', '--file', 'compose.yaml', '--project-name', environment.COMPOSE_PROJECT_NAME];
          if (await check('compose-config', [...compose, 'config', '--quiet'])) {
            docker = true;
            if (await check('docker-start', [...compose, 'up', '--build', '-d', '--wait', '--wait-timeout', '180'])) await check('docker-smoke', ['node', 'tests/docker-smoke.mjs']);
          }
        }
      }
    }
    if (plan.generated?.length && report.status === 'failed' && report.checks.length && report.checks.every(c => c.status !== 'failed')) {
      const messages: string[] = []; let ok = true, late = '';
      for (const entry of plan.generated) {
        const was = await snapshot(root, entry.paths), remaining = Math.floor(budget - (Date.now() - started) / 1000);
        if (remaining <= 0) { late ||= entry.command; continue; }
        const exitCode = await command('generated', entry.command.split(' '), Math.min(600, remaining), environment, capture('generated')).catch(() => -1);
        const now = await snapshot(root, entry.paths), changed = [...new Set([...was.keys(), ...now.keys()])].filter(path => {
          const a = was.get(path), b = now.get(path); return !a || !b || !a.data.equals(b.data) || a.mode !== b.mode; }).sort();
        if (changed.length) {
          messages.push(`generated files out of date: run \`${entry.command}\` (${changed.slice(0, 20).join(', ')}${changed.length > 20 ? ', ...' : ''})`);
          // A failed restore leaves the tree changed, so source integrity still fails; the note above survives it.
          await (options.writable ?? (work => work()))(() => restore(root, was, now)).catch(() => { messages.push('generated files could not be restored'); });
        }
        if (exitCode !== 0) messages.push(`generated command \`${entry.command}\` failed with exit code ${exitCode}`);
        if (exitCode !== 0 || changed.length) ok = false;
      }
      if (!ok) outputs.set('generated', (outputs.get('generated') ?? '') + messages.join('\n') + '\n');
      // Only commands left unstarted: a time limit as in `check`; a finding of an earlier command stays one.
      if (ok && late) causes.set('generated', { cause: 'timeout', command: late.slice(0, 300) });
      record('generated', !ok ? 1 : late ? 124 : 0);
      if (!ok) await options.note?.('generated', messages.join('\n') + '\n').catch(() => undefined);
    }
  } catch { report.status = 'unsupported'; report.reason = 'UNSUPPORTED_PROJECT'; }
  finally {
    if (database) {
      const exitCode = await command('database-stop', ['docker', 'rm', '--force', '--volumes', database], 60, environment, capture('database-stop')).catch(() => -1);
      record('database-stop', exitCode);
    }
    if (docker) {
      const exitCode = await command('docker-stop', ['docker', 'compose', '--file', 'compose.yaml', '--project-name', environment.COMPOSE_PROJECT_NAME, 'down', '--volumes', '--remove-orphans'], 60, environment, capture('docker-stop')).catch(() => -1);
      record('docker-stop', exitCode);
    }
    if (before) {
      try { report.workspaceUnchanged = await fingerprint(root, paths) === before; } catch { report.workspaceUnchanged = false; }
      record('source-integrity', report.workspaceUnchanged ? 0 : 1);
      if (!report.workspaceUnchanged) { report.status = 'failed'; report.reason = 'SOURCE_CHANGED'; }
    }
  }
  // A browser or database that did not work is only the cause when nothing else failed: a failing change is still reworked.
  if (report.reason === 'TEST_INFRASTRUCTURE_FAILED' && report.checks.some(c => c.status === 'failed' && !['browser-install', 'browser', 'database-start', 'database-stop', 'source-integrity'].includes(c.name))) report.reason = 'CHECK_FAILED';
  // Every failed check ended for the environment (time limit without a failed test, missing program): no finding about the change, no rework; the ops agent decides.
  const failedChecks = report.checks.filter(c => c.status === 'failed');
  if (report.status === 'failed' && report.reason === 'CHECK_FAILED' && failedChecks.length && failedChecks.every(c => c.cause)) report.reason = 'TEST_INFRASTRUCTURE_FAILED';
  if (report.status === 'failed' && report.workspaceUnchanged && report.checks.length && report.checks.every(c => c.status !== 'failed')) { report.status = 'passed'; report.reason = 'CHECKS_COMPLETED'; }
  return validationReportSchema.parse(report);
}
/**
 * Runs a child process and resolves when it has exited and every pipe is drained (`close`, not `exit`: output the child
 * wrote last may still be unread at `exit`). `text` is the start of the output (log file), `tail` its end (excerpt).
 */
export function spawnCaptured(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ code: number; text: string; tail: string; cut: boolean }> {
  return new Promise(resolveResult => {
    const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '', tail = '', size = 0, done = false;
    const finish = (code: number) => { if (!done) { done = true; resolveResult({ code, text, tail: size > 64000 ? tail : text, cut: size > 64000 }); } };
    const consume = (chunk: Buffer) => { if (size < 64000) text += chunk.subarray(0, 64000 - size).toString(); size += chunk.length; tail = (tail + chunk.toString()).slice(-16000); };
    child.stdout.on('data', consume); child.stderr.on('data', consume);
    child.once('error', () => finish(-1));
    child.once('close', code => finish(code ?? -1));
  });
}
// A slot of the Factory's runner pool has no Docker socket: its jobs reach the slot's daemon over loopback TCP, named
// by the runner's DOCKER_HOST (docs/self-hosted-runners.md). The validation account starts with an empty environment,
// so without this its Docker checks cannot reach any daemon there. Only that loopback form is passed on, taken from
// the runner and never from the plan; a hosted runner sets nothing and its account uses the default socket.
export function runnerDockerHost(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return /^tcp:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(env.DOCKER_HOST ?? '') ? env.DOCKER_HOST : undefined;
}
/** What `<check>.log` receives from one command: the stored start, and the cut marker when the output went on past it. */
export function capturedLog(result: { text: string; cut: boolean }): string {
  return result.cut ? `${result.text}\n${logCutMarker}\n` : result.text;
}
export function hostedValidationCommand(target: string, logs: string): ValidationCommand {
  return async (name, args, seconds, values, capture) => {
    await mkdir(logs, { recursive: true });
    const docker = runnerDockerHost();
    // The JDK and Maven the validator job prepared (maven profile); absolute paths only, never from the plan.
    const tool = (value: string | undefined) => value && /^\/[\w./-]+$/.test(value) && !value.includes('..') ? value : undefined;
    const java = tool(process.env.JAVA_HOME), maven = tool(process.env.SF_MAVEN_HOME);
    const path = [java && `${java}/bin`, maven && `${maven}/bin`, dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
    // env -i drops the locale: without LANG the JDK falls back to ASCII and javac cannot write class files with
    // non-ASCII names ("bad filename", n8n-instance-manager-premium#56), unlike the repository's own CI.
    const argv = ['-n', '-u', 'sf-validator', '--', 'env', '-i', 'HOME=/home/sf-validator', 'LANG=C.UTF-8', `PATH=${path}`, ...(java ? [`JAVA_HOME=${java}`] : []),
      ...Object.entries(values).map(([key, value]) => `${key}=${value}`), ...(docker ? [`DOCKER_HOST=${docker}`] : []), 'timeout', '--kill-after=5s', `${seconds}s`, ...args];
    const result = await spawnCaptured('sudo', argv, { cwd: target, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } });
    await appendFile(join(logs, `${name}.log`), capturedLog(result)).catch(() => undefined);
    capture?.(result.tail);
    return result.code;
  };
}
