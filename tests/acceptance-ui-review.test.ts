import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import { serviceRequestSchema, serviceResponseSchema, uiReviewAnswerSchema } from '../src/acceptance/contract.js';
import { acceptanceRun, buildPrompt, claudeArgs, mcpArgs, systemPromptFor, uiReviewSystemPrompt } from '../src/acceptance/service.js';
import { AcceptanceRunner, type AcceptancePort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';
import type { ProcessRunner } from '../src/llm/claude-code.js';

const yaml = (roles: string, kind = 'ui-review') => `version: 1\nfactory:\n  scope: test\nacceptance:\n  url: https://app.example.test\n  login: { usernameEnv: SF_ACCEPTANCE_1_USERNAME, passwordEnv: SF_ACCEPTANCE_1_PASSWORD }\n  maxTasksPerDay: 5\n  roles:\n    - { kind: ${kind}, ${roles} }\n`;
const role = 'weekday: friday, maxMinutes: 30, maxCostUsd: 3';

describe('ui-review: configuration', () => {
  it('accepts the fields of bug-hunt plus browsers and viewports', () => {
    expect(loadConfig(yaml(role)).acceptance!.roles).toEqual([{ kind: 'ui-review', weekday: 'friday', maxMinutes: 30, maxCostUsd: 3 }]);
    expect(loadConfig(yaml(`${role}, model: claude-sonnet-5-5, reasoningEffort: medium, notes: Hinweis, browsers: [firefox, webkit], viewports: [390, 1280]`)).acceptance!.roles).toEqual([
      { kind: 'ui-review', weekday: 'friday', maxMinutes: 30, maxCostUsd: 3, model: 'claude-sonnet-5-5', reasoningEffort: 'medium', notes: 'Hinweis', browsers: ['firefox', 'webkit'], viewports: [390, 1280] }]);
  });
  it('rejects unknown browsers, empty or duplicate lists and absurd widths', () => {
    for (const extra of ['browsers: [safari]', 'browsers: []', 'browsers: [webkit, webkit]', 'viewports: []', 'viewports: [10]', 'viewports: [390, 390]', 'viewports: [12.5]', 'extra: 1']) expect(() => loadConfig(yaml(`${role}, ${extra}`)), extra).toThrow();
  });
  it('does not allow browsers on a bug-hunt role', () => {
    expect(() => loadConfig(yaml(`${role}, browsers: [webkit]`, 'bug-hunt'))).toThrow();
  });
});

const base = { runId: '20261211-1-ui-pruefung-abcd1234', repositoryId: 1, url: 'https://app.example.test', usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD', role: 'ui-review', maxCostUsd: 3, timeoutMs: 30 * 60000 };
const defect = (over: Record<string, unknown> = {}) => ({ title: 'Menü überlappt Inhalt', browser: 'webkit', width: 390, steps: ['Startseite öffnen'], observed: 'Menü überdeckt Text', expected: 'Kein Überlapp', evidenceFiles: ['webkit-390-start.png'], acceptanceCriteria: ['Kein Überlapp bei 390 px'], ...over });
const suggestion = (over: Record<string, unknown> = {}) => ({ title: 'Kontrast der Links erhöhen', rationale: 'Grau auf Weiß ist schwer lesbar', evidenceFiles: ['chromium-1280-start.png'], ...over });

describe('ui-review: schemas', () => {
  it('limits the answer to 5 defects and 5 suggestions and checks every field', () => {
    const ok = (defects: unknown[], suggestions: unknown[]) => uiReviewAnswerSchema.safeParse({ summary: 's', defects, suggestions }).success;
    expect(ok([], [])).toBe(true);
    expect(ok(Array(5).fill(defect()), Array(5).fill(suggestion()))).toBe(true);
    expect(ok(Array(6).fill(defect()), [])).toBe(false);
    expect(ok([], Array(6).fill(suggestion()))).toBe(false);
    for (const bad of [{ browser: 'ie' }, { width: 50 }, { steps: [] }, { acceptanceCriteria: [] }, { extra: 1 }, { title: '' }]) expect(ok([defect(bad)], []), JSON.stringify(bad)).toBe(false);
    expect(ok([], [suggestion({ rationale: '' })])).toBe(false);
  });
  it('accepts the request and the response of the role, and only for this role', () => {
    expect(serviceRequestSchema.safeParse({ ...base, browsers: ['firefox'], viewports: [390], known: ['a'] }).success).toBe(true);
    expect(serviceRequestSchema.safeParse(base).success).toBe(true);
    for (const bad of [{ logins: [] }, { source: { repository: 'o/r', sha: 'a'.repeat(40) } }, { database: { urlEnv: 'SF_ACCEPTANCE_1_DATABASE_URL', schemas: ['public'] } }, { browsers: ['safari'] }]) expect(serviceRequestSchema.safeParse({ ...base, ...bad }).success).toBe(false);
    expect(serviceRequestSchema.safeParse({ ...base, role: 'bug-hunt', browsers: ['firefox'] }).success).toBe(false);
    expect(serviceResponseSchema.safeParse({ status: 'ui-review', costUsd: 1, files: [], answer: { summary: 's', defects: [], suggestions: [] } }).success).toBe(true);
  });
});

describe('ui-review: browser configuration of the service', () => {
  const env = { SF_ACCEPTANCE_1_USERNAME: 'placeholder-user', SF_ACCEPTANCE_1_PASSWORD: 'placeholder-pass' };
  const play = async (over: Record<string, unknown>) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'acc-data-'));
    const seen: { args: string[]; servers: Record<string, { args: string[] }> }[] = [];
    const run: ProcessRunner = async (_cmd, args) => {
      const fs = await import('node:fs/promises');
      seen.push({ args, servers: JSON.parse(await fs.readFile(args[args.indexOf('--mcp-config') + 1]!, 'utf8')).mcpServers });
      return { code: 0, stdout: JSON.stringify({ is_error: false, subtype: 'success', total_cost_usd: 0.5, structured_output: { summary: 's', defects: [defect()], suggestions: [suggestion()] } }) };
    };
    const response = await acceptanceRun({ dataDir, claudeBin: '/claude', mcpCommand: ['node', '/mcp.js'], credentials: [{ ANTHROPIC_API_KEY: 'test-key' }], env, run }, serviceRequestSchema.parse({ ...base, ...over }));
    return { response, seen: seen[0]!, dataDir };
  };
  it('starts the browser server with the given engine, default chromium', () => {
    expect(mcpArgs('https://a.test', '/out', '/s')).toContain('chromium');
    const args = mcpArgs('https://a.test', '/out', '/s', 'webkit');
    expect(args[args.indexOf('--browser') + 1]).toBe('webkit');
    expect(args[args.indexOf('--allowed-origins') + 1]).toBe('https://a.test');
  });
  it('allows the tools of each browser server and forbids file upload on each', () => {
    const args = claudeArgs({ schema: '{}', systemFile: 's', mcpConfig: 'm', budgetUsd: 1, browsers: ['firefox', 'webkit'] });
    expect(args).toContain('mcp__playwright-firefox'); expect(args).toContain('mcp__playwright-webkit'); expect(args).not.toContain('mcp__playwright');
    expect(args).toContain('mcp__playwright-firefox__browser_file_upload'); expect(args).toContain('mcp__playwright-webkit__browser_file_upload');
  });
  it('has the briefing: matrix, proof, limits, read only', () => {
    expect(systemPromptFor({ role: 'ui-review' })).toBe(uiReviewSystemPrompt);
    for (const part of ['browser_resize', 'horizontal scrolling', 'At most 5 defects and 5 suggestions', 'Read only', 'known reports', 'readability, spacing, consistency, contrast']) expect(uiReviewSystemPrompt).toContain(part);
    const prompt = buildPrompt(serviceRequestSchema.parse({ ...base, browsers: ['firefox'], viewports: [390, 1280] }));
    expect(prompt).toContain('firefox (mcp__playwright-firefox)'); expect(prompt).toContain('Widths in px: 390, 1280');
    expect(buildPrompt(serviceRequestSchema.parse(base))).toContain('chromium (mcp__playwright-chromium), firefox (mcp__playwright-firefox), webkit (mcp__playwright-webkit)');
    expect(buildPrompt(serviceRequestSchema.parse(base))).toContain('Widths in px: 390, 768, 1280');
  });
  it('gives each browser its own server with the same origin lock, own output directory, and Sonnet medium by default', async () => {
    const { response, seen, dataDir } = await play({ api: { baseUrl: 'https://api.example.test' } });
    expect(response.status).toBe('ui-review');
    expect(Object.keys(seen.servers)).toEqual(['playwright-chromium', 'playwright-firefox', 'playwright-webkit', 'api']);
    for (const b of ['chromium', 'firefox', 'webkit']) {
      const a = seen.servers[`playwright-${b}`]!.args;
      expect(a[a.indexOf('--browser') + 1]).toBe(b);
      expect(a[a.indexOf('--allowed-origins') + 1]).toBe('https://app.example.test;https://api.example.test');
      expect(a[a.indexOf('--output-dir') + 1]).toBe(join(dataDir, base.runId, b));
      expect(a).toContain('--save-trace'); expect(a).toContain('--save-video=1280x720');
    }
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe('claude-sonnet-5-6'); expect(seen.args[seen.args.indexOf('--effort') + 1]).toBe('medium');
  });
  it('starts only the configured engines and honours model and effort', async () => {
    const { seen } = await play({ browsers: ['webkit'], model: 'claude-opus-5-5', reasoningEffort: 'high' });
    expect(Object.keys(seen.servers)).toEqual(['playwright-webkit']);
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe('claude-opus-5-5'); expect(seen.args[seen.args.indexOf('--effort') + 1]).toBe('high');
  });
});

// ---- Trigger and publication ----
const friday = new Date('2026-12-11T05:00:00Z');
const config = { url: 'https://app.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5,
  roles: [{ kind: 'ui-review' as const, weekday: 'friday' as const, maxMinutes: 30, maxCostUsd: 3 }] };
function port(over: Partial<AcceptancePort> = {}, titles: string[] = [], cfg: unknown = config) {
  const issues: { title: string; body: string; labels: string[] }[] = [];
  const full: AcceptancePort = { repository: 'o/letterflow', repositoryId: 1, config: async () => ({ acceptance: cfg as never }), candidates: async () => [], deployed: async () => true, files: async () => [],
    comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async (title, body, labels) => { issues.push({ title, body, labels }); return 900 + issues.length; },
    uiReview: { openIssueTitles: async () => titles }, ...over };
  return { port: full, issues };
}
const answer = (defects: unknown[], suggestions: unknown[], costUsd = 1) => ({ status: 'ui-review', costUsd, files: ['webkit/webkit-390-start.png', 'chromium/chromium-1280-start.png'], answer: { summary: 'Lauf', defects, suggestions } });
async function review(p: AcceptancePort, service: (q: unknown) => Promise<unknown>, now = friday, store?: AcceptanceStore) {
  const s = store ?? new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
  const runner = new AcceptanceRunner({ ports: () => [p], store: s, service: service as never, now: () => now, log: () => {}, monitorUrl: 'https://monitor.example.test/abnahmen' });
  await runner.runDaily();
  return { store: s, runner };
}

describe('ui-review: trigger', () => {
  it('runs once on its weekday, not on other days and not twice in the week; passes the role settings', async () => {
    const seen: Record<string, unknown>[] = [];
    const service = async (q: unknown) => { seen.push(q as Record<string, unknown>); return answer([], []); };
    const cfg = { ...config, notes: 'Testdaten', roles: [{ ...config.roles[0], browsers: ['firefox'], viewports: [390], notes: 'Rolle' }] };
    const { port: p } = port({}, ['UI-Prüfung: Alt'], cfg);
    await review(p, service, new Date('2026-12-10T05:00:00Z'));
    expect(seen).toHaveLength(0);
    const { store } = await review(p, service);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ role: 'ui-review', maxCostUsd: 3, timeoutMs: 30 * 60000, browsers: ['firefox'], viewports: [390], notes: 'Testdaten\n\nRolle', known: ['UI-Prüfung: Alt'] });
    expect(seen[0]).not.toHaveProperty('task'); expect(seen[0]).not.toHaveProperty('model');
    await review(p, service, new Date('2026-12-11T09:00:00Z'), store);
    expect(seen).toHaveLength(1);
  });
  it('shrinks the budget to what is left of the shared day and starts nothing at the limit', async () => {
    const budgets: number[] = [];
    const run = async (spent: number) => {
      const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-')));
      const id = '20261211-9-9-aaaaaaaa';
      await store.create(id);
      await store.write({ id, repository: 'o/other', repositoryId: 9, issue: 9, issueTitle: 't', pullRequest: 9, status: 'completed', outcome: 'passed', day: '2026-12-11', startedAt: friday.toISOString(), finishedAt: friday.toISOString(),
        costUsd: spent, criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, published: { followUp: true, comment: true, label: true } });
      await review(port().port, async q => { budgets.push((q as { maxCostUsd: number }).maxCostUsd); return answer([], []); }, friday, store);
    };
    await run(0); await run(13.5); await run(15);
    expect(budgets).toEqual([3, 1.5]);
  });
  it('does not run without the port, and a limit defers it', async () => {
    let calls = 0;
    await review(port({ uiReview: undefined as never }).port, async () => { calls++; return answer([], []); });
    expect(calls).toBe(0);
    const { store } = await review(port().port, async () => ({ status: 'limit', reason: 'cost', costUsd: 3 }));
    expect((await store.list(1, friday))[0]).toMatchObject({ role: 'ui-review', status: 'deferred', reason: 'cost' });
  });
});

describe('ui-review: publication', () => {
  it('turns a defect into a managed issue and a suggestion into an issue without harness:managed', async () => {
    const { port: p, issues } = port();
    const { store } = await review(p, async () => answer([defect()], [suggestion()]));
    expect(issues).toHaveLength(2);
    expect(issues[0]!.labels).toEqual(['harness:managed', 'sf:ui-pruefung']);
    expect(issues[0]!.title).toBe('UI-Prüfung: Menü überlappt Inhalt');
    expect(issues[0]!.body).toContain('Browser: webkit'); expect(issues[0]!.body).toContain('390 px');
    expect(issues[0]!.body).toContain('https://monitor.example.test/abnahmen/'); expect(issues[0]!.body).toContain('## Acceptance criteria\n\n- Kein Überlapp bei 390 px');
    expect(issues[1]!.labels).toEqual(['sf:ui-vorschlag']);
    expect(issues[1]!.title).toBe('UI-Vorschlag: Kontrast der Links erhöhen');
    expect(issues[1]!.body).toContain('Grau auf Weiß'); expect(issues[1]!.body).not.toContain('## Acceptance criteria');
    const [record] = await store.list(1, friday);
    expect(record).toMatchObject({ role: 'ui-review', status: 'completed', findings: [{ published: 'issue', reference: '901', browser: 'webkit', width: 390, files: ['webkit__webkit-390-start.png'] }], suggestions: [{ published: 'issue', reference: '902' }] });
  });
  it('does not report what open issues with these labels already say, nor the same title twice', async () => {
    const { port: p, issues } = port({}, ['UI-Prüfung: Menü überlappt Inhalt', 'UI-Vorschlag: Kontrast der Links erhöhen']);
    const { store } = await review(p, async () => answer([defect(), defect({ title: 'Neuer Fehler' }), defect({ title: 'Neuer Fehler!' })], [suggestion()]));
    expect(issues.map(i => i.title)).toEqual(['UI-Prüfung: Neuer Fehler']);
    expect((await store.list(1, friday))[0]!.findings!.map(f => f.published)).toEqual(['duplicate', 'issue', 'duplicate']);
  });
  it('finishes unpublished reports later without a new run, and lists the run with its role', async () => {
    let fail = true;
    const h = port({}, []);
    const failing = { ...h.port, createIssue: async (t: string, b: string, l: string[]) => { if (fail) throw new Error('boom'); return h.port.createIssue(t, b, l); } };
    const { store, runner } = await review(failing, async () => answer([defect()], [suggestion()]));
    expect((await store.list(1, friday))[0]!.findings![0]!.published).toBe('pending');
    fail = false;
    const [record] = await store.list(1, friday);
    await runner.publishUiReview(failing, record!);
    expect(h.issues).toHaveLength(2);
    const [listed] = await runner.list(1);
    expect(listed).toMatchObject({ role: 'ui-review', issue: { number: 0, title: 'UI-Prüfung' }, findings: [{ title: 'Menü überlappt Inhalt', browser: 'webkit', width: 390 }], suggestions: [{ title: 'Kontrast der Links erhöhen' }] });
  });
});
