import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { MergeFacts } from './contract.js';
import { regenerateCommandSeconds } from '../runtime/regenerate.js';
import { validationPlanSchema } from '../runtime/validation-contract.js';

/** Where the broker stands after trying to resolve a conflict by regenerating (software-factory#515). */
export type ConflictRegeneration =
  | { outcome: 'resolved'; head: string; files: string[]; commands: string[] }
  /** The head branch moved (or the push was refused): nothing was pushed and nothing is journaled, the next pass decides again. */
  | { outcome: 'moved' }
  /** No isolated account for the repository's own commands exists here: nothing ran, nothing is journaled (the conflict rework starts). */
  | { outcome: 'unavailable' }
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

/**
 * Where the repository's own commands (`npm ci`, the generator: code of the pull request's head) run. They must never run
 * with the broker's identity, environment or credentials, so the sandbox is a separate operating-system account with an empty
 * environment (like the `sf-validator` account of the hosted validation). Without one nothing runs.
 */
export interface Sandbox {
  /** True when the isolated account is usable; checked before anything is fetched. */
  available(): Promise<boolean>;
  /** Hands the (already exported) directory and a fresh, empty home directory to the isolated account. */
  prepare(dir: string, home: string): Promise<void>;
  /** Runs one command as the isolated account in `cwd` with only `env` (plus a minimal PATH, HOME and npm's cache and user config below `home`) and kills what it leaves behind. */
  run(command: string[], options: { cwd: string; env: Record<string, string>; seconds: number; home: string }): Promise<{ code: number; stdout: string }>;
  /** Ends every process of the isolated account and takes the directory and the home directory back. */
  finish(dir: string, home: string): Promise<void>;
}

const account = 'sf-validator';
/** The account of the hosted validation, reached with `sudo -n`; unavailable (fail closed) where there is no passwordless sudo, as in the Temporal broker container. */
export function sudoSandbox(exec: Exec = execCommand): Sandbox {
  const env = { PATH: process.env.PATH ?? '' }, here = (command: string[], cwd = tmpdir()) => exec(command, { cwd, env, seconds: 60 });
  const kill = () => here(['sudo', '-n', 'pkill', '-KILL', '-u', account]);
  return {
    available: async () => {
      if ((await here(['sudo', '-n', 'true'])).code !== 0) return false;
      if ((await here(['getent', 'passwd', account])).code !== 0) {
        if ((await here(['sudo', '-n', 'adduser', '--system', '--home', `/home/${account}`, '--shell', '/bin/bash', '--group', account])).code !== 0) return false;
      }
      return true;
    },
    prepare: async (dir, home) => {
      // Every regeneration gets its own empty home, so nothing one pull request's code leaves there (an .npmrc, the npm cache, tool or shell configuration) is read by the next.
      if ((await here(['sudo', '-n', 'chown', '-R', `${account}:${account}`, dir, home])).code !== 0) throw new Error('SANDBOX_UNAVAILABLE');
    },
    run: async (command, options) => {
      const home = options.home;
      const assignments = Object.entries({ ...options.env, HOME: home, npm_config_cache: `${home}/.npm`, npm_config_userconfig: `${home}/.npmrc`, PATH: process.env.PATH ?? '' }).map(([k, v]) => `${k}=${v}`);
      const result = await exec(['sudo', '-n', '-u', account, '--', 'env', '-i', ...assignments, ...command], { cwd: options.cwd, env, seconds: options.seconds });
      await kill();
      return result;
    },
    finish: async (dir, home) => {
      // A process that keeps forking can outlive one kill: repeat until none of the account is left, otherwise nothing is taken back.
      let left = true;
      for (let attempt = 0; attempt < 10 && left; attempt++) {
        await kill();
        // Fail closed: only pgrep's exit code 1 (nothing matched) means that none is left; a missing pgrep, a refused sudo or a hidden /proc is an error.
        const found = (await here(['sudo', '-n', 'pgrep', '-u', account])).code;
        if (found !== 0 && found !== 1) throw new Error('SANDBOX_UNAVAILABLE');
        left = found === 0;
        if (left) await new Promise(r => setTimeout(r, 100));
      }
      if (left) throw new Error('SANDBOX_PROCESSES_REMAIN');
      // Back to the broker, and no write access for anyone else (a mode set by the commands must not let anything change the files meanwhile).
      if ((await here(['sudo', '-n', 'chown', '-R', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, dir, home])).code !== 0) throw new Error('SANDBOX_UNAVAILABLE');
      if ((await here(['chmod', '-R', 'u+rwX,go-rwx', dir, home])).code !== 0) throw new Error('SANDBOX_UNAVAILABLE');
    },
  };
}

type Files = Map<string, { data: Buffer; mode: number }>;
const maxFiles = 20000, maxBytes = 200000000;
const inside = (path: string, roots: string[]) => roots.some(root => path === root || path.startsWith(`${root}/`));
const list = (paths: string[]) => `${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', ...' : ''}`;
const gitSeconds = 120;

/** `path` below `root` with no symbolic link on the way (a link could lead out of the checkout). */
async function plain(root: string, path: string) {
  const full = resolve(root, path), part = relative(root, full);
  if (!part || part.startsWith('..') || isAbsolute(part)) throw new Error('INVALID_REGENERATION_PATH');
  for (let current = dirname(full); current !== root; current = dirname(current)) {
    const stat = await lstat(current).catch(e => { if ((e as { code?: string }).code === 'ENOENT') return null; throw e; });
    if (stat?.isSymbolicLink()) throw new Error('NON_REGULAR_REGENERATION_PATH');
  }
  return full;
}
/** The regular files below the entries' paths; a link or another special file anywhere there refuses the whole resolution. */
async function snapshot(root: string, paths: string[]): Promise<Files> {
  const result: Files = new Map(); let bytes = 0;
  const visit = async (path: string) => {
    const full = await plain(root, path), stat = await lstat(full).catch(e => { if ((e as { code?: string }).code === 'ENOENT') return null; throw e; });
    if (!stat) return;
    if (stat.isDirectory()) { for (const name of (await readdir(full)).sort()) await visit(`${path}/${name}`); return; }
    if (!stat.isFile()) throw new Error('NON_REGULAR_REGENERATION_PATH');
    bytes += stat.size;
    if (result.size >= maxFiles || bytes > maxBytes) throw new Error('REGENERATED_FILES_TOO_LARGE');
    // Opened without following a link and checked on the descriptor, so a file swapped for a link meanwhile is refused, never read.
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw new Error('NON_REGULAR_REGENERATION_PATH'); });
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > maxBytes) throw new Error('NON_REGULAR_REGENERATION_PATH');
      result.set(path, { data: await handle.readFile(), mode: opened.mode & 0o111 });
    } finally { await handle.close(); }
  };
  for (const path of paths) await visit(path);
  return result;
}

/**
 * Resolves a conflict that lies only in generated files (`generated` entries with `regenerate: true` of the validation plan of
 * the base commit): merges the base into the head, takes the base version of the conflicting paths and reruns the entries'
 * commands as src/runtime/regenerate.ts does (locked install without scripts, 300 s per command).
 *
 * The code of the pull request's head only ever runs in the {@link Sandbox}, in a plain export of the merged tree (no `.git`)
 * that the broker never executes anything from. The broker's own git repository, which holds the credential (passed in the
 * environment of its git calls only, never on a command line), is not reachable from there: only regular files inside the
 * entries' `paths` are taken back from the export. The merge commit is pushed with an explicit compare-and-swap on the
 * expected head: an update only if the branch still points at it, and as a descendant of it that is never a forced overwrite.
 */
export function gitConflictRegenerator(options: { repository: string; token: string | (() => Promise<string>); url?: string; exec?: Exec; sandbox?: Sandbox; temp?: string }): ConflictRegenerator {
  const exec = options.exec ?? execCommand, sandbox = options.sandbox ?? sudoSandbox(exec), url = options.url ?? `https://github.com/${options.repository}.git`;
  return async f => {
    if (!(await sandbox.available().catch(() => false))) return { outcome: 'unavailable' };
    const root = await mkdtemp(join(options.temp ?? tmpdir(), 'sf-conflict-')), repo = join(root, 'repo'), work = join(root, 'work'), home = join(root, 'home');
    const plainEnv = { PATH: process.env.PATH ?? '', HOME: root, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    let auth: Record<string, string> = {};
    const git = (args: string[], authenticated = false) => exec(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'advice.detachedHead=false', ...args],
      { cwd: repo, env: authenticated ? { ...plainEnv, ...auth } : plainEnv, seconds: gitSeconds });
    const must = async (args: string[], authenticated = false) => { const r = await git(args, authenticated); if (r.code !== 0) throw new Error(`git ${args[0]} failed`); return r.stdout; };
    const unresolved = (reason: string): ConflictRegeneration => ({ outcome: 'unresolved', reason });
    const identity = ['-c', 'user.name=Software Factory', '-c', 'user.email=software-factory@users.noreply.github.com'];
    let prepared = false;
    try {
      await chmod(root, 0o711); await mkdir(repo); await mkdir(work); await mkdir(home);
      const token = typeof options.token === 'string' ? options.token : await options.token();
      auth = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: `Authorization: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` };
      await must(['init', '-q']);
      await must(['remote', 'add', 'origin', url]);
      await must(['fetch', '-q', 'origin', `+refs/heads/${f.headBranch}:refs/remotes/origin/head`, `+refs/heads/${f.baseBranch}:refs/remotes/origin/base`], true);
      // The base commit the pull request was judged against must be part of the fetched history (a base that moved on still contains it).
      if ((await git(['cat-file', '-e', `${f.base}^{commit}`])).code !== 0) return unresolved('die Basis ist nicht mehr abrufbar');
      if ((await must(['rev-parse', 'refs/remotes/origin/head'])).trim() !== f.head) return { outcome: 'moved' };
      await must(['checkout', '-q', '--detach', f.head]);
      const planText = await git(['show', `${f.base}:.github/software-factory.validation.json`]);
      const plan = planText.code === 0 ? (() => { try { return validationPlanSchema.safeParse(JSON.parse(planText.stdout)); } catch { return null; } })() : null;
      const entries = plan?.success ? (plan.data.generated ?? []).filter(e => e.regenerate) : [];
      if (!plan?.success || !entries.length) return unresolved('das Repository deklariert keine regenerierbaren generierten Dateien');
      const merged = await git([...identity, 'merge', '--no-commit', '--no-ff', f.base]);
      const conflicting = (await must(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
      if (merged.code === 0 || !conflicting.length) return unresolved('der Merge der Basis ist nicht in Dateien in Konflikt');
      const outside = conflicting.filter(path => !entries.some(e => inside(path, e.paths)));
      if (outside.length) return unresolved(`handgeschriebene Dateien in Konflikt: ${list(outside)}`);
      for (const path of conflicting) {
        if ((await git(['cat-file', '-e', `${f.base}:${path}`])).code === 0) await must(['checkout', f.base, '--', path]); else await must(['rm', '-q', '-f', '--', path]);
      }
      const used = entries.filter(e => conflicting.some(path => inside(path, e.paths))), roots = used.flatMap(e => e.paths);
      // The merged tree, as a plain export: what the repository's code gets to see.
      await must(['checkout-index', '-a', '-f', `--prefix=${work}/`]);
      const before = await snapshot(work, roots);
      await sandbox.prepare(work, home); prepared = true;
      const environment = { ...plan.data.environment, CI: 'true' };
      const install = await sandbox.run(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: work, env: environment, seconds: regenerateCommandSeconds, home });
      if (install.code !== 0) return unresolved('die Installation der Abhängigkeiten ist fehlgeschlagen');
      for (const entry of used) {
        const result = await sandbox.run(entry.command.split(' '), { cwd: work, env: environment, seconds: regenerateCommandSeconds, home });
        if (result.code === 124 || result.code === 137) return unresolved(`\`${entry.command}\` überschritt ${regenerateCommandSeconds} s`);
        if (result.code !== 0) return unresolved(`\`${entry.command}\` endete mit Exit-Code ${result.code}`);
      }
      await sandbox.finish(work, home); prepared = false;
      // Only regular files inside the entries' paths come back; anything the commands touched elsewhere is never adopted.
      const after = await snapshot(work, roots);
      for (const path of before.keys()) if (!after.has(path)) { await unlink(await plain(repo, path)).catch(e => { if ((e as { code?: string }).code !== 'ENOENT') throw e; }); }
      for (const [path, file] of after) {
        const old = before.get(path);
        if (old && old.data.equals(file.data) && old.mode === file.mode) continue;
        const full = await plain(repo, path); await mkdir(dirname(full), { recursive: true });
        await writeFile(full, file.data); await chmod(full, file.mode ? 0o755 : 0o644);
      }
      await must(['add', '-A', '--', ...roots]);
      if ((await must(['diff', '--name-only', '--diff-filter=U', '-z'])).length) return unresolved('Konflikte bleiben ungelöst');
      await must([...identity, 'commit', '-q', '-m', `Merge ${f.baseBranch} into ${f.headBranch}, regenerating generated files\n\nRegenerated: ${list(conflicting)}`]);
      const commit = (await must(['rev-parse', 'HEAD'])).trim();
      // Compare and swap: refused unless the branch still points at the head the pull request was judged at.
      const pushed = await git(['push', '-q', `--force-with-lease=refs/heads/${f.headBranch}:${f.head}`, 'origin', `${commit}:refs/heads/${f.headBranch}`], true);
      if (pushed.code !== 0) return { outcome: 'moved' };
      return { outcome: 'resolved', head: commit, files: conflicting, commands: used.map(e => e.command) };
    } catch (error) {
      return unresolved(error instanceof Error ? error.message : 'unbekannter Fehler');
    } finally {
      if (prepared) await sandbox.finish(work, home).catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
