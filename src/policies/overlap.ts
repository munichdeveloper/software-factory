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
const under = (path: string, directory: string): boolean => path === directory || path.startsWith(`${directory}/`);

/**
 * Whether a path is generated output by the validation plan's `generated` entries: a file, a directory (a trailing `/` or
 * not) or a glob (`*` within a segment, `**` across segments, `?` one character); a glob matching a directory covers what lies below it.
 */
export function generatedMatcher(entries: readonly string[]): (path: string) => boolean {
  const plain: string[] = [], globs: RegExp[] = [];
  for (const raw of entries) {
    const entry = raw.trim().replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (!entry) continue;
    if (!/[*?]/.test(entry)) { plain.push(entry); continue; }
    const source = entry.split(/(\*\*\/?|\*|\?)/).map(part => part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]'
      : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
    globs.push(new RegExp(`^${source}(?:/.*)?$`));
  }
  return path => plain.some(g => under(path, g)) || globs.some(g => g.test(path));
}

/** A path the Factory may name in its own text (status comment, queue, report): safe characters only, bounded length. */
export const nameable = (path: string): boolean => path.length <= 120 && path.split('/').every(p => segment.test(p) && p !== '.' && p !== '..');
const namePattern = '[\\w.@+-]+(?:/[\\w.@+-]+)*';
const reasonPattern = new RegExp(`^${overlapReasonPrefix}#\\d{1,9} \\(gleiche Dateien(?:: ${namePattern}(?:, ${namePattern}){0,2})?\\)$`);
/** The reason when it has exactly the shape overlapReason writes, else undefined: queue and status comment show nothing else. */
export const safeOverlapReason = (reason: string): string | undefined => reason.length <= 420 && reasonPattern.test(reason) ? reason : undefined;
/** The reason for the status comment, every path as inline code; a reason of another shape becomes a fixed text. */
export function overlapReasonMarkdown(reason: string): string {
  const safe = safeOverlapReason(reason);
  if (!safe) return 'wartet auf andere Arbeit an denselben Dateien';
  return safe.replace(/: ([^()]+)\)$/, (_, list: string) => `: ${list.split(', ').map(p => `\`${p}\``).join(', ')})`);
}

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
  !pr.foreignHead && pr.headRefName?.startsWith(`sf/issue-${task}/`) || pr.metaTask === task || pr.closingIssues.includes(task);

export interface Blocker { number: number; kind: 'pr' | 'task'; shared: string[] }
/**
 * The hold reason naming the blocker and up to 3 shared paths. Paths come from issue text and from any pull request
 * (forks, people without write access): only nameable ones are named, so the text carries no mention, link or markup.
 */
export function overlapReason(b: Blocker): string {
  const names = b.shared.filter(nameable).slice(0, 3);
  return `${overlapReasonPrefix}#${b.number} (gleiche Dateien${names.length ? `: ${names.join(', ')}` : ''})`;
}

/**
 * Changed files per repository and `number@headSha`. The cache lives as long as the process, not a client instance: the
 * broker may build a new client or scoped wrapper per pass, and an unchanged pull request still costs no request.
 */
const caches = new Map<string, Map<string, string[]>>();
/** Forgets every cached file list (tests). */
export const resetChangedFiles = (): void => caches.clear();
/** Changed files of a pull request, read with the pull request files API once per head SHA. */
export async function changedFiles(github: GitHubPort, pr: PullRequest): Promise<string[]> {
  if (!github.pullRequestFiles) return [];
  const repository = github.repository.toLowerCase();
  const cache = caches.get(repository) ?? new Map<string, string[]>();
  caches.set(repository, cache);
  const key = pr.headSha ? `${pr.number}@${pr.headSha}` : undefined;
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
