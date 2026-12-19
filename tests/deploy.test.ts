import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { configSchema, loadConfig, type Config } from '../src/config/index.js';
import { executeDeploy, missingDeploySecrets, parseDeployEnvironment, planDeploy, readEvent, renderDeployEnvironment, deploySummary, type DeployEvent } from '../src/deploy/index.js';
import type { CheckRun, DeployPort, DeploymentState } from '../src/deploy/github.js';
import { bashCommand, remoteValue, shellQuote } from '../src/deploy/remote.js';
import { runProcess, SshTransport, type Transport } from '../src/deploy/transport.js';
import { resolveTarget } from '../src/deploy/target.js';

const HEAD = 'a'.repeat(40);
const config = (deploy: Record<string, unknown> = {}): Config => configSchema.parse({ version: 1, factory: { scope: 'deploy test' },
  deploy: { enabled: true, workflows: ['Application checks'], ...deploy } });

class FakePort implements DeployPort {
  runs: CheckRun[] = [];
  head = { name: 'main', sha: HEAD };
  statuses: { id: number; state: DeploymentState; description: string }[] = [];
  created: { sha: string; environment: string }[] = [];
  async defaultBranch() { return this.head; }
  async workflowRuns(sha?: string) { return sha && sha !== HEAD && this.pullRuns ? this.pullRuns : this.runs; }
  pullRuns: CheckRun[] | null = null;
  trees: Record<string, string> = {};
  pulls: string[] = [];
  deployed = false;
  async commitTree(sha: string) { return this.trees[sha] ?? `tree-${sha}`; }
  async mergedPullHeads() { return this.pulls; }
  async hasDeployed() { return this.deployed; }
  last: string | null = null;
  changed: string[] | null = null;
  async lastDeployedSha() { return this.last; }
  async changedFiles() { return this.changed; }
  async createDeployment(sha: string, environment: string) { this.created.push({ sha, environment }); return 7; }
  async setDeploymentStatus(id: number, state: DeploymentState, description: string) { this.statuses.push({ id, state, description }); }
}
const run = (name: string, conclusion: string | null, status = 'completed', createdAt = '2026-11-07T10:00:00Z'): CheckRun =>
  ({ name, event: 'push', status, conclusion, createdAt });
const workflowRun = (overrides: Record<string, unknown> = {}): DeployEvent => ({ name: 'workflow_run', ref: 'refs/heads/main',
  payload: { workflow_run: { name: 'Application checks', event: 'push', head_branch: 'main', conclusion: 'success', head_sha: HEAD, ...overrides } } });

describe('docs-only deploy skip', () => {
  const docsConfig = () => configSchema.parse({ version: 1, factory: { scope: 'deploy test' }, deploy: { enabled: true, trigger: 'push' },
    docs: { onMerge: true, nightly: false, maxCostUsd: 1, assets: [{ id: 'ops', kind: 'manual', path: 'docs/operations', audience: 'operators' }] } });
  const LAST = 'b'.repeat(40);
  const push = (): DeployEvent => ({ name: 'push', ref: 'refs/heads/main', payload: { after: HEAD } });
  const setup = (changed: string[] | null) => { const p = new FakePort(); p.last = LAST; p.changed = changed; return p; };
  it('skips when only documentation changed since the last deploy', async () => {
    expect(await planDeploy(docsConfig(), push(), setup(['docs/operations/ops-agent.md']), 'o/r')).toEqual({ deploy: false, reason: 'docs-only', sha: HEAD });
  });
  it('deploys when a file outside the documentation changed since the last deploy (skipped code commit before a docs commit)', async () => {
    expect(await planDeploy(docsConfig(), push(), setup(['src/a.ts', 'docs/operations/ops-agent.md']), 'o/r')).toMatchObject({ deploy: true });
  });
  it('deploys without docs block, last deploy or file list', async () => {
    expect(await planDeploy(config({ trigger: 'push' }), push(), setup(['docs/x.md']), 'o/r')).toMatchObject({ deploy: true });
    expect(await planDeploy(docsConfig(), push(), new FakePort(), 'o/r')).toMatchObject({ deploy: true });
    expect(await planDeploy(docsConfig(), push(), setup(null), 'o/r')).toMatchObject({ deploy: true });
  });
  it('always deploys on workflow_dispatch', async () => {
    const dispatch: DeployEvent = { name: 'workflow_dispatch', ref: 'refs/heads/main', payload: {} };
    expect(await planDeploy(docsConfig(), dispatch, setup(['docs/operations/ops-agent.md']), 'o/r')).toMatchObject({ deploy: true });
  });
});

describe('deployment planning', () => {
  it('deploys the default-branch head after all configured workflows succeeded', async () => {
    const port = new FakePort();
    port.runs = [run('Application checks', 'success'), run('Lint', 'failure')];
    expect(await planDeploy(config(), workflowRun(), port)).toEqual({ deploy: true, sha: HEAD, source: 'workflow_run:Application checks' });
  });
  it('waits until every listed workflow has completed successfully for the commit', async () => {
    const port = new FakePort();
    const cfg = config({ workflows: ['Application checks', 'Docker'] });
    port.runs = [run('Application checks', 'success'), run('Docker', null, 'in_progress')];
    expect(await planDeploy(cfg, workflowRun(), port)).toMatchObject({ deploy: false, reason: 'checks-pending' });
    port.runs = [run('Application checks', 'success'), run('Docker', 'failure', 'completed', '2026-11-07T11:00:00Z'), run('Docker', 'success')];
    expect(await planDeploy(cfg, workflowRun(), port)).toMatchObject({ deploy: false, reason: 'checks-failed' });
    port.runs = [run('Application checks', 'success')];
    expect(await planDeploy(cfg, workflowRun(), port)).toMatchObject({ deploy: false, reason: 'checks-pending' });
  });
  it('never deploys an older commit when the default branch moved on', async () => {
    const port = new FakePort();
    port.runs = [run('Application checks', 'success')];
    expect(await planDeploy(config(), workflowRun({ head_sha: 'b'.repeat(40) }), port)).toMatchObject({ deploy: false, reason: 'superseded' });
  });
  it.each([
    [{ conclusion: 'failure' }, 'checks-failed'],
    [{ name: 'Other' }, 'unrelated-workflow'],
    [{ head_branch: 'feature' }, 'not-default-branch'],
    [{ event: 'pull_request' }, 'not-default-branch'],
    [{ head_sha: 'not-a-sha' }, 'invalid-commit']
  ])('skips workflow runs that do not qualify: %j', async (overrides, reason) => {
    expect(await planDeploy(config(), workflowRun(overrides), new FakePort())).toMatchObject({ deploy: false, reason });
  });
  it('honours the configured trigger and default branch for pushes', async () => {
    const push = (ref = 'refs/heads/main'): DeployEvent => ({ name: 'push', ref, payload: { after: HEAD } });
    expect(await planDeploy(config(), push(), new FakePort())).toMatchObject({ deploy: false, reason: 'waiting-for-checks' });
    expect(await planDeploy(config({ trigger: 'push' }), push(), new FakePort())).toEqual({ deploy: true, sha: HEAD, source: 'push' });
    expect(await planDeploy(config({ trigger: 'push' }), push('refs/heads/dev'), new FakePort())).toMatchObject({ reason: 'not-default-branch' });
    expect(await planDeploy(config({ trigger: 'push' }), workflowRun(), new FakePort())).toMatchObject({ reason: 'push-trigger-configured' });
  });
  describe('immediate deploy of a merge commit', () => {
    const PR = 'c'.repeat(40);
    const push = (): DeployEvent => ({ name: 'push', ref: 'refs/heads/main', payload: { after: HEAD } });
    const pr = (conclusion: string | null, status = 'completed') => ({ name: 'Application checks', event: 'pull_request', status, conclusion, createdAt: '2026-11-07T10:00:00Z' });
    const setup = (conclusion: string | null = 'success', status = 'completed') => {
      const port = new FakePort();
      port.pulls = [PR]; port.trees = { [HEAD]: 'same', [PR]: 'same' }; port.pullRuns = [pr(conclusion, status)];
      return port;
    };
    it('deploys right away when the merge tree equals the tree of the green PR head', async () => {
      expect(await planDeploy(config(), push(), setup())).toEqual({ deploy: true, sha: HEAD, source: 'push:checked-pull-request' });
    });
    it('waits for the CI of main when the base moved since the check', async () => {
      const port = setup(); port.trees[HEAD] = 'merged-with-moved-base';
      expect(await planDeploy(config(), push(), port)).toMatchObject({ deploy: false, reason: 'waiting-for-checks' });
    });
    it.each([['failure', 'completed'], [null, 'in_progress']])('never deploys a red or pending PR check (%s)', async (conclusion, status) => {
      expect(await planDeploy(config(), push(), setup(conclusion, status))).toMatchObject({ deploy: false, reason: 'waiting-for-checks' });
    });
    it('never deploys without a check run or without a merged PR', async () => {
      const none = setup(); none.pullRuns = [];
      expect(await planDeploy(config(), push(), none)).toMatchObject({ deploy: false });
      const direct = setup(); direct.pulls = [];
      expect(await planDeploy(config(), push(), direct)).toMatchObject({ deploy: false });
    });
    it('does not deploy an older commit, and the later CI run skips a commit that is already deployed', async () => {
      const port = setup(); port.head = { name: 'main', sha: 'd'.repeat(40) };
      expect(await planDeploy(config(), push(), port)).toMatchObject({ deploy: false, reason: 'superseded' });
      const done = new FakePort(); done.runs = [run('Application checks', 'success')]; done.deployed = true;
      expect(await planDeploy(config(), workflowRun(), done)).toMatchObject({ deploy: false, reason: 'already-deployed' });
    });
  });
  it('still deploys on the CI run of main after a push run that ended without a deploy', async () => {
    const PR = 'c'.repeat(40);
    const port = new FakePort();
    port.pulls = [PR]; port.trees = { [HEAD]: 'merged-with-moved-base', [PR]: 'pr-tree' }; port.runs = [run('Application checks', 'success')];
    const pushed: DeployEvent = { name: 'push', ref: 'refs/heads/main', payload: { after: HEAD } };
    expect(await planDeploy(config(), pushed, port)).toMatchObject({ deploy: false, reason: 'waiting-for-checks' });
    // That run only left GitHub's environment record of the wrapper job; nothing was deployed, so hasDeployed stays false.
    expect(await planDeploy(config(), workflowRun(), port)).toEqual({ deploy: true, sha: HEAD, source: 'workflow_run:Application checks' });
  });
  it('lets a manual dispatch redeploy the current head, still gated by checks', async () => {
    const port = new FakePort();
    const dispatch: DeployEvent = { name: 'workflow_dispatch', ref: 'refs/heads/main', payload: {} };
    expect(await planDeploy(config(), dispatch, port)).toMatchObject({ deploy: false, reason: 'checks-pending' });
    port.runs = [run('Application checks', 'success')];
    expect(await planDeploy(config(), dispatch, port)).toMatchObject({ deploy: true, sha: HEAD });
    expect(await planDeploy(config({ trigger: 'push' }), dispatch, new FakePort())).toMatchObject({ deploy: true });
  });
  it('is inert when disabled or for unsupported events', async () => {
    expect(await planDeploy(configSchema.parse({ version: 1, factory: { scope: 'x' } }), workflowRun(), new FakePort())).toEqual({ deploy: false, reason: 'disabled' });
    expect(await planDeploy(config(), { name: 'schedule', ref: '', payload: {} }, new FakePort())).toMatchObject({ reason: 'unsupported-event' });
  });
  it('reads the Actions event payload and tolerates a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-event-'));
    await writeFile(join(dir, 'event.json'), JSON.stringify({ after: HEAD }));
    expect(await readEvent({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_PATH: join(dir, 'event.json') }))
      .toEqual({ name: 'push', ref: 'refs/heads/main', payload: { after: HEAD } });
    expect((await readEvent({ GITHUB_EVENT_PATH: join(dir, 'missing.json') })).payload).toEqual({});
    await rm(dir, { recursive: true, force: true });
  });
});

describe('configuration', () => {
  it('is disabled by default and requires workflows for the checks trigger', () => {
    const parsed = loadConfig('version: 1\nfactory:\n  scope: test\n');
    expect(parsed.deploy).toMatchObject({ enabled: false, provider: 'docker-ssh', trigger: 'checks', path: '/opt/app', envFile: '.env', githubDeployment: false });
    expect(() => loadConfig('version: 1\nfactory:\n  scope: test\ndeploy:\n  enabled: true\n')).toThrow('deploy.workflows');
    expect(loadConfig('version: 1\nfactory:\n  scope: test\ndeploy:\n  enabled: true\n  trigger: push\n').deploy.enabled).toBe(true);
  });
  it.each([
    ['path', '/opt/../etc'], ['path', 'relative'], ['path', '/opt/app;rm -rf /'], ['composeFile', '../compose.yaml'],
    ['composeFile', 'compose.txt'], ['project', 'Upper'], ['user', 'root;id'], ['host', 'host name'], ['envFile', '../.env']
  ])('rejects unsafe %s %j', (key, value) => {
    expect(configSchema.safeParse({ version: 1, factory: { scope: 'x' }, deploy: { trigger: 'push', [key]: value } }).success).toBe(false);
  });
});

describe('connection settings', () => {
  const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----';
  it('reports missing secrets instead of failing', () => {
    expect(resolveTarget(config(), {})).toEqual({ missing: ['DEPLOY_HOST', 'DEPLOY_USER', 'DEPLOY_SSH_KEY', 'DEPLOY_KNOWN_HOSTS'] });
  });
  it('prefers configuration over secrets and validates them', () => {
    const env = { DEPLOY_HOST: 'ignored.example', DEPLOY_USER: 'deploy', DEPLOY_PORT: '2222', DEPLOY_SSH_KEY: key, DEPLOY_KNOWN_HOSTS: 'vps ssh-ed25519 AAAA' };
    expect(resolveTarget(config({ host: 'vps.example.com' }), env)).toEqual({ host: 'vps.example.com', user: 'deploy', port: 2222, privateKey: key, knownHosts: env.DEPLOY_KNOWN_HOSTS });
    expect(() => resolveTarget(config(), { ...env, DEPLOY_HOST: 'bad host' })).toThrow('Deployment host is invalid');
    expect(() => resolveTarget(config(), { ...env, DEPLOY_USER: 'Root' })).toThrow('Deployment user is invalid');
    expect(() => resolveTarget(config(), { ...env, DEPLOY_PORT: '70000' })).toThrow('Deployment port is invalid');
    expect(() => resolveTarget(config(), { ...env, DEPLOY_SSH_KEY: 'ssh-ed25519 AAAA public' })).toThrow('private key');
    expect(resolveTarget(config({ port: 22 }), env)).toMatchObject({ port: 22, host: 'ignored.example' });
  });
});

describe('deployment environment', () => {
  it('parses NAME=value lines, leaves out empty values and renders literal values', () => {
    const parsed = parseDeployEnvironment('# merge review\r\nOPENAI_API_KEY=sk-a$b=c\n\n  EMPTY=  \nOTHER = x y \n');
    expect(parsed).toEqual({ values: [['OPENAI_API_KEY', 'sk-a$b=c'], ['OTHER', 'x y']], empty: ['EMPTY'] });
    expect(renderDeployEnvironment(parsed)).toBe("OPENAI_API_KEY='sk-a$b=c'\nOTHER='x y'\n");
    expect(parseDeployEnvironment('')).toEqual({ values: [], empty: [] });
  });
  it.each([
    ['no-equals-sign', 'line 1 is not NAME=value'],
    ['=value', 'line 1 is not NAME=value'],
    ['1A=x', 'line 1 is not NAME=value'],
    ['A=x\nA=y', 'names A twice'],
    ["A=it's", 'value of A contains a single quote']
  ])('rejects %j without echoing the value', (text, message) => {
    expect(() => parseDeployEnvironment(text)).toThrow(message);
    try { parseDeployEnvironment(text); } catch (error) { expect(String(error)).not.toContain('value=x'); }
  });
});

describe('shell quoting', () => {
  it('passes arbitrary values unchanged through a remote shell', () => {
    const values = ["it's", '$(id)', '`x`', 'a b', ''];
    const out = execFileSync('sh', ['-c', bashCommand('printf "%s\\n" "$@"', values)], { encoding: 'utf8' });
    expect(out).toBe(values.map(v => `${v}\n`).join(''));
    expect(shellQuote("a'b")).toBe(`'a'"'"'b'`);
    expect(remoteValue('X=1\nSF_DEPLOY_RESULT=failed\nSF_DEPLOY_RESULT=deployed\n', 'SF_DEPLOY_RESULT')).toBe('deployed');
  });
});

/** Runs the remote command through `sh -c`, exactly as sshd does, but on this machine. */
class LocalTransport implements Transport {
  closed = false;
  constructor(private env: NodeJS.ProcessEnv) {}
  run(script: string, args: string[], stdin?: Readable, timeoutMs?: number, onLine?: (line: string) => void) {
    return runProcess('sh', ['-c', bashCommand(script, args)], stdin, timeoutMs, this.env, onLine);
  }
  async close() { this.closed = true; }
}

const fakeDocker = `#!/usr/bin/env bash
log="$FAKE_DOCKER_LOG"
[ "$1 $2" = "compose version" ] && exit 0
[ "$1 $2" = "image prune" ] && { echo "prune $*" >> "$log"; exit 0; }
[ "$1 $2" = "builder prune" ] && { echo "prune $*" >> "$log"; exit 0; }
dir=""; prev=""
for arg in "$@"; do [ "$prev" = "--project-directory" ] && dir="$arg"; prev="$arg"; done
case " $* " in
  *" up "*) echo "up $(basename "$dir") project=$3 env=$(cat "$dir/.env" 2>/dev/null) release=$SF_RELEASE_SHA" >> "$log"; [ -f "$dir/FAIL" ] && exit 1; exit 0 ;;
  *" logs "*) echo "service log output"; exit 0 ;;
esac
exit 0
`;

describe('docker-ssh deployment', () => {
  let root: string, repo: string, bin: string, log: string, env: NodeJS.ProcessEnv;
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const commit = async (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) await writeFile(join(repo, name), content);
    git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'c', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  const deploy = (sha: string, deployConfig: Record<string, unknown> = {}, port = new FakePort(), environment?: string) =>
    executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', healthcheck: { timeoutSeconds: 10 }, ...deployConfig }),
      sha, sourceDir: repo, transport: new LocalTransport(env), port, environment: environment === undefined ? undefined : parseDeployEnvironment(environment) });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-deploy-test-'));
    repo = join(root, 'repo'); bin = join(root, 'bin'); log = join(root, 'docker.log');
    await mkdir(repo); await mkdir(bin);
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(join(bin, 'docker'), fakeDocker); await chmod(join(bin, 'docker'), 0o755);
    await mkdir(join(root, 'srv', 'app'), { recursive: true });
    await writeFile(join(root, 'srv', 'app', '.env'), 'SECRET=1');
    env = { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_LOG: log, HOME: root };
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('uploads the exact commit, links the host env file, switches current and records the deployment', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n', 'app.txt': 'v1' });
    const port = new FakePort();
    const report = await deploy(sha, { githubDeployment: true }, port);
    expect(report).toMatchObject({ outcome: 'deployed', sha, previous: null, deploymentId: 7 });
    const app = join(root, 'srv', 'app');
    expect(await readlink(join(app, 'current'))).toBe(join(app, 'releases', sha));
    expect(await readFile(join(app, 'releases', sha, 'app.txt'), 'utf8')).toBe('v1');
    expect(await readFile(log, 'utf8')).toContain(`up ${sha} project=app env=SECRET=1 release=${sha}`);
    expect(port.created).toEqual([{ sha, environment: 'production' }]);
    expect(port.statuses.map(s => s.state)).toEqual(['in_progress', 'success']);
  });

  it('logs one line per phase with start and duration as each phase ends, and tracks the current phase', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n', 'verify.sh': 'exit 0\n' });
    const lines: string[] = [], progress = { phase: '' }, seen: string[] = [];
    const base = new LocalTransport(env);
    const transport: Transport = { close: () => base.close(),
      run: (script, args, stdin, timeoutMs, onLine) => base.run(script, args, stdin, timeoutMs, onLine && (line => { onLine(line); seen.push(progress.phase); })) };
    const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', healthcheck: { timeoutSeconds: 10 }, verify: { script: 'verify.sh' } }),
      sha, sourceDir: repo, transport, port: new FakePort(), log: line => lines.push(line), progress });
    expect(report.outcome).toBe('deployed');
    const phases = lines.filter(line => line.startsWith('Phase ')).map(line => line.split(':')[0]);
    expect(phases).toEqual(['Phase upload', 'Phase build', 'Phase up', 'Phase health', 'Phase canary', 'Phase reconcile']);
    for (const line of lines.filter(l => l.startsWith('Phase '))) expect(line).toMatch(/^Phase \w+: start \d\d:\d\d:\d\d\w* duration \d+s$/);
    expect(seen).toContain('canary');
  });

  it('writes the deployment environment privately into the release before starting it', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    const lines: string[] = [];
    const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', healthcheck: { timeoutSeconds: 10 } }),
      sha, sourceDir: repo, transport: new LocalTransport(env), port: new FakePort(), log: line => lines.push(line),
      environment: parseDeployEnvironment('OPENAI_API_KEY=sk-test\nMISSING=') });
    expect(report.outcome).toBe('deployed');
    const file = join(root, 'srv', 'app', 'releases', sha, '.sf-deploy.env');
    expect(await readFile(file, 'utf8')).toBe("OPENAI_API_KEY='sk-test'\n");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(lines).toContain('Deployment environment: OPENAI_API_KEY');
    expect(lines).toContain('Deployment environment left out (empty): MISSING');
    expect(lines.join('\n')).not.toContain('sk-test');
    const next = await commit({ 'app.txt': 'v2' });
    expect((await deploy(next)).outcome).toBe('deployed');
    expect(await readFile(join(root, 'srv', 'app', 'releases', next, '.sf-deploy.env'), 'utf8')).toBe('');
  });

  it('writes the acceptance environment into its own file, apart from .sf-deploy.env', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    const lines: string[] = [];
    const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', healthcheck: { timeoutSeconds: 10 } }),
      sha, sourceDir: repo, transport: new LocalTransport(env), port: new FakePort(), log: line => lines.push(line),
      environment: parseDeployEnvironment('DEPLOY_ONLY=deploy-value'),
      acceptanceEnvironment: parseDeployEnvironment('SF_ACCEPTANCE_1_USERNAME=user-x\nSF_ACCEPTANCE_1_PASSWORD=not-a-real-password\nEMPTY=', 'acceptance-env') });
    expect(report.outcome).toBe('deployed');
    const dir = join(root, 'srv', 'app', 'releases', sha);
    const acceptance = await readFile(join(dir, '.sf-acceptance.env'), 'utf8');
    expect(acceptance).toBe("SF_ACCEPTANCE_1_USERNAME='user-x'\nSF_ACCEPTANCE_1_PASSWORD='not-a-real-password'\n");
    expect((await stat(join(dir, '.sf-acceptance.env'))).mode & 0o777).toBe(0o600);
    const deployed = await readFile(join(dir, '.sf-deploy.env'), 'utf8');
    expect(deployed).toBe("DEPLOY_ONLY='deploy-value'\n");
    expect(acceptance).not.toContain('deploy-value');
    expect(deployed).not.toContain('SF_ACCEPTANCE');
    expect(lines).toContain('Acceptance environment left out (empty): EMPTY');
    expect(lines.join('\n')).not.toContain('not-a-real-password');
    const next = await commit({ 'app.txt': 'v2' });
    expect((await deploy(next)).outcome).toBe('deployed');
    expect(await readFile(join(root, 'srv', 'app', 'releases', next, '.sf-acceptance.env'), 'utf8')).toBe('');
  });

  it('keeps only the configured number of releases', async () => {
    const shas = [];
    for (let i = 0; i < 4; i++) {
      shas.push(await commit({ 'compose.yaml': 'services: {}\n', 'app.txt': `v${i}` }));
      expect((await deploy(shas[i]!, { keepReleases: 2 })).outcome).toBe('deployed');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect((await readdir(join(root, 'srv', 'app', 'releases'))).sort()).toEqual(shas.slice(-2).sort());
    expect(await readFile(log, 'utf8')).toContain('prune image prune --all --force --filter label=com.docker.compose.project=app');
    expect(await readFile(log, 'utf8')).toContain('prune builder prune --force --filter until=72h');
  });

  it('still deploys when an old release cannot be pruned and names it in the log', async () => {
    const shas = [];
    for (let i = 0; i < 2; i++) {
      shas.push(await commit({ 'compose.yaml': 'services: {}\n', 'app.txt': `v${i}` }));
      expect((await deploy(shas[i]!, { keepReleases: 1 })).outcome).toBe('deployed');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    // An rm on the PATH that refuses releases marked STUCK, like files owned by another user on the target.
    await writeFile(join(bin, 'rm'), '#!/usr/bin/env bash\nfor a in "$@"; do [ -e "$a/STUCK" ] && { echo "rm: cannot remove $a: Permission denied" >&2; exit 1; }; done\nexec /bin/rm "$@"\n');
    await chmod(join(bin, 'rm'), 0o755);
    await writeFile(join(root, 'srv', 'app', 'releases', shas[1]!, 'STUCK'), '');
    const next = await commit({ 'app.txt': 'v2' });
    const lines: string[] = [];
    const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', healthcheck: { timeoutSeconds: 10 }, keepReleases: 1 }),
      sha: next, sourceDir: repo, transport: new LocalTransport(env), port: new FakePort(), log: line => lines.push(line) });
    expect(report.outcome).toBe('deployed');
    expect(await readlink(join(root, 'srv', 'app', 'current'))).toBe(join(root, 'srv', 'app', 'releases', next));
    expect(lines).toContain(`Warning: old releases could not be removed (check their owner on the target): ${shas[1]}`);
  });

  it('fails the deployment when the current link cannot be switched', async () => {
    const first = await commit({ 'compose.yaml': 'services: {}\n', 'app.txt': 'v0' });
    expect((await deploy(first)).outcome).toBe('deployed');
    // An mv on the PATH that refuses to replace the current link, like a read-only target; the housekeeping after it succeeds.
    await writeFile(join(bin, 'mv'), '#!/usr/bin/env bash\nfor a in "$@"; do [ "${a##*/}" = current ] && { echo "mv: cannot move $a: Read-only file system" >&2; exit 1; }; done\nexec /bin/mv "$@"\n');
    await chmod(join(bin, 'mv'), 0o755);
    const next = await commit({ 'app.txt': 'v1' });
    const report = await deploy(next);
    expect(report.outcome).toBe('failed');
    expect(await readlink(join(root, 'srv', 'app', 'current'))).toBe(join(root, 'srv', 'app', 'releases', first));
  });

  it('restores the previous release when the new one fails to start', async () => {
    const good = await commit({ 'compose.yaml': 'services: {}\n' });
    await deploy(good);
    const bad = await commit({ FAIL: '1' });
    const port = new FakePort();
    const report = await deploy(bad, { githubDeployment: true }, port);
    expect(report).toMatchObject({ outcome: 'rolled-back', sha: bad, previous: good });
    expect(report.detail).toContain('restored');
    expect(await readlink(join(root, 'srv', 'app', 'current'))).toContain(good);
    expect((await readFile(log, 'utf8')).trim().split('\n').at(-1)).toContain(`up ${good}`);
    expect((await readFile(log, 'utf8')).trim().split('\n').at(-1)).toContain(`release=${good}`);
    expect(port.statuses.at(-1)?.state).toBe('failure');
  });

  it('reports a failure without rollback when disabled or no previous release exists', async () => {
    const bad = await commit({ 'compose.yaml': 'services: {}\n', FAIL: '1' });
    expect(await deploy(bad)).toMatchObject({ outcome: 'failed', previous: null });
    const good = await commit({ FAIL: '' });
    execFileSync('git', ['-C', repo, 'rm', '-q', 'FAIL']);
    const fixed = await commit({});
    void good;
    await deploy(fixed);
    const broken = await commit({ FAIL: '1' });
    expect(await deploy(broken, { rollback: false })).toMatchObject({ outcome: 'failed', detail: 'Release failed (exit 2)' });
  });

  it('runs the verify script once the release is healthy, and fails the deployment when it fails', async () => {
    const verify = '#!/usr/bin/env bash\necho "verify $SF_RELEASE_SHA $SF_DEPLOY_PROJECT $SF_DEPLOY_COMPOSE_FILE" >> "$FAKE_DOCKER_LOG"\n[ ! -f FAIL_VERIFY ]\n';
    const good = await commit({ 'compose.yaml': 'services: {}\n', 'verify.sh': verify });
    expect(await deploy(good, { verify: { script: 'verify.sh' } })).toMatchObject({ outcome: 'deployed' });
    expect(await readFile(log, 'utf8')).toContain(`verify ${good} app compose.yaml`);
    // Without verify.rollback the release that failed its verification stays active, but the deployment fails.
    const bad = await commit({ FAIL_VERIFY: '1' });
    const kept = await deploy(bad, { verify: { script: 'verify.sh' } });
    expect(kept).toMatchObject({ outcome: 'verify-failed', previous: good, detail: 'Release started but its verification failed; the release stays active' });
    expect(await readlink(join(root, 'srv', 'app', 'current'))).toContain(bad);
    // With verify.rollback the previous release is started again.
    const worse = await commit({ 'app.txt': 'v3' });
    const restored = await deploy(worse, { verify: { script: 'verify.sh', rollback: true } });
    expect(restored).toMatchObject({ outcome: 'rolled-back', previous: bad });
    expect(restored.detail).toContain('failed its verification');
    expect((await readFile(log, 'utf8')).trim().split('\n').at(-1)).toContain(`up ${bad}`);
    expect(await deploy(worse, { verify: { script: 'missing.sh' } })).toMatchObject({ detail: 'Precondition failed: verify-script-missing' });
  }, 30000);

  it('checks preconditions on the host before touching containers', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    expect(await deploy(sha, { envFile: 'missing.env' })).toMatchObject({ outcome: 'failed', detail: 'Precondition failed: env-file-missing' });
    expect(await deploy(sha, { composeFile: 'docker-compose.yml' })).toMatchObject({ detail: 'Precondition failed: compose-file-missing' });
    expect(await deploy(sha, { envFile: null })).toMatchObject({ outcome: 'deployed' });
  });

  it('runs the configured HTTP health check on the host', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    await writeFile(join(bin, 'curl'), '#!/bin/sh\necho "$@" >> "$FAKE_DOCKER_LOG"\nexit "${FAKE_CURL_EXIT:-0}"\n'); await chmod(join(bin, 'curl'), 0o755);
    expect(await deploy(sha, { healthcheck: { url: 'http://127.0.0.1:3000/', timeoutSeconds: 10 } })).toMatchObject({ outcome: 'deployed' });
    expect(await readFile(log, 'utf8')).toContain('http://127.0.0.1:3000/');
    env.FAKE_CURL_EXIT = '7';
    expect(await deploy(sha, { healthcheck: { url: 'http://127.0.0.1:3000/', timeoutSeconds: 10 } })).toMatchObject({ outcome: 'failed' });
  }, 30000);

  it('refuses a source checkout that does not match the planned commit', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    await expect(deploy('b'.repeat(40))).rejects.toThrow('does not match');
    const port = new FakePort();
    const failing: Transport = { run: async () => ({ code: 255, stdout: '', stderr: 'Permission denied (publickey)' }), close: async () => {} };
    await expect(executeDeploy({ config: config({ githubDeployment: true }), sha, sourceDir: repo, transport: failing, port })).rejects.toThrow('Deployment upload failed (exit 255)');
    expect(port.statuses.map(s => s.state)).toEqual(['in_progress', 'error']);
  });

  it('ends at once with the phase named when the upload fails without reading the archive', async () => {
    // A large archive fills the pipe: without an abort, git archive would block and tar.done never settle.
    const sha = await commit({ 'compose.yaml': 'services: {}\n', 'big.bin': 'x'.repeat(8 << 20) });
    const failing: Transport = { run: async () => ({ code: 255, stdout: '', stderr: 'Connection reset' }), close: async () => {} };
    const began = Date.now();
    await expect(executeDeploy({ config: config(), sha, sourceDir: repo, transport: failing, port: new FakePort() })).rejects.toThrow('Deployment upload failed (exit 255)');
    expect(Date.now() - began).toBeLessThan(5000);
  });

  it('gives the upload and each environment write a short limit and names a phase that never answers', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    const limits: number[] = [];
    const scriptArgs: string[][] = [];
    const base = new LocalTransport(env);
    const recording: Transport = { close: () => base.close(),
      run: (script, args, stdin, timeoutMs, onLine) => { limits.push(timeoutMs!); scriptArgs.push(args); return base.run(script, args, stdin, timeoutMs, onLine); } };
    const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', timeoutMinutes: 60 }), sha, sourceDir: repo, transport: recording, port: new FakePort() });
    expect(report.outcome).toBe('deployed');
    expect(limits.slice(0, 3).every(ms => ms <= 5 * 60000)).toBe(true);
    expect(limits[3]).toBeGreaterThan(5 * 60000);
    expect(scriptArgs[3]!.at(-1)).toMatch(/^\d+$/);
    expect(Number(scriptArgs[3]!.at(-1))).toBeLessThan(3600);

    const silent: Transport = { run: () => new Promise(() => {}), close: async () => {} };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const progress = { phase: '' };
      const result = expect(executeDeploy({ config: config({ path: join(root, 'srv', 'app'), timeoutMinutes: 60 }), sha, sourceDir: repo, transport: silent, port: new FakePort(), progress })).rejects.toThrow('Deployment phase upload timed out after 300s');
      while (progress.phase !== 'upload') await new Promise(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(5 * 60000 + 6000);
      await result;
      expect(progress.phase).toBe('upload');
    } finally { vi.useRealTimers(); }
  }, 30000);

  it('stops a remote step at its limit, reports its phase as failed and releases the deploy lock', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    // Fake docker that hangs on build; the script's own budget must end it long before the local limit.
    await writeFile(join(bin, 'docker'), fakeDocker.replace('dir=""', '[ "$2" = "--project-directory" ] || true\ncase " $* " in *" build "*) sleep 60 ;; esac\ndir=""'));
    const lines: string[] = [];
    const began = Date.now();
    const base = new LocalTransport(env);
    // Budget of 8 seconds instead of the 60 minutes the local side would allow.
    const transport: Transport = { close: () => base.close(),
      run: (script, args, stdin, timeoutMs, onLine) => base.run(script, args.length === 13 ? [...args.slice(0, 12), '8'] : args, stdin, timeoutMs, onLine) };
    const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app', rollback: false, timeoutMinutes: 60 }), sha, sourceDir: repo, transport, port: new FakePort(), log: line => lines.push(line) });
    expect(report.outcome).toBe('failed');
    expect(Date.now() - began).toBeLessThan(30000);
    expect(lines.some(line => /^Phase build: .*\(failed, exit (124|137)\)/.test(line))).toBe(true);
    // The lock is free again: a non-blocking flock on it succeeds.
    execFileSync('flock', ['-n', join(root, 'srv', 'app', '.sf-deploy.lock'), 'true']);
  }, 60000);

  it('invokes OpenSSH with a pinned host key and a private key file only', async () => {
    const sha = await commit({ 'compose.yaml': 'services: {}\n' });
    // Fake ssh: records its arguments, checks the key file permissions and runs the remote command locally.
    await writeFile(join(bin, 'ssh'), `#!/usr/bin/env bash
# The transport passes only PATH/HOME, so the log location is fixed here.
export FAKE_DOCKER_LOG=${JSON.stringify(log)}
echo "$@" > "$FAKE_DOCKER_LOG.ssh"
key=""; prev=""; for a in "$@"; do [ "$prev" = "-i" ] && key="$a"; prev="$a"; done
stat -c %a "$key" >> "$FAKE_DOCKER_LOG.ssh"
exec sh -c "\${@: -1}"
`);
    await chmod(join(bin, 'ssh'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = env.PATH;
    try {
      const transport = new SshTransport({ host: 'vps.example.com', port: 2222, user: 'deploy', privateKey: 'KEY', knownHosts: 'vps.example.com ssh-ed25519 AAAA' });
      const report = await executeDeploy({ config: config({ path: join(root, 'srv', 'app'), project: 'app' }), sha, sourceDir: repo, transport, port: new FakePort(), log: line => console.error(line) });
      expect(report.outcome).toBe('deployed');
      const args = await readFile(`${log}.ssh`, 'utf8');
      expect(args).toContain('-o StrictHostKeyChecking=yes');
      expect(args).toContain('-o IdentitiesOnly=yes');
      expect(args).toContain('-p 2222 -l deploy -- vps.example.com');
      expect(args.trim().split('\n').at(-1)).toBe('600');
      const keyFile = /-i (\S+)/.exec(args)![1]!;
      await expect(readFile(keyFile)).rejects.toThrow('ENOENT');
    } finally { process.env.PATH = previousPath; }
  });

  it('summarises deployments and skips', () => {
    expect(deploySummary(null, { deploy: false, reason: 'checks-pending', sha: HEAD }, 'production')).toContain('checks-pending (aaaaaaaaaaaa)');
    expect(deploySummary({ outcome: 'deployed', sha: HEAD, previous: null, deploymentId: null, detail: 'ok' }, { deploy: true, sha: HEAD, source: 'push' }, 'prod|x'))
      .toContain('| Environment | prodx |');
  });
});

describe('deploy.secrets', () => {
  it('maps variable names to GitHub secret names and refuses deployment credentials', () => {
    const parse = (secrets: unknown) => configSchema.safeParse({ version: 1, factory: { scope: 'x' }, deploy: { secrets } });
    expect(parse({ FACTORY_MONITOR_TOKEN: 'MONITOR_FACTORY_TOKEN' }).success).toBe(true);
    expect(configSchema.parse({ version: 1, factory: { scope: 'x' } }).deploy.secrets).toEqual({});
    expect(parse({ KEY: 'DEPLOY_SSH_KEY' }).success).toBe(false);
    expect(parse({ KEY: 'github_token' }).success).toBe(false);
    expect(parse({ 'BAD-NAME': 'X' }).success).toBe(false);
    expect(parse({ KEY: 'X}}' }).success).toBe(false);
    expect(parse(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`K${i}`, `S${i}`]))).success).toBe(false);
  });
  it('names declared secrets the wrapper did not pass', () => {
    const environment = parseDeployEnvironment('A=1\nB=\n');
    expect(missingDeploySecrets({ A: 'SA', B: 'SB', C: 'SC' }, environment)).toEqual(['C']);
    expect(missingDeploySecrets({}, environment)).toEqual([]);
  });
});
