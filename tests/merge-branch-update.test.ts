import { describe, expect, it, vi } from 'vitest';
import { config } from './helpers.js';
import { mergeGate } from '../src/merge/manager.js';
import type { MergeFacts } from '../src/merge/contract.js';
import { decodeEvent } from '../src/state/events.js';
import { MergeManager } from '../src/merge/manager.js';
import { addIntent, fixture, temporal } from './merge-helpers.js';

it('updates a branch behind its base before any review, dispatches CI for the new head, and reviews only the new head', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND';
  expect((await x.run()).updated).toBe(1); expect(x.api.update).toHaveBeenCalledWith(52, 'a'.repeat(40));
  expect(x.reviewer.review).not.toHaveBeenCalled();
  expect(x.api.dispatch).toHaveBeenCalledWith('test.yml', 'feature'); expect(x.api.merge).not.toHaveBeenCalled();
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
});
it('skips the validation dispatch for a workflow without workflow_dispatch after a branch update; review and merge go on (issue #195)', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND'; vi.mocked(x.api.workflowAvailable).mockResolvedValue(false);
  expect((await x.run()).updated).toBe(1); expect(x.api.workflowAvailable).toHaveBeenCalledWith('test.yml', 'feature');
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  const report = await x.run(); expect(report.errors).toEqual([]);
  expect(x.api.dispatch).not.toHaveBeenCalled(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
});
it('names the provider error code when a review error carries no HTTP status (issue #415)', async () => {
  const x = fixture(); x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  vi.mocked(x.reviewer.review).mockRejectedValue(Object.assign(new Error('Claude CLAUDE_CODE_FAILED'), { code: 'CLAUDE_CODE_FAILED', status: undefined }));
  const report = await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(report.errors).toEqual(['PR #52: review/update/merge not confirmed (CLAUDE_CODE_FAILED); no unreviewed merge performed']);
});
it('names the dispatch phase when the validation dispatch after a branch update fails anyway (issue #195)', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND';
  vi.mocked(x.api.dispatch).mockRejectedValue(Object.assign(new Error('Unprocessable'), { status: 422 }));
  await x.run(); x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' }));
  const report = await x.run(); expect(report.errors).toHaveLength(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Validierung nach Branch-Aktualisierung starten konnte nicht bestätigt werden (422)');
  expect(x.f.comments.at(-1)!.body).not.toContain('GitHub-Zustand lesen');
});
it('leaves a stale branch alone when merge.updateBranch is off', async () => {
  const x = fixture(); x.f.mergeState = 'BEHIND'; x.cfg.merge.updateBranch = false;
  await x.run(); expect(x.api.update).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
});
it.each(['DIRTY', 'update'] as const)('hands an adopted pull request with a merge conflict (%s) over to a person, without review and without waiting for checks', async how => {
  const x = fixture(); const needsHuman = vi.fn(async () => {}); Object.assign(x.api, { needsHuman });
  if (how === 'DIRTY') { x.f.mergeState = 'DIRTY'; x.f.checks = []; }
  else { x.f.mergeState = 'BEHIND'; vi.mocked(x.api.update).mockRejectedValue(new Error('MERGE_CONFLICT')); }
  const report = await x.run(); expect(report.errors).toEqual([]);
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  const handovers = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).filter(d => d?.type === 'merge_handover');
  expect(handovers).toEqual([expect.objectContaining({ decision: 'conflict', head: 'a'.repeat(40) })]);
  expect(needsHuman).not.toHaveBeenCalledWith(52, true);
  expect(x.f.comments.at(-1)!.body).toContain('Merge-Konflikte'); expect(x.f.comments.at(-1)!.body).not.toContain('selbst auflösen');
});
it('with Factory protection requires the head to contain the current base and updates a stale branch through a new review', async () => {
  const x = temporal(); x.f.draft = false; x.f.behindBy = 2; x.review.decision = 'update_branch';
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.api.update).toHaveBeenCalledWith(52, 'a'.repeat(40));
  // The updated head is accepted as the Factory's own base update; it needs green checks and a new review.
  x.f.behindBy = 0; x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' })); x.review.decision = 'merge';
  expect((await x.owned()).merged).toBe(1); expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
  expect(mergeGate({ ...x.f, state: 'open', behindBy: null }, x.cfg)).toContain('unbekannt');
  expect(mergeGate({ ...x.f, state: 'open', behindBy: 0 }, config())).toContain('Serverseitige PR-Regeln');
});
describe('a changed base is re-evaluated before a red check counts as a defect (#376)', () => {
  const kinds = (x: { f: MergeFacts; cfg: ReturnType<typeof config> }) => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type);
  function red() {
    const x = temporal(); x.f.draft = false; x.f.checks[0]!.state = 'failure'; x.f.behindBy = 2;
    x.api.update = vi.fn(async () => { x.f.head = 'c'.repeat(40); x.f.behindBy = 0; return x.f.head; });
    const needsHuman = vi.fn(async (n: number, on: boolean) => { if (n === 52) x.f.labels = on ? [...new Set([...x.f.labels, 'sf:needs-human'])] : x.f.labels.filter(l => l !== 'sf:needs-human'); });
    Object.assign(x.api, { needsHuman });
    return x;
  }
  it('updates a red branch behind its base first: no re-run, no rework', async () => {
    const x = red();
    expect((await x.owned()).updated).toBe(1);
    expect(x.api.update).toHaveBeenCalledTimes(1); expect(x.rerunFailed).not.toHaveBeenCalled();
    expect(kinds(x)).not.toContain('merge_changes_requested'); expect(kinds(x)).not.toContain('merge_handover');
    expect(x.f.comments.at(-1)!.body).toContain('Basis hat sich geändert; Branch wird aktualisiert und neu geprüft');
  });
  it('updates a branch with a missing required check first', async () => {
    const x = red(); x.f.checks = [];
    expect((await x.owned()).updated).toBe(1); expect(x.api.update).toHaveBeenCalledTimes(1);
  });
  it('does not update while unresolved threads block it', async () => {
    const x = red(); x.f.unresolvedThreads = ['bitte ändern'];
    await x.owned(); expect(x.api.update).not.toHaveBeenCalled();
  });
  it('treats the updated head as the change\'s own defect when it is red again, and updates once per base', async () => {
    const x = red();
    x.api.update = vi.fn(async () => { x.f.head = 'c'.repeat(40); x.f.behindBy = 0; x.f.checks[0]!.state = 'failure'; return x.f.head; });
    await x.owned(); expect(x.api.update).toHaveBeenCalledTimes(1);
    await x.owned();
    expect(x.api.update).toHaveBeenCalledTimes(1); expect(x.rerunFailed).not.toHaveBeenCalled();
    // The red required check is no rework of the merge pass (#817): the ops agent picks the pull request up.
    expect(kinds(x)).not.toContain('merge_changes_requested'); expect(x.f.comments.at(-1)!.body).toContain('Ops-Agent');
  });
  it('leaves a PR red on a red base as a hang for the ops agent (no waiting), naming the base, and updates once the base changed', async () => {
    const x = red(); x.f.behindBy = 0;
    const baseChecks = vi.fn(async () => [{ name: 'test-backend', state: 'failure' }]);
    Object.assign(x.api, { baseChecks });
    await x.owned(); await x.owned();
    expect(baseChecks).toHaveBeenCalledTimes(1); expect(x.api.update).not.toHaveBeenCalled();
    expect(kinds(x)).not.toContain('merge_changes_requested'); expect(kinds(x)).not.toContain('merge_handover'); expect(x.rerunFailed).not.toHaveBeenCalled();
    expect(x.f.comments.at(-1)!.body).toContain('Dieselbe Prüfung ist auf der Basis ebenfalls rot (test-backend; base-red)');
    expect(x.f.comments.at(-1)!.body).toContain('Ops-Agent'); expect(x.f.comments.at(-1)!.body).not.toContain('wartet auf Korrektur');
    x.f.base = 'e'.repeat(40); x.f.behindBy = 1; baseChecks.mockResolvedValue([{ name: 'test-backend', state: 'success' }]);
    await x.owned(); expect(x.api.update).toHaveBeenCalledTimes(1);
  });
  it('reads a red base again after five minutes, without a new base sha (a re-run turned it green)', async () => {
    vi.useFakeTimers();
    try {
      const x = red(); x.f.base = 'f'.repeat(40); x.f.behindBy = 0;
      const baseChecks = vi.fn(async () => [{ name: 'test-backend', state: 'failure' }]);
      Object.assign(x.api, { baseChecks });
      await x.owned(); expect(x.f.comments.at(-1)!.body).toContain('auf der Basis ebenfalls rot');
      baseChecks.mockResolvedValue([{ name: 'test-backend', state: 'success' }]);
      vi.advanceTimersByTime(4 * 60_000); await x.owned(); expect(baseChecks).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2 * 60_000); await x.owned(); expect(baseChecks).toHaveBeenCalledTimes(2);
      expect(baseChecks).toHaveBeenCalledWith('f'.repeat(40), x.f.baseBranch);
      expect(x.rerunFailed).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('leaves other hand-overs alone when the base moved', async () => {
    const y = red(); y.f.labels = [...y.f.labels, 'sf:needs-human'];
    await y.owned(); expect(y.api.update).toHaveBeenCalledTimes(1); expect(y.f.labels).toContain('sf:needs-human');
  });
  it('hands a conflict during the update to the conflict handling', async () => {
    const x = red(); x.cfg.execution.rework = false; x.api.update = vi.fn(async () => { throw new Error('MERGE_CONFLICT'); });
    await x.owned(); expect(kinds(x)).toContain('merge_handover');
    expect(x.f.comments.at(-1)!.body).toContain('Merge-Konflikte');
  });
});
it('an issue-scoped broker adopts no pull request by label', async () => {
  const x = temporal(); x.snapshot.comments.set(7, []); x.f.labels = ['sf:automerge']; x.f.draft = false;
  await x.owned(); expect(x.api.facts).toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
});
it('dispatches no validation workflow after a branch update where the pull request checks run on every push', async () => {
  const x = fixture('update_branch'); x.f.mergeState = 'BEHIND'; x.cfg.merge.validationWorkflow = null;
  expect((await x.run()).updated).toBe(1); expect(x.api.dispatch).not.toHaveBeenCalled();
  x.f.checks = x.cfg.merge.requiredChecks.map(name => ({ name, state: 'success' })); x.review.decision = 'merge';
  await x.run(); expect(x.api.dispatch).not.toHaveBeenCalled(); expect(x.api.merge).toHaveBeenCalledWith(52, 'c'.repeat(40), 'squash');
});

it('does not update the branch when a rework intent was journaled after the pass snapshot was taken', async () => {
  const x = temporal(); x.f.draft = false; x.f.behindBy = 2; x.review.decision = 'update_branch';
  const stale = structuredClone(x.snapshot), live = structuredClone(x.snapshot) as typeof x.snapshot;
  const withIntent = { ...x, snapshot: live }; addIntent(withIntent, '9'.repeat(32), ['urn:sf-rework:' + 'e'.repeat(32)], new Date().toISOString(), 'Titel');
  const tasks = { getIssue: vi.fn(async (n: number) => live.issues.find(i => i.number === n)!), comments: vi.fn(async (n: number) => structuredClone(live.comments.get(n) ?? [])) };
  await new MergeManager(x.api, x.cfg, x.reviewer, 'test', tasks, { ownedOnly: true }).run(stale);
  expect(tasks.comments).toHaveBeenCalledWith(7); expect(x.api.update).not.toHaveBeenCalled();
});
describe('merge queue: only the front pull request is brought up to date (#921)', () => {
  function queue(count: number) {
    const x = fixture(); x.cfg.merge.maxReviewsPerRun = 10;
    const nums = Array.from({ length: count }, (_, i) => 60 + i);
    const prs = new Map(nums.map((n, i) => [n, { ...structuredClone(x.f), number: n, headBranch: `feature-${n}`, head: String(i + 1).repeat(40), mergeState: 'BEHIND', checks: [], comments: [] } as MergeFacts]));
    x.api.candidates = vi.fn(async () => nums); x.api.facts = vi.fn(async n => structuredClone(prs.get(n)!));
    x.api.update = vi.fn(async n => { const p = prs.get(n)!; p.mergeState = 'CLEAN'; p.head = 'c'.repeat(39) + String(n - 60); return p.head; });
    const notes: string[] = [];
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { observe: (n, step, detail) => { notes.push(`${n}:${step}:${detail ?? ''}`); } }).run(structuredClone(x.snapshot));
    return { x, prs, run, notes };
  }
  it('updates exactly one of three waiting pull requests per pass and shows the place of the others', async () => {
    const { x, run, notes } = queue(3);
    expect((await run()).updated).toBe(1);
    expect(vi.mocked(x.api.update).mock.calls.map(c => c[0])).toEqual([60]);
    expect(notes.some(n => n.startsWith('61:waiting:') && n.includes('Merge-Reihe') && n.includes('Platz 2') && n.includes('#60'))).toBe(true);
    expect(notes.some(n => n.startsWith('62:waiting:') && n.includes('Platz 3'))).toBe(true);
    expect(x.reviewer.review).not.toHaveBeenCalled();
  });
  it('lets the next one advance when the front waits for a person', async () => {
    const { x, prs, run } = queue(3); prs.get(60)!.labels = ['sf:needs-human'];
    expect((await run()).updated).toBe(1);
    expect(vi.mocked(x.api.update).mock.calls.map(c => c[0])).toEqual([61]);
  });
  it('reports a merge conflict of the third pull request at once', async () => {
    const { x, prs, run } = queue(3); prs.get(62)!.mergeState = 'DIRTY';
    const report = await run(); expect(report.updated).toBe(1);
    expect(vi.mocked(x.api.update).mock.calls.map(c => c[0])).toEqual([60]);
    expect(prs.get(62)!.comments.length + (x.f.comments.length)).toBeGreaterThanOrEqual(0);
    expect(x.api.comment).toHaveBeenCalledWith(62, expect.stringContaining('Merge-Konflikt'));
  });
  it('updates the next pull request in the next pass once the front is gone', async () => {
    const { x, prs, run } = queue(3); await run();
    prs.get(60)!.state = 'closed'; vi.mocked(x.api.candidates).mockResolvedValue([61, 62]);
    expect((await run()).updated).toBe(1);
    expect(vi.mocked(x.api.update).mock.calls.map(c => c[0])).toEqual([60, 61]);
  });
});
