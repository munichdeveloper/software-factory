import type { ValidationReport } from './validation-contract.js';

/**
 * Context the broker adds to a coding request, as plain `contextReferences` strings. The request contract stays
 * unchanged, so an executor release that predates an entry kind simply shows it to the worker as text.
 * Every value is produced by the broker from its own records or from GitHub facts; task text only names candidates.
 */
const sha = /^[a-f0-9]{40}$/, execution = /^[a-f0-9]{32}$/;
export const maxContextRefs = 6;

/** Written by the Manager into the intent of a further attempt: which execution it reworks. */
export const reworkMarker = (previousExecutionId: string) => `urn:sf-rework:${previousExecutionId}`;
export function reworkOf(input: { contextReferences: string[] }): string | null {
  const ids = input.contextReferences.flatMap(r => r.match(/^urn:sf-rework:([a-f0-9]{32})$/)?.[1] ?? []);
  return ids.length === 1 ? ids[0]! : null;
}
/** Written by the Manager into the intent of a retry after a failed attempt: which execution it repeats. */
export const retryMarker = (previousExecutionId: string) => `urn:sf-retry:${previousExecutionId}`;
export function retryOf(input: { contextReferences: string[] }): string | null {
  const ids = input.contextReferences.flatMap(r => r.match(/^urn:sf-retry:([a-f0-9]{32})$/)?.[1] ?? []);
  return ids.length === 1 ? ids[0]! : null;
}
/**
 * Written by the Manager into the intent of a further attempt when an earlier attempt of the same task version failed
 * for a reason the agent owns (failed validation, requested changes, a failed or timed-out agent run), not when only
 * the runner failed before the agent started: such an attempt runs workers.coding.retryAgents.
 */
export const escalationMarker = 'urn:sf-escalate';
export const escalated = (input: { contextReferences: string[] }) => input.contextReferences.includes(escalationMarker);
/**
 * Written by the Manager into the intent of a rework whose merge review cause is `conflict`: such a rework uses no
 * attempt of the task (see reconstruct). Only this marker decides it, never the wording of the review.
 */
export const conflictReworkMarker = 'urn:sf-conflict-rework';
export const conflictRework = (input: { contextReferences: string[] }) => !!reworkOf(input) && input.contextReferences.includes(conflictReworkMarker);
/**
 * Written by the Manager into the intent of a rework the ops agent ordered for a pull request the merge review rejected
 * (software-factory#467). Like a conflict rework it uses no attempt and never becomes the rescue attempt.
 */
export const opsReworkMarker = 'urn:sf-ops-rework';
export const opsRework = (input: { contextReferences: string[] }) => !!reworkOf(input) && input.contextReferences.includes(opsReworkMarker);
/**
 * Written by the Manager into the intent of an ops run of a task without an open pull request (software-factory#579): a run of
 * the task on a new branch from the base, not a rework. Like an ops rework it uses no attempt unless it fails.
 */
export const opsRunMarker = 'urn:sf-ops-run';
export const opsRunOfTask = (input: { contextReferences: string[] }) => input.contextReferences.includes(opsRunMarker);
/** Any run the ops agent ordered: a rework on a pull request's branch or a run of the task on a new branch. */
export const opsOrdered = (input: { contextReferences: string[] }) => opsRework(input) || opsRunOfTask(input);
/** The summary prefix of an ops run that replaces the pull request: the Factory publishes its complete change as one commit on a new branch. */
export const replaceMarker = 'Replace:';
/** The most characters of hang context the ops agent journals for one ops run (software-factory#540). */
export const opsContextMax = 14000;
/** The harness limit of a request's description (harnessRequestLimits.descriptionChars, repeated here to keep this module free of imports). */
const descriptionMax = 20000, descriptionMaxBytes = 40000;
const opsCut = '\n[… gekürzt: die Beschreibung des Ops-Laufs hält das Limit des Harness von 20000 Zeichen ein]';
/**
 * The description of an ops run (software-factory#540): the task text, then the hang context the ops agent collected. The task text
 * stays whole; the context is cut at its end (the job-log tails come last) so that the description stays within the harness limit.
 */
export function opsRunDescription(description: string, context: string): string {
  const separator = '\n\n---\n\n';
  const room = descriptionMax - description.length - separator.length;
  if (!context.trim() || room <= opsCut.length + 200) return description;
  // The intent that carries the description is journaled in one GitHub comment (at most 60000 bytes): log output full of
  // multi-byte characters is cut further, to at most 40000 bytes for the whole description.
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  let keep = Math.min(context.length, room);
  const fit = () => keep >= context.length ? context : `${context.slice(0, Math.max(0, keep - opsCut.length)).replace(/[\uD800-\uDBFF]$/, '')}${opsCut}`;
  while (keep > 0 && bytes(`${description}${separator}${fit()}`) > descriptionMaxBytes) keep = Math.floor(keep * 0.9);
  return keep > opsCut.length ? `${description}${separator}${fit()}` : description;
}

// Ref and branch names are echoed into a prompt and a shell-free git call: keep them to an inert alphabet.
const label = (value: string) => value.replace(/[^A-Za-z0-9._/#-]/g, '').slice(0, 200);
export const refEntry = (commit: string, kind: 'branch' | 'commit' | 'pull', name: string) => {
  if (!sha.test(commit)) throw new Error('INVALID_CONTEXT_REF');
  return `sf-context ref ${commit} ${kind} ${label(name)}`;
};
export const unavailableEntry = (kind: 'branch' | 'commit' | 'pull', name: string) => `sf-context unavailable ${kind} ${label(name)}`;
export const reworkEntry = (commit: string, previousExecutionId: string) => {
  if (!sha.test(commit) || !execution.test(previousExecutionId)) throw new Error('INVALID_CONTEXT_REF');
  return `sf-context rework ${commit} ${previousExecutionId}`;
};
/** The repository opted in to a private loopback for the worker's commands; read by the executor workflow. */
export const loopbackEntry = 'sf-context sandbox loopback';
/**
 * The package registries the worker's network may reach while it codes, and nothing else: the one definition. The
 * GitHub Packages entry is used with the validation's read token only. Read by the executor workflow.
 */
export const registryAllowlist = ['registry.npmjs.org', 'repo.maven.apache.org', 'repo1.maven.org', 'maven.pkg.github.com', 'npm.pkg.github.com'] as const;
export const registriesEntry = `sf-context sandbox registries ${registryAllowlist.join(',')}`;
export const failedChecksEntry = (report: ValidationReport) =>
  `sf-context validation-failed ${report.checks.filter(c => c.status === 'failed').map(c => `${c.name}:${c.exitCode ?? 'none'}`).join(', ')}`;

/**
 * What the independent merge review asked to change in the attempt a rework continues: its reason and findings,
 * blocking ones first. Model text from the broker's own reviewer, made inert and labelled, never mixed with broker text.
 */
export function reviewEntries(review: { reason: string; findings: { severity: string; path: string; explanation: string }[] }, limit = 8): string[] {
  const inert = (s: string) => [...s].filter(c => c === '\n' || c >= ' ' && c !== String.fromCharCode(127)).join('').replace(/\s+/g, ' ').trim();
  const findings = [...review.findings].sort((a, b) => Number(b.severity === 'blocking') - Number(a.severity === 'blocking')).slice(0, limit);
  return [`sf-context review-changes: ${inert(review.reason)}`, ...findings.map(f => `sf-context review-finding ${f.severity === 'blocking' ? 'blocking' : 'warning'} ${label(f.path) || '-'}: ${inert(f.explanation)}`)]
    .map(entry => entry.slice(0, 1000));
}

/** Commits the executor fetches before the network is closed; `rework` is the one it also applies to the workspace. */
export function contextCommits(references: string[]): { commit: string; rework: boolean }[] {
  const found = references.flatMap(r => { const m = r.match(/^sf-context (ref|rework) ([a-f0-9]{40})(?: |$)/); return m ? [{ commit: m[2]!, rework: m[1] === 'rework' }] : []; });
  return found.filter((entry, index) => found.findIndex(other => other.commit === entry.commit) === index).slice(0, maxContextRefs + 1);
}

/**
 * Refs of the target repository that the task text names explicitly. Only candidates: the broker resolves each
 * against the repository and never fetches a URL or another repository from task text.
 */
export function namedRefs(text: string): { commits: string[]; pulls: number[]; names: string[] } {
  const unique = <T>(values: T[]) => [...new Set(values)];
  const commits = unique([...text.matchAll(/(?<![A-Za-z0-9])([a-f0-9]{40})(?![A-Za-z0-9])/g)].map(m => m[1]!));
  // "#14", "PR 14", "pull/14", never a number inside a URL: an issue with that number is not a pull request and is skipped by the broker.
  const pulls = unique([...text.matchAll(/(?:(?<![A-Za-z0-9&/])#|(?<![A-Za-z0-9/.-])(?:PR|pull request|pull)[ /#]{1,2})([1-9][0-9]{0,6})\b/gi)].map(m => Number(m[1])));
  // Branch candidates must be quoted as code; whether one is a branch is decided against the repository's branch list.
  const names = unique([...text.matchAll(/`([A-Za-z0-9][A-Za-z0-9._/-]{0,199})`/g)].map(m => m[1]!)
    .filter(n => !n.includes('..') && !n.includes('//') && !n.endsWith('/') && !n.endsWith('.lock') && !sha.test(n)));
  return { commits: commits.slice(0, 20), pulls: pulls.slice(0, 20), names: names.slice(0, 200) };
}

/**
 * The tail of one failed check's output as bounded, inert pieces. It is untrusted program output: control
 * characters and terminal sequences are removed and every piece is labelled as output, never mixed with broker text.
 */
export function outputEntries(check: string, output: string, limit = 2700): string[] {
  const escape = String.fromCharCode(27), printable = (c: string) => c === '\n' || c === '\t' || c >= ' ' && c !== String.fromCharCode(127);
  const plain = [...output.replace(new RegExp(`${escape}\\[[0-9;?]*[ -/]*[@-~]`, 'g'), '').replace(/\r\n?/g, '\n')].filter(printable).join('')
    .split('\n').map(line => line.trimEnd()).filter((line, index, lines) => line || lines[index - 1]).join('\n').trim();
  if (!plain || !/^[a-z-]{1,30}$/.test(check)) return [];
  // Vitest's FAIL blocks (the failure details) come before a long summary: prefer them over a plain tail.
  const blocks: string[] = [];
  let open: string[] | null = null;
  for (const line of plain.split('\n')) {
    if (/^\s*FAIL {2,}\S/.test(line)) { if (open) blocks.push(open.join('\n')); open = [line]; }
    else if (open && /^\s*(⎯{3,}|Test Files\s|Tests\s)/.test(line)) { blocks.push(open.join('\n')); open = null; }
    else open?.push(line);
  }
  if (open) blocks.push(open.join('\n'));
  const failures = blocks.map(b => b.trim()).filter(Boolean).join('\n\n');
  const tail = failures ? failures.slice(0, limit) : plain.slice(-limit), size = 900, count = Math.ceil(tail.length / size);
  return Array.from({ length: count }, (_, i) => `sf-context validation-output ${check} ${i + 1}/${count}: ${tail.slice(i * size, (i + 1) * size)}`);
}
