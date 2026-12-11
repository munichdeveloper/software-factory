import { describe, expect, it } from 'vitest';
import { errorSignature, inputFingerprint, loopHold, noResultPauseMinutes, resultFingerprint } from '../src/state/loop.js';

const v = 'a'.repeat(64);
describe('errorSignature', () => {
  it('ignores timestamps, ids, hashes, durations and numbers', () => {
    const a = 'Check build failed at 2026-01-02T03:04:05Z after 12.5s (run 123456, exec 0123456789abcdef0123456789abcdef, sha deadbeef12): 3 errors';
    const b = 'Check build failed at 2026-03-04T10:11:12.345+01:00 after 340 ms (run 98, exec fedcba9876543210fedcba9876543210, sha cafebabe99): 7 errors';
    expect(errorSignature(a)).toBe(errorSignature(b));
  });
  it('distinguishes different errors', () => {
    expect(errorSignature('Check build failed: TS2322')).not.toBe(errorSignature('Check test failed: assertion'));
  });
});
describe('resultFingerprint', () => {
  it('is equal for the same failure and differs by status or diff', () => {
    const f = (s: string, diffHash?: string) => resultFingerprint({ result: { status: 'failed', error: 'CHECK_FAILED', summary: s }, diffHash });
    expect(f('lint failed after 10s').fingerprint).toBe(f('lint failed after 99s').fingerprint);
    expect(f('lint failed').fingerprint).not.toBe(f('tests failed').fingerprint);
    expect(f('x', 'd1').fingerprint).not.toBe(f('x', 'd2').fingerprint);
  });
});
describe('inputFingerprint', () => {
  const base = { baseCommit: 'b1', prHead: 'h1', taskVersion: v, configHash: 'c', dependencies: new Map([[1, true]]), approvals: ['x'] };
  it('is stable and changes with base commit or task version', () => {
    expect(inputFingerprint(base)).toBe(inputFingerprint({ ...base }));
    expect(inputFingerprint({ ...base, baseCommit: 'b2' })).not.toBe(inputFingerprint(base));
    expect(inputFingerprint({ ...base, taskVersion: 'b'.repeat(64) })).not.toBe(inputFingerprint(base));
    expect(inputFingerprint({ ...base, dependencies: new Map([[1, false]]) })).not.toBe(inputFingerprint(base));
  });
});

describe('loopHold', () => {
  const rf = (error: string) => resultFingerprint({ result: { status: 'failed', error, summary: 'Check build failed' }, diffHash: null });
  const run = (input: string, error: string | null, at: string) => ({ inputFingerprint: input, ...(error ? { resultFingerprint: rf(error) } : {}), endedAt: at });
  const now = new Date('2026-01-01T12:00:00Z');
  it('holds when the last two results are equal and the input is unchanged since the older run', () => {
    const hold = loopHold([run('i1', 'CHECK_FAILED', '2026-01-01T09:00:00Z'), run('i1', 'CHECK_FAILED', '2026-01-01T10:00:00Z')], 'i1', now);
    expect(hold).toMatchObject({ kind: 'result', reason: 'loop_detected', waiting: true });
  });
  it('releases when the input changed or the results differ', () => {
    const runs = [run('i1', 'CHECK_FAILED', '2026-01-01T09:00:00Z'), run('i1', 'CHECK_FAILED', '2026-01-01T10:00:00Z')];
    expect(loopHold(runs, 'i2', now)).toBeUndefined();
    expect(loopHold([run('i1', 'OTHER', '2026-01-01T09:00:00Z'), runs[1]!], 'i1', now)).toBeUndefined();
    expect(loopHold(runs.slice(1), 'i1', now)).toBeUndefined();
  });
  it('pauses runs without a result 15 minutes, 1 hour, then 6 hours', () => {
    const end = '2026-01-01T11:55:00Z';
    const pause = (n: number) => loopHold(Array.from({ length: n }, () => run('i1', null, end)), 'i1', now) as Extract<ReturnType<typeof loopHold>, { kind: 'pause' }>;
    expect(pause(1)).toBeUndefined();
    expect(noResultPauseMinutes(1)).toBe(15); expect(noResultPauseMinutes(2)).toBe(60); expect(noResultPauseMinutes(3)).toBe(360); expect(noResultPauseMinutes(9)).toBe(360);
    expect(pause(2)).toMatchObject({ runs: 2, until: '2026-01-01T12:10:00.000Z', waiting: true });
    expect(pause(3).until).toBe('2026-01-01T12:55:00.000Z');
    expect(pause(4).until).toBe('2026-01-01T17:55:00.000Z');
    expect(pause(7).until).toBe('2026-01-01T17:55:00.000Z');
    expect(loopHold([run('i1', null, '2026-01-01T11:00:00Z'), run('i1', null, '2026-01-01T11:00:00Z')], 'i1', now)).toMatchObject({ waiting: false });
  });
});
