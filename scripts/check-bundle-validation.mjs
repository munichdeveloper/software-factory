// Check-only command for a `generated` entry of the validation plan (`npm run check:bundle:validation`, #582):
// passes on every correct pull request and leaves bundle/ untouched. It applies the rule of check-bundle.mjs
// (only a release, i.e. a version change in package.json, may touch bundle/, and a release must commit exactly
// `npm run bundle`) without a base ref argument:
//  1. With a base available offline (SF_BASE_REF, GITHUB_BASE_REF, origin/main, main, origin/HEAD; the first that
//     resolves, compared at the merge base) it runs checkBundle: ordinary change must not touch bundle/, release must
//     carry a fresh bundle.
//  2. Without any base (shallow checkout, base branch not fetched) only the release rule applies: when the version in
//     package.json differs from a recorded version (temporal-runtime.json `factoryVersion`, or package.json at the
//     last commit that touched bundle/), the bundle must equal a fresh build; otherwise it passes.
// Plain Node without dependencies.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { checkBundle, freshBundle } from './check-bundle.mjs';

const BUNDLE = 'bundle/factory.cjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

/** Resolves the base commit without network access, or returns null. */
export function findBase(deps = {}) {
  const run = deps.git ?? git;
  const env = deps.env ?? process.env;
  const candidates = [env.SF_BASE_REF, env.GITHUB_BASE_REF && `origin/${env.GITHUB_BASE_REF}`, 'origin/main', 'main', 'origin/HEAD'].filter(Boolean);
  for (const ref of candidates) {
    try {
      const sha = run('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).trim();
      if (!sha) continue;
      try { return run('merge-base', sha, 'HEAD').trim() || sha; } catch { return sha; }
    } catch { /* not available */ }
  }
  return null;
}

function recordedVersions(deps) {
  const run = deps.git ?? git;
  const versions = new Set();
  try { versions.add(JSON.parse((deps.readRuntime ?? (() => readFileSync('temporal-runtime.json', 'utf8')))()).factoryVersion); } catch { /* absent */ }
  try {
    const sha = run('log', '-1', '--format=%H', '--', 'bundle/').trim();
    if (sha) versions.add(JSON.parse(run('show', `${sha}:package.json`)).version);
  } catch { /* no history */ }
  versions.delete(undefined);
  return [...versions];
}

/** Returns { ok, case, message }; see the header for the two modes. */
export function checkBundleValidation(deps = {}) {
  const base = deps.base !== undefined ? deps.base : findBase(deps);
  if (base) return checkBundle(base, deps);
  const after = JSON.parse((deps.readPackage ?? (() => readFileSync('package.json', 'utf8')))()).version;
  const recorded = recordedVersions(deps);
  if (recorded.every(v => v === after)) return { ok: true, case: 'no-base-unchanged', message: `No base available; version ${after} matches the recorded version: nothing to check.` };
  const current = (deps.readBundle ?? (() => readFileSync(BUNDLE)))();
  const fresh = (deps.freshBundle ?? freshBundle)();
  return Buffer.compare(Buffer.from(current), Buffer.from(fresh)) === 0
    ? { ok: true, case: 'no-base-release-current', message: `No base available; release ${after} (recorded ${recorded.join(', ')}): ${BUNDLE} equals a fresh npm run bundle.` }
    : { ok: false, case: 'no-base-release-stale', message: `No base available; release ${after} (recorded ${recorded.join(', ')}): ${BUNDLE} differs from a fresh npm run bundle. Run npm run bundle and commit the result.` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = checkBundleValidation();
    process.stdout.write(`check:bundle:validation [${result.case}] ${result.message}\n`);
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    process.stderr.write(`check:bundle:validation failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
