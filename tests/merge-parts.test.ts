import { expect, it, vi } from 'vitest';
import { config, clock, MemoryGitHub } from './helpers.js';
import { MergeManager } from '../src/merge/manager.js';
import type { MergeFacts, MergePort, MergeReview, ReviewChange, ReviewInput } from '../src/merge/contract.js';
import { combineReviews, contextLimitError, excerpt, partsLimitError, reviewBytes, reviewParts, reviewPartsWithPaths } from '../src/merge/parts.js';
import { classifyRisk, type RiskAssessor } from '../src/merge/risk.js';

const facts: MergeFacts = { number: 76, title: 'Großes Feature', body: '', head: 'a'.repeat(40), base: 'b'.repeat(40), headBranch: 'feature',
  baseBranch: 'main', state: 'open', draft: false, sameRepository: true, labels: ['sf:automerge'], mergeState: 'CLEAN', reviewDecision: null,
  unresolvedThreads: [], checks: ['test-backend', 'test-frontend', 'test-docker'].map(name => ({ name, state: 'success' })),
  strictChecks: true, nativeRequiredChecks: ['test-backend'], comments: [], mergeSha: null, mergeActorType: null };
const file = (path: string, kb: number): ReviewChange => ({ path, status: 'modified', patch: '@@ -1,1 +1,1 @@\n-old\n+new', content: 'x'.repeat(kb * 1000) });
const input = (changes: ReviewChange[]): ReviewInput => ({ facts, trustedScope: 'Community', trustedInstructions: 'Regeln', changes });

it('keeps a context under the limit as one unchanged review', () => {
  const small = input([file('src/a.ts', 5)]);
  expect(reviewParts(small, 50000, 4)).toEqual([small]);
});
it('splits a large context into parts under the limit, keeps a module with its test and lists every other file', () => {
  const big = input([file('src/a.ts', 20), file('tests/a.test.ts', 10), file('src/b.ts', 25), file('src/c.ts', 25)]);
  const parts = reviewParts(big, 50000, 4);
  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) {
    expect(reviewBytes(part)).toBeLessThanOrEqual(50000);
    expect(part.part!.total).toBe(parts.length);
    const own = part.changes.map(c => c.path);
    expect([...own, ...part.part!.otherFiles.map(f => f.path)].sort()).toEqual(big.changes.map(c => c.path).sort());
  }
  const withModule = parts.find(p => p.changes.some(c => c.path === 'src/a.ts'))!;
  expect(withModule.changes.map(c => c.path)).toContain('tests/a.test.ts');
  expect(parts.flatMap(p => p.changes.map(c => c.path)).sort()).toEqual(big.changes.map(c => c.path).sort());
});
it('refuses more parts than maxParts and a context that never fits without parts', () => {
  const big = input([file('src/a.ts', 40), file('src/b.ts', 40), file('src/c.ts', 40)]);
  expect(() => reviewParts(big, 50000, 2)).toThrow(partsLimitError);
  expect(() => reviewParts(big, 50000, 1)).toThrow(contextLimitError);
});
it('reviews a file too large for one part by an excerpt that contains every changed line', () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${'y'.repeat(30)}`);
  const huge: ReviewChange = { path: 'src/huge.ts', status: 'modified', patch: '@@ -1500,1 +1500,1 @@\n-old\n+line 1500', content: lines.join('\n') };
  const text = excerpt(huge)!;
  expect(text).toContain('line 1500 '); expect(text).toContain('line 1300 '); expect(text).toContain('line 1700 ');
  expect(text).not.toContain('line 1299 '); expect(text).toContain('[… Zeilen 1–1299 nicht enthalten …]');
  const parts = reviewParts(input([huge, file('src/b.ts', 5)]), 50000, 4);
  expect(parts.flatMap(p => p.changes).find(c => c.path === 'src/huge.ts')!.contentScope).toBe('excerpt');
  expect(excerpt({ ...huge, patch: 'Binary' })).toBeNull();
});
it('approves only when every part approves; any rejection holds for the whole pull request', () => {
  const ok: MergeReview = { decision: 'merge', reason: 'Gut.', findings: [] };
  expect(combineReviews([ok, ok], 2)).toMatchObject({ decision: 'merge', reason: expect.stringContaining('KI-Review in 2 Teilen, alle freigegeben.') });
  const no: MergeReview = { decision: 'request_changes', reason: 'Fehler.', findings: [{ path: 'src/b.ts', severity: 'blocking', explanation: 'Auth fehlt' }] };
  const combined = combineReviews([ok, no], 3);
  expect(combined.decision).toBe('request_changes');
  expect(combined.findings[0]!.explanation).toBe('Teil 2/3: Auth fehlt');
  expect(combined.reason).toContain('die übrigen wurden nicht mehr geprüft');
});

function managerFixture(changes: ReviewChange[], decide: (part: ReviewInput) => MergeReview['decision'] = () => 'merge') {
  const cfg = config(); cfg.merge.enabled = true; cfg.autonomy.overrides.merge_pr = 'allow'; cfg.llm.provider = 'openai';
  cfg.merge.review.maxContextBytes = 50000;
  const f = structuredClone(facts);
  const reviewer = { review: vi.fn(async (part: ReviewInput) => ({ decision: decide(part), reason: 'Geprüft.', findings: [] }) as MergeReview) };
  const api: MergePort = { repository: 'owner/target',
    candidates: vi.fn(async () => [76]), facts: vi.fn(async () => structuredClone(f)),
    context: vi.fn(async current => ({ facts: current, trustedScope: 'Community', trustedInstructions: 'Regeln', changes: structuredClone(changes) })),
    comment: vi.fn(async (_n, body) => { f.comments.push({ id: f.comments.length + 1, body, author: 'github-actions[bot]', createdAt: clock.toISOString() }); }),
    update: vi.fn(async () => f.head), merge: vi.fn(async () => { f.state = 'closed'; f.mergeSha = 'd'.repeat(40); f.mergeActorType = 'Bot'; return f.mergeSha; }),
    dispatch: vi.fn(async () => {}), workflowAvailable: vi.fn(async () => true), canApprove: vi.fn(async () => false) };
  const run = () => new MergeManager(api, cfg, reviewer, 'test').run(structuredClone(new MemoryGitHub().state));
  return { cfg, f, api, reviewer, run };
}
const large = [file('src/a.ts', 30), file('src/b.ts', 30), file('src/c.ts', 30)];
it('reviews a pull request above the limit in parts and merges when all parts approve', async () => {
  const x = managerFixture(large);
  expect((await x.run()).merged).toBe(1);
  expect(x.reviewer.review).toHaveBeenCalledTimes(3);
  expect(x.api.context).toHaveBeenCalledWith(expect.anything(), 60, 50000 * 4, false);
  expect(x.f.comments.some(c => c.body.includes('KI-Review in 3 Teilen, alle freigegeben.'))).toBe(true);
});
it('reviews all parts at the same time and rejects the pull request when one part rejects', async () => {
  let running = 0, peak = 0;
  const x = managerFixture(large, part => part.part!.index === 1 ? 'request_changes' : 'merge');
  const answer = x.reviewer.review.getMockImplementation()!;
  x.reviewer.review.mockImplementation(async (part: ReviewInput) => {
    running++; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, 5)); running--; return answer(part); });
  await x.run();
  expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.reviewer.review.mock.calls.length).toBeGreaterThan(1); expect(peak).toBe(x.reviewer.review.mock.calls.length);
});
it('keeps the rejection with a hint to smaller pull requests above maxParts', async () => {
  const x = managerFixture(large); x.cfg.merge.review.maxParts = 2;
  await x.run();
  expect(x.reviewer.review).not.toHaveBeenCalled(); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('mehr als 2 Teile');
});
it('assesses risk per part and keeps the highest class', async () => {
  const cfg = config(); const risk = { ...cfg.merge.risk, enabled: true };
  const classes = ['low', 'high'] as const; let call = 0;
  const assessor: RiskAssessor = { assess: vi.fn(async () => ({ class: classes[call++]!, reason: 'ok', factors: [] })) };
  const changes = [file('src/a.ts', 1), file('src/b.ts', 1)];
  const record = await classifyRisk(changes, risk, assessor, [[changes[0]!], [changes[1]!]]);
  expect(assessor.assess).toHaveBeenCalledTimes(2); expect(record.class).toBe('high'); expect(record.reason).toContain('Bewertung in 2 Teilen');
});

// Unchanged base files a review asks for (needsFiles): one extra round per head.
function needsFixture(answers: ((part: ReviewInput) => Record<string, unknown>)[], loaded: NonNullable<ReviewInput['baseFiles']> = []) {
  const x = managerFixture([file('src/a.ts', 1)]);
  let call = 0;
  x.reviewer.review.mockImplementation(async (part: ReviewInput) => ({ reason: 'Geprüft.', findings: [], ...answers[Math.min(call++, answers.length - 1)]!(part) }) as MergeReview);
  x.api.baseFiles = vi.fn(async (_f, paths: string[]) => loaded.filter(l => paths.includes(l.path)));
  return x;
}
const asks = (...needsFiles: string[]) => () => ({ decision: 'defer', needsFiles });
it('loads a requested base file and records the second review', async () => {
  const x = needsFixture([asks('supabase/migrations/a.sql'), part => ({ decision: part.baseFiles?.[0]?.content === 'create function' ? 'merge' : 'defer' })],
    [{ path: 'supabase/migrations/a.sql', content: 'create function' }]);
  expect((await x.run()).merged).toBe(1);
  expect(x.reviewer.review).toHaveBeenCalledTimes(2);
  expect(x.api.baseFiles).toHaveBeenCalledWith(expect.anything(), ['supabase/migrations/a.sql'], expect.any(Number));
});
it('refuses a requested path outside the repository but still reviews again', async () => {
  const x = needsFixture([asks('../outside.txt', '/abs/outside.txt', '.git/HEAD'), part => ({ decision: 'merge', reason: JSON.stringify(part.baseFiles) })]);
  await x.run();
  expect(x.api.baseFiles).toHaveBeenCalledWith(expect.anything(), [], expect.any(Number));
  const second = x.reviewer.review.mock.calls[1]![0];
  expect(second.baseFiles).toHaveLength(3); expect(second.baseFiles!.every(b => b.content === null && b.refused)).toBe(true);
});
it('defers with the reason per missing file when the review keeps asking for a file that cannot be delivered', async () => {
  const x = needsFixture([asks('a.sql'), asks('a.sql', 'b.sql')], [{ path: 'a.sql', content: 'x' }]);
  await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(3); expect(x.api.merge).not.toHaveBeenCalled();
  // a.sql was delivered: only the still missing b.sql is named, with its reason (#668); marked as technical.
  expect(x.f.comments.some(c => c.body.includes('review-incomplete:') && c.body.includes('nicht bereitgestellt werden konnten: b.sql (nicht verfügbar).'))).toBe(true);
});
it('loads a second file requested only in round two and ends without deferral', async () => {
  const x = needsFixture([asks('a.sql'), asks('a.sql', 'b.sql'), part => ({ decision: part.baseFiles?.length === 2 ? 'merge' : 'defer' })],
    [{ path: 'a.sql', content: 'x' }, { path: 'b.sql', content: 'y' }]);
  expect((await x.run()).merged).toBe(1);
  expect(x.reviewer.review).toHaveBeenCalledTimes(3);
});
it('stops at the round limit and names it per file', async () => {
  const names = ['a', 'b', 'c', 'd', 'e'].map(n => `${n}.sql`);
  const x = needsFixture([asks(names[0]!), asks(names[0]!, names[1]!), asks(names[0]!, names[1]!, names[2]!), asks(...names)],
    names.map(path => ({ path, content: 'x' })));
  await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(4); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('d.sql (Obergrenze der Nachladerunden erreicht), e.sql (Obergrenze der Nachladerunden erreicht)'))).toBe(true);
});
it('defers as incomplete when a delivered file leaves no room in the review parts, never merging without it', async () => {
  const x = needsFixture([() => ({ decision: 'merge', needsFiles: ['big.sql'] })], [{ path: 'big.sql', content: 'x'.repeat(300000) }]);
  await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('review-incomplete:') && c.body.includes('big.sql (kein Platz in den Review-Teilen)'))).toBe(true);
});
it('loads at most maxNeedsFiles files in all rounds and names the rest', async () => {
  const names = Array.from({ length: 11 }, (_, i) => `f${i}.sql`);
  const x = needsFixture([asks(...names.slice(0, 10)), asks(...names.slice(1))], names.map(path => ({ path, content: 'x' })));
  await x.run();
  expect(x.api.baseFiles).toHaveBeenCalledTimes(1); expect(x.reviewer.review).toHaveBeenCalledTimes(2); expect(x.api.merge).not.toHaveBeenCalled();
  expect(x.f.comments.some(c => c.body.includes('review-incomplete:') && c.body.includes('f10.sql (Obergrenze der Nachladerunden erreicht)'))).toBe(true);
});
it('does not defer because a delivered file is asked for again (#664): the review decides', async () => {
  const x = needsFixture([asks('a.sql'), () => ({ decision: 'merge', needsFiles: ['a.sql'] })], [{ path: 'a.sql', content: 'x' }]);
  expect((await x.run()).merged).toBe(1);
  expect(x.f.comments.some(c => c.body.includes('Eine zweite Runde pro Head'))).toBe(false);
});
it('reaches every part of round two with the requested base file, through the manager (#668)', async () => {
  const x = managerFixture(large);
  x.reviewer.review.mockImplementation(async (part: ReviewInput) => {
    if (!part.baseFiles?.length) return { decision: 'defer', reason: 'Datei fehlt.', findings: [], needsFiles: ['a.sql'] } as MergeReview;
    return { decision: 'merge', reason: 'Geprüft.', findings: [] } as MergeReview; });
  x.api.baseFiles = vi.fn(async () => [{ path: 'a.sql', content: 'x' }]);
  expect((await x.run()).merged).toBe(1);
  const calls = x.reviewer.review.mock.calls.map(c => c[0]);
  const second = calls.slice(3);
  expect(second.length).toBe(3);
  for (const part of second) expect(part.baseFiles).toEqual([{ path: 'a.sql', content: 'x' }]);
});
it('does not load files when the review also has a blocking finding', async () => {
  const x = needsFixture([() => ({ decision: 'defer', needsFiles: ['a.sql'], findings: [{ path: 'src/a.ts', severity: 'blocking', explanation: 'kaputt' }] })]);
  await x.run();
  expect(x.reviewer.review).toHaveBeenCalledTimes(1); expect(x.api.baseFiles).not.toHaveBeenCalled();
});

// The path list of the base commit (#1080).
it('gives the review the paths of the base commit, also in the round with requested files', async () => {
  const x = needsFixture([asks('a.sql'), () => ({ decision: 'merge' })], [{ path: 'a.sql', content: 'x' }]);
  x.api.basePaths = vi.fn(async () => ['a.sql', 'src/a.ts']);
  expect((await x.run()).merged).toBe(1);
  expect(x.api.basePaths).toHaveBeenCalledTimes(1);
  for (const [part] of x.reviewer.review.mock.calls) expect(part.basePaths).toEqual(['a.sql', 'src/a.ts']);
});
it.each([
  ['the list is too large', async () => Array.from({ length: 3000 }, (_, i) => `src/generated/file-${i}.ts`)],
  ['GitHub cuts the list off', async () => null],
  ['loading the list fails', async (): Promise<string[]> => { throw new Error('unavailable'); }]
])('reviews without the path list when %s', async (_name, load) => {
  const x = managerFixture([file('src/a.ts', 1)]); x.api.basePaths = vi.fn(load);
  expect((await x.run()).merged).toBe(1);
  expect(x.reviewer.review).toHaveBeenCalledTimes(1);
  expect(x.reviewer.review.mock.calls[0]![0]).not.toHaveProperty('basePaths');
});
it('adds the path list to every part only while it changes nothing else about the parts', () => {
  const big = input(large);
  const listed = reviewPartsWithPaths(big, ['src/a.ts'], 50000, 4);
  expect(listed).toHaveLength(reviewParts(big, 50000, 4).length);
  for (const part of listed) { expect(part.basePaths).toEqual(['src/a.ts']); expect(reviewBytes(part)).toBeLessThanOrEqual(50000); }
  expect(reviewPartsWithPaths(big, ['p'.repeat(25000)], 50000, 4)).toEqual(reviewParts(big, 50000, 4));
  const whole = input([file('src/a.ts', 40)]);
  expect(reviewPartsWithPaths(whole, ['p'.repeat(15000)], 50000, 4)).toEqual([whole]);
});
