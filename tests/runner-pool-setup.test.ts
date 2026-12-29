import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('remote pool update (setup.sh)', () => {
  it('runs the setup.sh of the target ref when started from the checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sf-pool-setup-'));
    const origin = join(root, 'origin'), checkout = join(root, 'checkout'), bin = join(root, 'bin');
    const file = 'operations/runner-pool/setup.sh';
    const git = (...args: string[]) => execFileSync('git', ['-C', origin, '-c', 'user.name=test', '-c', 'user.email=test@example.test',
      '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { stdio: 'pipe' });
    const commit = async (content: string) => {
      await writeFile(join(origin, file), content);
      git('add', file);
      git('commit', '--quiet', '-m', 'setup');
    };
    await mkdir(join(origin, 'operations/runner-pool'), { recursive: true });
    await mkdir(bin);
    git('init', '--quiet');
    await commit('echo "target script ran with $*"\n');
    git('tag', 'earlier');
    const script = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    await commit(script.replace('dir=/opt/sf-runner-pool', `dir=${checkout}`));
    execFileSync('git', ['clone', '--quiet', origin, checkout], { stdio: 'pipe' });
    // The script wants root and Docker; neither is needed up to the point where it hands over.
    for (const [name, body] of [['id', 'echo 0'], ['docker', 'exit 0']]) {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    }
    const output = execFileSync('bash', [join(checkout, file), '--ref', 'earlier'],
      { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SF_POOL_SETUP_REEXEC: '', SF_POOL_LOCK: join(root, 'lock') } });
    expect(output).toContain('target script ran with --ref earlier');
  });
});

describe('keeping the remote pool current (setup.sh --scheduled)', () => {
  let root: string, origin: string, checkout: string, pool: string, env: NodeJS.ProcessEnv;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe', encoding: 'utf8' });
  const change = async (file: string, content: string) => {
    await mkdir(join(origin, file, '..'), { recursive: true });
    await writeFile(join(origin, file), content);
    git(origin, 'add', '.');
    git(origin, 'commit', '--quiet', '-m', file);
  };
  const run = (...args: string[]) => {
    const result = spawnSync('bash', [join(pool, 'setup.sh'), ...args], { encoding: 'utf8', env });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  /** What the script did, in order: calls of docker, apt-get and systemctl. */
  const calls = async () => (await readFile(join(root, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-pool-update-'));
    origin = join(root, 'origin'); checkout = join(root, 'checkout'); pool = join(checkout, 'operations/runner-pool');
    const bin = join(root, 'bin'), units = join(root, 'units');
    for (const path of [origin, bin, units]) await mkdir(path);
    git(origin, 'init', '--quiet', '--initial-branch=main');
    const script = await readFile(new URL('../operations/runner-pool/setup.sh', import.meta.url), 'utf8');
    await change('.gitignore', await readFile(new URL('../.gitignore', import.meta.url), 'utf8'));
    await change('operations/runner-pool/slots.sh', 'exit 0\n');
    await change('operations/runner/Dockerfile', 'FROM one\n');
    await change('operations/runner-pool/setup.sh', script.replace('dir=/opt/sf-runner-pool', `dir=${checkout}`));
    execFileSync('git', ['clone', '--quiet', origin, checkout], { stdio: 'pipe' });
    await writeFile(join(pool, '.env'), 'SF_POOL_BROKER_URL=https://broker.test\n');
    await writeFile(join(pool, 'pool-token'), 'x'.repeat(32));
    const log = `echo "$(basename "$0") $*" >> ${root}/calls`;
    const stubs: Record<string, string> = {
      id: 'echo 0', chown: 'exit 0', systemctl: log, 'apt-get': `${log}; [ ! -e ${root}/apt-fails ]`,
      // One running slot; it has a job as often as the file "busy" has lines.
      docker: `${log}
case "$1 $2" in
  "ps --filter") echo "abc runner-1"; echo "def runner-docker-1" ;;
  "exec abc") [ -s ${root}/busy ] || exit 1; sed -i 1d ${root}/busy ;;
  "compose build") [ ! -e ${root}/build-fails ] || exit 1 ;;
esac`,
    };
    for (const [name, body] of Object.entries(stubs)) {
      await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    }
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SF_POOL_SETUP_REEXEC: '', SF_POOL_LOCK: join(root, 'lock'),
      SF_POOL_UNITS: units, SF_POOL_DRAIN_SECONDS: '0' };
  });

  it('builds first, then stops the agent, waits for running jobs and only then restarts the slots', async () => {
    await writeFile(join(root, 'busy'), 'job\njob\n');
    expect(run().code).toBe(0);
    const done = await calls();
    const at = (text: string) => done.findIndex(line => line.includes(text));
    expect(at('compose build --pull --no-cache runner-1')).toBeGreaterThan(-1);
    expect(at('compose stop agent')).toBeGreaterThan(at('compose build'));
    expect(at('compose up -d --remove-orphans')).toBeGreaterThan(done.lastIndexOf(done.find(line => line.startsWith('docker exec abc'))!));
    expect(done.filter(line => line.startsWith('docker exec abc'))).toHaveLength(3);
    expect(done).toContain('systemctl enable --now sf-runner-pool-update.timer');
    // By hand it does not touch the machine's packages.
    expect(done.some(line => line.startsWith('apt-get'))).toBe(false);
    expect(await readFile(join(root, 'units/sf-runner-pool-update.service'), 'utf8')).toContain(`ExecStart=/bin/bash ${pool}/setup.sh --scheduled`);
  });

  it('gives up without a restart and starts the agent again when jobs do not end', async () => {
    await writeFile(join(root, 'busy'), 'job\n'.repeat(50));
    env.SF_POOL_DRAIN_MINUTES = '0';
    const { code, output } = run();
    expect(code).toBe(1);
    expect(output).toContain('still busy, nothing changed: runner-1');
    const done = await calls();
    expect(done.some(line => line.includes('--remove-orphans'))).toBe(false);
    expect(done.at(-1)).toBe('docker compose up -d --no-deps agent');
  });

  it('leaves the pool untouched when the build fails, and tries again the next night', async () => {
    expect(run().code).toBe(0);
    await change('operations/runner/Dockerfile', 'FROM two\n');
    await writeFile(join(root, 'build-fails'), '');
    await rm(join(root, 'calls'));
    expect(run('--scheduled').code).toBe(1);
    expect((await calls()).some(line => line.includes('compose stop') || line.includes('compose up'))).toBe(false);
    await rm(join(root, 'build-fails'));
    expect(run('--scheduled').code).toBe(0);
    expect((await calls()).some(line => line.includes('--remove-orphans'))).toBe(true);
  });

  it('does nothing at night without a change to the pool, and a full update once a week', async () => {
    expect(run().code).toBe(0);
    await change('src/other.ts', 'export {};\n');
    await rm(join(root, 'calls'));
    expect(run('--scheduled')).toMatchObject({ code: 0, output: expect.stringContaining('runner pool is current') });
    expect((await calls()).some(line => line.startsWith('docker compose build'))).toBe(false);

    const old = new Date(Date.now() - 8 * 86_400_000);
    await utimes(join(pool, '.last-full'), old, old);
    expect(run('--scheduled').code).toBe(0);
    const done = await calls();
    expect(done).toContain('docker compose build --pull --no-cache runner-1');
    expect(done.indexOf('docker compose stop agent')).toBeLessThan(done.findIndex(line => line.startsWith('apt-get') && line.endsWith('upgrade')));
  });

  it('reports a failed package upgrade and repeats the full update the next night', async () => {
    await writeFile(join(root, 'apt-fails'), '');
    expect(run('--scheduled').code).toBe(1);
    expect((await calls()).some(line => line.includes('--remove-orphans'))).toBe(true);
    await rm(join(root, 'apt-fails')); await rm(join(root, 'calls'));
    expect(run('--scheduled').code).toBe(0);
    expect(await calls()).toContain('docker compose build --pull --no-cache runner-1');
  });

  it('switches the timer off while the pool is held at another ref', async () => {
    expect(run().code).toBe(0);
    git(origin, 'tag', 'held');
    const { code, output } = run('--ref', 'held');
    expect(code).toBe(0);
    expect(output).toContain('automatic updates are off');
    expect(await calls()).toContain('systemctl disable --now sf-runner-pool-update.timer');
  });
});
