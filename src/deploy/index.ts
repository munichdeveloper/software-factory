import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import type { Config } from '../config/index.js';
import { docPathsInRepository, underDocPath } from '../runtime/docs-prefilter.js';
import { DEPLOYMENT_MARKER, type DeployPort, type DeploymentState } from './github.js';
import { acceptanceEnvironmentScript, activateScript, environmentScript, remoteValue, uploadScript } from './remote.js';
import { runProcess, type RemoteResult, type Transport } from './transport.js';

export type DeployEvent = { name: string; ref: string; payload: Record<string, unknown> };
export type DeployDecision =
  | { deploy: true; sha: string; source: string }
  | { deploy: false; reason: string; sha?: string };
export type DeployOutcome = 'deployed' | 'rolled-back' | 'verify-failed' | 'failed';
export type DeployReport = { outcome: DeployOutcome; sha: string; previous: string | null; deploymentId: number | null; detail: string };

const SHA = /^[a-f0-9]{40}$/;

/** Reads the triggering Actions event (GITHUB_EVENT_NAME/GITHUB_EVENT_PATH/GITHUB_REF). */
export async function readEvent(env: NodeJS.ProcessEnv = process.env): Promise<DeployEvent> {
  let payload: Record<string, unknown> = {};
  if (env.GITHUB_EVENT_PATH) {
    try { payload = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')) as Record<string, unknown>; } catch { payload = {}; }
  }
  return { name: env.GITHUB_EVENT_NAME ?? '', ref: env.GITHUB_REF ?? '', payload };
}

/**
 * True when the tree of the merge commit equals the tree of the head of a merged pull request whose latest run of every
 * listed workflow succeeded. A moved base changes the tree, a red, pending or missing run never qualifies.
 */
async function mergeEqualsCheckedPull(workflows: string[], sha: string, port: DeployPort): Promise<boolean> {
  const heads = await port.mergedPullHeads(sha);
  if (!heads.length) return false;
  const tree = await port.commitTree(sha);
  for (const head of heads) {
    if (await port.commitTree(head) !== tree) continue;
    const runs = await port.workflowRuns(head);
    const green = workflows.every(name => {
      const latest = runs.filter(r => r.name === name && r.event === 'pull_request').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return latest?.status === 'completed' && latest.conclusion === 'success';
    });
    if (green) return true;
  }
  return false;
}

/**
 * True when everything that changed since the last successful deployment lies under the document paths of this repository:
 * documents are not read at runtime. Compares against the last deployed commit (not the parent), so a skipped code commit is still deployed.
 * Unknown (no docs block, no last deployment, no file list) never skips.
 */
async function onlyDocsSinceLastDeploy(config: Config, sha: string, port: DeployPort, repository: string): Promise<boolean> {
  const docPaths = config.docs ? docPathsInRepository(config.docs.assets, repository) : [];
  if (!docPaths.length) return false;
  const last = await port.lastDeployedSha();
  if (!last || !SHA.test(last)) return false;
  if (last === sha) return false;
  const files = await port.changedFiles(last, sha);
  return !!files && files.length > 0 && files.every(f => docPaths.some(p => underDocPath(f, p)));
}

/**
 * Decides whether this event deploys and which commit. Only the current head of
 * the default branch is ever deployed: an older commit is skipped because the
 * newer commit's own run deploys it. With trigger "checks", every configured
 * workflow must have succeeded for exactly that commit.
 */
export async function planDeploy(config: Config, event: DeployEvent, port: DeployPort, repository = ''): Promise<DeployDecision> {
  const deploy = config.deploy;
  const docsOnly = (sha: string) => onlyDocsSinceLastDeploy(config, sha, port, repository);
  if (!deploy.enabled) return { deploy: false, reason: 'disabled' };
  const branch = await port.defaultBranch();
  let sha: string;
  let source = event.name;
  if (event.name === 'workflow_dispatch') sha = branch.sha;
  else if (event.name === 'push') {
    if (event.ref !== `refs/heads/${branch.name}`) return { deploy: false, reason: 'not-default-branch' };
    sha = String(event.payload.after ?? '');
    if (deploy.trigger === 'checks') {
      // Shortcut: a merge commit whose tree is the tree of a green-checked PR head needs no second CI run.
      if (!SHA.test(sha)) return { deploy: false, reason: 'invalid-commit' };
      if (sha !== branch.sha) return { deploy: false, reason: 'superseded', sha };
      if (!(await mergeEqualsCheckedPull(deploy.workflows, sha, port))) return { deploy: false, reason: 'waiting-for-checks', sha };
      if (await docsOnly(sha)) return docsOnlyDecision(sha);
      return { deploy: true, sha, source: 'push:checked-pull-request' };
    }
  } else if (event.name === 'workflow_run') {
    if (deploy.trigger !== 'checks') return { deploy: false, reason: 'push-trigger-configured' };
    const run = (event.payload.workflow_run ?? {}) as Record<string, unknown>;
    if (run.event !== 'push' || run.head_branch !== branch.name) return { deploy: false, reason: 'not-default-branch' };
    if (!deploy.workflows.includes(String(run.name))) return { deploy: false, reason: 'unrelated-workflow' };
    if (run.conclusion !== 'success') return { deploy: false, reason: 'checks-failed', sha: String(run.head_sha ?? '') };
    sha = String(run.head_sha ?? '');
    source = `workflow_run:${String(run.name)}`;
    if (SHA.test(sha) && sha === branch.sha && await port.hasDeployed(sha)) return { deploy: false, reason: 'already-deployed', sha };
  } else return { deploy: false, reason: 'unsupported-event' };
  if (!SHA.test(sha)) return { deploy: false, reason: 'invalid-commit' };
  if (sha !== branch.sha) return { deploy: false, reason: 'superseded', sha };
  if (deploy.trigger === 'checks') {
    const runs = await port.workflowRuns(sha);
    for (const name of deploy.workflows) {
      const latest = runs.filter(r => r.name === name && r.event === 'push').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!latest || latest.status !== 'completed') return { deploy: false, reason: 'checks-pending', sha };
      if (latest.conclusion !== 'success') return { deploy: false, reason: 'checks-failed', sha };
    }
  }
  if (event.name !== 'workflow_dispatch' && await docsOnly(sha)) return docsOnlyDecision(sha);
  return { deploy: true, sha, source };
}

function docsOnlyDecision(sha: string): DeployDecision {
  console.log('::notice title=Software Factory deploy::Deployment skipped (docs-only): since the last deployed commit only documentation paths (docs.assets[].path) changed.');
  return { deploy: false, reason: 'docs-only', sha };
}

export type DeployEnvironment = { values: [string, string][]; empty: string[] };
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Parses the wrapper's `deploy-env` input: one `NAME=value` per line, typically
 * `NAME=${{ secrets.X }}`. Blank lines and `#` comments are ignored. A name
 * whose value is empty (an unset secret) is left out and reported by name.
 * Values are written single-quoted (literal for Docker Compose), so they cannot
 * contain a single quote. Errors never include a value.
 */
export function parseDeployEnvironment(text: string, label = 'deploy-env'): DeployEnvironment {
  const values: [string, string][] = [], empty: string[] = [], seen = new Set<string>();
  text.replace(/\r\n?/g, '\n').split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const at = line.indexOf('=');
    const name = at > 0 ? line.slice(0, at).trim() : '';
    if (!ENV_NAME.test(name)) throw new Error(`${label} line ${index + 1} is not NAME=value`);
    if (seen.has(name)) throw new Error(`${label} names ${name} twice`);
    seen.add(name);
    const value = line.slice(at + 1).trim();
    if (value.includes("'")) throw new Error(`${label} value of ${name} contains a single quote`);
    if (value) values.push([name, value]); else empty.push(name);
  });
  return { values, empty };
}

/** Names deploy.secrets declares that the wrapper's deploy-env neither passed nor left empty: the wrapper is out of date. */
export function missingDeploySecrets(secrets: Record<string, string>, environment: DeployEnvironment): string[] {
  const passed = new Set([...environment.values.map(([name]) => name), ...environment.empty]);
  return Object.keys(secrets).filter(name => !passed.has(name)).sort();
}

/** Env file content for Docker Compose; single-quoted values are taken literally. */
export function renderDeployEnvironment(environment: DeployEnvironment): string {
  return environment.values.map(([name, value]) => `${name}='${value}'\n`).join('');
}

/** Starts `git archive` for the checked-out commit and returns its tar stream. */
export function archive(sourceDir: string) {
  const child = spawn('git', ['-C', sourceDir, 'archive', '--format=tar', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] });
  // Consume immediately: Node discards unread child output once the process exits,
  // which would otherwise race with the asynchronous transport setup.
  const stream = new PassThrough({ highWaterMark: 1 << 20 });
  child.stdout.pipe(stream);
  const done = new Promise<number>(resolve => { child.on('close', code => resolve(code ?? 1)); child.on('error', () => { stream.destroy(); resolve(1); }); });
  /** Ends `git archive` and destroys the stream: with nobody reading, git would block on its write and `done` never settle. */
  const abort = () => { child.kill('SIGKILL'); stream.destroy(); };
  return { stream, done, abort };
}

/** Upper bound for the upload and for writing each environment file; never more than what is left of deploy.timeoutMinutes. */
export const SHORT_STEP_LIMIT_MS = 5 * 60000;
/** How long past a step's limit a transport that ignores its timeout is waited for. */
const TRANSPORT_GRACE_MS = 5000;

export type DeployContext = { config: Config; sha: string; sourceDir: string; transport: Transport; port: DeployPort; logUrl?: string; log?: (line: string) => void;
  /** Updated with the phase the deploy is currently in, so a caller's hard limit can name where it hung. */
  progress?: { phase: string };
  /** Values from the wrapper's `deploy-env` input, written to the release's `.sf-deploy.env`. */
  environment?: DeployEnvironment;
  /** Values from the wrapper's `acceptance-env` input, written to the release's own `.sf-acceptance.env` (never to `.sf-deploy.env`). */
  acceptanceEnvironment?: DeployEnvironment };

/** Uploads the exact commit and activates it on the target, recording a GitHub deployment. */
export async function executeDeploy(context: DeployContext): Promise<DeployReport> {
  const { config, sha, sourceDir, transport, port, logUrl } = context;
  const deploy = config.deploy;
  const log = context.log ?? (() => {});
  const head = await runProcess('git', ['-C', sourceDir, 'rev-parse', 'HEAD']);
  if (head.code !== 0 || head.stdout.trim() !== sha) throw new Error('Deployment source does not match the planned commit');
  let deploymentId: number | null = null;
  const status = async (state: DeploymentState, description: string) => {
    if (deploymentId !== null) await port.setDeploymentStatus(deploymentId, state, description, logUrl).catch(() => log('Deployment status could not be recorded'));
  };
  if (deploy.githubDeployment) {
    deploymentId = await port.createDeployment(sha, deploy.environment, `${DEPLOYMENT_MARKER} ${sha.slice(0, 12)}`);
    await status('in_progress', 'Uploading release');
  }
  const began = Date.now();
  const deadline = began + deploy.timeoutMinutes * 60000;
  // Every remote call gets what is left of deploy.timeoutMinutes, so the phases together never exceed it.
  const timeoutMs = () => Math.max(1000, deadline - Date.now());
  const stepMs = () => Math.min(SHORT_STEP_LIMIT_MS, timeoutMs());
  const budgetArg = (ms: number) => String(Math.max(1, Math.floor(ms / 1000) - 5));
  /** Runs a remote call; a transport that does not answer within its limit (plus grace) fails the deploy naming the phase. */
  const call = async (phase: string, ms: number, run: () => Promise<RemoteResult>, abort?: () => void): Promise<RemoteResult> => {
    enter(phase);
    let timer: NodeJS.Timeout | undefined;
    const silent = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Deployment phase ${phase} timed out after ${seconds(ms)}`)), ms + TRANSPORT_GRACE_MS); });
    try {
      const result = await Promise.race([run(), silent]);
      if (result.code !== 0 && result.stderr.includes('Timed out')) abort?.();
      return result;
    } catch (error) { abort?.(); throw error; } finally { clearTimeout(timer); }
  };
  const enter = (phase: string) => { if (context.progress) context.progress.phase = phase; };
  const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
  const phaseLine = (name: string, start: number, ms: number, detail = '') =>
    log(`Phase ${name}: start ${new Date(start).toISOString().slice(11, 19)}Z duration ${seconds(ms)}${detail}`);
  let streamed = false;
  const onLine = (line: string) => {
    const started = /^SF_DEPLOY_PHASE_START=(\w+)$/.exec(line);
    if (started) { enter(started[1]!); streamed = true; return; }
    const ended = /^SF_DEPLOY_PHASE=(\w+) start=(\S+) duration=(\S+) status=(\d+)$/.exec(line);
    if (ended) { streamed = true; log(`Phase ${ended[1]}: start ${ended[2]} duration ${ended[3]}${ended[4] === '0' ? '' : ` (failed, exit ${ended[4]})`}`); }
  };
  try {
    enter('upload');
    const uploadStart = Date.now();
    const tar = archive(sourceDir);
    const uploadMs = stepMs();
    const upload = await call('upload', uploadMs, () => transport.run(uploadScript, [deploy.path, sha, budgetArg(uploadMs)], tar.stream, uploadMs), tar.abort);
    phaseLine('upload', uploadStart, Date.now() - uploadStart, upload.code === 0 ? '' : ` (failed, exit ${upload.code})`);
    // A failed upload leaves nobody reading the archive: end it instead of waiting for it.
    if (upload.code !== 0) tar.abort();
    if (upload.code !== 0 || (await tar.done) !== 0 || remoteValue(upload.stdout, 'SF_DEPLOY_UPLOADED') !== sha) {
      log(upload.stderr.trim());
      throw new Error(`Deployment upload failed (exit ${upload.code})`);
    }
    log(`Uploaded ${sha} to ${deploy.path}/releases/${sha}`);
    const environment = context.environment ?? { values: [], empty: [] };
    const writeMs = stepMs();
    const written = await call('environment', writeMs, () => transport.run(environmentScript, [deploy.path, sha, budgetArg(writeMs)], Readable.from([renderDeployEnvironment(environment)]), writeMs));
    if (written.code !== 0 || remoteValue(written.stdout, 'SF_DEPLOY_ENVIRONMENT') !== sha) {
      log(written.stderr.trim());
      throw new Error(`Deployment environment could not be written (exit ${written.code})`);
    }
    if (environment.values.length) log(`Deployment environment: ${environment.values.map(([name]) => name).join(', ')}`);
    if (environment.empty.length) log(`Deployment environment left out (empty): ${environment.empty.join(', ')}`);
    const acceptance = context.acceptanceEnvironment ?? { values: [], empty: [] };
    const acceptanceMs = stepMs();
    const acceptanceWritten = await call('acceptance-environment', acceptanceMs, () => transport.run(acceptanceEnvironmentScript, [deploy.path, sha, budgetArg(acceptanceMs)], Readable.from([renderDeployEnvironment(acceptance)]), acceptanceMs));
    if (acceptanceWritten.code !== 0 || remoteValue(acceptanceWritten.stdout, 'SF_DEPLOY_ACCEPTANCE_ENVIRONMENT') !== sha) {
      log(acceptanceWritten.stderr.trim());
      throw new Error(`Acceptance environment could not be written (exit ${acceptanceWritten.code})`);
    }
    if (acceptance.values.length) log(`Acceptance environment: ${acceptance.values.map(([name]) => name).join(', ')}`);
    if (acceptance.empty.length) log(`Acceptance environment left out (empty): ${acceptance.empty.join(', ')}`);
    const project = deploy.project ?? deploy.path.split('/').at(-1)!.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const activateMs = timeoutMs();
    const result = await call('activate', activateMs, () => transport.run(activateScript, [deploy.path, sha, project, deploy.composeFile, deploy.envFile ?? '',
      String(deploy.keepReleases), deploy.healthcheck.url ?? '', String(deploy.healthcheck.timeoutSeconds), deploy.rollback ? '1' : '0',
      deploy.verify.script ?? '', String(deploy.verify.timeoutSeconds), deploy.verify.rollback ? '1' : '0', budgetArg(activateMs)], undefined, activateMs, onLine));
    // Transports that cannot stream deliver the phase lines only now.
    if (!streamed) for (const line of result.stdout.split('\n')) onLine(line);
    if (result.stderr.trim()) log(result.stderr.trim());
    const unpruned = [...result.stdout.matchAll(/^SF_DEPLOY_PRUNE_FAILED=(.*)$/gm)].map(match => match[1]!.trim());
    if (unpruned.length) log(`Warning: old releases could not be removed (check their owner on the target): ${unpruned.join(', ')}`);
    const previousRelease = remoteValue(result.stdout, 'SF_DEPLOY_PREVIOUS');
    const previous = previousRelease && previousRelease !== 'none' ? previousRelease : null;
    const error = remoteValue(result.stdout, 'SF_DEPLOY_ERROR');
    const outcome = remoteValue(result.stdout, 'SF_DEPLOY_RESULT');
    if (result.code === 0 && outcome === 'deployed') {
      await status('success', `Deployed ${sha.slice(0, 12)}`);
      return { outcome: 'deployed', sha, previous, deploymentId, detail: 'Release started and verified' };
    }
    const verifyFailed = remoteValue(result.stdout, 'SF_DEPLOY_VERIFY') === 'failed';
    const detail = error ? `Precondition failed: ${error}`
      : outcome === 'verify-failed' ? 'Release started but its verification failed; the release stays active'
      : outcome === 'rolled-back' ? `Release ${verifyFailed ? 'failed its verification' : 'failed'}; previous release ${previous?.slice(0, 12)} restored`
      : outcome === 'rollback-failed' ? 'Release failed and the rollback also failed'
      : `Release failed (exit ${result.code})`;
    await status('failure', detail);
    return { outcome: outcome === 'rolled-back' ? 'rolled-back' : outcome === 'verify-failed' ? 'verify-failed' : 'failed', sha, previous, deploymentId, detail };
  } catch (error) {
    await status('error', error instanceof Error ? error.message : 'Deployment failed');
    throw error;
  } finally {
    await transport.close();
  }
}

export function deploySummary(report: DeployReport | null, decision: DeployDecision, environment: string): string {
  if (!report) return `# Software Factory deploy\n\nNo deployment: ${decision.deploy ? 'dry run' : decision.reason}${decision.sha ? ` (${decision.sha.slice(0, 12)})` : ''}.\n`;
  return `# Software Factory deploy\n\n| | |\n|---|---|\n| Environment | ${environment.replace(/[|<>`]/g, '')} |\n| Commit | \`${report.sha}\` |\n` +
    `| Outcome | ${report.outcome} |\n| Previous release | ${report.previous ? `\`${report.previous}\`` : '–'} |\n| Detail | ${report.detail.replace(/[|<>`]/g, '')} |\n`;
}
