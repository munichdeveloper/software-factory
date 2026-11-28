import type { Issue } from '../types.js';

/**
 * Size split (Johannes, 2026-11-28, SF #SPLIT): a task that is too large for one run is cut by the Factory into a few
 * smaller tasks, which replace it. Each part carries one marker line with its place in the split:
 * `<!-- harness:size-split-part origin=12 part=2 of=3 depth=1 after=1 -->`
 * - origin: the task the part replaces (also named by `Origin: #12`);
 * - part / of: its position in build order and the number of parts;
 * - depth: how many splits lie above it (1 for a part of an original task). A part at maxSplitDepth is never split again;
 * - after: the part it builds on. It is not started while that part is open, without a `Depends on:` line: a dependency
 *   block would replace the part's ready label, and with it the grant the part inherits from its origin.
 */
export const maxSplitDepth = 2;
/** At most this many parts per split: each must still be a meaningful task, and a split costs maxNewIssues budget. */
export const maxSplitParts = 4;
export interface SplitPart { origin: number; part: number; of: number; depth: number; after: number | null }

const markerPattern = /<!-- harness:size-split-part origin=(\d+) part=(\d+) of=(\d+) depth=(\d+)(?: after=(\d+))? -->/;
export function sizeSplitMarker(p: SplitPart): string {
  return `<!-- harness:size-split-part origin=${p.origin} part=${p.part} of=${p.of} depth=${p.depth}${p.after ? ` after=${p.after}` : ''} -->`;
}
export function sizeSplitPart(body: string): SplitPart | null {
  const m = body.match(markerPattern);
  if (!m) return null;
  const [origin, part, of, depth] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
  const after = m[5] ? Number(m[5]) : null;
  if (!origin || part < 1 || of < 2 || of > maxSplitParts || part > of || depth < 1 || after !== null && (after < 1 || after >= part)) return null;
  return { origin, part, of, depth, after };
}
/** How many splits lie above this task: 0 for a task a person wrote. */
export const splitDepth = (body: string) => sizeSplitPart(body)?.depth ?? 0;
/** The Factory's own follow-up key of one part; the follow-up marker makes its creation idempotent. */
export const sizeSplitKey = (origin: number, part: number) => `size-split.${origin}.${part}`;

/**
 * The parts of `origin`'s size split that exist, by position (open or closed). Only issues the Factory created count:
 * authored by an App and managed (the label only a person with write access or the Factory sets), so nobody without
 * write access can close a task by opening issues that look like its parts.
 */
export function splitPartsOf(origin: number, issues: Issue[]): Map<number, Issue> {
  const parts = new Map<number, Issue>();
  for (const issue of issues) {
    const p = sizeSplitPart(issue.body);
    if (p?.origin === origin && issue.authorType === 'Bot' && issue.labels.includes('harness:managed') &&
      issue.body.includes('<!-- harness:followup:') && !parts.has(p.part)) parts.set(p.part, issue);
  }
  return parts;
}
/** Every part of the split exists: the origin can be closed. */
export function splitComplete(origin: number, issues: Issue[]): { of: number; parts: Issue[] } | null {
  const parts = splitPartsOf(origin, issues);
  const of = [...parts.values()].map(i => sizeSplitPart(i.body)!.of)[0];
  if (!of || parts.size < of) return null;
  const ordered = Array.from({ length: of }, (_, i) => parts.get(i + 1));
  return ordered.every(Boolean) ? { of, parts: ordered as Issue[] } : null;
}
/** The open part this part builds on, while that part is not done; null when it may start. */
export function waitsForPart(issue: Issue, issues: Issue[]): Issue | null {
  const p = sizeSplitPart(issue.body);
  if (!p?.after) return null;
  const previous = splitPartsOf(p.origin, issues).get(p.after);
  return previous && previous.state === 'open' ? previous : null;
}
