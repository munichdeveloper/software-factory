import { expect, it, vi } from 'vitest';
import { config } from './helpers.js';
import { configSchema } from '../src/config/index.js';
import { mergeGate } from '../src/merge/gate.js';
import { ClaudeMergeReviewer } from '../src/merge/reviewer.js';
import { fixture, temporal } from './merge-helpers.js';
import type { ReviewInput } from '../src/merge/contract.js';

// software-factory#998: merge.requiredChecks: [] means the repository deliberately has no required check.
const parse = (requiredChecks?: string[]) => configSchema.safeParse({ version: 1, factory: { scope: 'test' }, merge: requiredChecks ? { requiredChecks } : {} });

it('accepts an empty merge.requiredChecks and keeps the default and the upper bound', () => {
  expect(parse([]).success).toBe(true);
  expect(parse()).toMatchObject({ success: true, data: { merge: { requiredChecks: ['test-backend', 'test-frontend', 'test-docker'] } } });
  expect(parse(Array.from({ length: 30 }, (_, i) => `job-${i}`)).success).toBe(true);
  expect(parse(Array.from({ length: 31 }, (_, i) => `job-${i}`)).success).toBe(false);
  expect(parse(['']).success).toBe(false);
});
it('runs a validated Factory pull request without any visible check through the review to the merge (protection factory)', async () => {
  const x = temporal(); x.cfg.merge.requiredChecks = []; x.f.checks = [];
  await x.owned(); expect(x.f.draft).toBe(false); expect(x.api.merge).not.toHaveBeenCalled();
  expect((await x.owned()).merged).toBe(1);
  expect(x.ready).toHaveBeenCalled(); expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenCalledTimes(1);
  expect(mergeGate({ ...x.f, state: 'open' }, x.cfg)).toBeNull();
});
it('still waits for a running check that is visible when the list is empty', async () => {
  const x = temporal(); x.cfg.merge.requiredChecks = []; x.f.draft = false; x.f.checks = [{ name: 'lint', state: 'in_progress' }];
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
});
it('keeps the server-side required checks of the branch with protection github and an empty list', async () => {
  const x = fixture(); x.cfg.merge.requiredChecks = []; x.f.behindBy = 0;
  // Without native required checks (or strict rules) there is no merge, as before.
  x.f.nativeRequiredChecks = []; x.f.checks = [];
  expect(mergeGate(x.f, x.cfg)).toContain('Serverseitige PR-Regeln');
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  // A native required check that is missing, running or red holds the merge.
  x.f.nativeRequiredChecks = ['ci']; x.f.strictChecks = true;
  for (const checks of [[], [{ name: 'ci', state: 'in_progress' }], [{ name: 'ci', state: 'failure' }]]) {
    x.f.checks = checks; expect(mergeGate(x.f, x.cfg)).not.toBeNull();
  }
  const y = fixture(); y.cfg.merge.requiredChecks = []; y.f.nativeRequiredChecks = ['ci']; y.f.checks = [{ name: 'ci', state: 'failure' }];
  await y.run(); expect(y.api.merge).not.toHaveBeenCalled();
  const z = fixture(); z.cfg.merge.requiredChecks = []; z.f.nativeRequiredChecks = ['ci']; z.f.checks = [{ name: 'ci', state: 'success' }];
  await z.run(); expect(z.api.merge).toHaveBeenCalledTimes(1);
});
it('does not change the gate for a non-empty list: a missing, running or red required check holds the merge', () => {
  const x = fixture(); x.cfg.merge.protection = 'factory'; x.f.behindBy = 0; x.f.nativeRequiredChecks = []; x.cfg.merge.requiredChecks = ['test-backend'];
  expect(mergeGate(x.f, x.cfg)).toBeNull();
  for (const checks of [[], [{ name: 'test-backend', state: 'in_progress' }], [{ name: 'test-backend', state: 'failure' }]]) {
    x.f.checks = checks; expect(mergeGate(x.f, x.cfg)).toContain('test-backend');
  }
});
// A red check run of an external app is unreadable for the broker's token: GitHub reads UNSTABLE, every visible check is green
// and the Factory's own check run is set. That merges today, with and without required checks, and must keep doing so.
it.each([['without required checks', []], ['with required checks', ['test-backend']]])('merges when only an unreadable external check is red (UNSTABLE, own check run set), %s', async (_label, required) => {
  const checkRuns = { show: vi.fn(), has: vi.fn(() => true) };
  const x = fixture(); x.cfg.merge.protection = 'factory'; x.f.behindBy = 0; x.f.nativeRequiredChecks = []; x.cfg.merge.requiredChecks = required;
  x.f.checks = required.map(name => ({ name, state: 'success' })); x.f.mergeState = 'UNSTABLE';
  await x.run({ checkRuns });
  expect(x.api.merge).toHaveBeenCalledTimes(1);
  expect(x.reviewer.review.mock.calls[0]![0].facts.mergeState).toBe('CLEAN');
});
it('tells the AI review that the repository deliberately has no required check, and only then', async () => {
  const seen: string[] = [];
  const call = vi.fn(async (o: { system: string; input: string }) => { seen.push(o.input); return { decision: 'merge', reason: 'ok', findings: [] }; });
  const input = { facts: fixture().f, trustedScope: 's', trustedInstructions: 'i', changes: [] } as unknown as ReviewInput;
  const empty = config(), full = config(); empty.merge.requiredChecks = []; empty.llm.provider = full.llm.provider = 'openai';
  await new ClaudeMergeReviewer(call as never, 'm', empty).review(input);
  await new ClaudeMergeReviewer(call as never, 'm', full).review(input);
  expect(JSON.parse(seen[0]!).trustedMergeRequirements).toMatchObject({ requiredChecks: [], noRequiredChecks: true });
  expect(JSON.parse(seen[1]!).trustedMergeRequirements).not.toHaveProperty('noRequiredChecks');
  expect(call.mock.calls[0]![0].system).toContain('noRequiredChecks');
});
