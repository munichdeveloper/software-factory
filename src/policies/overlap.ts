import type { GitHubPort } from '../github/port.js';
import type { Snapshot, PullRequest } from '../types.js';
import type { Task } from '../state/reconstruct.js';

/** The reason a start waits for files another pull request or running task occupies (execution.overlapCheck). */
export const overlapReasonPrefix = 'wartet auf ';
const extensions = /\.(?:md|ts|tsx|js|cjs|mjs|jsx|json|ya?ml|toml|css|scss|html|sql|sh|txt|xml|properties|java|kt|py|go|rs|lock|gradle)$/i;
const segment = /^[\w.@+-]+$/;

/** A repository path as a claim ("src/a/" or "src/a" is a directory), or null when the text does not look like one. */
function normalize(raw: string, lenient: boolean): string | null {
  let text = raw.trim().replace(/^`+|`+$/g, '').replace(/^\.\//, '').replace(/[.,;:]+$/, '');
  const directory = text.endsWith('/');
  text = text.replace(/\/+$/, '');
  if (!text || text.length > 200 || text.startsWith('/')) return null;
  const parts = text.split('/');
  if (parts.some(p => !segment.test(p) || p === '.' || p === '..' || p === '.git')) return null;
  const last = parts.at(-1)!;
  if (parts.length === 1) return directory || extensions.test(last) ? text : null;
  return directory || lenient || extensions.test(last) ? text : null;
}

/**
 * The files a task is expected to touch, named in its text: a line `Touches: <path>, <path>` and inline code that looks
 * like a repository path (a bare name needs a known file extension). Prose never counts.
 */
export function claimedPaths(body: string): string[] {
  const found = new Set<string>();
  for (const line of body.match(/^Touches:[ \t]*.+$/gim) ?? []) {
    for (const item of line.replace(/^Touches:/i, '').split(/[\s,;]+/)) { const p = normalize(item, true); if (p) found.add(p); }
  }
  for (const m of body.matchAll(/`([^`\n]+)`/g)) {
    const text = m[1]!.trim();
    if (/\s/.test(text)) continue;
    // Inline code needs a slash or a known extension; `execution.overlapCheck` and `Depends on:` are no paths.
    const p = normalize(text, false);
    if (p) found.add(p);
  }
  return [...found];
}

/** Whether two claimed paths are the same file or one names a directory the other lies below. */
export const pathsOverlap = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * Matcher for the validation plan's `generated` paths: a path, a directory (also written `dir/`, `dir/**`) or a glob
 * (`*` within a segment, `**` across segments) excludes the paths it names and everything below.
 */
export function generatedMatcher(entries: readonly string[]): (path: string) => boolean {
  const patterns = entries.flatMap(raw => {
    const text = raw.trim().replace(/^\.\//, '').replace(/(?:\/\*\*?)?\/*$/, '');
    if (!text) return [];
    const source = text.split(/(\*\*|\*|\?)/).map(part => part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
    return [new RegExp(`^${source}(?:/.*)?$`)];
  });
  return path => patterns.some(re => re.test(path));
}

/** A path safe to show in a comment or the queue: plain segments only, no mention, link, markup or whitespace characters. */
const displayable = /^[\w.+-]+(?:\/[\w.+-]+)*$/;
const maxDisplayLength = 100;
export const safeToShow = (path: string): boolean => path.length <= maxDisplayLength && displayable.test(path);

/** Paths of `claim` that `other` shares, the more specific side named, in the claim's order. */
export function sharedPaths(claim: readonly string[], other: readonly string[], generated: readonly string[] = []): string[] {
  const isGenerated = generatedMatcher(generated);
  const shared = new Set<string>();
  for (const c of claim) for (const o of other) {
    if (!pathsOverlap(c, o)) continue;
    const path = c.length >= o.length ? c : o;
    if (!isGenerated(path)) shared.add(path);
  }
  return [...shared];
}

/** Whether a pull request is an attempt of this task: its branch, its `sf:meta` block or a closing link names it. */
export const ownsPullRequest = (pr: PullRequest, task: number): boolean =>
  // A pull request from a fork is never the task's own, however it links the task: anyone can write `Closes #N`.
  !pr.foreignHead && (!!pr.headRefName?.startsWith(`sf/issue-${task}/`) || pr.metaTask === task || pr.closingIssues.includes(task));

export interface Blocker { number: number; kind: 'pr' | 'task'; shared: string[] }
/** The hold reason. File names come from other pull requests and issue text: only plain paths are shown, up to three. */
export function overlapReason(b: Blocker): string {
  const shown = b.shared.filter(safeToShow).slice(0, 3);
  return `${overlapReasonPrefix}#${b.number} (gleiche Dateien: ${shown.length ? shown.join(', ') : 'Dateinamen nicht darstellbar'})`;
}

// Per repository, not per port instance: the runtime creates a new client for every pass, and an unchanged pull request must cost no request.
const cache = new Map<string, string[]>();
export const clearChangedFilesCache = (): void => cache.clear();
/** Changed files of a pull request, read with the pull request files API once per head SHA. */
export async function changedFiles(github: GitHubPort, pr: PullRequest): Promise<string[]> {
  if (!github.pullRequestFiles) return [];
  const key = pr.headSha ? `${github.repository.toLowerCase()}#${pr.number}@${pr.headSha}` : undefined;
  const known = key ? cache.get(key) : undefined;
  if (known) return known;
  const files = await github.pullRequestFiles(pr.number);
  if (key) { if (cache.size > 2000) cache.clear(); cache.set(key, files); }
  return files;
}

/** A task's claim: the paths its text names plus the files its earlier attempts (published pull requests) changed. */
export async function taskClaim(github: GitHubPort, task: Task, snapshot: Snapshot): Promise<string[]> {
  const claim = new Set(claimedPaths(task.issue.body));
  for (const pr of snapshot.prs) if (ownsPullRequest(pr, task.issue.number)) for (const f of await changedFiles(github, pr)) claim.add(f);
  return [...claim];
}

/**
 * The lowest-numbered pull request or running task whose files the task's claim shares, or undefined. Own pull requests
 * and the task's own executions never block it; files of generated output never count.
 */
export async function findBlocker(github: GitHubPort, task: Task, tasks: readonly Task[], snapshot: Snapshot, claimed: ReadonlyMap<number, string[]>,
  generated: readonly string[]): Promise<Blocker | undefined> {
  const isGenerated = generatedMatcher(generated);
  const claim = (await taskClaim(github, task, snapshot)).filter(p => !isGenerated(p));
  if (!claim.length) return undefined;
  const blockers: Blocker[] = [];
  for (const pr of snapshot.prs) {
    if (pr.state !== 'open' || ownsPullRequest(pr, task.issue.number)) continue;
    if (pr.baseRefName && pr.baseRefName !== snapshot.defaultBranch) continue;
    const shared = sharedPaths(claim, await changedFiles(github, pr), generated);
    if (shared.length) blockers.push({ number: pr.number, kind: 'pr', shared });
  }
  const others = new Map<number, string[]>(claimed);
  for (const t of tasks) if (t.issue.number !== task.issue.number && t.executions.some(e => e.active) && !others.has(t.issue.number)) others.set(t.issue.number, await taskClaim(github, t, snapshot));
  for (const [number, paths] of others) {
    if (number === task.issue.number) continue;
    const shared = sharedPaths(claim, paths, generated);
    if (shared.length) blockers.push({ number, kind: 'task', shared });
  }
  return blockers.sort((a, b) => a.number - b.number)[0];
}
