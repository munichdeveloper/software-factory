import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execCommand, gitConflictRegenerator, type Exec } from '../src/merge/regenerate-conflict.js';
import { MergeManager } from '../src/merge/manager.js';
import { decodeEvent } from '../src/state/events.js';
import type { MergeFacts, MergePort } from '../src/merge/contract.js';
import { config, clock, MemoryGitHub } from './helpers.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
const plan = { version: 1, profile: 'npm', generated: [{ command: 'npm run gen', paths: ['gen.txt'], regenerate: true }] };

/** A bare remote with main (base) and a feature branch (head) that both changed `gen.txt` and, optionally, `src.txt`. */
function remote(handConflict: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'sf-test-')); dirs.push(root);
  const work = join(root, 'work'), bare = join(root, 'remote.git'); mkdirSync(work);
  sh(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'gen.txt'), 'generated 0\n'); writeFileSync(join(work, 'src.txt'), 'source 0\n');
  mkdirSync(join(work, '.github')); writeFileSync(join(work, '.github/software-factory.validation.json'), JSON.stringify(plan));
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'init');
  sh(work, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(work, 'gen.txt'), 'generated head\n'); if (handConflict) writeFileSync(join(work, 'src.txt'), 'source head\n');
  sh(work, 'commit', '-q', '-am', 'head');
  const head = sh(work, 'rev-parse', 'HEAD');
  sh(work, 'checkout', '-q', 'main');
  writeFileSync(join(work, 'gen.txt'), 'generated base\n'); if (handConflict) writeFileSync(join(work, 'src.txt'), 'source base\n');
  sh(work, 'commit', '-q', '-am', 'base');
  const base = sh(work, 'rev-parse', 'HEAD');
  sh(root, 'init', '-q', '--bare', bare); sh(work, 'push', '-q', bare, 'main', 'feature');
  const facts = { number: 52, head, base, headBranch: 'feature', baseBranch: 'main' } as MergeFacts;
  return { bare, facts, work, head, base };
}
/** Runs git for real; `npm ci` succeeds and the regeneration command rewrites gen.txt from whatever the checkout holds. */
function exec(outcome: 'ok' | 'fail' | 'timeout' | 'stray' = 'ok') {
  const calls: string[][] = [];
  const run: Exec = async (command, options) => {
    if (command[0] === 'git') return execCommand(command, options);
    calls.push(command);
    if (command[0] === 'npm' && command[1] === 'ci') return { code: 0, stdout: '' };
    if (outcome === 'fail') return { code: 2, stdout: '' };
    if (outcome === 'timeout') return { code: 124, stdout: '' };
    writeFileSync(join(options.cwd, 'gen.txt'), 'generated regenerated\n');
    if (outcome === 'stray') writeFileSync(join(options.cwd, 'other.txt'), 'x');
    return { code: 0, stdout: '' };
  };
  return { run, calls };
}
const regenerator = (r: ReturnType<typeof remote>, e: Exec) => gitConflictRegenerator({ repository: 'owner/target', token: 'test-token', url: `file://${r.bare}`, exec: e });

describe('gitConflictRegenerator', () => {
  it('resolves a conflict only in a regenerable file and pushes the merge commit to the head branch', async () => {
    const r = remote(false), e = exec();
    const result = await regenerator(r, e.run)(r.facts);
    expect(result).toMatchObject({ outcome: 'resolved', files: ['gen.txt'], commands: ['npm run gen'] });
    expect(e.calls).toContainEqual(['npm', 'run', 'gen']);
    const pushed = sh(r.bare, 'rev-parse', 'refs/heads/feature');
    expect(pushed).toBe((result as { head: string }).head);
    expect(sh(r.bare, 'show', 'feature:gen.txt')).toBe('generated regenerated');
    expect(sh(r.bare, 'rev-list', '--parents', '-n1', 'feature').split(' ').slice(1).sort()).toEqual([r.base, r.head].sort());
  });
  it('leaves a mixed conflict alone and pushes nothing', async () => {
    const r = remote(true), e = exec();
    expect(await regenerator(r, e.run)(r.facts)).toMatchObject({ outcome: 'unresolved', reason: expect.stringContaining('src.txt') });
    expect(sh(r.bare, 'rev-parse', 'refs/heads/feature')).toBe(r.head); expect(e.calls).toEqual([]);
  });
  it.each(['fail', 'timeout', 'stray'] as const)('pushes nothing when the regeneration ends with %s', async outcome => {
    const r = remote(false);
    expect(await regenerator(r, exec(outcome).run)(r.facts)).toMatchObject({ outcome: 'unresolved' });
    expect(sh(r.bare, 'rev-parse', 'refs/heads/feature')).toBe(r.head);
  });
  it('does not overwrite a head branch that moved', async () => {
    const r = remote(false);
    sh(r.work, 'checkout', '-q', 'feature'); writeFileSync(join(r.work, 'more.txt'), 'x'); sh(r.work, 'add', '-A'); sh(r.work, 'commit', '-q', '-m', 'more');
    sh(r.work, 'push', '-q', r.bare, 'feature'); const moved = sh(r.work, 'rev-parse', 'HEAD');
    expect(await regenerator(r, exec().run)(r.facts)).toEqual({ outcome: 'moved' });
    expect(sh(r.bare, 'rev-parse', 'refs/heads/feature')).toBe(moved);
  });
  it('does not overwrite a branch that moves between the check and the push', async () => {
    const r = remote(false), e = exec(), inner = e.run; let moved = '';
    const run: Exec = async (command, options) => {
      if (command[0] === 'npm' && command[1] === 'run') {
        sh(r.work, 'checkout', '-q', 'feature'); writeFileSync(join(r.work, 'late.txt'), 'x'); sh(r.work, 'add', '-A'); sh(r.work, 'commit', '-q', '-m', 'late');
        sh(r.work, 'push', '-q', r.bare, 'feature'); moved = sh(r.work, 'rev-parse', 'HEAD');
      }
      return inner(command, options);
    };
    expect(await regenerator(r, run)(r.facts)).toEqual({ outcome: 'moved' });
    expect(sh(r.bare, 'rev-parse', 'refs/heads/feature')).toBe(moved);
  });
});

describe('conflict resolution by regenerating in the merge pass', () => {
  function fixture(result: Awaited<ReturnType<ReturnType<typeof gitConflictRegenerator>>>) {
    const cfg = config(); cfg.merge.enabled = true; cfg.autonomy.overrides.merge_pr = 'allow'; cfg.llm.provider = 'openai'; cfg.merge.validationWorkflow = 'validate.yml';
    const f: MergeFacts = { number: 52, title: 'Feature', body: '', head: 'a'.repeat(40), base: 'b'.repeat(40), headBranch: 'feature', baseBranch: 'main',
      state: 'open', draft: false, sameRepository: true, labels: ['sf:automerge'], mergeState: 'DIRTY', reviewDecision: null, unresolvedThreads: [], checks: [],
      strictChecks: true, nativeRequiredChecks: [], comments: [], mergeSha: null, mergeActorType: null };
    const api: MergePort = { repository: 'owner/target', candidates: vi.fn(async () => [52]), facts: vi.fn(async () => structuredClone(f)),
      context: vi.fn(), comment: vi.fn(async (_n, body) => { f.comments.push({ id: f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() }); }),
      update: vi.fn(), merge: vi.fn(), dispatch: vi.fn(async () => {}), workflowAvailable: vi.fn(async () => true), canApprove: vi.fn(async () => false) };
    const regenerateConflict = vi.fn(async () => {
      if (result.outcome === 'resolved') { f.head = result.head; f.mergeState = 'BEHIND'; }
      return result;
    });
    const reviewer = { review: vi.fn() };
    const run = () => new MergeManager(api, cfg, reviewer, 'test', undefined, { regenerateConflict }).run(structuredClone(new MemoryGitHub().state));
    return { f, api, regenerateConflict, run, reviewer, cfg };
  }
  const events = (x: ReturnType<typeof fixture>) => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data);
  it('resolves a conflict in generated files without a rework or hand-over, says which files, and dispatches the validation of the new head', async () => {
    const x = fixture({ outcome: 'resolved', head: 'c'.repeat(40), files: ['bundle/factory.cjs'], commands: ['npm run bundle'] });
    expect((await x.run()).errors).toEqual([]);
    expect(x.regenerateConflict).toHaveBeenCalledTimes(1);
    const status = x.f.comments.find(c => c.body.includes('durch Regenerieren gelöst'))!.body; expect(status).toContain('bundle/factory.cjs');
    expect(events(x).some(d => d?.type === 'merge_handover')).toBe(false);
    expect(x.api.dispatch).toHaveBeenCalledWith('validate.yml', 'feature');
    expect(x.reviewer.review).not.toHaveBeenCalled();
  });
  it('does not repeat for the same head and base', async () => {
    const x = fixture({ outcome: 'unresolved', reason: 'handgeschriebene Dateien in Konflikt: src/a.ts' });
    await x.run(); await x.run();
    expect(x.regenerateConflict).toHaveBeenCalledTimes(1);
    // The conflict goes on as before: a person gets an adopted pull request.
    expect(events(x).filter(d => d?.type === 'merge_handover')).toHaveLength(1);
  });
  it('tries again in the next pass when the branch moved, and journals nothing for it', async () => {
    const x = fixture({ outcome: 'moved' });
    await x.run(); await x.run();
    expect(x.regenerateConflict).toHaveBeenCalledTimes(2);
    expect(events(x).filter(d => d?.type === 'merge_status' && d.reason.includes('Regenerieren'))).toEqual([]);
  });
  it('goes on with the conflict handling when the regenerator throws', async () => {
    const x = fixture({ outcome: 'moved' }); x.regenerateConflict.mockRejectedValue(new Error('boom'));
    expect((await x.run()).errors).toEqual([]);
    expect(events(x).filter(d => d?.type === 'merge_handover')).toHaveLength(1);
  });
});

it('reads its own plan file from the base, not the head', () => { expect(readFileSync(new URL('../src/merge/regenerate-conflict.ts', import.meta.url), 'utf8')).toContain('${f.base}:.github/software-factory.validation.json'); });
