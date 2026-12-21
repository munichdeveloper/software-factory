import { expect, it, vi } from 'vitest';
import { config, clock } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import type { MergeFacts, ReviewInput } from '../src/merge/contract.js';
import { decodeEvent, encodeEvent } from '../src/state/events.js';
import { OpenAIMergeReviewer } from '../src/merge/reviewer.js';
import { ModelRouter, routedCall, Routing } from '../src/llm/router.js';
import { fixture, temporal, reworking, afterEarlierReview } from './merge-helpers.js';

it('uses real structured Responses review with no tools, keeps untrusted code in data, rejects incomplete output and mock merge approval', async () => {
  const x = fixture(); const input: ReviewInput = await x.api.context(x.f, 60, 250000);
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init!.body)); expect(body.tools).toBeUndefined(); expect(body.store).toBe(false);
    expect(body.text.format.strict).toBe(true); expect(body.instructions).toContain('not just green CI');
    expect(body.instructions).toContain('check the WHOLE diff against the task\'s acceptance criteria');
    expect(body.instructions).toContain('list EVERY blocking finding in this one review');
    expect(body.instructions).toContain('item by item');
    expect(JSON.parse(body.input).untrustedChanges[0].path).toBe('file.txt');
    return new Response(JSON.stringify({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify(x.review) }] }] }));
  });
  expect(await new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).toEqual(x.review);
  x.cfg.llm.provider = 'static'; await expect(new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).rejects.toThrow('real OpenAI');
  // An explicit OpenAI reviewer with deterministic planning; still never without a key.
  x.cfg.merge.review.provider = 'openai'; expect(await new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).toEqual(x.review);
  await expect(new OpenAIMergeReviewer('', x.cfg, fetcher).review(input)).rejects.toThrow('real OpenAI');
  x.cfg.llm.provider = 'openai'; fetcher.mockResolvedValue(new Response(JSON.stringify({ status: 'incomplete' })));
  await expect(new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input)).rejects.toThrow('incomplete');
});
it('does not give the review the risk or hand-over labels, and tells it not to defer for them', async () => {
  const x = fixture(); const input: ReviewInput = await x.api.context(x.f, 60, 250000);
  input.facts = { ...input.facts, labels: ['sf:risk-critical', 'sf:risk-low', 'sf:needs-human', 'harness:managed'] };
  let sent: { instructions: string; input: string } | undefined;
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    sent = JSON.parse(String(init!.body));
    return new Response(JSON.stringify({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify(x.review) }] }] }));
  });
  await new OpenAIMergeReviewer('fixture', x.cfg, fetcher).review(input);
  expect(JSON.parse(sent!.input).untrustedFacts.labels).toEqual(['harness:managed']);
  expect(sent!.instructions).toContain('risk gate');
});
it('decodes durable journals with a readable explanation after the JSON fence', () => {
  const event = { version: 1 as const, key: 'review', at: clock.toISOString(), correlationId: 'test',
    data: { type: 'merge_status' as const, head: 'a'.repeat(40), base: 'b'.repeat(40), reason: 'Needs work' } };
  expect(decodeEvent({ id: 1, author: 'github-actions[bot]', createdAt: clock.toISOString(), body: encodeEvent(event) + '\n\nReadable explanation' }, ['github-actions[bot]'])).toEqual(event);
});
it('names a missing review key on the pull request instead of an unexplained failure', async () => {
  const x = fixture(); x.reviewer.review.mockRejectedValue(new Error('A real OpenAI merge reviewer is required'));
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('OPENAI_API_KEY');
});
it('names the model the router picked in the review comment, without journaling it', async () => {
  const x = fixture();
  const routing = new Routing(new ModelRouter('key', async () => Response.json({ answers: { route: { choice: 'opus-high', confidence: 0.75 } } })));
  const candidates = [{ id: 'sonnet-medium', description: 'Small', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' },
    { id: 'opus-high', description: 'Large', model: 'claude-opus-5-5', reasoningEffort: 'high' }];
  const reviewer = { review: (input: ReviewInput) => routedCall({ routing, repository: 'owner/target', purpose: 'review', state: () => 'pr', candidates,
    router: { enabled: true, model: 'typesafe/jev-1.14', minConfidence: 0.5, timeoutSeconds: 5 }, configured: () => x.reviewer.review(input), run: () => () => x.reviewer.review(input) }) };
  await new MergeManager(x.api, x.cfg, reviewer, 'test').run(structuredClone(x.snapshot));
  const comment = x.f.comments.find(c => decodeEvent(c, x.cfg.manager.trustedActors)?.data.type === 'merge_review')!;
  expect(comment.body).toContain('Modellwahl: Der Model Router (Jev) wählte `opus-high` (claude-opus-5-5, high) mit 88 % Wahrscheinlichkeit.');
  expect(decodeEvent(comment, x.cfg.manager.trustedActors)!.data).toEqual(expect.objectContaining({ review: x.review }));
});
it.each(['request_changes', 'defer'] as const)('does not review an unchanged head again when only the base moves after %s (controla#123)', async decision => {
  const x = fixture(decision);
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  for (const base of ['e', 'f', '1']) { x.f.base = base.repeat(40); await x.run(); }
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  // One explanation per head, not one per base.
  expect(x.f.comments.filter(c => c.body.includes('bereits abgelehnt'))).toHaveLength(1);
  x.f.head = '2'.repeat(40); x.own.patch = '-old\n+changed'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it.each(['request_changes', 'defer'] as const)('reviews the same head and base again after an ops rereview, and not a second time without it (#977)', async decision => {
  const x = fixture(decision);
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  x.f.comments.push({ id: 900, body: encodeEvent({ version: 1, key: `merge-rereview:${x.f.head}:${x.f.base}`, at: clock.toISOString(), correlationId: 'ops-agent',
    data: { type: 'merge_rereview', head: x.f.head, base: x.f.base, executionId: 'e'.repeat(32) } }), author: x.cfg.manager.trustedActors[0]!, createdAt: clock.toISOString() });
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
  // The fresh result is the stored one now: the next pass reviews nothing again.
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it('does not review a head again that only brings base updates after request_changes, but reviews a head with another own change', async () => {
  const x = fixture('request_changes');
  await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  x.f.head = '3'.repeat(40); x.f.base = 'e'.repeat(40); await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('bereits abgelehnt'))).toBe(true);
  x.f.head = '4'.repeat(40); x.own.patch = '-old\n+reworked'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it.each([
  ['defer', true, 'ops'], ['request_changes', false, 'ops'], ['request_changes', true, 'review-rejected']
] as const)('shows the same step on the repeat pass for a head rejected with %s (rework %s) as on the first pass', async (decision, rework, step) => {
  const x = temporal(); x.f.draft = false; x.review.decision = decision; x.cfg.execution.rework = rework;
  const steps: string[] = []; const details: (string | null | undefined)[] = [];
  const run = () => new MergeManager(x.api, x.cfg, x.reviewer, 'test', undefined, { ownedOnly: true, observe: (_n, s, d) => { steps.push(s); details.push(d); } }).run(structuredClone(x.snapshot));
  await run(); x.f.base = 'e'.repeat(40); await run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(steps.at(-1)).toBe(step); expect(details.at(-1)).toContain(`(${decision})`); expect(details.at(-1)).toContain('neuen Commit');
});
it('reviews an unchanged head again after a rejection when the configuration changes', async () => {
  const x = fixture('request_changes'); await x.run();
  x.f.base = 'e'.repeat(40); x.cfg.merge.review.maxFiles += 1; await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(2);
});
it('reuses an approval for a new base while own change, checks, labels and policy stay the same (#728), and reviews a new own change', async () => {
  const x = fixture(); x.f.mergeState = 'BLOCKED'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  const comments = x.f.comments.filter(c => c.body.includes('KI-Entscheidung')).length;
  for (const base of ['e', 'f']) { x.f.base = base.repeat(40); await x.run(); }
  expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  // The reused verdict is not journaled and commented again after every move of the base.
  expect(x.f.comments.filter(c => c.body.includes('KI-Entscheidung')).length).toBe(comments);
  x.f.base = '1'.repeat(40); x.f.checks = [...x.f.checks, { name: 'extra', state: 'success' }]; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(2);
  x.f.base = '2'.repeat(40); x.own.patch = '-old\n+changed'; await x.run(); expect(x.reviewer.review).toHaveBeenCalledTimes(3);
});
it('publishes a fresh AI review once as a GitHub review with inline findings; a failed publication never holds the merge back', async () => {
  const x = fixture('merge');
  x.reviewer.review.mockImplementation(async () => ({ decision: 'merge', reason: 'Gut.', findings: [
    { path: 'file.txt', severity: 'warning', explanation: 'Bitte umbenennen', line: 1, excerpt: 'new' }] }) as never);
  vi.mocked(x.api.context).mockImplementation(async facts => ({ facts, trustedScope: 'Community', trustedInstructions: '', changes: [
    { path: 'file.txt', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new', content: 'new' }] }));
  x.api.review = vi.fn(async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await x.run()).merged).toBe(1);
  expect(x.api.review).toHaveBeenCalledTimes(1);
  const [number, head, , comments] = vi.mocked(x.api.review).mock.calls[0]!;
  expect([number, head]).toEqual([52, 'a'.repeat(40)]);
  expect(comments).toEqual([{ path: 'file.txt', line: 1, body: expect.stringContaining('Bitte umbenennen') }]);
  // The journal keeps the review without locations.
  const journaled = x.f.comments.map(c => decodeEvent(c, x.cfg.manager.trustedActors)).find(e => e?.data.type === 'merge_review');
  expect(journaled?.data.type === 'merge_review' && journaled.data.review.findings[0]).toEqual({ path: 'file.txt', severity: 'warning', explanation: 'Bitte umbenennen' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge-review-publish-failed')); warn.mockRestore();
});
it('does not publish a GitHub review again for a cached review', async () => {
  const x = fixture('defer'); x.api.review = vi.fn(async () => {});
  await x.run(); await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.review).toHaveBeenCalledTimes(1);
});
it('a rework review gets the earlier findings and the diff since the earlier head; a new problem in untouched code is a follow-up warning and merges', async () => {
  const x = afterEarlierReview();
  x.review.findings = [{ path: 'other.ts', severity: 'warning', explanation: 'Folgeaufgabe: Alte Race Condition' }];
  expect((await x.owned()).merged).toBe(1);
  expect(x.changesSince).toHaveBeenCalledWith(x.earlierHead, 'a'.repeat(40));
  const input = vi.mocked(x.reviewer.review).mock.calls[0]![0];
  expect(input.rework).toEqual({ reviewedHead: x.earlierHead, findings: [{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund' }],
    changesSince: { files: [{ path: 'file.txt', status: 'modified', patch: '-old\n+new' }], incomplete: [] } });
  expect(x.f.comments.some(c => c.body.includes('Folgeaufgaben') && c.body.includes('Alte Race Condition'))).toBe(true);
});
it('a rework review where the earlier blocking finding is still present requests changes', async () => {
  const x = afterEarlierReview();
  x.review.decision = 'request_changes'; x.review.findings = [{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund besteht fort' }];
  expect((await x.owned()).merged).toBe(0); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', head: 'a'.repeat(40) })]);
});
it('a first review has no rework input and no follow-up section', async () => {
  const x = reworking(); x.review.findings = [{ path: 'other.ts', severity: 'warning', explanation: 'Folgeaufgabe: Etwas' }];
  Object.assign(x.api, { changesSince: vi.fn() });
  expect((await x.owned()).merged).toBe(1);
  expect(vi.mocked(x.reviewer.review).mock.calls[0]![0].rework).toBeUndefined(); expect(x.api.changesSince).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('Folgeaufgaben'))).toBe(false);
});
it.each(['checks', 'threads'] as const)('a %s rework without an earlier AI review leaves the next review a first review', async cause => {
  const x = afterEarlierReview([{ id: 9, head: 'c'.repeat(40), cause }]);
  expect((await x.owned()).merged).toBe(1);
  expect(vi.mocked(x.reviewer.review).mock.calls[0]![0].rework).toBeUndefined(); expect(x.changesSince).not.toHaveBeenCalled();
});
it('an AI rejection followed by a checks rework keeps the AI findings and diffs from the AI-reviewed head', async () => {
  const ai = 'f'.repeat(40);
  const x = afterEarlierReview([{ id: 9, head: ai }, { id: 10, head: 'c'.repeat(40), cause: 'checks', finding: 'Rote Prüfung' }]);
  x.review.decision = 'request_changes'; x.review.findings = [{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund besteht fort' }];
  expect((await x.owned()).merged).toBe(0);
  expect(x.changesSince).toHaveBeenCalledWith(ai, 'a'.repeat(40));
  const rework = vi.mocked(x.reviewer.review).mock.calls[0]![0].rework!;
  expect(rework.reviewedHead).toBe(ai); expect(rework.findings).toEqual([{ path: 'file.txt', severity: 'blocking', explanation: 'Alter Befund' }]);
});
it('the review cache key depends on the earlier findings', async () => {
  const a = afterEarlierReview(); await a.owned();
  const b = afterEarlierReview(); const e = b.snapshot.comments.get(7)!.find(c => c.id === 9)!;
  e.body = e.body.replace('Alter Befund', 'Anderer Befund'); await b.owned();
  const key = (x: { f: MergeFacts; cfg: ReturnType<typeof config> }) => x.f.comments.flatMap(c => { const d = decodeEvent(c, x.cfg.manager.trustedActors)?.data; return d?.type === 'merge_review' ? [d.reviewKey] : []; })[0];
  expect(key(a)).toBeDefined(); expect(key(a)).not.toEqual(key(b));
});
