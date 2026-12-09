import { expect, it, vi } from 'vitest';
import { clock } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import type { MergeIntervention } from '../src/merge/contract.js';
import { decodeEvent } from '../src/state/events.js';
import { maxConflictReworks } from '../src/state/reconstruct.js';
import { conflictReworkMarker, reworkMarker } from '../src/runtime/coding-context.js';
import { temporal, addIntent } from './merge-helpers.js';

it('hands a conflicting Factory pull request over to a person at the safety net of conflict reworks per task, whatever its state', async () => {
  const x = temporal(); x.f.draft = true; x.f.mergeState = 'DIRTY'; x.cfg.execution.rework = true;
  for (let i = 0; i < maxConflictReworks; i++) addIntent(x, `${i}`.repeat(32), [reworkMarker('e'.repeat(32)), conflictReworkMarker]);
  const journaled = vi.fn(); vi.mocked(x.api.comment).mockImplementation(async (number, body) => {
    if (number === 7) journaled(body); else x.f.comments.push({ id: x.f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() });
  });
  await x.owned();
  expect(journaled).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_handover')).toBe(true);
  expect(x.f.comments.at(-1)!.body).toContain('Sicherheitsgrenze');
});
it('hands a conflicting Factory pull request over to a person without execution.rework', async () => {
  const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY'; x.cfg.execution.rework = false;
  await x.owned();
  expect(x.f.comments.some(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_handover')).toBe(true);
  expect(x.f.comments.at(-1)!.body).toContain('execution.rework');
});
it('reports a conflict hand-over to the intervention log as an escalation of the merge conflict (#437)', async () => {
  const x = temporal(); x.f.draft = false; x.f.mergeState = 'DIRTY'; x.cfg.execution.rework = false;
  const needsHuman = vi.fn(async () => {}); Object.assign(x.api, { needsHuman });
  const seen: MergeIntervention[] = [];
  await new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, intervention: i => { seen.push(i); } }).run(structuredClone(x.snapshot));
  expect(needsHuman).toHaveBeenCalledWith(52, true);
  expect(seen.filter(i => i.kind === 'escalation')).toEqual([expect.objectContaining({ kind: 'escalation', pullRequest: 52, step: 'conflict' })]);
});
