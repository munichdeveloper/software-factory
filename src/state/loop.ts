import type { WorkerResult } from '../workers/contract.js';
import { hash } from './identity.js';

/** What went into a run, as far as the journal and the snapshot record it. Absent facts are null, never guessed. */
export interface InputFacts {
  baseCommit?: string | null; prHead?: string | null; taskVersion: string; factoryRelease?: string | null; configHash?: string | null;
  /** Dependency issue numbers with whether each is resolved. */
  dependencies?: ReadonlyMap<number, boolean> | Record<number, boolean>;
  /** Identifiers of the approvals/grants that applied to the run. */
  approvals?: readonly string[];
}
export interface ResultFacts { result: Pick<WorkerResult, 'status' | 'error' | 'summary'>; diffHash?: string | null }
export interface ResultFingerprint { status: string; error: string | null; signature: string; diff: string | null; fingerprint: string }

const normalizeNull = (v: string | null | undefined) => v ?? null;

/** Fingerprint of everything that determines what a run may produce. Pure and stable: same facts, same value. */
export function inputFingerprint(facts: InputFacts): string {
  const entries = facts.dependencies instanceof Map ? [...facts.dependencies.entries()] : Object.entries(facts.dependencies ?? {}).map(([k, v]) => [Number(k), v] as [number, boolean]);
  return hash({
    baseCommit: normalizeNull(facts.baseCommit), prHead: normalizeNull(facts.prHead), taskVersion: facts.taskVersion,
    factoryRelease: normalizeNull(facts.factoryRelease), configHash: normalizeNull(facts.configHash),
    dependencies: entries.sort(([a], [b]) => a - b), approvals: [...(facts.approvals ?? [])].sort()
  });
}

/** Removes volatile text from an error so equal failures compare equal: timestamps, UUIDs, hashes, durations, other numbers. */
export function errorSignature(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi, '<hash>')
    .replace(/\b\d+(?:[.,]\d+)*\s*(?:ms|s|sec|secs|seconds?|min|mins|minutes?|h|hours?)\b/gi, '<n>')
    .replace(/\d+(?:[.,]\d+)*/g, '<n>')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Fingerprint of what a run produced. Only for runs that have a result. */
export function resultFingerprint(facts: ResultFacts): ResultFingerprint {
  const { result } = facts;
  const signature = errorSignature(result.error ? `${result.error} ${result.status === 'success' ? '' : result.summary}` : result.status === 'success' ? '' : result.summary);
  const base = { status: result.status, error: result.error ?? null, signature, diff: normalizeNull(facts.diffHash) };
  return { ...base, fingerprint: hash(base) };
}

/** Pause after consecutive runs without a result of their own, by count of pauses so far: 15 min, 1 h, then 6 h. */
export const noResultPauseMinutes = (runs: number) => [15, 60, 360][Math.min(Math.max(runs, 1), 3) - 1]!;
export const loopDetectedCode = 'loop_detected';

/** What the loop check needs to know of a completed run, oldest first. */
export interface LoopRun { inputFingerprint?: string; resultFingerprint?: Pick<ResultFingerprint, 'fingerprint' | 'status' | 'error' | 'signature'>; summary?: string; endedAt: string }
export type LoopHold =
  /** The last two runs ended the same way on the same input: no run until the input changes. */
  | { kind: 'result'; reason: typeof loopDetectedCode; repeated: string; waiting: true }
  /** The last runs ended without a result: a growing pause. */
  | { kind: 'pause'; runs: number; until: string; waiting: boolean };

/** The one-line description of a repeated result. */
export function describeResult(r: NonNullable<LoopRun['resultFingerprint']>): string {
  return `${r.status}${r.error ? ` (${r.error})` : ''}${r.signature && r.signature !== r.error?.toLowerCase() ? `: ${r.signature.slice(0, 160)}` : ''}`;
}

/**
 * Decides whether a task is held back from a new run. `runs` are the completed runs of the task version, oldest first;
 * `currentInput` is the input fingerprint a run started now would have. Pure.
 */
export function loopHold(runs: readonly LoopRun[], currentInput: string, now: Date): LoopHold | undefined {
  const last = runs.at(-1);
  if (!last) return undefined;
  if (!last.resultFingerprint) {
    let n = 0;
    for (let i = runs.length - 1; i >= 0 && !runs[i]!.resultFingerprint; i--) n++;
    // A single failure before the agent started is retried at once (the pause is for repeats); the pauses start with the second run in a row.
    if (n < 2) return undefined;
    const until = new Date(new Date(last.endedAt).getTime() + noResultPauseMinutes(n - 1) * 60000).toISOString();
    return { kind: 'pause', runs: n, until, waiting: now.toISOString() < until };
  }
  // A success is followed by its review, and a rework moves the pull request's head: no repeat to hold.
  if (last.resultFingerprint.status === 'success') return undefined;
  const older = runs.at(-2);
  if (!older?.resultFingerprint || older.resultFingerprint.fingerprint !== last.resultFingerprint.fingerprint || older.inputFingerprint !== currentInput) return undefined;
  return { kind: 'result', reason: loopDetectedCode, repeated: describeResult(last.resultFingerprint), waiting: true };
}
