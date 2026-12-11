import { describe, expect, it } from 'vitest';
import { errorSignature, inputFingerprint, resultFingerprint } from '../src/state/loop.js';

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
