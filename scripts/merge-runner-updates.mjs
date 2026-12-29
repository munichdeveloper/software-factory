/* global console */
// Merges Dependabot's version updates of the self-hosted runner pool once CI is green (docs/self-hosted-runners.md,
// "Keeping the pool current"). Everything else stays for a person: other files, other changes, major versions.
// Plain Node without dependencies; uses the gh CLI of the GitHub-hosted runner.
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const FILES = ['operations/runner/Dockerfile', 'operations/runner-pool/compose.yaml'];
export const REQUIRED = ['changes', 'checks', 'temporal-package', 'temporal-runtime', 'runner-pool'];
const IMAGE = /^\s*(FROM|image:)\s+([a-z0-9./-]+):v?(\d+)([\w.-]*)@sha256:[a-f0-9]{64}(\s+AS\s+\w+)?\s*$/;

/** The part of a tag after its version number: `.9.3-dind` and `.10.0-dind` are the same variant. */
const variant = rest => rest.replace(/^(\.\d+)*/, '');

/** Why a changed file is more than a version update of the same images within the same major version, or null. */
export function fileProblem({ filename, status, patch }) {
  if (!FILES.includes(filename)) return `${filename} is not a runner pool file`;
  if (status !== 'modified' || !patch) return `${filename}: no readable change`;
  const lines = sign => patch.split('\n').filter(line => line.startsWith(sign)).map(line => IMAGE.exec(line.slice(1)));
  const before = lines('-'), after = lines('+');
  if (before.length === 0 || before.length !== after.length) return `${filename}: lines added or removed`;
  for (const [index, old] of before.entries()) {
    const next = after[index];
    if (!old || !next) return `${filename}: changes more than a pinned image`;
    if (old[1] !== next[1] || old[2] !== next[2] || old[5] !== next[5] || variant(old[4]) !== variant(next[4])) return `${filename}: another image`;
    if (old[3] !== next[3]) return `${filename}: major version of ${old[2]}`;
  }
  return null;
}

/** Why the checks do not allow a merge, or null. The runner pool's own check must have run, not been skipped. */
export function checkProblem(runs) {
  for (const { name, status, conclusion } of runs) {
    if (status !== 'completed') return `${name} is still running`;
    if (!['success', 'skipped', 'neutral'].includes(conclusion)) return `${name}: ${conclusion}`;
  }
  const missing = REQUIRED.filter(name => !runs.some(run => run.name === name));
  if (missing.length) return `missing checks: ${missing.join(', ')}`;
  if (!runs.some(run => run.name === 'runner-pool' && run.conclusion === 'success')) return 'runner-pool did not run';
  return null;
}

export function pullProblem(pull, commits, repository) {
  if (pull.user?.login !== 'dependabot[bot]' || pull.head?.repo?.full_name !== repository) return 'not a Dependabot pull request of this repository';
  // Anyone with write access can push to Dependabot's branch; such a change is a person's and needs a person.
  if (commits.some(commit => commit.author?.login !== 'dependabot[bot]' || !commit.commit?.verification?.verified)) return 'holds commits not signed by Dependabot';
  return null;
}

function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const api = (path, ...args) => JSON.parse(execFileSync('gh', ['api', `repos/${repository}/${path}`, ...args], { encoding: 'utf8' }));
  let failed = false;
  for (const { number, user } of api('pulls?state=open&base=main&per_page=100')) {
    if (user?.login !== 'dependabot[bot]') continue;
    const pull = api(`pulls/${number}`), files = api(`pulls/${number}/files?per_page=100`);
    if (!files.some(file => FILES.includes(file.filename))) continue;
    const problem = pullProblem(pull, api(`pulls/${number}/commits?per_page=100`), repository)
      ?? files.map(fileProblem).find(Boolean)
      ?? checkProblem(api(`commits/${pull.head.sha}/check-runs?per_page=100&app_id=15368`).check_runs);
    if (problem) { console.log(`#${number} left open: ${problem}`); continue; }
    try {
      api(`pulls/${number}/merge`, '-X', 'PUT', '-f', 'merge_method=squash', '-f', `sha=${pull.head.sha}`);
      console.log(`#${number} merged: ${pull.title}`);
    } catch { failed = true; console.error(`#${number}: merge failed`); }
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
