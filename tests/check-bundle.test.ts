import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { checkBundle } from '../scripts/check-bundle.mjs';

const pkg = (version: string) => JSON.stringify({ version });
function deps(opts: { changed: boolean; before: string; after: string; current?: string; fresh?: string }) {
  return {
    git: (...args: string[]) => args[0] === 'diff' ? (opts.changed ? 'bundle/factory.cjs\n' : '') : pkg(opts.before),
    readPackage: () => pkg(opts.after),
    readBundle: () => Buffer.from(opts.current ?? 'x'),
    freshBundle: () => Buffer.from(opts.fresh ?? 'x')
  };
}

describe('checkBundle', () => {
  it('passes when neither version nor bundle changed', () => {
    expect(checkBundle('main', deps({ changed: false, before: '1.0.0', after: '1.0.0' }))).toMatchObject({ ok: true, case: 'unchanged' });
  });
  it('fails when the bundle changed without a version bump', () => {
    expect(checkBundle('main', deps({ changed: true, before: '1.0.0', after: '1.0.0' }))).toMatchObject({ ok: false, case: 'bundle-without-release' });
  });
  it('passes a release whose bundle is fresh', () => {
    expect(checkBundle('main', deps({ changed: true, before: '1.0.0', after: '1.1.0' }))).toMatchObject({ ok: true, case: 'release-current' });
  });
  it('fails a release whose bundle is stale', () => {
    expect(checkBundle('main', deps({ changed: true, before: '1.0.0', after: '1.1.0', current: 'old', fresh: 'new' })))
      .toMatchObject({ ok: false, case: 'release-stale' });
  });
  it('checks the bundle of a release even if bundle/ is unchanged', () => {
    expect(checkBundle('main', deps({ changed: false, before: '1.0.0', after: '1.1.0', current: 'old', fresh: 'new' })).ok).toBe(false);
  });
});
