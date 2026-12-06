import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeFacts } from './contract.js';
import { regenerateCommandSeconds } from '../runtime/regenerate.js';
import { validationPlanSchema } from '../runtime/validation-contract.js';

/** Where the broker stands after trying to resolve a conflict by regenerating (software-factory#515). */
export type ConflictRegeneration =
  | { outcome: 'resolved'; head: string; files: string[]; commands: string[] }
  /** The head branch moved (or the push was refused): nothing was pushed and nothing is journaled, the next pass decides again. */
  | { outcome: 'moved' }
  /** Not resolvable here (a hand-written file conflicts, no clean merge result, a command failed or timed out): the conflict rework starts. */
  | { outcome: 'unresolved'; reason: string };
export type ConflictRegenerator = (facts: MergeFacts) => Promise<ConflictRegeneration>;

/** Runs a command in `cwd`; resolves with its exit code (124 on timeout) and stdout. */
export type Exec = (command: string[], options: { cwd: string; env: Record<string, string>; seconds: number }) => Promise<{ code: number; stdout: string }>;
export const execCommand: Exec = (command, { cwd, env, seconds }) => new Promise(resolve => {
  execFile(command[0]!, command.slice(1), { cwd, env, timeout: seconds * 1000, maxBuffer: 50000000, encoding: 'utf8' }, (error, stdout) => {
    if (!error) return resolve({ code: 0, stdout });
    const e = error as { code?: unknown; killed?: boolean };
    resolve({ code: e.killed ? 124 : typeof e.code === 'number' ? e.code : 1, stdout: stdout ?? '' });
  });
});

const inside = (path: string, roots: string[]) => roots.some(root => path === root || path.startsWith(`${root}/`));
const list = (paths: string[]) => `${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', ...' : ''}`;
const gitSeconds = 120;

/**
 * Resolves a conflict that lies only in generated files (`generated` entries with `regenerate: true` of the validation plan of
 * the base commit) in a temporary checkout: merges the base into the head, takes the base version of the conflicting paths,
 * reruns the entries' commands as src/runtime/regenerate.ts does (locked install, same limits, changes only inside the entry's
 * paths) and pushes the merge commit to the head branch with a plain push: a branch that moved is no ancestor of it, so
 * the push is refused and never overwrites anything.
 */
export function gitConflictRegenerator(options: { repository: string; token: string | (() => Promise<string>); url?: string; exec?: Exec; temp?: string }): ConflictRegenerator {
  const exec = options.exec ?? execCommand, url = options.url ?? `https://github.com/${options.repository}.git`;
  return async f => {
    const dir = await mkdtemp(join(options.temp ?? tmpdir(), 'sf-conflict-'));
    const base = { PATH: process.env.PATH ?? '', HOME: dir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = async (args: string[], extra: string[] = []) => exec(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'advice.detachedHead=false', ...extra.flatMap(c => ['-c', c]), ...args], { cwd: dir, env: base, seconds: gitSeconds });
    const must = async (args: string[], extra?: string[]) => { const r = await git(args, extra); if (r.code !== 0) throw new Error(`git ${args[0]} failed`); return r.stdout; };
    const unresolved = (reason: string): ConflictRegeneration => ({ outcome: 'unresolved', reason });
    try {
      const token = typeof options.token === 'string' ? options.token : await options.token();
      const header = `http.extraheader=Authorization: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
      await must(['init', '-q']);
      await must(['remote', 'add', 'origin', url]);
      await must(['fetch', '-q', 'origin', `+refs/heads/${f.headBranch}:refs/remotes/origin/head`, `+refs/heads/${f.baseBranch}:refs/remotes/origin/base`], [header]);
      // The base commit the pull request was judged against must be part of the fetched history (a base that moved on still contains it).
      if ((await git(['cat-file', '-e', `${f.base}^{commit}`])).code !== 0) return unresolved('die Basis ist nicht mehr abrufbar');
      if ((await must(['rev-parse', 'refs/remotes/origin/head'])).trim() !== f.head) return { outcome: 'moved' };
      await must(['checkout', '-q', '--detach', f.head]);
      const planText = await git(['show', `${f.base}:.github/software-factory.validation.json`]);
      const plan = planText.code === 0 ? (() => { try { return validationPlanSchema.safeParse(JSON.parse(planText.stdout)); } catch { return null; } })() : null;
      const entries = plan?.success ? (plan.data.generated ?? []).filter(e => e.regenerate) : [];
      if (!plan?.success || !entries.length) return unresolved('das Repository deklariert keine regenerierbaren generierten Dateien');
      const merged = await git(['-c', 'user.name=Software Factory', '-c', 'user.email=software-factory@users.noreply.github.com', 'merge', '--no-commit', '--no-ff', f.base]);
      const conflicting = (await must(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
      if (merged.code === 0 || !conflicting.length) return unresolved('der Merge der Basis ist nicht in Dateien in Konflikt');
      const outside = conflicting.filter(path => !entries.some(e => inside(path, e.paths)));
      if (outside.length) return unresolved(`handgeschriebene Dateien in Konflikt: ${list(outside)}`);
      for (const path of conflicting) {
        if ((await git(['cat-file', '-e', `${f.base}:${path}`])).code === 0) await must(['checkout', f.base, '--', path]); else await must(['rm', '-q', '-f', '--', path]);
      }
      const used = entries.filter(e => conflicting.some(path => inside(path, e.paths)));
      const environment = { ...base, ...plan.data.environment, CI: 'true' };
      const install = await exec(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, env: environment, seconds: regenerateCommandSeconds });
      if (install.code !== 0) return unresolved('die Installation der Abhängigkeiten ist fehlgeschlagen');
      for (const entry of used) {
        const result = await exec(entry.command.split(' '), { cwd: dir, env: environment, seconds: regenerateCommandSeconds });
        if (result.code === 124 || result.code === 137) return unresolved(`\`${entry.command}\` überschritt ${regenerateCommandSeconds} s`);
        if (result.code !== 0) return unresolved(`\`${entry.command}\` endete mit Exit-Code ${result.code}`);
        const status = (await must(['status', '--porcelain', '-z', '--untracked-files=all'])).split('\0').filter(Boolean).map(l => l.slice(3));
        // Everything the merge brought in is staged and not in the way: only what the command touched outside its paths matters.
        const staged = new Set((await must(['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean));
        const stray = status.filter(path => !staged.has(path) && !inside(path, entry.paths));
        if (stray.length) return unresolved(`\`${entry.command}\` änderte Dateien außerhalb von ${list(entry.paths)}: ${list(stray)}`);
      }
      await must(['add', '-A']);
      if ((await must(['diff', '--name-only', '--diff-filter=U', '-z'])).length) return unresolved('Konflikte bleiben ungelöst');
      await must(['-c', 'user.name=Software Factory', '-c', 'user.email=software-factory@users.noreply.github.com', 'commit', '-q', '-m',
        `Merge ${f.baseBranch} into ${f.headBranch}, regenerating generated files\n\nRegenerated: ${list(conflicting)}`]);
      const commit = (await must(['rev-parse', 'HEAD'])).trim();
      // No force and no lease needed: only a fast-forward of the expected head is accepted.
      const pushed = await git(['push', '-q', 'origin', `${commit}:refs/heads/${f.headBranch}`], [header]);
      if (pushed.code !== 0) return { outcome: 'moved' };
      return { outcome: 'resolved', head: commit, files: conflicting, commands: used.map(e => e.command) };
    } catch (error) {
      return unresolved(error instanceof Error ? error.message : 'unbekannter Fehler');
    } finally { await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
  };
}
