import { expect, it } from 'vitest';
import { config, issue, MemoryGitHub } from './helpers.js';
import { parseMeta, issueMeta } from '../src/state/meta.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { stackOf } from '../src/state/stack.js';
import { statusComment } from '../src/manager/status.js';
import type { PullRequest } from '../src/types.js';

const pr = (extra: Partial<PullRequest>): PullRequest => ({ number: 83, state: 'open', merged: false, closingIssues: [], referencedIssues: [], ...extra });
const task = (n: number, snapshot: MemoryGitHub['state']) => reconstruct(snapshot, config()).find(t => t.issue.number === n)!;
const world = (prs: PullRequest[]) => { const g = new MemoryGitHub(); g.state.issues.push(issue(72)); g.state.prs = prs; g.state.readyIsGrant = true; return g.state; };

it('a pull request that only mentions a task in prose does not link to it (letterflow #83 / #72)', () => {
  const t = task(72, world([pr({ referencedIssues: [72], headRefName: 'feature/other' })]));
  expect(t.hasOpenPR).toBe(false); expect(t.desiredStatus).toBe('ready');
});
it('Factory branches, closing references and a metadata task link', () => {
  expect(task(72, world([pr({ headRefName: 'sf/issue-72/abc' })])).hasOpenPR).toBe(true);
  expect(task(72, world([pr({ closingIssues: [72] })])).hasOpenPR).toBe(true);
  expect(task(72, world([pr({ metaTask: 72 })])).hasOpenPR).toBe(true);
  expect(task(72, world([pr({ headRefName: 'sf/issue-7/abc' })])).hasOpenPR).toBe(false);
});
it('parses the block strictly', () => {
  const ok = parseMeta('text\n<!-- sf:meta\ntask: 72\ndepends-on: [70, 68]\nstack: { origin: 60, part: 2, of: 2 }\n-->\n');
  expect(ok).toEqual({ meta: { task: 72, dependsOn: [70, 68], stack: { origin: 60, part: 2, of: 2 } }, problems: [] });
  expect(parseMeta('no block')).toEqual({ meta: {}, problems: [] });
  expect(parseMeta('<!-- sf:meta\ntask: seven\n-->').meta).toEqual({});
  expect(parseMeta('<!-- sf:meta\ntask: seven\n-->').problems).toHaveLength(1);
  const unknown = parseMeta('<!-- sf:meta\ntask: 5\ncolor: red\n-->');
  expect(unknown.meta).toEqual({ task: 5 }); expect(unknown.problems[0]).toContain('color');
  expect(parseMeta('<!-- sf:meta\ntask: 1\n-->\n<!-- sf:meta\ntask: 2\n-->').meta).toEqual({});
  expect(parseMeta('<!-- sf:meta task: 1 -->').problems).toHaveLength(1);
  expect(parseMeta('<!-- sf:meta\nstack: { origin: 4, part: 3, of: 2 }\n-->').meta).toEqual({});
});
it('combines Depends on:, the block and native blocked-by, and names them on the status comment', () => {
  const g = new MemoryGitHub(), t0 = issue(5);
  t0.body += '\nDepends on: #1\n<!-- sf:meta\ndepends-on: [2]\n-->\n';
  g.state.issues.push(t0); g.state.nativeDependencies = new Map([[5, [3]]]);
  g.state.dependencyStates = new Map([[1, true], [2, true], [3, false]]);
  const t = task(5, g.state);
  expect(t.dependsOn).toEqual([1, 2, 3]); expect(t.blocked).toBe(true); expect(t.blockReason).toBe('Unresolved dependencies: #3');
  expect(statusComment(t, config(), { repository: 'owner/target', readyIsGrant: true })).toContain('#1, #2, #3');
  g.state.dependencyStates.set(3, true);
  expect(task(5, g.state).blocked).toBe(false);
});
it('stack membership from the block; a malformed block is ignored and named on the status comment', () => {
  const member = issue(71); member.body += '\n<!-- sf:meta\nstack: { origin: 60, part: 2, of: 2 }\n-->\n';
  expect(stackOf(member)).toEqual({ origin: 60, part: 2, of: 2 });
  const bad = issue(72); bad.body += '\n<!-- sf:meta\nstack: { origin: x }\n-->\n';
  const g = new MemoryGitHub(); g.state.issues.push(bad);
  const t = task(72, g.state);
  expect(t.stack).toBeUndefined(); expect(t.metaProblems).toHaveLength(1);
  expect(statusComment(t, config(), { repository: 'owner/target', readyIsGrant: true })).toContain('Ignored metadata');
});
it('ignores a block in task text changed by an account without write access', () => {
  const edited = issue(71); edited.managedAt = '2026-11-06T09:00:00Z';
  edited.body += '\n<!-- sf:meta\ndepends-on: [9]\nstack: { origin: 60, part: 1, of: 2 }\n-->\n';
  edited.contentEdits = [{ actor: 'stranger', at: '2026-11-06T09:30:00Z', trusted: false }];
  expect(issueMeta(edited).meta).toEqual({}); expect(stackOf(edited)).toBeNull();
});
it('an open blocker in another repository holds the task (fail closed)', () => {
  const g = new MemoryGitHub(); g.state.issues.push(issue(5));
  g.state.externalBlockers = new Map([[5, ['other/repo#7']]]);
  const t = task(5, g.state);
  expect(t.blocked).toBe(true); expect(t.blockReason).toBe('Unresolved dependencies: other/repo#7');
  g.state.externalBlockers = new Map();
  expect(task(5, g.state).blocked).toBe(false);
});
it('names a malformed block line by its number only, never by its text', () => {
  const parsed = parseMeta('<!-- sf:meta\ntask: 1\n`x` @someone\n-->');
  expect(parsed.meta).toEqual({}); expect(parsed.problems[0]).toContain('line 2 of the block');
  expect(parsed.problems[0]).not.toContain('@'); expect(parsed.problems[0]).not.toContain('`x`');
});
it('keeps a ready grant while an open blocker in another repository holds the task, and starts on it afterwards', () => {
  const g = new MemoryGitHub(), t0 = issue(5); t0.labels.push('harness:ready'); g.state.issues.push(t0); g.state.readyIsGrant = true;
  g.state.externalBlockers = new Map([[5, ['other/repo#7']]]);
  const waiting = task(5, g.state);
  expect(waiting.blocked).toBe(true); expect(waiting.desiredStatus).toBe('ready');
  g.state.externalBlockers = new Map();
  const free = task(5, g.state);
  expect(free.blocked).toBe(false); expect(free.desiredStatus).toBe('ready');
});
it('a fork branch named like a Factory branch links nothing', () => {
  expect(task(72, world([pr({ headRefName: 'sf/issue-72/abc', foreignHead: true })])).hasOpenPR).toBe(false);
});
