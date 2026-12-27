import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/temporal-coding-executor.yml', import.meta.url), 'utf8')) as
  { jobs: { code: { steps: { name?: string; run?: string }[] } } };
const script = (name: string) => workflow.jobs.code.steps.find(s => s.name?.startsWith(name))!.run!;
const files = ['package.json', 'package-lock.json'] as const;
type Name = typeof files[number];
const version = (name: string) => `{\n  "name": "${name}"\n}\n`;

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/**
 * A checkout as the fetch step leaves it: the previous attempt squash-merged onto a newer base. The files in
 * `conflicting` were changed on both sides, the files in `changed` only by the attempt. npm and sudo are stubs.
 */
function rework(conflicting: readonly Name[], changed: readonly Name[] = [], npmExit = 0) {
  const root = mkdtempSync(join(tmpdir(), 'sf-conflict-')); dirs.push(root);
  const repo = join(root, 'target'), bin = join(root, 'bin'), seen = join(root, 'seen');
  for (const dir of [repo, bin, seen]) mkdirSync(dir);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=sf', '-c', 'user.email=sf@invalid', ...args], { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' });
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
  spawnSync('git', ['merge', '--squash', '--no-commit', attempt], { cwd: repo, env: { ...env, GIT_AUTHOR_NAME: 'sf', GIT_AUTHOR_EMAIL: 'sf@invalid', GIT_COMMITTER_NAME: 'sf', GIT_COMMITTER_EMAIL: 'sf@invalid' } });
  git('reset', '--quiet');

  const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  stub('npm', `cp package.json package-lock.json '${seen}/'; exit ${npmExit}`);
  stub('getent', 'exit 0');
  // Runs only what the step runs as the validation account; the account and ownership commands do nothing here.
  stub('sudo', 'while (($#)); do if [[ "$1" == -- ]]; then shift; exec "$@"; fi; shift; done');

  const read = (dir: string) => Object.fromEntries(files.filter(f => existsSync(join(dir, f))).map(f => [f, readFileSync(join(dir, f), 'utf8')]));
  const before = read(repo);
  const run = (step: string) => spawnSync('bash', ['-e', '-c', script(step)], { cwd: repo, encoding: 'utf8',
    env: { ...env, SF_BASE_SHA: base, GITHUB_WORKSPACE: root } });
  return { run, before, workspace: () => read(repo), installed: () => read(seen) };
}

const install = 'Prepare locked npm dependencies';

describe('dependency install of a merge-conflict rework (#1097)', () => {
  it.each([[['package.json']], [['package-lock.json']], [files]] as const)('installs the base files and keeps the conflict markers: %j', conflicting => {
    const checkout = rework(conflicting);
    for (const name of conflicting) expect(checkout.before[name]).toMatch(/^<<<<<<< /m);
    const result = checkout.run(install);
    expect(result.status, result.stderr).toBe(0);
    expect(checkout.installed()).toEqual(Object.fromEntries(files.map(f => [f, version((conflicting as readonly Name[]).includes(f) ? 'base' : 'start')])));
    expect(checkout.workspace()).toEqual(checkout.before);
  });

  it('puts the conflicted files back when the install fails', () => {
    const checkout = rework(['package.json'], [], 7);
    expect(checkout.run(install).status).toBe(7);
    expect(checkout.workspace()).toEqual(checkout.before);
  });

  it('installs the workspace files when there is no conflict', () => {
    const checkout = rework([], files);
    const result = checkout.run(install);
    expect(result.status, result.stderr).toBe(0);
    expect(checkout.installed()).toEqual({ 'package.json': version('attempt'), 'package-lock.json': version('attempt') });
    expect(checkout.workspace()).toEqual(checkout.before);
  });

  it('does not let npm resolve a conflicted lockfile', () => {
    const checkout = rework(['package-lock.json'], ['package.json']);
    const result = checkout.run('Resolve package-lock.json for a changed package.json');
    expect(result.status, result.stderr).toBe(0);
    expect(checkout.installed()).toEqual({});
    expect(checkout.workspace()).toEqual(checkout.before);
  });
});
