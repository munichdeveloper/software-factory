import { expect, it } from 'vitest';
import { config, issue, MemoryGitHub } from './helpers.js';
import { stackBranch, stackBranchOrigin, stackComplete, stackOf } from '../src/state/stack.js';
import { sizeSplitMarker } from '../src/state/size-split.js';
import { reconstruct } from '../src/state/reconstruct.js';
import { evaluate } from '../src/policies/engine.js';
import { proposal } from '../src/llm/provider.js';

const part = (n: number, line: string, labels?: string[]) => { const i = issue(n, labels); i.body += `\n${line}\n`; return i; };
it('knows the stack of Factory size split parts and of tasks split by hand, never of unmanaged or look-alike issues', () => {
  const split = part(5, `Origin: #4\n<!-- harness:followup:abc -->\n${sizeSplitMarker({ origin: 4, part: 2, of: 3, depth: 1, after: 1 })}`);
  split.authorType = 'Bot';
  expect(stackOf(split)).toEqual({ origin: 4, part: 2, of: 3 });
  expect(stackOf({ ...split, authorType: 'User' })).toBeNull();
  expect(stackOf(part(71, 'Stack: #60 (2/3)'))).toEqual({ origin: 60, part: 2, of: 3 });
  expect(stackOf(part(71, 'stack: #60'))).toEqual({ origin: 60, part: null, of: null });
  expect(stackOf(part(71, 'Stack: #60 (2/3)', []))).toBeNull();
  expect(stackOf(part(71, 'Stack: #60 (4/3)'))).toBeNull();
  expect(stackOf(part(60, 'Stack: #60'))).toBeNull();
  expect(stackOf(part(71, 'Kein Stack: #60'))).toBeNull();
  expect(stackBranch(60)).toBe('sf/stack-60'); expect(stackBranchOrigin('sf/stack-60')).toBe(60);
  expect(stackBranchOrigin('main')).toBeNull(); expect(stackBranchOrigin('sf/stack-60/x')).toBeNull();
});
it('is complete only when every announced part exists and is closed', () => {
  const a = part(70, 'Stack: #60 (1/3)'), b = part(71, 'Stack: #60 (2/3)'), c = part(72, 'Stack: #60 (3/3)');
  a.state = 'closed'; b.state = 'closed';
  expect(stackComplete(60, [a, b])).toBeNull();
  expect(stackComplete(60, [a, b, c])).toBeNull();
  c.state = 'closed';
  expect(stackComplete(60, [c, a, b])!.map(i => i.number)).toEqual([70, 71, 72]);
  const loose = part(80, 'Stack: #79'); loose.state = 'closed';
  expect(stackComplete(79, [loose])!.map(i => i.number)).toEqual([80]);
});
it('starts one part of a stack at a time', () => {
  const github = new MemoryGitHub(), cfg = config();
  const a = part(70, 'Stack: #60 (1/2)'), b = part(71, 'Stack: #60 (2/2)'), other = issue(9);
  github.state.issues.push(a, b, other);
  github.state.prs.push({ number: 77, state: 'open', merged: false, closingIssues: [], referencedIssues: [70], headRefName: 'sf/issue-70/x', title: 'x' } as never);
  const tasks = reconstruct(github.state, cfg);
  const t71 = tasks.find(t => t.issue.number === 71)!;
  expect(t71.stack).toBe(60); expect(t71.stackWaits).toBe(70);
  expect(tasks.find(t => t.issue.number === 70)!.stackWaits).toBeUndefined();
  expect(tasks.find(t => t.issue.number === 9)!.stack).toBeUndefined();
  const decision = evaluate(proposal(t71, 'start_worker', 'go'), { config: cfg, task: t71, budget: { actions: 0, newIssues: 0, activeWorkers: 0 }, approved: false, source: 'planner' });
  expect(decision.outcome).toBe('deny'); expect(decision.reason).toContain('waits for #70');
  github.state.prs = [];
  expect(reconstruct(github.state, cfg).find(t => t.issue.number === 71)!.stackWaits).toBeUndefined();
});
