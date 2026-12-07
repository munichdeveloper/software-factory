// Guards the committed bundle (software-factory#463): only a release (a change of the version in package.json) may
// touch bundle/, and a release must commit exactly what `npm run bundle` produces. Usage: node scripts/check-bundle.mjs <base-ref>
// Plain Node without dependencies.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const BUNDLE = 'bundle/factory.cjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** Rebuilds the bundle with `npm run bundle` and returns its content; the working file is restored afterwards. */
export function freshBundle() {
  let original = null;
  try { original = readFileSync(BUNDLE); } catch { /* not present yet */ }
  try {
    execFileSync('npm', ['run', 'bundle'], { stdio: ['ignore', 'ignore', 'inherit'] });
    return readFileSync(BUNDLE);
  } finally {
    if (original) writeFileSync(BUNDLE, original);
  }
}

const versionOf = text => JSON.parse(text).version;

/**
 * Returns { ok, case, message }. Cases: unchanged (bundle untouched), bundle-without-release (fails),
 * release-current (version changed, bundle fresh), release-stale (version changed, bundle differs; fails).
 */
export function checkBundle(base, deps = {}) {
  const run = deps.git ?? git;
  const bundleChanged = run('diff', '--name-only', '--no-renames', base, '--', 'bundle/').split('\n').some(Boolean);
  const before = versionOf(run('show', `${base}:package.json`));
  const after = versionOf((deps.readPackage ?? (() => readFileSync('package.json', 'utf8')))());
  if (before === after) {
    return bundleChanged
      ? { ok: false, case: 'bundle-without-release', message: `bundle/ changed but the version in package.json is still ${after}. Ordinary pull requests must not touch bundle/; only a release (version bump) rebuilds it.` }
      : { ok: true, case: 'unchanged', message: `Version unchanged (${after}) and bundle/ untouched: nothing to check.` };
  }
  const current = (deps.readBundle ?? (() => readFileSync(BUNDLE)))();
  const fresh = (deps.freshBundle ?? freshBundle)();
  return Buffer.compare(Buffer.from(current), Buffer.from(fresh)) === 0
    ? { ok: true, case: 'release-current', message: `Release ${before} -> ${after}: ${BUNDLE} equals a fresh npm run bundle.` }
    : { ok: false, case: 'release-stale', message: `Release ${before} -> ${after}: ${BUNDLE} differs from a fresh npm run bundle. Run npm run bundle and commit the result.` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2];
  if (!base) { process.stderr.write('usage: check-bundle.mjs <base-ref>\n'); process.exit(2); }
  try {
    const result = checkBundle(base);
    process.stdout.write(`check:bundle [${result.case}] ${result.message}` + '\n');
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    process.stderr.write(`check:bundle failed: ${error instanceof Error ? error.message : String(error)}` + '\n');
    process.exit(2);
  }
}
