import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
      { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SF_POOL_SETUP_REEXEC: '' } });
    expect(output).toContain('target script ran with --ref earlier');
  });
});
