import { describe, expect, it, vi } from 'vitest';
import { clock } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import type { MergeIntervention, MergeReview, ReviewInput } from '../src/merge/contract.js';
import { decodeEvent, encodeEvent } from '../src/state/events.js';
import { objectionPrompt } from '../src/merge/objection.js';
import { fixture, temporal, reworking, afterEarlierReview } from './merge-helpers.js';

it('requires exact current human approval in supervised mode and accepts only authorized approvers', async () => {
  const x = fixture(); x.cfg.autonomy.overrides.merge_pr = 'approval';
  await x.run(); const body = x.f.comments.find(c => c.body.includes('/harness approve'))!.body;
  const approval = body.match(/\/harness approve ([a-f0-9]{64})/)![0];
  x.f.comments.push({ id: 99, author: 'attacker', body: approval, createdAt: clock.toISOString() });
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  x.f.comments.push({ id: 100, author: 'maintainer', body: approval, createdAt: clock.toISOString() });
  await x.run(); expect(x.api.merge).toHaveBeenCalledTimes(1);
});
it('marks a Factory pull request and its task when the risk needs a person to approve, once, and clears both on merge (issue #204)', async () => {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Schreibt in ein externes System.', factors: [] })) };
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  const needsHuman = vi.fn(async (n: number, on: boolean) => {
    if (n === 52) x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human');
    if (n === 7) task.labels = on ? [...task.labels, 'sf:needs-human'] : task.labels.filter(l => l !== 'sf:needs-human');
  });
  // Comments on the task land in the snapshot the next pass reads, as they would on GitHub.
  const prComment = x.api.comment;
  const comment = vi.fn(async (n: number, body: string) => {
    if (n !== 7) return prComment(n, body);
    x.snapshot.comments.set(7, [...x.snapshot.comments.get(7) ?? [], { id: 500 + (x.snapshot.comments.get(7)?.length ?? 0), body, author: 'github-actions[bot]', createdAt: clock.toISOString() }]);
  });
  Object.assign(x.api, { needsHuman, comment });
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(structuredClone(x.snapshot));

  await run(); await run();
  expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.labels).toContain('sf:needs-human'); expect(task.labels).toContain('sf:needs-human');
  expect(needsHuman.mock.calls).toEqual([[52, true], [7, true]]);
  const onTask = (x.snapshot.comments.get(7) ?? []).filter(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_approval_required');
  expect(onTask).toHaveLength(1);
  const id = [...x.f.comments].reverse().find(c => c.body.includes('/harness approve'))!.body.match(/\/harness approve ([a-f0-9]{64})/)![1];
  expect(onTask[0]!.body).toContain('Risiko high liegt über der Schwelle medium');
  expect(onTask[0]!.body).toContain(`/harness approve ${id}`);
  expect(onTask[0]!.body).toContain('PR #52');

  x.f.comments.push({ id: 900, author: 'maintainer', body: `/harness approve ${id}`, createdAt: clock.toISOString() });
  expect((await run()).merged).toBe(1);
  expect(x.f.labels).not.toContain('sf:needs-human'); expect(task.labels).not.toContain('sf:needs-human');
  expect(needsHuman.mock.calls.slice(2)).toEqual([[52, false], [7, false]]);
});
it('clears sf:needs-human on the pull request and its task when a person merged it without /harness approve', async () => {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Schreibt in ein externes System.', factors: [] })) };
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  const needsHuman = vi.fn(async (n: number, on: boolean) => {
    if (n === 52) x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human');
    if (n === 7) task.labels = on ? [...task.labels, 'sf:needs-human'] : task.labels.filter(l => l !== 'sf:needs-human');
  });
  Object.assign(x.api, { needsHuman });
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(x.snapshot);
  await run();
  expect(x.f.labels).toContain('sf:needs-human'); expect(task.labels).toContain('sf:needs-human');

  x.f.state = 'closed'; x.f.mergeSha = 'd'.repeat(40); x.f.mergeActorType = 'User';
  await run(); await run();
  expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.labels).not.toContain('sf:needs-human'); expect(task.labels).not.toContain('sf:needs-human');
  expect(needsHuman.mock.calls).toEqual([[52, true], [7, true], [52, false], [7, false]]);
});
it('tells the intervention log about approvals and its own label removals, and counts an approval request as no escalation (#437)', async () => {
  const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
  const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Schreibt in ein externes System.', factors: [] })) };
  const task = x.snapshot.issues.find(i => i.number === 7)!;
  const needsHuman = vi.fn(async (n: number, on: boolean) => {
    if (n === 52) x.f.labels = on ? [...x.f.labels, 'sf:needs-human'] : x.f.labels.filter(l => l !== 'sf:needs-human');
    if (n === 7) task.labels = on ? [...task.labels, 'sf:needs-human'] : task.labels.filter(l => l !== 'sf:needs-human');
  });
  Object.assign(x.api, { needsHuman });
  const seen: MergeIntervention[] = [];
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, intervention: i => { seen.push(i); } }).run(x.snapshot);
  await run();
  expect(x.f.labels).toContain('sf:needs-human'); expect(task.labels).toContain('sf:needs-human');
  expect(seen).toEqual([]);
  const id = [...x.f.comments].reverse().find(c => c.body.includes('/harness approve'))!.body.match(/\/harness approve ([a-f0-9]{64})/)![1]!;
  x.f.comments.push({ id: 900, author: 'maintainer', body: `/harness approve ${id}`, createdAt: clock.toISOString() });
  // The label is gone from the pull request already: the Factory's removal on the task alone still counts as its own.
  x.f.labels = x.f.labels.filter(l => l !== 'sf:needs-human');
  expect((await run()).merged).toBe(1);
  expect(task.labels).not.toContain('sf:needs-human');
  expect(seen.filter(i => i.kind === 'escalation')).toEqual([]);
  expect(seen).toContainEqual(expect.objectContaining({ kind: 'approval', approval: 'merge-approval', pullRequest: 52 }));
  expect(seen).toContainEqual(expect.objectContaining({ kind: 'needs-human-cleared', pullRequest: 52, issueNumber: 7 }));
});
it('leaves sf:needs-human alone when nothing waits for a person', async () => {
  const x = temporal(); x.f.draft = false;
  const needsHuman = vi.fn(async () => {}); Object.assign(x.api, { needsHuman });
  expect((await x.owned()).merged).toBe(1); expect(needsHuman).not.toHaveBeenCalled();
});
describe('objection check (issue #466)', () => {
  const reason = { change: 'src/auth.ts Zeile 4', mechanism: 'Die Rollenprüfung entfällt serverseitig.', impact: 'Jeder Nutzer kann Daten anderer Mandanten lesen.', evidence: 'Der Diff entfernt den Aufruf von assertTenant.' };
  function setup(riskClass: 'high' | 'critical' = 'high', from: 'high' | 'critical' | null = 'high', decision: MergeReview['decision'] = 'merge') {
    const x = fixture(decision); x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.autoMergeUpTo = 'medium';
    if (from) x.cfg.merge.risk.objectionCheckFrom = from;
    const assessor = { assess: vi.fn(async () => ({ class: riskClass, reason: 'Ändert die Autorisierung.', factors: [] })) };
    const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: false, reasons: [] }; });
    const objection = { model: 'test-model', check: answer as never };
    const run = () => x.run({ assessor, objection });
    const types = () => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type);
    return { ...x, assessor, answer, run, types };
  }
  it('merges without approval when the check finds no objection, journals it and explains it', async () => {
    const x = setup();
    expect((await x.run()).merged).toBe(1);
    expect(x.api.merge).toHaveBeenCalled(); expect(x.answer).toHaveBeenCalledTimes(1);
    const e = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).find(d => d?.type === 'merge_objection_check');
    expect(e).toMatchObject({ type: 'merge_objection_check', head: 'a'.repeat(40), base: 'b'.repeat(40), riskClass: 'high', model: 'test-model', result: 'no_objection' });
    expect(x.f.comments.some(c => c.body.includes('Einwandprüfung: kein Einwand') && c.body.includes('ohne menschliche Freigabe'))).toBe(true);
    expect(x.types()).not.toContain('merge_approval_required');
    const input = JSON.parse(JSON.stringify(x.answer.mock.calls[0]![0]));
    expect(input.risk.class).toBe('high'); expect(input.mergeReview.decision).toBe('merge');
  });
  it('checks critical pull requests with objectionCheckFrom critical, but never merges them (#722)', async () => {
    const high = setup('high', 'critical'); await high.run();
    expect(high.answer).not.toHaveBeenCalled(); expect(high.api.merge).not.toHaveBeenCalled();
    expect(high.f.comments.at(-1)!.body).toMatch(/\/harness approve [a-f0-9]{64}/);
    const critical = setup('critical', 'critical'); expect((await critical.run()).merged).toBe(0); expect(critical.answer).toHaveBeenCalledTimes(1);
    expect(critical.api.merge).not.toHaveBeenCalled();
  });
  it('gives the checker the critical mechanism; no objection still waits for a person, who can approve (#722)', async () => {
    const x = setup('critical', 'high');
    expect((await x.run()).merged).toBe(0); expect(x.api.merge).not.toHaveBeenCalled();
    const input = JSON.parse(objectionPrompt(x.answer.mock.calls[0]![0] as never));
    expect(input.riskRecord).toMatchObject({ class: 'critical', criticalFinding: 'Ändert die Autorisierung.' });
    const body = x.f.comments.map(c => c.body).join('\n');
    expect(body).toContain('Widerspruch zur Bewertung'); expect(body).toContain('critical wird nie automatisch gemergt');
    const id = [...x.f.comments].reverse().find(c => c.body.includes('/harness approve'))!.body.match(/\/harness approve ([a-f0-9]{64})/)![1]!;
    x.f.comments.push({ id: 901, author: 'maintainer', body: `/harness approve ${id}`, createdAt: clock.toISOString() });
    expect((await x.run()).merged).toBe(1);
  });
  it('turns an objection to a critical assessment into the usual blocking finding (#722)', async () => {
    const x = setup('critical', 'high'); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.f.comments.some(c => c.body.includes('Einwandprüfung: Einwand'))).toBe(true);
  });
  describe('sensitive hits (#722)', () => {
    const sensitive = (path = '.github/software-factory.yml', riskClass: 'low' | 'high' = 'low', from: 'high' | 'critical' | null = 'high') => {
      const x = setup(riskClass as never, from);
      x.api.context = vi.fn(async facts => ({ facts, trustedScope: 'Community', trustedInstructions: 'Keep API compatible', changes: [
        { path, status: 'modified', patch: '+a', content: 'new' }] }));
      x.cfg.merge.risk.autoMergeUpTo = 'high';
      return x;
    };
    it('runs the objection check although the class is within the threshold, and merges without an objection', async () => {
      const x = sensitive();
      expect((await x.run()).merged).toBe(1);
      expect(x.answer).toHaveBeenCalledTimes(1);
      const input = JSON.parse(objectionPrompt(x.answer.mock.calls[0]![0] as never));
      expect(input.riskRecord.class).toBe('high'); expect(input.riskRecord.sensitive).toMatchObject([{ path: '.github/software-factory.yml' }]);
    });
    it('checks sensitive hits even when objectionCheckFrom is critical', async () => {
      const x = sensitive(undefined, 'low', 'critical'); expect((await x.run()).merged).toBe(1); expect(x.answer).toHaveBeenCalledTimes(1);
    });
    it('waits for a person without a configured objection check', async () => {
      const x = sensitive(undefined, 'low', null);
      expect((await x.run()).merged).toBe(0); expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
      const body = x.f.comments.map(c => c.body).join('\n');
      expect(body).toContain('berührt sensible Bereiche'); expect(body).toMatch(/\/harness approve [a-f0-9]{64}/);
    });
    it('waits for a person when the check fails', async () => {
      const x = sensitive(); x.answer.mockRejectedValue(new Error('down'));
      expect((await x.run()).merged).toBe(0); expect(x.api.merge).not.toHaveBeenCalled();
    });
    it('does not merge on an objection', async () => {
      const x = sensitive(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
      await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
    });
    it('gives a change only to the Factory configuration a high record, no critical one, without an AI finding', async () => {
      const x = sensitive(); await x.run();
      const record = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data).find(d => d?.type === 'merge_risk');
      expect(record).toMatchObject({ risk: { class: 'high', source: 'ai' } });
    });
  });
  it('does not check without the key', async () => {
    const x = setup('high', null); await x.run(); expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('never checks aboveThreshold block, request_changes or defer', async () => {
    const block = setup(); block.cfg.merge.risk.aboveThreshold = 'block'; await block.run();
    expect(block.answer).not.toHaveBeenCalled(); expect(block.api.merge).not.toHaveBeenCalled();
    for (const decision of ['request_changes', 'defer'] as const) {
      const x = setup('high', 'high', decision); await x.run(); expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    }
  });
  it('never checks a failed risk assessment', async () => {
    const x = setup('critical', 'critical'); x.assessor.assess.mockRejectedValue(new Error('down')); await x.run();
    expect(x.answer).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('checks once per head and base across passes', async () => {
    const x = setup(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run(); await x.run(); await x.run(); expect(x.answer).toHaveBeenCalledTimes(1);
    // A base update alone does not check again: the objection stays (#595).
    x.f.base = 'e'.repeat(40); await x.run(); expect(x.answer).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  });
});
// Issue #593: an objection is one more review finding: rework, then review_rejected for the ops agent; a person only when a run is blocked.
describe('objection as a review finding (issue #593)', () => {
  const reason = { change: 'src/auth.ts Zeile 4', mechanism: 'Die Rollenprüfung entfällt serverseitig.', impact: 'Jeder Nutzer kann Daten anderer Mandanten lesen.', evidence: 'Der Diff entfernt den Aufruf von assertTenant.' };
  function objecting(earlier = false) {
    const x = earlier ? afterEarlierReview() : reworking();
    x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.autoMergeUpTo = 'medium'; x.cfg.merge.risk.objectionCheckFrom = 'high';
    const assessor = { assess: vi.fn(async () => ({ class: 'high' as const, reason: 'Ändert die Autorisierung.', factors: [] })) };
    const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: false, reasons: [] }; });
    const observed: [number, string, string | null | undefined][] = [];
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, objection: { model: 'test-model', check: answer as never },
      observe: (n, step, detail) => observed.push([n, step, detail]) }).run(structuredClone(x.snapshot));
    const types = () => x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type);
    const noApproval = () => { expect(types()).not.toContain('merge_approval_required'); expect(x.f.comments.some(c => /\/harness approve/.test(c.body))).toBe(false); };
    return { ...x, assessor, answer, run, types, observed, noApproval };
  }
  it('an objection requests a rework with the reasons as findings, and asks no person', async () => {
    const x = objecting(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    expect((await x.run()).merged).toBe(0);
    expect(x.api.merge).not.toHaveBeenCalled(); x.noApproval(); expect(x.handovers()).toEqual([]);
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40),
      review: expect.objectContaining({ decision: 'request_changes', findings: [expect.objectContaining({ severity: 'blocking', path: 'src/auth.ts Zeile 4',
        explanation: expect.stringContaining('Die Rollenprüfung entfällt serverseitig') })] }) })]);
    expect(x.observed.at(-1)).toEqual([52, 'review-rejected', 'Einwandprüfung: Einwand, Nacharbeit läuft']);
    expect(x.f.comments.at(-1)!.body).toContain('Einwandprüfung: Einwand, Nacharbeit läuft');
    await x.run(); expect(x.answer).toHaveBeenCalledTimes(1); x.noApproval();
  });
  it('an objection with no rework left is a rejected review: hand-over event, no approval', async () => {
    const x = objecting(); x.cfg.execution.rework = false; x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run();
    expect(x.api.merge).not.toHaveBeenCalled(); x.noApproval();
    expect(x.handovers()).toEqual([expect.objectContaining({ type: 'merge_handover', decision: 'request_changes', head: 'a'.repeat(40) })]);
    expect(x.observed.at(-1)![1]).toBe('ops');
  });
  it('an objection with the attempts used up is a rejected review without rework: the status says so and the task journals it for the ops agent', async () => {
    const x = objecting(); x.cfg.execution.maxRetries = 0; x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run();
    expect(x.api.merge).not.toHaveBeenCalled(); x.noApproval(); expect(x.handovers()).toEqual([]);
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40) })]);
    expect(x.journaled()[0]).not.toHaveProperty('cause');
    expect(x.observed.at(-1)![1]).toBe('review-rejected'); expect(x.observed.at(-1)![2]).not.toContain('Nacharbeit läuft');
    expect(x.f.comments.at(-1)!.body).not.toContain('Nacharbeit läuft');
  });
  it('an objection journaled under the old key with an approval request is reworked in the next pass, without a model call', async () => {
    const x = objecting(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run();
    const issued = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)).find(e => e?.data.type === 'merge_objection_check')!;
    x.f.comments = x.f.comments.filter(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type !== 'merge_objection_check');
    const key = issued.key.replace(/:objection$/, '');
    x.f.comments.push({ id: 700, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent({ ...issued, key }) });
    x.f.labels = [...x.f.labels, 'sf:needs-human']; x.answer.mockRejectedValue(new Error('not called')); x.tasks.length = 0;
    await x.run();
    expect(x.answer).toHaveBeenCalledTimes(1);
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40) })]);
    expect(x.f.labels).not.toContain('sf:needs-human'); x.noApproval();
  });
  it('an objection journaled before this change is reworked on the next pass, without another check', async () => {
    const x = objecting(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    await x.run(); x.answer.mockRejectedValue(new Error('not called'));
    await x.run(); expect(x.answer).toHaveBeenCalledTimes(1);
    expect(x.journaled().filter(d => d?.type === 'merge_changes_requested')).toHaveLength(2); x.noApproval();
  });
  it.each([
    ['a model error', () => Promise.reject(new Error('boom'))],
    ['a timeout', () => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))],
    ['an unparsable answer', () => Promise.reject(new SyntaxError('Unexpected token'))]
  ])('%s is no objection: no approval, no rework, checked again in the next pass', async (_name, failure) => {
    const x = objecting(); x.answer.mockImplementation(failure);
    await x.run(); await x.run();
    expect(x.answer).toHaveBeenCalledTimes(2); expect(x.api.merge).not.toHaveBeenCalled();
    x.noApproval(); expect(x.journaled()).toEqual([]); expect(x.handovers()).toEqual([]); expect(x.types()).not.toContain('merge_handover');
    x.answer.mockImplementation(async () => ({ objection: false, reasons: [] }));
    expect((await x.run()).merged).toBe(1); expect(x.answer).toHaveBeenCalledTimes(3);
  });
  it('no objection merges as before', async () => {
    const x = objecting(); expect((await x.run()).merged).toBe(1); x.noApproval(); expect(x.journaled()).toEqual([]);
  });
  it('a rework head gets the earlier findings and the diff since; a new non-fatal concern merges with a follow-up warning', async () => {
    const x = objecting(true);
    x.answer.mockResolvedValue({ objection: false, reasons: [], warnings: ['Folgeaufgabe: Alte Race Condition in other.ts', 'kein Präfix'] });
    expect((await x.run()).merged).toBe(1);
    const input = JSON.parse(JSON.stringify(x.answer.mock.calls[0]![0]));
    expect(input.review.rework).toMatchObject({ reviewedHead: 'f'.repeat(40), findings: [{ explanation: 'Alter Befund' }], changesSince: { files: [{ path: 'file.txt' }] } });
    expect(x.f.comments.some(c => c.body.includes('Folgeaufgaben') && c.body.includes('Alte Race Condition in other.ts'))).toBe(true);
    expect(x.f.comments.some(c => c.body.includes('kein Präfix'))).toBe(false);
  });
  it('a rework head with a new fatal objection is reworked again, journaled like a review finding', async () => {
    const x = objecting(true); x.answer.mockResolvedValue({ objection: true, reasons: [reason] });
    expect((await x.run()).merged).toBe(0); x.noApproval();
    expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', review: expect.objectContaining({ findings: [expect.objectContaining({ path: 'src/auth.ts Zeile 4' })] }) })]);
    // No cause: the next head's review takes it among the earlier findings, like a review's own request.
    expect(x.journaled()[0]).not.toHaveProperty('cause');
  });
});
// Issue #595: an objection stays until a change of the pull request's own content fixes it and a check states that.
describe('objection stays until fixed (issue #595)', () => {
  const reason = { change: 'src/migrate.ts Zeile 9', mechanism: 'Nach falschem Schlüssel wird Müll gespeichert.', impact: 'Dauerhafter Datenverlust.', evidence: 'Der Diff schreibt das Ergebnis ohne Prüfung.' };
  const A = 'a'.repeat(40);
  function held() {
    const x = reworking(); x.cfg.merge.risk.enabled = true; x.cfg.merge.risk.autoMergeUpTo = 'medium'; x.cfg.merge.risk.objectionCheckFrom = 'high';
    const riskClass = { value: 'high' as 'high' | 'low' };
    const assessor = { assess: vi.fn(async () => ({ class: riskClass.value, reason: 'Migration.', factors: [] })) };
    const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: true, reasons: [reason] }; });
    const changesSince = vi.fn(async (...range: string[]) => { void range; return { files: [{ path: 'file.txt', status: 'modified', patch: '-old\n+fixed' }], incomplete: [] as string[] }; });
    Object.assign(x.api, { pushedSince: vi.fn(async () => ['maintainer']), changesSince });
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor, objection: { model: 'test-model', check: answer as never } }).run(structuredClone(x.snapshot));
    const checks = () => x.f.comments.flatMap(c => { const d = decodeEvent(c, x.cfg.manager.trustedActors)?.data; return d?.type === 'merge_objection_check' ? [d] : []; });
    // What the task journal holds after a pass is what the next pass reads (the rework context of #593 comes from it).
    let replayed = 0;
    const replay = () => { for (const t of x.tasks.slice(replayed)) x.snapshot.comments.get(7)!.push({ id: 100 + replayed++, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: t.body }); };
    const input = (n: number) => JSON.parse(JSON.stringify((answer.mock.calls[n]![0] as { review: ReviewInput }).review)) as ReviewInput;
    return { ...x, assessor, riskClass, answer, changesSince, run, checks, replay, input };
  }
  it('a base-only update gets no new check, also when its risk is rated low: the objection stays and is reworked', async () => {
    const x = held(); await x.run(); expect(x.answer).toHaveBeenCalledTimes(1);
    x.f.head = '3'.repeat(40); x.f.base = 'e'.repeat(40); x.riskClass.value = 'low'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(0); expect(x.answer).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true, head: '3'.repeat(40), reasons: [reason] });
    expect(x.journaled().filter(d => d?.type === 'merge_changes_requested')).toHaveLength(2);
  });
  it('a rework head the check confirms as fixed merges; the check got the objection and the diff since the objected head', async () => {
    const x = held(); await x.run(); x.replay();
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+fixed'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(1); expect(x.answer).toHaveBeenCalledTimes(2);
    expect(x.changesSince).toHaveBeenCalledWith(A, '3'.repeat(40));
    expect(x.input(1).rework).toMatchObject({ reviewedHead: A, findings: [expect.objectContaining({ severity: 'blocking', path: reason.change })],
      changesSince: { files: [{ path: 'file.txt' }] } });
    expect(x.checks().at(-1)).toMatchObject({ result: 'no_objection', fixed: true });
  });
  it('a rework head the check is silent about keeps the objection, also on the next base update and at a low risk', async () => {
    const x = held(); await x.run(); x.replay();
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+other'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: false });
    expect((await x.run()).merged).toBe(0); expect(x.answer).toHaveBeenCalledTimes(2);
    expect(x.input(1).rework).toMatchObject({ reviewedHead: A, findings: [expect.objectContaining({ path: reason.change })] });
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true, reasons: [reason] });
    x.f.head = '4'.repeat(40); x.riskClass.value = 'low'; await x.run(); expect(x.answer).toHaveBeenCalledTimes(2); expect(x.api.merge).not.toHaveBeenCalled();
  });
  it('a check that is silent without the rework context never clears the objection', async () => {
    const x = held(); await x.run(); x.answer.mockResolvedValue({ objection: false, reasons: [] });
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+other'; expect((await x.run()).merged).toBe(0);
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true });
  });
  it('the objection stays in view when a later review asked for other changes: rework A, review B (other reason), rework C', async () => {
    const x = held(); await x.run(); x.replay();
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+b'; x.review.decision = 'request_changes'; x.review.findings = [{ path: 'file.txt', severity: 'blocking', explanation: 'Anderer Grund' }];
    await x.run(); x.replay(); expect(x.answer).toHaveBeenCalledTimes(1);
    x.f.head = '4'.repeat(40); x.own.patch = '-old\n+c'; x.review.decision = 'merge'; x.review.findings = [];
    x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(1);
    expect(x.changesSince).toHaveBeenLastCalledWith(A, '4'.repeat(40));
    expect(x.input(1).rework).toMatchObject({ reviewedHead: A, findings: expect.arrayContaining([expect.objectContaining({ explanation: 'Anderer Grund' }), expect.objectContaining({ path: reason.change })]) });
  });
  it('is not cleared by a person-less pull request without a task journal: the check still gets the objection as the earlier finding', async () => {
    const x = held(); await x.run(); // the journal of the task is never replayed
    x.f.head = '3'.repeat(40); x.own.patch = '-old\n+fixed'; x.answer.mockResolvedValue({ objection: false, reasons: [], earlierFixed: true });
    expect((await x.run()).merged).toBe(1); expect(x.input(1).rework?.findings).toEqual([expect.objectContaining({ path: reason.change })]);
  });
  it('with several parts only the part that holds the objected file can confirm the fix', async () => {
    const x = held(); x.cfg.merge.review.maxContextBytes = 9000; x.cfg.merge.review.maxParts = 4;
    const body = (n: string) => `${n}\n`.repeat(2000);
    const changes = [{ path: 'src/migrate.ts', status: 'modified' as const, patch: '-a\n+b', content: body('m') }, { path: 'src/other.ts', status: 'modified' as const, patch: '-c\n+d', content: body('o') }];
    vi.mocked(x.api.context).mockImplementation(async facts => ({ facts, trustedScope: 'Community', trustedInstructions: 'Keep API compatible', changes: structuredClone(changes) }));
    await x.run(); x.replay(); const first = x.answer.mock.calls.length; expect(first).toBeGreaterThan(0);
    x.f.head = '3'.repeat(40); changes[0]!.patch = '-a\n+fixed';
    x.answer.mockImplementation(async input => ({ objection: false, reasons: [], earlierFixed: !(input as { review: ReviewInput }).review.changes.some(c => c.path === 'src/migrate.ts') }));
    expect((await x.run()).merged).toBe(0); expect(x.answer.mock.calls.length).toBe(first + 2);
    expect(x.checks().at(-1)).toMatchObject({ result: 'objection', carried: true });
    x.f.head = '4'.repeat(40); changes[0]!.patch = '-a\n+fixed2';
    x.answer.mockImplementation(async input => ({ objection: false, reasons: [], earlierFixed: (input as { review: ReviewInput }).review.changes.some(c => c.path === 'src/migrate.ts') }));
    expect((await x.run()).merged).toBe(1);
  });
});
it('logs begin, end and the phase durations of every merge pass (#919)', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const x = fixture(); await x.run();
  const entry = log.mock.calls.map(c => { try { return JSON.parse(String(c[0])); } catch { return null; } }).find(e => e?.event === 'factory-merge-pass');
  log.mockRestore();
  expect(entry).toBeDefined();
  expect(Date.parse(entry.endedAt) - Date.parse(entry.startedAt)).toBe(entry.durationMs);
  expect(entry.pullRequests.length).toBeGreaterThan(0);
  for (const pr of entry.pullRequests) for (const p of pr.phases) expect(typeof p.phase).toBe('string');
});
