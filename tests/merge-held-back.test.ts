import { describe, expect, it, vi } from 'vitest';
import { heldBackBodyMarker, heldBackComment, heldBackId } from '../src/merge/held-back.js';
import { clock } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import { decodeEvent } from '../src/state/events.js';
import { temporal } from './merge-helpers.js';

describe('held-back GitHub folder files (software-factory#320)', () => {
  const file = { path: '.github/workflows/test.yml', mode: '100644' as const, content: Buffer.from('on: push\n').toString('base64') };
  function held() {
    const x = temporal(); x.f.draft = false; x.cfg.merge.risk.enabled = true;
    const data = { version: 1 as const, id: heldBackId([file]), head: x.f.head, files: [file] };
    x.f.body = `Closes #7\n${heldBackBodyMarker(data.id)}`;
    x.f.comments.push({ id: 800, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: heldBackComment(data, new Map()) });
    const assessor = { assess: vi.fn(async () => ({ class: 'low' as const, reason: 'Kleine Änderung.', factors: [] })) };
    const pushHeldBack = vi.fn(async () => { x.f.head = '9'.repeat(40); return x.f.head; });
    const pushedSince = vi.fn(async () => ['github-actions[bot]']);
    const needsHuman = vi.fn(async (n: number, on: boolean) => { if (n === 52) x.f.labels = on ? [...new Set([...x.f.labels, 'sf:needs-human'])] : x.f.labels.filter(l => l !== 'sf:needs-human'); });
    Object.assign(x.api, { pushHeldBack, pushedSince, needsHuman });
    const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor }).run(structuredClone(x.snapshot));
    const approve = (author = 'maintainer', id = data.id) => x.f.comments.push({ id: 900 + x.f.comments.length, author, body: `/harness approve ${id}`, createdAt: clock.toISOString() });
    return { ...x, data, assessor, pushHeldBack, run, approve };
  }
  it('neither reviews nor merges before approval, then pushes exactly the approved files and merges that head without a second approval', async () => {
    const x = held();
    await x.run(); await x.run();
    expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.pushHeldBack).not.toHaveBeenCalled();
    expect(x.f.labels).toContain('sf:needs-human');
    expect(x.f.comments.some(c => c.body.includes(`Freigeben: /harness approve ${x.data.id}`))).toBe(true);
    x.approve('stranger'); await x.run(); expect(x.pushHeldBack).not.toHaveBeenCalled();
    x.approve(); await x.run();
    expect(x.pushHeldBack).toHaveBeenCalledWith(expect.objectContaining({ number: 52 }), x.data, 'maintainer');
    expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'held_back_pushed')).toBe(true);
    expect(x.f.labels).not.toContain('sf:needs-human');
    expect((await x.run()).merged).toBe(1);
    expect(x.api.merge).toHaveBeenCalledWith(52, '9'.repeat(40), 'squash'); expect(x.pushHeldBack).toHaveBeenCalledTimes(1);
    expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_risk' && c.body.includes('sensible Bereiche'))).toBe(true);
  });
  it('asks again with a new id for any commit after the push', async () => {
    const x = held(); x.approve(); await x.run();
    x.f.head = '8'.repeat(40); await x.run();
    expect(x.api.merge).not.toHaveBeenCalled();
    const asked = [...x.f.comments].reverse().find(c => c.body.includes('Menschliche Freigabe erforderlich'))!.body;
    expect(asked).not.toContain(x.data.id);
  });
  it('names the new id and the lapsed approval when a rework holds the change back again (#807)', async () => {
    const x = held(); x.approve('maintainer');
    x.f.comments.push({ id: 801, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: 'x' });
    const next = { path: file.path, mode: file.mode, content: Buffer.from('on: push\n# neu\n').toString('base64') };
    const data = { version: 1 as const, id: heldBackId([next]), head: x.f.head, files: [next] };
    x.f.comments.push({ id: 802, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: heldBackComment(data, new Map()) });
    x.f.body = `Closes #7\n${heldBackBodyMarker(data.id)}`;
    x.pushHeldBack.mockClear(); await x.run();
    expect(x.pushHeldBack).not.toHaveBeenCalled();
    const text = x.f.comments.at(-1)!.body;
    expect(text).toContain('ist verfallen'); expect(text).toContain('@maintainer'); expect(text).toContain(data.id);
  });
  it('hands over when the push is refused for missing workflow permission or a changed file, and never merges', async () => {
    for (const [error, text] of [[Object.assign(new Error('Resource not accessible by integration'), { status: 403 }), 'Workflows: Read and write'],
      [new Error('HELD_BACK_STALE'), 'überschreibt nichts']] as const) {
      const x = held(); x.pushHeldBack.mockRejectedValue(error); x.approve(); await x.run();
      expect(x.api.merge).not.toHaveBeenCalled(); expect(x.f.labels).toContain('sf:needs-human');
      expect(x.f.comments.at(-1)!.body).toContain(text);
    }
  });
  it('does nothing with an id whose data no trusted comment carries', async () => {
    const x = held(); x.f.comments = x.f.comments.filter(c => c.id !== 800); x.approve(); await x.run();
    expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    expect(x.f.comments.at(-1)!.body).toContain('kein Kommentar der Factory');
  });
  describe('objection check over held-back files (#538)', () => {
    function checked(from: 'high' | 'critical' | null = 'high') {
      const x = held(); x.cfg.merge.risk.objectionCheckFrom = from ?? undefined;
      const answer = vi.fn(async (_input: unknown): Promise<unknown> => { void _input; return { objection: false, reasons: [] }; });
      const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, assessor: x.assessor, objection: { model: 'test-model', check: answer as never } }).run(structuredClone(x.snapshot));
      const events = () => x.f.comments.flatMap(c => { const d = decodeEvent(c, x.cfg.manager.trustedActors)?.data; return d ? [d] : []; });
      return { ...x, answer, run, events };
    }
    const reason = { change: '.github/workflows/test.yml Zeile 1', mechanism: 'Neuer Trigger pull_request_target.', impact: 'Secrets für fremden Code.', evidence: 'Der Diff fügt den Trigger hinzu.' };
    it('pushes the held-back files without objection with the check id and merges that head', async () => {
      const x = checked(); await x.run();
      expect(x.answer).toHaveBeenCalledTimes(1);
      const input = JSON.stringify(x.answer.mock.calls[0]![0]);
      expect(input).toContain('.github/workflows/test.yml'); expect(input).toContain('on: push');
      expect(x.pushHeldBack).toHaveBeenCalledWith(expect.objectContaining({ number: 52 }), x.data, expect.stringMatching(/^objection-check:/));
      expect(x.events().find(d => d.type === 'held_back_pushed')).toMatchObject({ approver: expect.stringMatching(/^objection-check:/), head: '9'.repeat(40) });
      expect(x.api.merge).not.toHaveBeenCalled();
      x.cfg.merge.risk.objectionCheckFrom = 'high';
      await x.run(); expect(x.api.merge).toHaveBeenCalledWith(52, '9'.repeat(40), 'squash'); expect(x.pushHeldBack).toHaveBeenCalledTimes(1);
    });
    /** Like the GitHub port while the held-back file is the only change: nothing to compare until it is pushed (#1083). */
    function onlyHeld() {
      const x = checked(); const context = vi.mocked(x.api.context).getMockImplementation()!;
      vi.mocked(x.api.context).mockImplementation(async (facts, maxFiles, maxBytes, allowEmpty) => {
        const input = await context(facts, maxFiles, maxBytes);
        if (facts.head !== x.data.head) return input;
        if (!allowEmpty) throw new Error('Change set is empty');
        return { ...input, changes: [] };
      });
      const closePullRequest = vi.fn(async () => { x.f.state = 'closed'; }), closeIssue = vi.fn(async () => {});
      Object.assign(x.api, { closePullRequest, closeIssue });
      return { ...x, closePullRequest, closeIssue };
    }
    it('reviews, assesses, checks and pushes a held-back file that is the only change, then merges (#1083)', async () => {
      const x = onlyHeld(); const report = await x.run();
      expect(report.errors).toHaveLength(0);
      expect(x.reviewer.review.mock.calls[0]![0].changes.map(c => c.path)).toEqual([file.path]);
      expect(x.assessor.assess).toHaveBeenCalled(); expect(x.answer).toHaveBeenCalledTimes(1);
      expect(x.pushHeldBack).toHaveBeenCalledWith(expect.objectContaining({ number: 52 }), x.data, expect.stringMatching(/^objection-check:/));
      expect((await x.run()).merged).toBe(1);
      expect(x.closePullRequest).not.toHaveBeenCalled();
    });
    it('does not close a pull request whose only change is a held-back file, also without a way to review it (#1083)', async () => {
      const objected = onlyHeld(); objected.answer.mockResolvedValue({ objection: true, reasons: [reason] });
      await objected.run(); await objected.run();
      // No longer owned by the Factory: the held-back files are not reviewed, the empty comparison reaches the failure path.
      const foreign = onlyHeld(); foreign.snapshot.comments.clear(); foreign.f.labels = ['sf:automerge']; foreign.f.headBranch = 'feature'; foreign.f.draft = false;
      await new MergeManager(foreign.api, foreign.cfg, foreign.reviewer, 'test').run(structuredClone(foreign.snapshot));
      expect(foreign.api.context).toHaveBeenCalled(); expect(foreign.f.labels).toContain('sf:needs-human');
      for (const x of [objected, foreign]) {
        expect(x.closePullRequest).not.toHaveBeenCalled(); expect(x.closeIssue).not.toHaveBeenCalled();
        expect(x.events().some(d => d.type === 'merge_already_on_base')).toBe(false); expect(x.pushHeldBack).not.toHaveBeenCalled();
      }
    });
    it('pushes nothing on an objection and shows the reasons', async () => {
      const x = checked(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] }); await x.run();
      expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
      expect(x.f.comments.some(c => c.body.includes('pull_request_target'))).toBe(true);
      x.approve(); await x.run(); expect(x.pushHeldBack).toHaveBeenCalledWith(expect.anything(), x.data, 'maintainer');
    });
    it('waits for approval on an error and checks again in the next pass', async () => {
      const x = checked(); x.answer.mockRejectedValue(new Error('down')); await x.run();
      expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
      expect(x.f.comments.some(c => c.body.includes(`/harness approve ${x.data.id}`))).toBe(true);
      x.answer.mockResolvedValue({ objection: false, reasons: [] }); await x.run(); expect(x.pushHeldBack).toHaveBeenCalledTimes(1);
    });
    it('never checks or pushes with aboveThreshold block', async () => {
      const x = checked(); x.cfg.merge.risk.aboveThreshold = 'block'; await x.run();
      expect(x.answer).not.toHaveBeenCalled(); expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    });
    it('asks for the approval of the held-back files when the review gives no merge decision for the check', async () => {
      const x = checked(); x.review.decision = 'update_branch'; x.f.behindBy = 2; await x.run();
      expect(x.answer).not.toHaveBeenCalled(); expect(x.pushHeldBack).not.toHaveBeenCalled();
      expect(x.f.comments.some(c => c.body.includes(`/harness approve ${x.data.id}`))).toBe(true);
      x.approve(); await x.run(); expect(x.pushHeldBack).toHaveBeenCalledWith(expect.anything(), x.data, 'maintainer');
    });
    it('keeps an objection against held-back files after a base update', async () => {
      const x = checked(); x.answer.mockResolvedValue({ objection: true, reasons: [reason] }); await x.run();
      expect(x.answer).toHaveBeenCalledTimes(1);
      x.answer.mockResolvedValue({ objection: false, reasons: [] });
      x.f.base = 'e'.repeat(40); await x.run();
      expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
    });
    it('asks for no rework for a finding that only says the held-back file is not on the branch, and waits for the approval (#807)', async () => {
      const x = checked(); x.answer.mockRejectedValue(new Error('down'));
      x.review.decision = 'request_changes'; x.review.reason = 'Die Datei fehlt.';
      x.review.findings.push({ severity: 'blocking', path: '.github/workflows/test.yml', explanation: 'Die Datei steht weiterhin zurückgehalten nicht auf dem Branch.' } as never);
      await x.run(); await x.run();
      expect(x.reviewer.review.mock.calls[0]![0].heldBackNote).toContain('held back on purpose');
      expect(x.events().some(d => d.type === 'merge_changes_requested' || d.type === 'merge_handover')).toBe(false);
      expect(x.pushHeldBack).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
      expect(x.f.comments.some(c => c.body.includes(`Freigeben: /harness approve ${x.data.id}`))).toBe(true);
      expect(x.f.labels).toContain('sf:needs-human');
    });
    it('still reworks a blocking finding about the content of the held-back file', async () => {
      const x = checked(); x.review.decision = 'request_changes';
      x.review.findings.push({ severity: 'blocking', path: '.github/workflows/test.yml', explanation: 'Der Trigger ist unsicher.' } as never);
      await x.run();
      expect(x.events().some(d => d.type === 'merge_changes_requested' || d.type === 'merge_handover')).toBe(true);
    });
    it.each([
      'Der permissions-Block fehlt im Workflow.',
      'The timeout is missing in the workflow.',
      'Die Datei steht zurückgehalten nicht auf dem Branch. Außerdem fehlt der permissions-Block.',
    ])('still reworks a blocking content finding that uses an absence word: %s (#807)', async explanation => {
      const x = checked(); x.review.decision = 'request_changes';
      x.review.findings.push({ severity: 'blocking', path: '.github/workflows/test.yml', explanation } as never);
      await x.run();
      expect(x.events().some(d => d.type === 'merge_changes_requested' || d.type === 'merge_handover')).toBe(true);
    });
    it('keeps today\'s flow without the key and lets a person replace the check', async () => {
      const off = checked(null); await off.run(); expect(off.answer).not.toHaveBeenCalled(); expect(off.pushHeldBack).not.toHaveBeenCalled();
      const on = checked(); on.approve(); await on.run(); expect(on.answer).not.toHaveBeenCalled(); expect(on.pushHeldBack).toHaveBeenCalledWith(expect.anything(), on.data, 'maintainer');
    });
    it('needs a new check for a later commit after the push', async () => {
      const x = checked(); await x.run(); await x.run(); expect(x.api.merge).toHaveBeenCalledTimes(1); expect(x.answer).toHaveBeenCalledTimes(1);
      x.api.merge.mockClear(); x.f.state = 'open'; x.f.mergeSha = null; x.f.head = '8'.repeat(40); x.answer.mockResolvedValue({ objection: true, reasons: [reason] }); await x.run();
      expect(x.answer).toHaveBeenCalledTimes(2); expect(x.api.merge).not.toHaveBeenCalled();
    });
  });
});
