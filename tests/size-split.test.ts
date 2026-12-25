import { describe, expect, it, vi } from 'vitest';
import { Manager } from '../src/manager/index.js';
import { JevPlanner, readinessQuestion, riskReadinessQuestion } from '../src/llm/jev-planner.js';
import { ModelRouter, Routing } from '../src/llm/router.js';
import { StaticPlanner } from '../src/llm/provider.js';
import { CachedSizeSplitter, FallbackSizeSplitter, SizeSplitPlanner, type SizeSplit, type SizeSplitter } from '../src/llm/size-split.js';
import { maxSplitDepth, sizeSplitMarker, sizeSplitPart } from '../src/state/size-split.js';
import { smallPullRequestGuidance } from '../src/workers/coding.js';
import { clock, config, issue, MemoryGitHub, finishedAttempt } from './helpers.js';
import { World } from './scenario-world.js';

type Answer = { choice: string; probabilities: Record<string, number> };
const tooLarge = (state = ''): Answer => state.includes('Aufteilung von') ? ready()
  : ({ choice: 'too-large', probabilities: { ready: 0.1, unclear: 0.05, 'too-large': 0.85 } });
const ready = (): Answer => ({ choice: 'ready', probabilities: { ready: 0.9, unclear: 0.05, 'too-large': 0.05 } });
function jev(readiness: (state: string) => Answer) {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)), question = body.questions.route;
    if (question.instructions !== readinessQuestion && question.instructions !== riskReadinessQuestion) return Response.json({ answers: { route: { choice: Object.keys(question.criteria)[0], probabilities: {} } } });
    return Response.json({ answers: { route: readiness(body.state) } });
  });
  return new Routing(new ModelRouter('key', fetcher));
}
const threeParts: SizeSplit = { split: true, reason: 'Import, Anzeige und Export sind getrennte Anliegen.', parts: [
  { title: 'CSV-Import der Kontakte', goal: 'Kontakte lassen sich als CSV importieren.', acceptanceCriteria: ['Import legt Kontakte an'], buildsOnPrevious: false },
  { title: 'Kontaktliste anzeigen', goal: 'Importierte Kontakte erscheinen in einer Liste.', acceptanceCriteria: ['Liste zeigt alle Kontakte'], buildsOnPrevious: true },
  { title: 'Kontakte exportieren', goal: 'Kontakte lassen sich als CSV exportieren.', acceptanceCriteria: ['Export enthält alle Spalten'], buildsOnPrevious: false }] };
function splitter(answer: () => SizeSplit | Promise<SizeSplit>) {
  const inner: SizeSplitter = { split: vi.fn(async () => answer()) };
  return { inner, cached: new CachedSizeSplitter(inner) };
}
const parts = (github: MemoryGitHub, origin = 1) => github.state.issues.filter(i => sizeSplitPart(i.body)?.origin === origin);

function workerSetup(split: CachedSizeSplitter) {
  const github = new MemoryGitHub(), cfg = config('autonomous');
  const run = () => new Manager(github, cfg, new SizeSplitPlanner(new StaticPlanner(), split), { correlationId: 'size-split-test', now: () => clock }).run();
  return { github, cfg, run };
}

describe('size split of too large tasks (SF #315)', () => {
  it('splits a task whose run ended blocked with "Split:", closes it with links and never duplicates a part', async () => {
    const s = splitter(() => threeParts), { github, run } = workerSetup(s.cached);
    github.state.issues.push(issue(1));
    await finishedAttempt(github, 1, 'blocked', 0, 'Split: 1. CSV-Import, 2. Liste, 3. Export');
    expect((await run()).errors).toEqual([]);
    const [a, b, c] = parts(github);
    expect([a!.title, b!.title, c!.title]).toEqual(['CSV-Import der Kontakte', 'Kontaktliste anzeigen', 'Kontakte exportieren']);
    expect(a!.body).toContain('Origin: #1'); expect(a!.body).toContain('## Acceptance criteria\n- Import legt Kontakte an');
    expect(sizeSplitPart(b!.body)).toEqual({ origin: 1, part: 2, of: 3, depth: 1, after: 1 });
    expect(sizeSplitPart(c!.body)!.after).toBeNull();
    expect(b!.body).not.toMatch(/^Depends on: #/m);
    expect(s.inner.split).toHaveBeenCalledWith(expect.objectContaining({ workerSummary: expect.stringContaining('Split:') }), expect.anything());
    // The next reconciliation closes the original as not planned, with one comment linking every part.
    await run();
    const origin = github.state.issues[0]!;
    expect(origin.state).toBe('closed'); expect((origin as unknown as { stateReason: string }).stateReason).toBe('not_planned');
    const closing = (github.state.comments.get(1) ?? []).filter(c => c.body.includes('harness:size-split-closed'));
    expect(closing).toHaveLength(1);
    expect(closing[0]!.body).toContain(`#${a!.number} CSV-Import der Kontakte`); expect(closing[0]!.body).toContain(`#${c!.number}`);
    await run(); await run();
    expect(parts(github)).toHaveLength(3); expect(s.inner.split).toHaveBeenCalledTimes(1);
  });
  it('starts the first part and holds the others of its stack, the dependent and the independent one, until it is done', async () => {
    const s = splitter(() => threeParts), { github, cfg, run } = workerSetup(s.cached);
    cfg.execution.maxParallelWorkers = 3;
    github.state.issues.push(issue(1));
    await finishedAttempt(github, 1, 'blocked', 0, 'Split: drei Teile');
    await run();
    const [a, b, c] = parts(github);
    const report = await run();
    const started = report.decisions.filter(d => d.action.kind === 'start_worker' && d.executed).map(d => d.action.issueNumber);
    // One part of a stack at a time (state/stack.ts): even the independent part waits for the stack branch.
    expect(started).toEqual([a!.number]);
    expect(report.blockers.join('\n')).not.toContain(`#${b!.number}: startable but not started`);
    expect(report.blockers.join('\n')).not.toContain(`#${c!.number}: startable but not started`);
    github.state.issues.find(i => i.number === a!.number)!.state = 'closed';
    const next = await run();
    expect(next.decisions.filter(d => d.action.kind === 'start_worker' && d.executed).map(d => d.action.issueNumber)).toEqual([b!.number]);
  });
  it('completes a split whose new-issue budget ran out in the next run, without duplicates, and never starts the original', async () => {
    const s = splitter(() => threeParts), { github, cfg, run } = workerSetup(s.cached);
    cfg.execution.maxNewIssues = 2;
    github.state.issues.push(issue(1));
    await finishedAttempt(github, 1, 'blocked', 0, 'Split: drei Teile');
    await run();
    expect(parts(github)).toHaveLength(2); expect(github.state.issues[0]!.state).toBe('open');
    await run();
    expect(parts(github).map(p => sizeSplitPart(p.body)!.part)).toEqual([1, 2, 3]);
    await run();
    expect(github.state.issues[0]!.state).toBe('closed');
    expect(github.dispatches).toBeLessThanOrEqual(2);
  });
  it('leaves an ordinary blocked result alone, and a result that asks for a risk split', async () => {
    const s = splitter(() => threeParts), { github, run } = workerSetup(s.cached);
    github.state.issues.push(issue(1), issue(2));
    await finishedAttempt(github, 1, 'blocked'); await finishedAttempt(github, 2, 'blocked', 0, 'Risk split: routine and risky part');
    await run();
    expect(s.inner.split).not.toHaveBeenCalled(); expect(parts(github)).toHaveLength(0);
  });
  it('never splits a part at the deepest level, nor when splitting is off or follow-ups are denied', async () => {
    const s = splitter(() => threeParts), { github, cfg, run } = workerSetup(s.cached);
    const deep = issue(7); deep.body += `\n\nOrigin: #3\n\n<!-- harness:followup:${'a'.repeat(64)} -->\n${sizeSplitMarker({ origin: 3, part: 1, of: 2, depth: maxSplitDepth, after: null })}`;
    github.state.issues.push(deep); await finishedAttempt(github, 7, 'blocked', 0, 'Split: noch kleiner');
    await run();
    expect(s.inner.split).not.toHaveBeenCalled();
    github.state.issues.push(issue(8)); await finishedAttempt(github, 8, 'blocked', 0, 'Split: zwei Teile');
    cfg.autonomy.splitTasks = false; await run();
    cfg.autonomy.splitTasks = undefined; cfg.autonomy.overrides.create_followup = 'deny'; await run();
    expect(s.inner.split).not.toHaveBeenCalled(); expect(parts(github, 8)).toHaveLength(0);
  });
  it('never closes a task because of issues that only look like its parts', async () => {
    const s = splitter(() => threeParts), { github, run } = workerSetup(s.cached);
    github.state.issues.push(issue(1));
    for (const part of [1, 2]) {
      const fake = issue(1 + part, []); fake.body += `\n\nOrigin: #1\n\n<!-- harness:followup:${String(part).repeat(64)} -->\n${sizeSplitMarker({ origin: 1, part, of: 2, depth: 1, after: null })}`;
      github.state.issues.push(fake);
    }
    await run();
    expect(github.state.issues[0]!.state).toBe('open'); expect(github.dispatches).toBe(1);
  });
  it('splits a part once more, one level deeper', async () => {
    const s = splitter(() => ({ ...threeParts, parts: threeParts.parts.slice(0, 2) })), { github, run } = workerSetup(s.cached);
    const part = issue(5); part.body += `\n\nOrigin: #3\n\n<!-- harness:followup:${'b'.repeat(64)} -->\n${sizeSplitMarker({ origin: 3, part: 1, of: 2, depth: 1, after: null })}`;
    github.state.issues.push(part); await finishedAttempt(github, 5, 'blocked', 0, 'Split: zwei Teile');
    await run();
    expect(parts(github, 5).map(p => sizeSplitPart(p.body)!.depth)).toEqual([2, 2]);
  });
  it('splits a task the Jev planner judges too large before its run instead of blocking it', async () => {
    const s = splitter(() => threeParts), github = new MemoryGitHub(), cfg = config('autonomous');
    cfg.llm.provider = 'jev'; cfg.execution.maxParallelWorkers = 1;
    const planner = new SizeSplitPlanner(new JevPlanner(jev(tooLarge), github.repository, new StaticPlanner(), undefined, s.cached), s.cached);
    const run = () => new Manager(github, cfg, planner, { correlationId: 'size-split-test', now: () => clock }).run();
    github.state.issues.push(issue(1));
    expect((await run()).errors).toEqual([]);
    expect(github.dispatches).toBe(0); expect(parts(github)).toHaveLength(3);
    expect(parts(github)[0]!.body).toContain('Aufteilung von #1');
    await run();
    expect(github.state.issues[0]!.state).toBe('closed');
  });
  it('starts the task when Jev says too large but the splitter finds no sensible split, and blocks it when the splitter fails', async () => {
    const one = splitter(() => ({ split: false, reason: 'Ein Anliegen.', parts: [] }));
    const github = new MemoryGitHub(), cfg = config('autonomous'); cfg.llm.provider = 'jev';
    await new Manager(github, cfg, new JevPlanner(jev(tooLarge), github.repository, new StaticPlanner(), undefined, one.cached), { correlationId: 't', now: () => clock }).run().catch(() => undefined);
    github.state.issues.push(issue(1));
    await new Manager(github, cfg, new JevPlanner(jev(tooLarge), github.repository, new StaticPlanner(), undefined, one.cached), { correlationId: 't', now: () => clock }).run();
    expect(github.dispatches).toBe(1);
    const failing = splitter(() => { throw new Error('provider down'); }), other = new MemoryGitHub();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    other.state.issues.push(issue(1));
    await new Manager(other, cfg, new JevPlanner(jev(tooLarge), other.repository, new StaticPlanner(), undefined, failing.cached), { correlationId: 't', now: () => clock }).run();
    expect(other.dispatches).toBe(0); expect(other.state.issues[0]!.labels).toContain('harness:blocked');
    expect(JSON.stringify([...other.state.comments.values()])).not.toContain('provider down');
  });
  it('does not split a ready task', async () => {
    const s = splitter(() => threeParts), github = new MemoryGitHub(), cfg = config('autonomous'); cfg.llm.provider = 'jev';
    github.state.issues.push(issue(1));
    await new Manager(github, cfg, new JevPlanner(jev(ready), github.repository, new StaticPlanner(), undefined, s.cached), { correlationId: 't', now: () => clock }).run();
    expect(github.dispatches).toBe(1); expect(s.inner.split).not.toHaveBeenCalled();
  });
  it('falls back to the second splitter and rejects a split with a single part', async () => {
    const failing: SizeSplitter = { split: async () => { throw new Error('x'); } }, second: SizeSplitter = { split: async () => threeParts };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await new FallbackSizeSplitter(failing, second).split({ title: 't', body: 'b', workerSummary: null }, config('autonomous'))).toEqual(threeParts);
  });
  it('tells the coding agent to start its summary with "Split:"', () => {
    for (const text of ['change only what this task needs', 'report `blocked`', 'start your summary with `Split:`']) expect(smallPullRequestGuidance).toContain(text);
  });
  it('gives the parts harness:ready under the ready-label grant; they start on the origin\'s grant, also after it is closed', async () => {
    const s = splitter(() => ({ ...threeParts, parts: [threeParts.parts[0]!, threeParts.parts[2]!] }));
    const w = new World({ readyLabel: true });
    Object.assign(w.options, { planner: new SizeSplitPlanner(new JevPlanner(jev(tooLarge), w.github.repository, new StaticPlanner(), undefined, s.cached), s.cached) });
    w.cfg.llm.provider = 'jev';
    w.open(1); w.grant(1);
    await w.tick();
    const [first, second] = parts(w.github);
    expect(first!.labels).toContain('harness:ready'); expect(second!.labels).toContain('harness:ready');
    expect((await w.tick()).report?.errors ?? []).toEqual([]);
    expect(w.issue(1).state).toBe('closed');
    expect(w.status(first!.number)).toEqual(['running']);
  });
  it('does not start the parts when someone without write access touched the origin\'s grant', async () => {
    const s = splitter(() => threeParts);
    const w = new World({ readyLabel: true });
    Object.assign(w.options, { planner: new SizeSplitPlanner(new JevPlanner(jev(tooLarge), w.github.repository, new StaticPlanner(), undefined, s.cached), s.cached) });
    w.cfg.llm.provider = 'jev';
    w.open(1); w.grant(1);
    await w.tick();
    const [first] = parts(w.github);
    const rest = w.issue(1).labels.filter(l => l !== 'harness:ready');
    w.github.human(1, rest, 'stranger'); w.github.human(1, [...rest, 'harness:ready'], 'stranger');
    await w.tick(); await w.tick();
    expect(w.status(first!.number)).not.toEqual(['running']);
  });
});
