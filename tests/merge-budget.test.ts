import { describe, expect, it, vi } from 'vitest';
import { clock } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import type { MergeFacts } from '../src/merge/contract.js';
import { ProvidersExhausted } from '../src/llm/exhaustion.js';
import { ProviderHolds } from '../src/runtime/provider-hold.js';
import { fixture } from './merge-helpers.js';

describe('merge pass budget (#381)', () => {
  function several(numbers: number[]) {
    const x = fixture(); x.cfg.merge.updateBranch = true;
    const prs = new Map(numbers.map(n => [n, { ...structuredClone(x.f), number: n, head: String(n % 10).repeat(40), comments: [] as MergeFacts['comments'] }]));
    vi.mocked(x.api.candidates).mockResolvedValue(numbers);
    vi.mocked(x.api.facts).mockImplementation(async n => structuredClone(prs.get(n)!));
    vi.mocked(x.api.comment).mockImplementation(async (n, body) => { prs.get(n)!.comments.push({ id: prs.get(n)!.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() }); });
    vi.mocked(x.api.update).mockImplementation(async n => { const p = prs.get(n)!; p.head = 'e'.repeat(40); p.behindBy = 0; p.mergeState = 'CLEAN'; p.checks = []; return p.head; });
    vi.mocked(x.api.merge).mockImplementation(async n => { const p = prs.get(n)!; p.state = 'closed'; p.mergeSha = 'd'.repeat(40); p.mergeActorType = 'Bot'; return p.mergeSha; });
    return { ...x, prs };
  }
  it('updates only the front branch behind its base per pass (#921) and still reaches a green pull request after it', async () => {
    const x = several([351, 364, 379]); x.cfg.merge.maxActionsPerRun = 1;
    for (const n of [351, 364]) Object.assign(x.prs.get(n)!, { behindBy: 3, mergeState: 'BEHIND' });
    const report = await x.run();
    expect(x.api.update).toHaveBeenCalledTimes(1); expect(x.api.update).toHaveBeenCalledWith(351, expect.anything()); expect(report.updated).toBe(1);
    expect(x.api.merge).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenCalledWith(379, '9'.repeat(40), 'squash');
  });
  it('merges once per pass, keeps going for the others and merges the waiting one first in the next pass', async () => {
    const x = several([10, 11, 12]); x.cfg.merge.maxActionsPerRun = 1; x.cfg.merge.maxReviewsPerRun = 5;
    const observed: [number, string, string | null | undefined][] = [];
    await x.run({ observe: (n, step, detail) => observed.push([n, step, detail]) });
    expect(x.api.merge).toHaveBeenCalledTimes(1); expect(x.api.merge).toHaveBeenLastCalledWith(10, '0'.repeat(40), 'squash');
    expect(observed.filter(([, step]) => step === 'waiting').map(([n]) => n)).toEqual([11, 12]);
    const manager = new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, {});
    await manager.run(structuredClone(x.snapshot));
    await manager.run(structuredClone(x.snapshot));
    expect(vi.mocked(x.api.merge).mock.calls.map(c => c[0])).toEqual([10, 11, 12]);
  });
  it('reviews within the budget and reviews a pull request that waited first in the next pass', async () => {
    const x = several([20, 21, 22]); x.cfg.merge.maxReviewsPerRun = 1; x.cfg.merge.maxActionsPerRun = 3;
    x.review.decision = 'defer';
    const manager = new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, {});
    await manager.run(structuredClone(x.snapshot));
    expect(x.reviewer.review.mock.calls.map(c => c[0].facts.number)).toEqual([20]);
    await manager.run(structuredClone(x.snapshot));
    await manager.run(structuredClone(x.snapshot));
    expect(x.reviewer.review.mock.calls.map(c => c[0].facts.number)).toEqual([20, 21, 22]);
  });
  it('goes on after a pull request whose review fails and handles that one last in the next pass (#391)', async () => {
    const x = several([30, 31, 32]); x.cfg.merge.maxActionsPerRun = 5; x.cfg.merge.maxReviewsPerRun = 5;
    const ok = x.reviewer.review.getMockImplementation()!;
    x.reviewer.review.mockImplementation(async input => {
      if (input.facts.number === 30) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return ok(input);
    });
    const manager = new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, {});
    const report = await manager.run(structuredClone(x.snapshot));
    expect(vi.mocked(x.api.merge).mock.calls.map(c => c[0])).toEqual([31, 32]);
    expect(report.errors).toHaveLength(1);
    expect(x.prs.get(30)!.comments.at(-1)!.body).toContain('Fehlerart: TimeoutError.');
    x.reviewer.review.mockClear();
    vi.mocked(x.api.candidates).mockResolvedValue([30, 33]);
    x.prs.set(33, { ...structuredClone(x.prs.get(31)!), number: 33, state: 'open', mergeSha: null, head: '3'.repeat(40), comments: [] });
    await manager.run(structuredClone(x.snapshot));
    expect(x.reviewer.review.mock.calls.map(c => c[0].facts.number)).toEqual([33, 30]);
  });
  it('makes no further review call in the pass when every review account is used up, and keeps the order (#393)', async () => {
    const x = several([50, 51, 52]); x.cfg.merge.maxReviewsPerRun = 5; x.cfg.merge.maxActionsPerRun = 5;
    x.reviewer.review.mockRejectedValue(new ProvidersExhausted([{ account: 'anthropic', resetAt: null }, { account: 'openai', resetAt: null }]));
    const target = { repositoryId: 42, repository: 'owner/target' }, holds = new ProviderHolds();
    const reviewHold = { held: () => holds.reviewHeld(target), exhausted: (a: ConstructorParameters<typeof ProvidersExhausted>[0]) => holds.reviewExhausted(target, a),
      succeeded: () => holds.reviewSucceeded(target) };
    const observed: [number, string, string | null | undefined][] = [];
    const report = await x.run({ reviewHold, observe: (n, step, detail) => observed.push([n, step, detail]) });
    expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(report.errors).toEqual([]);
    expect(observed.filter(([, step]) => step === 'waiting' || step === 'error')).toEqual([50, 51, 52].map(n => [n, 'waiting', 'KI-Review pausiert: alle Review-Konten erschöpft.']));
    expect(x.api.merge).not.toHaveBeenCalled();
    expect(holds.view(42)).toEqual([expect.objectContaining({ purpose: 'review', accounts: ['Anthropic API', 'OpenAI'] })]);
    // While the hold lasts, the next pass makes no review call either.
    await x.run({ reviewHold }); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  });
  it('ends the pass on a rate limit (#391)', async () => {
    const x = several([40, 41]); x.cfg.merge.maxReviewsPerRun = 5;
    x.reviewer.review.mockRejectedValue(Object.assign(new Error('Merge review provider unavailable'), { status: 429 }));
    const report = await x.run();
    expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(report.errors).toHaveLength(1);
  });
});
