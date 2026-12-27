import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The helper the coding executor calls around `npm ci`; it is tested on its own because the workflow that calls it is
// a GitHub folder change, which is not on the branch before a person approves it.
const helper = fileURLToPath(new URL('../scripts/npm-conflict-base.sh', import.meta.url));
const files = ['package.json', 'package-lock.json'] as const;
type Name = typeof files[number];
const version = (name: string) => `{\n  "name": "${name}"\n}\n`;

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/**
 * A checkout as the fetch step leaves it: the previous attempt squash-merged onto a newer base. The files in
 * `conflicting` were changed on both sides, the files in `changed` only by the attempt.
 */
function rework(conflicting: readonly Name[], changed: readonly Name[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'sf-conflict-')); dirs.push(root);
  const repo = join(root, 'target'), stash = join(root, 'stash');
  for (const dir of [repo, stash]) mkdirSync(dir);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'sf', GIT_AUTHOR_EMAIL: 'sf@invalid', GIT_COMMITTER_NAME: 'sf', GIT_COMMITTER_EMAIL: 'sf@invalid' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' });
  const commit = (names: readonly Name[], content: string) => {
    for (const name of names) writeFileSync(join(repo, name), version(content));
    git('add', '-A'); git('commit', '--quiet', '--allow-empty', '-m', content);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '--quiet');
  const start = commit(files, 'start');
  const attempt = commit([...conflicting, ...changed], 'attempt');
  git('checkout', '--quiet', start);
  const base = commit(conflicting, 'base');
  // Fails on a conflict, which is the case under test.
  spawnSync('git', ['merge', '--squash', '--no-commit', attempt], { cwd: repo, env });
  git('reset', '--quiet');

  const workspace = () => Object.fromEntries(files.filter(f => existsSync(join(repo, f))).map(f => [f, readFileSync(join(repo, f), 'utf8')]));
  const run = (...args: string[]) => spawnSync('bash', [helper, ...args], { cwd: repo, env, encoding: 'utf8' });
  return { repo, run, workspace, swap: () => run('swap', base, stash), restore: () => run('restore', stash) };
}

describe('dependency install of a merge-conflict rework (#1097)', () => {
  it.each([[['package.json']], [['package-lock.json']], [files]] as const)('installs the base files and keeps the conflict markers: %j', conflicting => {
    const checkout = rework(conflicting);
    const before = checkout.workspace();
    for (const name of conflicting) expect(before[name]).toMatch(/^<<<<<<< /m);
    expect(checkout.run('conflicted').status).toBe(0);

    const swapped = checkout.swap();
    expect(swapped.status, swapped.stderr).toBe(0);
    // What npm reads: both files of the base, also the one without a conflict.
    expect(checkout.workspace()).toEqual(Object.fromEntries(files.map(f => [f, version((conflicting as readonly Name[]).includes(f) ? 'base' : 'start')])));
    // An install may rewrite them.
    writeFileSync(join(checkout.repo, 'package-lock.json'), version('rewritten'));

    const restored = checkout.restore();
    expect(restored.status, restored.stderr).toBe(0);
    // What the worker sees.
    expect(checkout.workspace()).toEqual(before);
  });

  it('leaves the workspace files alone when there is no conflict', () => {
    const checkout = rework([], files);
    const before = checkout.workspace();
    expect(checkout.run('conflicted').status).toBe(1);
    expect(checkout.swap().status).toBe(0);
    expect(checkout.workspace()).toEqual(before);
    writeFileSync(join(checkout.repo, 'package-lock.json'), version('installed'));
    expect(checkout.restore().status).toBe(0);
    expect(checkout.workspace()).toEqual({ ...before, 'package-lock.json': version('installed') });
  });
});
