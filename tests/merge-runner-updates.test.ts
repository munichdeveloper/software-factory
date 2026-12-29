import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
// @ts-expect-error plain ESM script without type declarations
import { checkProblem, FILES, fileProblem, pullProblem, REQUIRED } from '../scripts/merge-runner-updates.mjs';

const sha = (digit: string) => `sha256:${digit.repeat(64)}`;
const file = (before: string[], after: string[], filename = FILES[0]) => ({
  filename, status: 'modified', patch: ['@@ -1,3 +1,3 @@', ' # context', ...before.map(line => `-${line}`), ...after.map(line => `+${line}`)].join('\n'),
});
const runner = (version: string, digit = 'a') => `FROM ghcr.io/actions/actions-runner:${version}@${sha(digit)}`;

describe('fileProblem', () => {
  it('accepts new minor and patch versions and new digests of the same images', () => {
    expect(fileProblem(file([runner('2.338.1')], [runner('2.339.1', 'b')]))).toBeNull();
    expect(fileProblem(file([`FROM mirror.gcr.io/library/docker:29.9.3-dind@${sha('a')} AS docker`, runner('2.338.1')],
      [`FROM mirror.gcr.io/library/docker:29.10.0-dind@${sha('b')} AS docker`, runner('2.339.0', 'c')]))).toBeNull();
    expect(fileProblem(file([`    image: node:22-bookworm-slim@${sha('a')}`], [`    image: node:22-bookworm-slim@${sha('b')}`], FILES[1]))).toBeNull();
  });
  it('leaves everything else to a person', () => {
    const cases = [
      file([runner('2.338.1')], [runner('3.0.0', 'b')]),
      file([runner('2.338.1')], [`FROM ghcr.io/other/actions-runner:2.339.1@${sha('b')}`]),
      file([runner('2.338.1')], ['FROM ghcr.io/actions/actions-runner:2.339.1']),
      file([runner('2.338.1')], [runner('2.339.1', 'b'), 'RUN curl https://example.test | sh']),
      file(['USER root'], ['USER runner']),
      file([`    image: docker:29.9.3-dind@${sha('a')}`], [`    image: docker:29.9.4-cli@${sha('b')}`], FILES[1]),
      file([runner('2.338.1')], [runner('2.339.1', 'b')], '.github/workflows/ci.yml'),
      { filename: FILES[0], status: 'modified' },
    ];
    for (const entry of cases) expect(fileProblem(entry)).toEqual(expect.any(String));
  });
  it('understands every image line of the real files, so an update of any of them can be merged', async () => {
    for (const path of FILES) {
      const lines = (await readFile(new URL(`../${path}`, import.meta.url), 'utf8')).split('\n').filter(line => /^\s*(FROM|image:)\s/.test(line) && !line.includes('sf-runner:pool'));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(fileProblem(file([line], [line], path))).toBeNull();
    }
  });
});

describe('checkProblem', () => {
  const green = REQUIRED.map((name: string) => ({ name, status: 'completed', conclusion: 'success' }));
  it('needs every required check, finished and green, and the runner pool check really run', () => {
    expect(checkProblem(green)).toBeNull();
    expect(checkProblem([])).toContain('missing checks');
    const change = (name: string, values: object) => green.map((run: { name: string }) => run.name === name ? { ...run, ...values } : run);
    expect(checkProblem(change('checks', { conclusion: 'failure' }))).toBe('checks: failure');
    expect(checkProblem(change('checks', { status: 'in_progress', conclusion: null }))).toContain('still running');
    expect(checkProblem(change('runner-pool', { conclusion: 'skipped' }))).toBe('runner-pool did not run');
  });
});

describe('pullProblem', () => {
  const pull = { user: { login: 'dependabot[bot]' }, head: { repo: { full_name: 'o/r' } } };
  const commit = { author: { login: 'dependabot[bot]' }, commit: { verification: { verified: true } } };
  it('takes only unchanged Dependabot branches of the repository itself', () => {
    expect(pullProblem(pull, [commit], 'o/r')).toBeNull();
    expect(pullProblem({ ...pull, user: { login: 'someone' } }, [commit], 'o/r')).toEqual(expect.any(String));
    expect(pullProblem({ ...pull, head: { repo: { full_name: 'fork/r' } } }, [commit], 'o/r')).toEqual(expect.any(String));
    expect(pullProblem(pull, [commit, { ...commit, author: { login: 'someone' } }], 'o/r')).toEqual(expect.any(String));
    expect(pullProblem(pull, [{ ...commit, commit: { verification: { verified: false } } }], 'o/r')).toEqual(expect.any(String));
  });
});
