import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { dependenciesStep } from '../src/runtime/coding-executor.js';

const workflow = parse(readFileSync(new URL('../.github/workflows/temporal-coding-executor.yml', import.meta.url), 'utf8')) as
  { jobs: { code: { steps: { name?: string; run?: string }[] } } };
const script = (name: string) => workflow.jobs.code.steps.find(s => s.name === name)!.run!;
const files = ['package.json', 'package-lock.json'] as const;
const base = { 'package.json': '{"name":"base"}\n', 'package-lock.json': '{"lockfileVersion":3}\n' };
const conflicted = '{\n<<<<<<< HEAD\n  "name": "ours"\n=======\n  "name": "theirs"\n>>>>>>> attempt\n}\n';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Runs a step's script in a repository at the base, with the workspace changed as given; npm records what it reads. */
function run(name: string, changes: Partial<Record<(typeof files)[number], string>>, npmStatus = 0) {
  const root = mkdtempSync(join(tmpdir(), 'sf-conflict-')); roots.push(root);
  const repo = join(root, 'repo'), bin = join(root, 'bin'), seen = join(root, 'seen');
  for (const dir of [repo, bin, seen]) mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=sf', '-c', 'user.email=sf@invalid', ...args], { cwd: repo, encoding: 'utf8' });
  for (const file of files) writeFileSync(join(repo, file), base[file]);
  git('init', '--quiet'); git('add', '.'); git('commit', '--quiet', '-m', 'base');
  for (const [file, content] of Object.entries(changes)) writeFileSync(join(repo, file), content);
  const stubs = {
    // Only the command run as the other account is executed; account and ownership commands do nothing here.
    sudo: 'if [[ "$1" == -n ]]; then shift 4; exec "$@"; fi',
    getent: 'exit 0',
    npm: `cp package.json package-lock.json '${seen}/'; exit ${npmStatus}`
  };
  for (const [stub, body] of Object.entries(stubs)) { writeFileSync(join(bin, stub), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, stub), 0o755); }
  let status = 0;
  try {
    execFileSync('bash', ['-e', '-c', script(name)], { cwd: repo, stdio: 'pipe', env: {
      PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: root, SF_BASE_SHA: git('rev-parse', 'HEAD').trim()
    } });
  } catch (error) { status = (error as { status: number }).status; }
  const read = (dir: string) => Object.fromEntries(files.map(file => {
    try { return [file, readFileSync(join(dir, file), 'utf8')]; } catch { return [file, undefined]; }
  }));
  return { status, installed: read(seen), workspace: read(repo) };
}

describe('dependency install of a merge-conflict rework (#1097)', () => {
  for (const file of files) {
    it(`installs the base's files and keeps the conflict markers in ${file}`, () => {
      const result = run(dependenciesStep, { [file]: conflicted });
      expect(result.status).toBe(0);
      expect(result.installed).toEqual(base);
      expect(result.workspace).toEqual({ ...base, [file]: conflicted });
    });
  }
  it('puts the conflicted files back when the install fails', () => {
    const changes = { 'package.json': conflicted, 'package-lock.json': conflicted };
    const result = run(dependenciesStep, changes, 7);
    expect(result.status).toBe(7);
    expect(result.workspace).toEqual(changes);
  });
  it('installs the workspace files without a conflict', () => {
    const changes = { 'package.json': '{"name":"changed"}\n' };
    const result = run(dependenciesStep, changes);
    expect(result.status).toBe(0);
    expect(result.installed).toEqual({ ...base, ...changes });
    expect(result.workspace).toEqual({ ...base, ...changes });
  });
  it('does not let npm resolve a conflicted lockfile', () => {
    const changes = { 'package.json': '{"name":"changed"}\n', 'package-lock.json': conflicted };
    const result = run('Resolve package-lock.json for a changed package.json', changes);
    expect(result.status).toBe(0);
    expect(result.installed['package.json']).toBeUndefined();
    expect(result.workspace).toEqual(changes);
  });
});
