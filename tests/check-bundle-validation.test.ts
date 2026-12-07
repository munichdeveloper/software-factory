import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain ESM script without type declarations
import { checkBundleValidation, findBase } from '../scripts/check-bundle-validation.mjs';

const pkg = (version: string) => JSON.stringify({ version });

/** Scenario: bundle content the command sees, the fresh build, and the working bundle, which must stay untouched. */
function scenario(o: { base?: string | null; changed?: boolean; before: string; after: string; current?: string; fresh?: string; recorded?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-validation-'));
  mkdirSync(join(dir, 'bundle'));
  const file = join(dir, 'bundle', 'factory.cjs');
  writeFileSync(file, o.current ?? 'x');
  const run = () => checkBundleValidation({
    base: o.base === undefined ? 'main' : o.base,
    git: (...a: string[]) => a[0] === 'diff' ? (o.changed ? 'bundle/factory.cjs\n' : '') : a[0] === 'log' ? 'abc\n' : pkg(a[1]?.endsWith(':package.json') && a[1].startsWith('abc') ? (o.recorded ?? o.before) : o.before),
    readPackage: () => pkg(o.after),
    readRuntime: () => JSON.stringify({ factoryVersion: o.recorded ?? o.before }),
    readBundle: () => readFileSync(file),
    freshBundle: () => Buffer.from(o.fresh ?? 'x')
  });
  return { run, content: () => readFileSync(file, 'utf8'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('checkBundleValidation with a base', () => {
  it('passes an ordinary change with untouched bundle', () => {
    const s = scenario({ changed: false, before: '1.0.0', after: '1.0.0', current: 'old' });
    expect(s.run()).toMatchObject({ ok: true }); expect(s.content()).toBe('old'); s.done();
  });
  it('fails an ordinary change that edits the bundle', () => {
    const s = scenario({ changed: true, before: '1.0.0', after: '1.0.0', current: 'old' });
    expect(s.run()).toMatchObject({ ok: false, case: 'bundle-without-release' }); expect(s.content()).toBe('old'); s.done();
  });
  it('passes a release with fresh bundle', () => {
    const s = scenario({ changed: true, before: '1.0.0', after: '1.1.0', current: 'new', fresh: 'new' });
    expect(s.run()).toMatchObject({ ok: true }); expect(s.content()).toBe('new'); s.done();
  });
  it('fails a release with stale bundle', () => {
    const s = scenario({ changed: true, before: '1.0.0', after: '1.1.0', current: 'old', fresh: 'new' });
    expect(s.run()).toMatchObject({ ok: false, case: 'release-stale' }); expect(s.content()).toBe('old'); s.done();
  });
});

describe('checkBundleValidation without a base', () => {
  it('passes when the version equals the recorded one', () => {
    const s = scenario({ base: null, before: '1.0.0', after: '1.0.0', current: 'old', fresh: 'new' });
    expect(s.run()).toMatchObject({ ok: true }); expect(s.content()).toBe('old'); s.done();
  });
  it('passes a release with fresh bundle', () => {
    const s = scenario({ base: null, before: '1.1.0', after: '1.1.0', recorded: '1.0.0', current: 'new', fresh: 'new' });
    expect(s.run()).toMatchObject({ ok: true, case: 'no-base-release-current' }); s.done();
  });
  it('fails a release with stale bundle', () => {
    const s = scenario({ base: null, before: '1.1.0', after: '1.1.0', recorded: '1.0.0', current: 'old', fresh: 'new' });
    expect(s.run()).toMatchObject({ ok: false, case: 'no-base-release-stale' }); expect(s.content()).toBe('old'); s.done();
  });
});

describe('findBase', () => {
  it('returns null when no ref resolves and the merge base of the first resolving ref otherwise', () => {
    expect(findBase({ env: {}, git: () => { throw new Error('no ref'); } })).toBeNull();
    const git = (...a: string[]) => a[0] === 'rev-parse' ? (a[3] === 'origin/main^{commit}' ? 'sha1\n' : (() => { throw new Error('x'); })()) : 'mb\n';
    expect(findBase({ env: {}, git })).toBe('mb');
  });
  it('finds no base in a real repository without origin/main or main (branch name master or custom)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bundle-validation-git-'));
    const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    g('init', '-q', '-b', 'trunk'); writeFileSync(join(dir, 'a'), '1'); g('add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
    const cwd = process.cwd();
    try { process.chdir(dir); expect(findBase({ env: {} })).toBeNull(); } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); }
  });
});
