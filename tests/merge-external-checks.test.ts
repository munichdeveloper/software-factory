import { expect, it, vi } from 'vitest';
import { decodeEvent } from '../src/state/events.js';
import { mergeGate } from '../src/merge/gate.js';
import { GitHubMergePort } from '../src/merge/github.js';
import { ClaudeMergeReviewer } from '../src/merge/reviewer.js';
import { objectionPrompt } from '../src/merge/objection.js';
import { externalWaitMs } from '../src/merge/external-checks.js';
import type { ReviewInput } from '../src/merge/contract.js';
import { reworking, fixture } from './merge-helpers.js';
import { Octokit } from '@octokit/rest';

// software-factory#999: a red check of an external app (e.g. GitGuardian) is judged by the review, it gates nothing by itself.
const guardian = (state = 'failure') => ({ name: 'GitGuardian Security Checks', state, external: true, summary: '1 generic password uncovered',
  detail: { title: '1 secret uncovered', summary: '1 generic password uncovered', text: 'tests/backup.test.ts: Generic Password' } });

it('reviews a red external check with a test value and merges without any rework', async () => {
  const x = reworking(); x.f.checks.push(guardian()); x.f.mergeState = 'UNSTABLE';
  expect((await x.owned()).merged).toBe(1);
  expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(vi.mocked(x.reviewer.review).mock.calls[0]![0].facts.checks).toContainEqual(expect.objectContaining({ name: 'GitGuardian Security Checks', external: true }));
  expect(x.journaled()).toEqual([]); expect(x.api.merge).toHaveBeenCalledTimes(1);
});
it('sends a red external check with a real finding to rework through a blocking finding', async () => {
  const x = reworking(); x.f.checks.push(guardian());
  x.review.decision = 'request_changes'; x.review.reason = 'GitGuardian: möglicherweise echtes Geheimnis.';
  x.review.findings = [{ path: 'tests/backup.test.ts', severity: 'blocking', explanation: 'Der Wert sieht echt aus.' }];
  await x.owned();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', prNumber: 52 })]);
});
it('keeps a red required check as it was: no review, no merge', async () => {
  const x = reworking(); x.cfg.merge.requiredChecks = [...x.cfg.merge.requiredChecks, 'GitGuardian Security Checks']; x.f.checks.push(guardian());
  await x.owned();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.journaled()).toEqual([]);
  expect(mergeGate({ ...x.f, mergeState: 'CLEAN' }, x.cfg)).toContain('GitGuardian Security Checks');
});
it('keeps a red Actions job as it was: it goes to rework', async () => {
  const x = reworking(); x.f.checks.push({ name: 'lint', state: 'failure', summary: 'eslint' });
  await x.owned(); expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.journaled()).toEqual([expect.objectContaining({ type: 'merge_changes_requested', cause: 'checks' })]);
});
it('does not hold the gate on UNSTABLE from a red external check, but still on a red other check', () => {
  const x = fixture(); x.cfg.merge.protection = 'factory'; x.f.behindBy = 0; x.f.nativeRequiredChecks = [];
  x.f.checks = [...x.f.checks, guardian()]; x.f.mergeState = 'UNSTABLE';
  expect(mergeGate(x.f, x.cfg)).toBeNull();
  x.f.checks = [...x.f.checks, { name: 'lint', state: 'failure' }]; expect(mergeGate(x.f, x.cfg)).not.toBeNull();
});
it('waits at most five minutes for a running external check, then reviews', async () => {
  const x = reworking(); x.f.checks.push(guardian('in_progress'));
  await x.owned(); expect(x.reviewer.review).not.toHaveBeenCalled();
  const wait = x.f.comments.find(c => decodeEvent(c, x.cfg.manager.trustedActors)?.key.startsWith('merge-external-wait:'))!;
  const event = decodeEvent(wait, x.cfg.manager.trustedActors)!;
  await x.owned(); expect(x.reviewer.review).not.toHaveBeenCalled();
  x.f.comments = x.f.comments.map(c => c === wait ? { ...wait, body: wait.body.replace(event.at, new Date(Date.now() - externalWaitMs - 1000).toISOString()) } : c);
  await x.owned(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
});
it('reviews again before the merge when an external check turns red after the review, but not for an unchanged red one', async () => {
  const x = reworking(); x.cfg.merge.maxActionsPerRun = 0;
  await x.owned(); expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  x.cfg.merge.maxActionsPerRun = 5;
  // The check turns red between the pass's read and the live read before the merge.
  const facts = x.api.facts as ReturnType<typeof vi.fn>; const original = facts.getMockImplementation()!;
  let reads = 0; facts.mockImplementation(async (n: number) => { const f = await original(n); if (++reads === 2) f.checks.push(guardian()); return f; });
  await x.owned(); expect(x.api.merge).not.toHaveBeenCalled();
  facts.mockImplementation(async (n: number) => { const f = await original(n); f.checks.push(guardian()); return f; });
  const before = vi.mocked(x.reviewer.review).mock.calls.length;
  expect((await x.owned()).merged).toBe(1); expect(vi.mocked(x.reviewer.review).mock.calls.length).toBe(before + 1);
  await x.owned(); expect(vi.mocked(x.reviewer.review).mock.calls.length).toBe(before + 1);
});
it('hands the review and the objection check name, title, summary and clipped text as untrusted data', async () => {
  const f = { ...fixture().f, checks: [{ ...guardian(), detail: { title: 't'.repeat(900), summary: 's'.repeat(5000), text: 'x'.repeat(20000) } }] };
  const input: ReviewInput = { facts: f, trustedScope: 'S', trustedInstructions: '', changes: [] };
  const call = vi.fn(async () => ({ decision: 'merge', reason: 'ok', findings: [], needsFiles: [] }));
  await new ClaudeMergeReviewer(call as never, 'm', fixture().cfg).review(input);
  const sent = call.mock.calls[0] as unknown as [{ input: string; system: string }];
  const body = JSON.parse(sent[0].input) as { untrustedExternalChecks: { name: string; title: string; summary: string; text: string }[]; untrustedFacts: { checks: object[] } };
  expect(body.untrustedExternalChecks[0]).toMatchObject({ name: 'GitGuardian Security Checks' });
  expect(body.untrustedExternalChecks[0]!.title.length).toBe(300); expect(body.untrustedExternalChecks[0]!.summary.length).toBe(2000); expect(body.untrustedExternalChecks[0]!.text.length).toBe(4000);
  expect(body.untrustedFacts.checks[0]).not.toHaveProperty('detail'); expect(sent[0].system).toContain('false alarm');
  const objection = JSON.parse(objectionPrompt({ review: input, mergeReview: { decision: 'merge', reason: 'ok', findings: [] }, risk: { class: 'high', source: 'ai', reason: '', matchedAreas: [], factors: [], lines: 1 } as never }));
  expect(objection.untrustedExternalChecks[0].text.length).toBe(4000);
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const withUrl = (fetcher: (input: unknown) => Response) => (async (input: unknown) => { const r = fetcher(input); Object.defineProperty(r, 'url', { value: String(input) }); return r; }) as typeof fetch;
async function factsWith(checksStatus: number) {
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const route = (path: string): Response => {
    if (path.endsWith('/graphql')) return json({ data: { repository: { pullRequest: { mergeStateStatus: 'UNSTABLE', reviewDecision: null, mergedBy: null, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
    if (path.endsWith('/rules/branches/main') || path.endsWith('/comments') || path.endsWith('/statuses')) return json([]);
    if (path.endsWith('/pulls/52')) return json({ number: 52, title: 'F', body: '', state: 'open', draft: false, labels: [], merged: false, head: { sha: head, ref: 'sf/issue-7/x', repo: { full_name: 'owner/target' } }, base: { ref: 'main' } });
    if (path.endsWith('/git/ref/heads/main')) return json({ object: { sha: base } });
    if (path.endsWith('/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
    if (path.includes('/compare/')) return json({ behind_by: 0, files: [] });
    if (path.endsWith('/repos/owner/target')) return json({ default_branch: 'main' });
    return json({}, 404);
  };
  const mainFetch = withUrl((input: unknown) => { const path = decodeURIComponent(new URL(String(input)).pathname); return path.endsWith('/check-runs') ? json({ message: 'denied' }, 403) : route(path); });
  const checksFetch = withUrl(() => checksStatus === 200 ? json({ total_count: 3, check_runs: [
    { name: 'GitGuardian Security Checks', status: 'completed', conclusion: 'failure', app: { slug: 'gitguardian' }, output: { title: 'T', summary: 'S', text: 'X' } },
    { name: 'build', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, output: {} },
    { name: 'Software Factory / Merge', status: 'in_progress', conclusion: null, app: { slug: 'sf' }, output: {} }] }) : json({ message: 'denied' }, checksStatus));
  const checks = new Octokit({ auth: 't', request: { fetch: checksFetch } });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const port = new GitHubMergePort('owner/target', 't', 'C', 'sf:automerge', mainFetch, undefined, Date.now, [], undefined, [], checks);
  const facts = await port.facts(52); await port.facts(52);
  const logged = warn.mock.calls.filter(c => String(c[0]).includes('merge-external-checks-unreadable')).length; warn.mockRestore();
  return { facts, logged };
}
it('reads only external check runs with the checks token', async () => {
  const { facts, logged } = await factsWith(200);
  expect(facts.checks).toEqual([expect.objectContaining({ name: 'GitGuardian Security Checks', state: 'failure', external: true, detail: { title: 'T', summary: 'S', text: 'X' } })]);
  expect(logged).toBe(0);
});
it.each([403, 422])('goes on unchanged and logs once when the installation cannot read checks (%i)', async status => {
  const { facts, logged } = await factsWith(status);
  expect(facts.checks).toEqual([]); expect(logged).toBe(1);
});
