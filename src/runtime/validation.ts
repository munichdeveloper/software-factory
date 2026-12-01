import { readFile, writeFile, mkdir, lstat, realpath, unlink, chmod } from 'node:fs/promises';
import { resolve, dirname, relative, isAbsolute, join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { codingArtifactSchema, validateChanges, type CodingArtifact } from '../workers/coding.js';
import { codingExecutionSchema } from './coding-contract.js';
import { hash } from '../state/identity.js';
import { validationPlanSchema, validationReportSchema, type ValidationPlan, type ValidationReport } from './validation-contract.js';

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
export type ValidationCommand = (name: string, args: string[], seconds: number, environment: Record<string, string>,
  capture?: (output: string) => void) => Promise<number>;
const excerptLines = 40;
/**
 * Budgets of the output excerpts in UTF-8 bytes as they are serialized into `validation.json` (JSON escapes counted):
 * one check's excerpt, and all excerpts of a report together. The executor reads at most 60000 bytes of that file
 * (`decodeValidationArchive`); the excerpts leave room for the rest of the report, which stays below 5000 bytes even
 * with all 13 checks. Earlier failed checks are served first.
 */
export const excerptBytes = 6000, excerptTotalBytes = 24000;
const serializedBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
/** The last lines of a check's output, control characters removed, for the report and the status comment. */
export function outputExcerpt(output: string, bytes = excerptBytes): string | undefined {
  const escape = String.fromCharCode(27), lone = (c: string) => c.length === 1 && c >= '\uD800' && c <= '\uDFFF';
  const printable = (c: string) => (c === '\n' || c === '\t' || c >= ' ' && c !== String.fromCharCode(127)) && !lone(c);
  const plain = [...output.replace(new RegExp(`${escape}\\[[0-9;?]*[ -/]*[@-~]`, 'g'), '').replace(/\r\n?/g, '\n')].filter(printable).join('')
    .split('\n').map(line => line.trimEnd());
  while (plain.length && !plain[plain.length - 1]) plain.pop();
  // Whole code points from the end, as many as the byte budget takes.
  const points = [...plain.slice(-excerptLines).join('\n').trim()];
  let start = points.length, used = 0;
  while (start > 0 && used + serializedBytes(points[start - 1]!) <= bytes) used += serializedBytes(points[--start]!);
  const text = points.slice(start).join('').trim();
  return text || undefined;
}
// Playwright's own words for a browser it could not start, as opposed to a test that failed in a running browser.
const browserLaunchFailure = /Failed to launch (?:chromium|chrome|the browser process)|Executable doesn't exist at /i;
// Prints the executable of the Chromium that the project's own playwright package installs, as one JSON string line.
const chromiumPathScript = 'process.stdout.write("\\n" + JSON.stringify(require("playwright").chromium.executablePath()) + "\\n")';
/**
 * The Chromium path the script above printed: an absolute path of printable characters (spaces allowed). It is
 * handed over as one `KEY=value` argument, never through a shell, so no further character limit applies.
 */
export function chromiumPath(output: string): string | undefined {
  const line = output.split('\n').map(l => l.trim()).filter(Boolean).pop();
  let path: unknown;
  try { path = JSON.parse(line ?? ''); } catch { return undefined; }
  return typeof path === 'string' && path.startsWith('/') && path.length <= 4096 && [...path].every(c => c >= ' ' && c !== String.fromCharCode(127)) ? path : undefined;
}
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
type Outcome = { exitCode: number; output: string };
async function startDatabase(name: string, service: { version: number; env: string }, environment: Record<string, string>,
  run: (args: string[], limit: number) => Promise<Outcome>): Promise<Outcome> {
  let port: number;
  try { port = await freeLoopbackPort(); } catch { return { exitCode: -1, output: 'no free loopback port for the test database' }; }
  const start = await run(['docker', 'run', '--detach', '--name', name, '--publish', `127.0.0.1:${port}:5432`, '--env', `POSTGRES_USER=${databaseUser}`, '--env', `POSTGRES_DB=${databaseName}`,
    '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', `postgres:${service.version}`], 300);
  if (start.exitCode !== 0) return start;
  // Probing over TCP: the image's initialisation server listens on its socket only.
  let probe = start;
  for (let attempt = 0; attempt < 60; attempt++) {
    probe = await run(['docker', 'exec', name, 'pg_isready', '--host', '127.0.0.1', '--username', databaseUser, '--dbname', databaseName], 10);
    if (probe.exitCode === 0) { environment[service.env] = `postgresql://${databaseUser}@127.0.0.1:${port}/${databaseName}`; return probe; }
    await new Promise(r => setTimeout(r, 1000));
  }
  return { exitCode: 1, output: `${probe.output}\nthe test database was not ready within 60 seconds` };
}
export async function runCodingValidation(options: { target: string; artifact: CodingArtifact; plan: ValidationPlan; workflowRunId: number; sourceRunId?: number;
  command: ValidationCommand; hosted: boolean; note?: (name: string, text: string) => Promise<void>; writable?: Writable }): Promise<ValidationReport> {
  const { artifact, command } = options, plan = validationPlanSchema.parse(options.plan), root = await realpath(resolve(options.target));
  const report: ValidationReport = { version: 1, executionId: artifact.result.executionId, taskId: artifact.result.taskId, taskVersion: artifact.result.taskVersion,
    baseSha: artifact.baseSha, artifactHash: hash(artifact), planHash: hash(plan), workflowRunId: options.workflowRunId, sourceRunId: options.sourceRunId ?? options.workflowRunId, runAttempt: 1,
    status: 'invalid', checks: [], reason: 'VALIDATION_SETUP_FAILED', modelSecretPresent: false, workspaceUnchanged: false };
  if (!['success', 'blocked'].includes(artifact.result.status) || !artifact.changes.length) return { ...report, status: 'unsupported', reason: 'NO_PUBLISHABLE_CHANGES' };
  const started = Date.now(), budget = plan.timeoutMinutes * 60;
  // Every command hands back the tail of its output; a failed check keeps the last lines of it in the report, together
  // with what the validation itself found (budget used up, generated files out of date, a database that never got ready).
  const run = async (name: string, args: string[], limit: number, budgeted = true): Promise<Outcome> => {
    const remaining = budgeted ? Math.floor(budget - (Date.now() - started) / 1000) : limit;
    if (remaining <= 0) return { exitCode: -1, output: `not run: the validation time budget of ${plan.timeoutMinutes} minutes is used up` };
    let output = '';
    const exitCode = await command(name, args, Math.min(limit, remaining), environment, text => { output = text; })
      .catch(() => { output = `${output}\nthe command could not be run`; return -1; });
    return { exitCode, output };
  };
  type CheckName = ValidationReport['checks'][number]['name'];
  let excerptBudget = excerptTotalBytes;
  const record = (name: CheckName, { exitCode, output }: Outcome) => {
    // A remainder too small to show a line is not spent on a fragment.
    const excerpt = exitCode === 0 || excerptBudget < 1000 ? undefined : outputExcerpt(output, Math.min(excerptBytes, excerptBudget));
    if (excerpt) excerptBudget -= serializedBytes(excerpt);
    report.checks.push({ name, status: exitCode === 0 ? 'passed' : 'failed', exitCode, ...(excerpt ? { output: excerpt } : {}) }); return exitCode === 0;
  };
  const check = async (name: CheckName, args: string[], limit = 300) => record(name, await run(name, args, limit));
  const environment: Record<string, string> & { COMPOSE_PROJECT_NAME: string } = { ...plan.environment, CI: 'true', COMPOSE_PROJECT_NAME: `${plan.composeProjectPrefix}-${options.workflowRunId}` };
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
      if (await check('install', [...mvn, 'validate'], 600)) {
        await check('build', [...mvn, '-DskipTests', 'package'], 1200);
        await check('test', [...mvn, 'verify'], 1500);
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
        databaseReady = record('database-start', await startDatabase(database, plan.services.postgres, environment, (args, limit) => run('database-start', args, limit)));
        if (!databaseReady) report.reason = 'TEST_INFRASTRUCTURE_FAILED';
      }
      const installed = databaseReady && await check('install', ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
      if (installed) {
        await check('test', ['npm', 'test']);
        const built = await check('build', ['npm', 'run', 'build']);
        if (packageFile.scripts['test:e2e']) {
          if (built) {
            // A browser that cannot be installed or launched is a runner problem, not the change's: no rework.
            let browserReady = true;
            const playwright = await lstat(join(root, 'node_modules/playwright/cli.js')).then(() => true, () => false);
            if (playwright) {
              let install = await run('browser-install', ['node', 'node_modules/playwright/cli.js', 'install', 'chromium'], 180);
              // The browser just installed is handed to the project's config; a value of the plan wins. A path that
              // cannot be resolved is part of a failed browser setup, not something to skip silently.
              if (install.exitCode === 0 && !('CHROMIUM_PATH' in plan.environment)) {
                const resolved = await run('browser-path', ['node', '-e', chromiumPathScript], 60), path = resolved.exitCode === 0 ? chromiumPath(resolved.output) : undefined;
                if (path) environment.CHROMIUM_PATH = path;
                else install = { exitCode: resolved.exitCode === 0 ? 1 : resolved.exitCode,
                  output: `${resolved.output}\nChromium was installed, but the project's playwright package did not name the path of its executable (chromium.executablePath())` };
              }
              browserReady = record('browser-install', install);
            }
            if (browserReady) {
              const e2e = await run('browser', ['npm', 'run', 'test:e2e'], 300);
              if (!record('browser', e2e) && browserLaunchFailure.test(e2e.output)) report.reason = 'TEST_INFRASTRUCTURE_FAILED';
            } else { report.reason = 'TEST_INFRASTRUCTURE_FAILED'; report.checks.push({ name: 'browser', status: 'skipped', exitCode: null }); }
          }
          else report.checks.push({ name: 'browser', status: 'skipped', exitCode: null });
        } else report.checks.push({ name: 'browser', status: 'skipped', exitCode: null });
        if (plan.profile === 'npm-docker') {
          const compose = ['docker', 'compose', '--file', 'compose.yaml', '--project-name', environment.COMPOSE_PROJECT_NAME];
          if (await check('compose-config', [...compose, 'config', '--quiet'], 60)) {
            docker = true;
            if (await check('docker-start', [...compose, 'up', '--build', '-d', '--wait', '--wait-timeout', '180'], 600)) await check('docker-smoke', ['node', 'tests/docker-smoke.mjs'], 300);
          }
        }
      }
    }
    if (plan.generated?.length && report.status === 'failed' && report.checks.length && report.checks.every(c => c.status !== 'failed')) {
      const messages: string[] = [], outputs: string[] = []; let ok = true;
      for (const entry of plan.generated) {
        const was = await snapshot(root, entry.paths), { exitCode, output } = await run('generated', entry.command.split(' '), 600);
        if (exitCode !== 0 && output.trim()) outputs.push(output);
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
      // The validation's own findings come last, so the excerpt keeps them after the commands' output.
      record('generated', { exitCode: ok ? 0 : 1, output: [...outputs, ...messages].join('\n') });
      if (!ok) await options.note?.('generated', messages.join('\n') + '\n').catch(() => undefined);
    }
  } catch { report.status = 'unsupported'; report.reason = 'UNSUPPORTED_PROJECT'; }
  finally {
    // Clean-up runs outside the time budget.
    if (database) record('database-stop', await run('database-stop', ['docker', 'rm', '--force', '--volumes', database], 60, false));
    if (docker) record('docker-stop', await run('docker-stop', ['docker', 'compose', '--file', 'compose.yaml', '--project-name', environment.COMPOSE_PROJECT_NAME, 'down', '--volumes', '--remove-orphans'], 60, false));
    if (before) {
      try { report.workspaceUnchanged = await fingerprint(root, paths) === before; } catch { report.workspaceUnchanged = false; }
      record('source-integrity', { exitCode: report.workspaceUnchanged ? 0 : 1, output: 'the checks modified files of the repository or of the change' });
      if (!report.workspaceUnchanged) { report.status = 'failed'; report.reason = 'SOURCE_CHANGED'; }
    }
  }
  if (report.status === 'failed' && report.workspaceUnchanged && report.checks.length && report.checks.every(c => c.status !== 'failed')) { report.status = 'passed'; report.reason = 'CHECKS_COMPLETED'; }
  return validationReportSchema.parse(report);
}
// A slot of the Factory's runner pool has no Docker socket: its jobs reach the slot's daemon over loopback TCP, named
// by the runner's DOCKER_HOST (docs/self-hosted-runners.md). The validation account starts with an empty environment,
// so without this its Docker checks cannot reach any daemon there. Only that loopback form is passed on, taken from
// the runner and never from the plan; a hosted runner sets nothing and its account uses the default socket.
export function runnerDockerHost(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return /^tcp:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(env.DOCKER_HOST ?? '') ? env.DOCKER_HOST : undefined;
}
export function hostedValidationCommand(target: string, logs: string): ValidationCommand {
  return async (name, args, seconds, values, capture) => {
    await mkdir(logs, { recursive: true });
    const docker = runnerDockerHost();
    // The JDK and Maven the validator job prepared (maven profile); absolute paths only, never from the plan.
    const tool = (value: string | undefined) => value && /^\/[\w./-]+$/.test(value) && !value.includes('..') ? value : undefined;
    const java = tool(process.env.JAVA_HOME), maven = tool(process.env.SF_MAVEN_HOME);
    const path = [java && `${java}/bin`, maven && `${maven}/bin`, dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
    return new Promise<number>(resolveExit => {
      const child = spawn('sudo', ['-n', '-u', 'sf-validator', '--', 'env', '-i', 'HOME=/home/sf-validator', `PATH=${path}`, ...(java ? [`JAVA_HOME=${java}`] : []),
        ...Object.entries(values).map(([key, value]) => `${key}=${value}`), ...(docker ? [`DOCKER_HOST=${docker}`] : []), 'timeout', '--kill-after=5s', `${seconds}s`, ...args],
      { cwd: target, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '', size = 0, tail = '';
      const consume = (chunk: Buffer) => { if (size < 64000) text += chunk.subarray(0, 64000 - size).toString(); size += chunk.length; tail = (tail + chunk.toString()).slice(-64000); };
      child.stdout.on('data', consume); child.stderr.on('data', consume);
      child.once('error', () => resolveExit(-1));
      child.once('exit', code => { capture?.(tail); void writeFile(join(logs, `${name}.log`), text).finally(() => resolveExit(code ?? -1)); });
    });
  };
}
