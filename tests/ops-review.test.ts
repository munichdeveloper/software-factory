import { describe, expect, it } from 'vitest';
import { computeOpsReview, isoWeekOf, loadOpsReview, OpsReviewService, previousWeek, renderOpsReview, startOpsReviewSchedule, weekRange, type OpsReviewData, type OpsReviewer, type ReviewRunRow } from '../src/runtime/ops-review.js';
import type { OpsIssue, OpsIssuePort } from '../src/runtime/ops-agent.js';

const id = (n: number) => n.toString(16).padStart(32, '0');
const run = (repository: string, issueNumber: number, n: number, refs: string[] = [], resultStatus: string | null = 'success', terminal = true): ReviewRunRow =>
  ({ repository, issueNumber, executionId: id(n), at: '2026-12-15T08:00:00.000Z', contextReferences: refs, terminal, cancelled: false, resultStatus });
const week = '2026-W51';
const data: OpsReviewData = {
  repositories: ['o/a', 'o/b', 'o/idle'],
  runs: [
    run('o/a', 1, 1), run('o/a', 1, 2, [`urn:sf-rework:${id(1)}`], 'blocked'), run('o/a', 1, 3, [`urn:sf-rework:${id(2)}`, 'urn:sf-conflict-rework']),
    run('o/a', 1, 4, ['urn:sf-ops-run'], 'success'), run('o/a', 1, 5, [`urn:sf-retry:${id(1)}`], 'failed'), run('o/a', 1, 6, ['urn:sf-ops-run'], null),
    run('o/b', 2, 7), run('o/b', 3, 8, [], null, false)
  ],
  audit: [
    { repository: 'o/a', issueNumber: 1, action: 'ops-run-result', executionId: id(4), details: { status: 'published', pullRequest: { number: 9 } } },
    { repository: 'o/a', issueNumber: 1, action: 'ops-run-result', executionId: id(6), details: { status: 'lost', pullRequest: null } },
    { repository: 'o/a', issueNumber: 1, action: 'ops-action', executionId: id(10), details: { kind: 'rerun_failed_checks' } },
    { repository: 'o/a', issueNumber: 1, action: 'ops-action', executionId: id(11), details: { kind: 'wait' } },
    { repository: 'o/a', issueNumber: 1, action: 'ops-action', executionId: id(11), details: { kind: 'wait' } },
    { repository: 'o/a', issueNumber: 1, action: 'dead-end', executionId: null, details: { reason: 'Schleife' } }
  ],
  completed: [{ repository: 'o/a', issueNumber: 1, runs: 6 }, { repository: 'o/b', issueNumber: 2, runs: 2 }]
};

describe('weeks', () => {
  it('maps weeks to Berlin ranges and back', () => {
    expect(weekRange(week)).toEqual({ from: new Date('2026-12-13T23:00:00.000Z'), to: new Date('2026-12-20T23:00:00.000Z') });
    expect(weekRange('2026-W27')!.from.toISOString()).toBe('2026-06-28T22:00:00.000Z');
    expect(weekRange('2026-W54')).toBeNull(); expect(weekRange('x')).toBeNull(); expect(weekRange('2026-W00')).toBeNull();
    expect(isoWeekOf(new Date('2026-12-21T05:00:00Z'))).toBe('2026-W52');
    expect(previousWeek(new Date('2026-12-21T05:00:00Z'))).toBe('2026-W51');
    expect(previousWeek(new Date('2027-01-04T05:30:00Z'))).toBe('2026-W53');
  });
});

describe('computeOpsReview', () => {
  const review = computeOpsReview(week, data)!;
  it('counts runs by kind and result, in total and per repository', () => {
    expect(review.total.runs).toEqual({ total: 8, byKind: { first: 3, rework: 2, conflict: 1, ops: 2 }, byResult: { success: 4, blocked: 1, lost: 2, open: 1 } });
    expect(review.repositories['o/a']!.runs.total).toBe(6);
    expect(review.repositories['o/b']!.runs.byResult).toEqual({ success: 1, blocked: 0, lost: 0, open: 1 });
    expect(review.repositories['o/idle']!.runs.total).toBe(0);
  });
  it('counts completed tasks, tasks with many runs, ops outcomes and dead ends', () => {
    expect(review.total.completedTasks).toMatchObject({ count: 2, runsMax: 6, runsAverage: 4 });
    expect(review.total.manyRunTasks).toEqual([{ repository: 'o/a', issueNumber: 1, runs: 6 }]);
    expect(review.total.ops).toEqual({ runs: 4, withoutCodeChange: 3, outcomes: { code_change: 1, lost: 1, rerun_failed_checks: 1, wait: 1 } });
    expect(review.total.deadEnds).toMatchObject({ count: 1, byReason: { Schleife: 1 } });
    expect(review.conspicuous.map(c => c.why)).toEqual(['6 Läufe in der Woche', 'Sackgasse: Schleife', 'abgeschlossen nach 6 Läufen']);
  });
  it('is deterministic', () => { expect(computeOpsReview(week, structuredClone(data))).toEqual(review); });
  it('renders a checklist of proposals only with an answer', () => {
    const answer = { findings: ['Viele Läufe'], proposals: [{ kind: 'streichen' as const, title: 'Schleife streichen', reason: 'Läufe ohne Wirkung' }] };
    expect(renderOpsReview(review, answer)).toContain('- [ ] **Streichen:** Schleife streichen – Läufe ohne Wirkung');
    const plain = renderOpsReview(review, null);
    expect(plain).toContain('nur die Zahlen liegen vor');
    expect(plain).not.toContain('- [ ]');
    expect(plain).toContain('<!-- sf-ops-review:2026-W51 -->');
  });
});

function fakePort() {
  const issues: (OpsIssue & { labels: string[] })[] = [];
  const port: OpsIssuePort = {
    open: async () => [], update: async () => {}, comment: async () => {}, close: async () => {},
    create: async (title, body, labels) => { const issue = { number: issues.length + 1, title, body, url: 'https://example.test', labels }; issues.push(issue); return issue; },
    find: async (label, marker) => issues.find(i => i.labels.includes(label) && i.body.includes(marker)) ?? null
  };
  return { port, issues };
}
const store = { opsReviewData: async () => ({ runs: data.runs, audit: data.audit, completed: data.completed }), registrations: async () => [{ repository: 'o/a' }] };
const quiet = () => {};

describe('OpsReviewService', () => {
  it('creates one triage issue per week, with the proposals as a checklist', async () => {
    const { port, issues } = fakePort();
    const reviewer: OpsReviewer = { review: async () => ({ findings: ['x'], proposals: [{ kind: 'streichen', title: 'Weg damit', reason: 'ohne Wirkung' }] }) };
    const service = new OpsReviewService({ store, issues: () => port, reviewer: async () => reviewer, log: quiet });
    expect(await service.run(week)).toEqual({ status: 'created', issue: 1 });
    expect(await service.run(week)).toEqual({ status: 'exists', issue: 1 });
    expect(await new OpsReviewService({ store, issues: () => port, reviewer: async () => reviewer, log: quiet }).run(week)).toEqual({ status: 'exists', issue: 1 });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ title: 'Wochenauswertung KW 51', labels: ['triage'] });
    expect(issues[0]!.body).toContain('- [ ] **Streichen:** Weg damit');
    const other = await new OpsReviewService({ store, issues: () => port, log: quiet }).run('2026-W52');
    expect(other.status).toBe('created');
    expect(issues).toHaveLength(2);
  });
  it('runs concurrent calls of one week once', async () => {
    const { port, issues } = fakePort();
    const service = new OpsReviewService({ store, issues: () => port, log: quiet });
    await Promise.all([service.run(week), service.run(week)]);
    expect(issues).toHaveLength(1);
  });
  it('creates the issue with the numbers only when the model gives no answer', async () => {
    const { port, issues } = fakePort();
    const failing: OpsReviewer = { review: async () => { throw new Error('down'); } };
    expect((await new OpsReviewService({ store, issues: () => port, reviewer: async () => failing, log: quiet }).run(week)).status).toBe('created');
    expect(issues[0]!.body).toContain('## Gesamt');
    expect(issues[0]!.body).toContain('nur die Zahlen liegen vor');
    expect(issues[0]!.body).not.toContain('## Vorschläge');
  });
  it('reports an unavailable home repository and a failed write without throwing', async () => {
    expect(await new OpsReviewService({ store, issues: () => undefined, log: quiet }).run(week)).toEqual({ status: 'unavailable' });
    const { port } = fakePort();
    const broken = { ...port, create: async () => { throw new Error('GitHub'); } };
    expect(await new OpsReviewService({ store, issues: () => broken, log: quiet }).run(week)).toEqual({ status: 'failed' });
  });
  it('loads nothing for an invalid week', async () => { expect(await loadOpsReview(store, 'nope')).toBeNull(); });
});

describe('startOpsReviewSchedule', () => {
  it('waits for Monday 06:00 Berlin and reviews the previous week once', async () => {
    const calls: string[] = []; let at = new Date('2026-12-21T04:30:00Z'); // 05:30 Berlin
    const stop = startOpsReviewSchedule({ run: async w => { calls.push(w); return { status: 'created', issue: 1 }; } }, () => at, 0);
    expect(calls).toEqual([]);
    at = new Date('2026-12-21T05:00:30Z');
    await new Promise(r => setTimeout(r, 0));
    stop();
    const again = startOpsReviewSchedule({ run: async w => { calls.push(w); return { status: 'created', issue: 1 }; } }, () => at, 0);
    again();
    expect(calls).toEqual(['2026-W51']);
  });
});
