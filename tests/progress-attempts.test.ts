import { describe, expect, it } from 'vitest';
import { statusComment } from '../src/manager/status.js';
import { maxProgressAttempts, reconstruct } from '../src/state/reconstruct.js';
import { clock, config, finishedAttempt, issue, MemoryGitHub } from './helpers.js';

const finding = (n: number) => ({ path: `src/file${n}.ts`, severity: 'blocking' as const, explanation: `Problem ${n}` });
/** Attempts that each succeeded and got a merge review with the given blocking findings (by number); the last PR is open. */
async function world(reviews: number[][], maxRetries = 1) {
  const github = new MemoryGitHub(); github.state.issues.push(issue(1));
  const cfg = config(); cfg.execution.rework = true; cfg.execution.maxRetries = maxRetries;
  for (const [attempt, findings] of reviews.entries()) {
    await finishedAttempt(github, 1, 'success', attempt);
    const executionId = `0001${String(attempt).padStart(4, '0')}`.padEnd(32, 'a');
    await github.writeEvent(1, { version: 1, key: `review:${attempt}`, at: clock.toISOString(), correlationId: 'test', data: { type: 'merge_changes_requested', prNumber: 5,
      head: 'b'.repeat(40), executionId, reviewKey: 'c'.repeat(64), review: { decision: 'request_changes', reason: 'Changes needed', findings: findings.map(finding) } } });
  }
  const last = `0001${String(reviews.length - 1).padStart(4, '0')}`.padEnd(32, 'a');
  github.state.prs.push({ number: 5, state: 'open', merged: false, closingIssues: [1], referencedIssues: [], headRefName: `sf/issue-1/${last}` });
  return { task: reconstruct(github.state, cfg, clock)[0]!, cfg };
}

describe('extra attempts while the merge reviews converge', () => {
  it('grants one extra attempt when the blocking findings go 3 → 2 and none is repeated', async () => {
    const { task, cfg } = await world([[1, 2, 3], [4, 5]]);
    expect(task.attemptsUsed).toBe(2);
    expect(task.attemptLimit).toBe(3);
    expect(task.reworkable).toBe(true);
    expect(task.progress).toEqual([3, 2]);
    expect(statusComment(task, cfg, { repository: 'owner/target', readyIsGrant: false } as never)).toContain('Fortschritt: 3 → 2 blockierende Funde');
  });
  it('grants a second extra attempt for 3 → 2 → 1 and no third one', async () => {
    const second = await world([[1, 2, 3], [4, 5], [6]]);
    expect(second.task.attemptLimit).toBe(4); expect(second.task.reworkable).toBe(true);
    const third = await world([[1, 2, 3], [4, 5], [6], []]);
    expect(maxProgressAttempts).toBe(2);
    expect(third.task.attemptsUsed).toBe(4); expect(third.task.attemptLimit).toBe(4); expect(third.task.reworkable).toBe(false);
  });
  it('grants nothing when the blocking findings do not decrease', async () => {
    for (const reviews of [[[1, 2], [3, 4]], [[1], [2, 3]]]) {
      const { task } = await world(reviews);
      expect(task.attemptLimit).toBe(2); expect(task.reworkable).toBe(false);
    }
  });
  it('grants nothing when an earlier blocking finding is reported again', async () => {
    const { task } = await world([[1, 2, 3], [1, 4]]);
    expect(task.attemptLimit).toBe(2); expect(task.reworkable).toBe(false);
  });
  it('does not touch tasks within their regular budget', async () => {
    const { task } = await world([[1, 2, 3], [4, 5]], 2);
    expect(task.attemptLimit).toBe(3); expect(task.progressExtra).toBeUndefined();
  });
});
