import type { Issue } from '../types.js';
import { sizeSplitPart } from './size-split.js';
import { issueMeta } from './meta.js';

/**
 * Stacks (Johannes, 2026-11-29): the parts of a split task reach the default branch only together. Single parts on
 * production must never happen: a part alone is an unfinished feature.
 *
 * Every part of one origin is built on, and merged into, the stack branch `sf/stack-<origin>` instead of the default
 * branch. Deployments only follow the default branch, so nothing of a stack is deployed while parts are missing. When
 * every part is done the Factory opens one pull request from the stack branch to the default branch; its review, risk
 * assessment and (above the threshold) a person's approval decide over the whole change at once. A part merged into
 * its stack needs no approval of its own (Johannes, 2026-11-29: "Nur am Stack-PR nach main").
 *
 * Members of a stack:
 * - every part of a size split (SF #315) the Factory created: the stack of its origin;
 * - a task whose text carries the `sf:meta` block with `stack: { origin: 60, part: 2, of: 3 }` (src/state/meta.ts);
 * - a task a person split by hand, with a line `Stack: #<origin> (<part>/<parts>)` in its text, for example
 *   `Stack: #60 (2/3)`. The managed label (set by people with write access or the Factory) is what makes it a task at all.
 *
 * Parts of one stack run one at a time: a part starts when no other part of its stack has an open pull request or a
 * running attempt, so the stack branch never moves under a run, and each part is built on the parts before it.
 */
export interface StackMember { origin: number; part: number | null; of: number | null }

const stackLine = /^Stack:\s*#(\d+)(?:\s*\((\d+)\s*\/\s*(\d+)\))?[ \t]*$/im;
const branchPattern = /^sf\/stack-(\d+)$/;
export const stackBranch = (origin: number) => `sf/stack-${origin}`;
/** The origin a stack branch belongs to, or null for any other branch. */
export function stackBranchOrigin(branch: string): number | null {
  const m = branch.match(branchPattern);
  return m ? Number(m[1]) : null;
}

/** The stack `issue` belongs to, or null. Only Factory-created size split parts and managed tasks with a `Stack:` line count. */
export function stackOf(issue: Pick<Issue, 'body' | 'labels' | 'authorType' | 'number' | 'contentEdits' | 'managedAt' | 'createdAt'>): StackMember | null {
  if (!issue.labels.includes('harness:managed')) return null;
  const split = sizeSplitPart(issue.body);
  if (split && issue.authorType === 'Bot' && issue.body.includes('<!-- harness:followup:')) return { origin: split.origin, part: split.part, of: split.of };
  const m = issue.body.match(stackLine);
  if (!m) {
    // Fallback: the `sf:meta` block (software-factory#324). The position i/n has no GitHub field.
    const block = issueMeta(issue).meta.stack;
    return block && block.origin !== issue.number ? block : null;
  }
  const origin = Number(m[1]);
  if (!origin || origin === issue.number) return null;
  const part = m[2] ? Number(m[2]) : null, of = m[3] ? Number(m[3]) : null;
  if (part !== null && of !== null && (part < 1 || of < 2 || part > of || of > 20)) return null;
  return { origin, part, of };
}
/** The tasks of the stack of `origin`, open or closed. */
export const stackMembers = (origin: number, issues: Issue[]) => issues.filter(i => stackOf(i)?.origin === origin);
/**
 * The stack is ready for its pull request to the default branch: every known part is closed, and as many parts exist
 * as the parts announce (where they name a count). Null while a part is open or missing.
 */
export function stackComplete(origin: number, issues: Issue[]): Issue[] | null {
  const members = stackMembers(origin, issues);
  if (!members.length || members.some(i => i.state === 'open')) return null;
  const counts = members.map(i => stackOf(i)!.of).filter((n): n is number => n !== null);
  const expected = counts.length ? Math.max(...counts) : members.length;
  return members.length >= expected ? members.sort((a, b) => (stackOf(a)!.part ?? a.number) - (stackOf(b)!.part ?? b.number) || a.number - b.number) : null;
}
