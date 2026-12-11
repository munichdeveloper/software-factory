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
