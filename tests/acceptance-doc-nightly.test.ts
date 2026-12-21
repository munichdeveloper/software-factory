import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import type { DocsConfig } from '../src/config/index.js';
import type { ServiceRequest, ServiceResponse } from '../src/acceptance/contract.js';
import { AcceptanceRunner } from '../src/runtime/acceptance.js';
import type { AcceptancePort, DocsPort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';
import { isDocLoop, touchesDocument, type MergedPullRequest } from '../src/runtime/docs-prefilter.js';
import type { DocsAsset } from '../src/config/index.js';

const base = 'version: 1\nfactory:\n  scope: test\n';
const docsYaml = (extra = '') => `${base}docs:\n  onMerge: true\n  nightly: true\n  maxCostUsd: 3\n  assets:\n    - id: handbuch\n      kind: manual\n      path: docs/handbuch\n      repository: o/code-doku\n      audience: Betreiber\n      covers: ['src/**']\n${extra}`;

describe('docs: configuration', () => {
  it('has no docs block and no default without it', () => { expect(loadConfig(base).docs).toBeUndefined(); });
  it('accepts the example and rejects invalid blocks', () => {
    expect(loadConfig(docsYaml()).docs?.assets[0]).toEqual({ id: 'handbuch', kind: 'manual', path: 'docs/handbuch', repository: 'o/code-doku', audience: 'Betreiber', covers: ['src/**'] });
    expect(() => loadConfig(docsYaml('  extra: 1\n'))).toThrow();
    expect(() => loadConfig(docsYaml().replace('maxCostUsd: 3', 'maxCostUsd: 5.5'))).toThrow();
    expect(() => loadConfig(docsYaml().replace('kind: manual', 'kind: wiki'))).toThrow();
    expect(() => loadConfig(docsYaml().replace('repository: o/code-doku', 'repository: nope'))).toThrow();
    expect(() => loadConfig(`${base}docs:\n  onMerge: true\n  nightly: true\n  maxCostUsd: 3\n  assets: []\n`)).toThrow();
    expect(() => loadConfig(docsYaml().replace('nightly: true', ''))).toThrow();
    const many = Array.from({ length: 11 }, (_, i) => `    - { id: d${i}, kind: readme, audience: x }`).join('\n');
    expect(() => loadConfig(`${base}docs:\n  onMerge: false\n  nightly: true\n  maxCostUsd: 1\n  assets:\n${many}\n`)).toThrow();
    expect(() => loadConfig(`${base}docs:\n  onMerge: false\n  nightly: true\n  maxCostUsd: 1\n  assets:\n    - { id: a, kind: readme, audience: x }\n    - { id: a, kind: spec, audience: y }\n`)).toThrow();
    expect(loadConfig(`${base}docs:\n  onMerge: false\n  nightly: false\n  maxCostUsd: 1\n  assets:\n    - { id: a, kind: readme, audience: x }\n`).docs?.assets[0]).toEqual({ id: 'a', kind: 'readme', audience: 'x' });
  });
});

const docs = (over: Partial<DocsConfig> = {}): DocsConfig => ({ onMerge: false, nightly: true, maxCostUsd: 3, assets: [{ id: 'handbuch', kind: 'manual', path: 'docs/handbuch', repository: 'o/code-doku', audience: 'Betreiber' }], ...over });
const deviation = (title: string) => ({ title, codeRef: 'src/a.ts:1', docRef: 'Abschnitt 2', observed: 'obs', expected: 'exp' });
const answer = (status: 'up-to-date' | 'drift' | 'missing', deviations: ReturnType<typeof deviation>[] = [], cost = 0.5): ServiceResponse =>
  ({ status: 'doc-check', costUsd: cost, files: [], answer: { status, summary: 'Zusammenfassung', deviations, ...(status === 'missing' ? { outline: ['Einleitung', 'Betrieb'] } : {}) } });

function setup(opts: { docs?: DocsConfig; shas?: { code: string; doc: string }; openIssues?: { number: number; title: string; body: string }[]; archive?: DocsPort['archive'] } = {}) {
  const state = { shas: opts.shas ?? { code: 'a'.repeat(40), doc: 'b'.repeat(40) }, now: new Date('2026-12-16T01:30:00Z') };
  const calls = { issues: [] as { repository: string; title: string; body: string; labels: string[] }[], ops: [] as { title: string; body: string; labels: string[] }[], archives: [] as { repository: string; sha: string; dest: string }[] };
  const docsPort: DocsPort = {
    head: async repository => repository === 'o/code' ? state.shas.code : state.shas.doc,
    archive: opts.archive ?? (async (repository, sha, dest) => { calls.archives.push({ repository, sha, dest }); return { status: 'loaded', files: 1, bytes: 1 }; }),
    openIssues: async () => opts.openIssues ?? [], openPullRequests: async () => [{ number: 7, title: 'Doku handbuch', body: '', diff: '+x' }, { number: 8, title: 'Anderes', body: '', diff: '+y' }],
    createIssue: async (repository, title, body, labels) => { calls.issues.push({ repository, title, body, labels }); return 500 + calls.issues.length; }
  };
  const port: AcceptancePort = { repository: 'o/code', repositoryId: 1, docs: docsPort, config: async () => ({ docs: opts.docs ?? docs() }),
    candidates: async () => [], deployed: async () => true, files: async () => [], comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {},
    createIssue: async (title, body, labels) => { calls.ops.push({ title, body, labels }); return 900; } };
  return { state, calls, port };
}
async function runnerFor(port: AcceptancePort, state: { now: Date }, service: (r: ServiceRequest) => Promise<unknown>) {
  const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'doc-')));
  const requests: ServiceRequest[] = [];
  const runner = new AcceptanceRunner({ ports: () => [port], store, service: async r => { requests.push(r); return service(r); }, now: () => state.now, log: () => {} });
  return { runner, store, requests };
}

describe('doc-check nightly', () => {
  it('does nothing without docs.nightly', async () => {
    const { port, state } = setup({ docs: docs({ nightly: false }) });
    const { runner, requests, store } = await runnerFor(port, state, async () => answer('up-to-date'));
    await runner.runDocsNightly();
    expect(requests).toHaveLength(0); expect(await store.list(3, state.now)).toHaveLength(0);
  });

  it('checks a document once per Berlin day and again only after a change', async () => {
    const { port, state } = setup();
    const { runner, requests } = await runnerFor(port, state, async () => answer('up-to-date'));
    await runner.runDocsNightly();
    expect(requests).toHaveLength(1);
    await runner.runDocsNightly(); // same day: no second run
    expect(requests).toHaveLength(1);
    state.now = new Date('2026-12-17T01:30:00Z'); // next day, nothing changed
    await runner.runDocsNightly();
    expect(requests).toHaveLength(1);
    state.shas.doc = 'c'.repeat(40); // documentation repository changed
    await runner.runDocsNightly();
    expect(requests).toHaveLength(2);
    state.now = new Date('2026-12-18T01:30:00Z');
    state.shas.code = 'd'.repeat(40); // code changed
    await runner.runDocsNightly();
    expect(requests).toHaveLength(3);
  });

  it('writes the attempt before the service is called, so a restart starts no second run', async () => {
    const { port, state } = setup();
    let first = true;
    const { runner, store, requests } = await runnerFor(port, state, async () => {
      if (first) { first = false; const seen = await store.list(3, state.now); expect(seen).toHaveLength(1); expect(seen[0]!.status).toBe('running'); expect(seen[0]!.role).toBe('doc-check'); throw new Error('crash'); }
      return answer('up-to-date');
    });
    await runner.runDocsNightly();
    const restarted = new AcceptanceRunner({ ports: () => [port], store, service: async r => { requests.push(r); return answer('up-to-date'); }, now: () => state.now, log: () => {} });
    await restarted.runDocsNightly();
    expect(requests).toHaveLength(1);
  });

  it('hands over archive directories without any token and loads both archives', async () => {
    const { port, state, calls } = setup();
    const { runner, requests } = await runnerFor(port, state, async () => answer('up-to-date'));
    await runner.runDocsNightly();
    expect(calls.archives.map(a => [a.repository, a.sha])).toEqual([['o/code', 'a'.repeat(40)], ['o/code-doku', 'b'.repeat(40)]]);
    const check = requests[0]!.docCheck!;
    expect(check.codeDir).toBe(calls.archives[0]!.dest); expect(check.docDir).toBe(calls.archives[1]!.dest);
    expect(requests[0]!.role).toBe('doc-check');
    expect(JSON.stringify(requests[0]).toLowerCase()).not.toMatch(/token|authorization|ghs_/);
    expect(check.document).toEqual({ id: 'handbuch', kind: 'manual', path: 'docs/handbuch', audience: 'Betreiber' });
  });

  it('uses one archive when code and documentation are the same commit', async () => {
    const { port, state, calls } = setup({ docs: docs({ assets: [{ id: 'readme', kind: 'readme', audience: 'Entwickler' }] }) });
    const { runner, requests } = await runnerFor(port, state, async () => answer('up-to-date'));
    await runner.runDocsNightly();
    expect(calls.archives).toHaveLength(1);
    expect(requests[0]!.docCheck!.codeDir).toBe(requests[0]!.docCheck!.docDir);
    expect(requests[0]!.docCheck!.document.path).toBe('.');
  });

  it('defers without a service call when an archive cannot be loaded', async () => {
    const { port, state } = setup({ archive: async () => ({ status: 'failed', reason: 'source_archive_too_large' }) });
    const { runner, requests, store } = await runnerFor(port, state, async () => answer('up-to-date'));
    await runner.runDocsNightly();
    expect(requests).toHaveLength(0);
    expect((await store.list(3, state.now))[0]).toMatchObject({ status: 'deferred', reason: 'archive-failed', costUsd: 0 });
  });

  it('passes open issues of the Factory and the open pull requests of the document as work in progress', async () => {
    const { port, state } = setup({ openIssues: [{ number: 11, title: 'Doku-Abgleich: handbuch: alt', body: '### Port falsch\n- x' }, { number: 12, title: 'Doku-Abgleich: anderes: x', body: '### y' }] });
    const { runner, requests } = await runnerFor(port, state, async () => answer('up-to-date'));
    await runner.runDocsNightly();
    expect(requests[0]!.docCheck!.inProgress).toEqual({ issues: [{ number: 11, title: 'Doku-Abgleich: handbuch: alt', deviations: ['Port falsch'] }], pullRequests: [{ number: 7, title: 'Doku handbuch', diff: '+x' }] });
  });

  it('creates an issue in the target repository for drift, with labels, criteria and the two lines', async () => {
    const { port, state, calls } = setup();
    const { runner, store } = await runnerFor(port, state, async () => answer('drift', [deviation('Port falsch'), deviation('Befehl fehlt')]));
    await runner.runDocsNightly();
    expect(calls.issues).toHaveLength(1);
    const issue = calls.issues[0]!, [record] = await store.list(3, state.now);
    expect(issue.repository).toBe('o/code-doku');
    expect(issue.title).toBe('Doku-Abgleich: handbuch: Zusammenfassung');
    expect(issue.labels).toEqual(['sf:doku', 'harness:managed']);
    expect(issue.body).toContain('### Port falsch'); expect(issue.body).toContain('Fundstelle Code: src/a.ts:1'); expect(issue.body).toContain('Beobachtet: obs'); expect(issue.body).toContain('Erwartet: exp');
    expect(issue.body).toContain('## Acceptance criteria');
    expect(issue.body.match(/^- (?:Port falsch|Befehl fehlt): /gm)).toHaveLength(2);
    expect(issue.body).toContain(`\nDoku-Prüfung: ${record!.id}\n`);
    expect(issue.body).toContain(`\nCode-Stand: o/code@${'a'.repeat(40)}\n`);
    expect(record).toMatchObject({ status: 'completed', followUpIssue: 501, issue: 0, pullRequest: 0, costUsd: 0.5 });
    expect(record!.docCheck!.deviations.map(d => d.published)).toEqual(['issue', 'issue']);
  });

  it('creates an issue with the outline and the creation criteria for a missing document, and none for up-to-date', async () => {
    const missing = setup();
    await (await runnerFor(missing.port, missing.state, async () => answer('missing'))).runner.runDocsNightly();
    expect(missing.calls.issues).toHaveLength(1);
    expect(missing.calls.issues[0]!.body).toContain('## Gliederung\n\n- Einleitung\n- Betrieb');
    expect(missing.calls.issues[0]!.body).toContain('Das Dokument wird unter `docs/handbuch` angelegt.');
    expect(missing.calls.issues[0]!.body).toContain('nach der oben genannten Gliederung befüllt');
    const fine = setup();
    await (await runnerFor(fine.port, fine.state, async () => answer('up-to-date'))).runner.runDocsNightly();
    expect(fine.calls.issues).toHaveLength(0);
  });

  it('drops deviations that an open sf:doku issue already names and creates no issue when all are duplicates', async () => {
    const open = [{ number: 11, title: 'Doku-Abgleich: handbuch: alt', body: '### Port falsch\n' }];
    const some = setup({ openIssues: open });
    await (await runnerFor(some.port, some.state, async () => answer('drift', [deviation('port  FALSCH'), deviation('Neu'), deviation('Neu')]))).runner.runDocsNightly();
    expect(some.calls.issues).toHaveLength(1);
    expect(some.calls.issues[0]!.body).not.toContain('### port');
    expect(some.calls.issues[0]!.body.match(/^### Neu$/gm)).toHaveLength(1);
    const all = setup({ openIssues: open });
    const r = await runnerFor(all.port, all.state, async () => answer('drift', [deviation('Port falsch')]));
    await r.runner.runDocsNightly();
    expect(all.calls.issues).toHaveLength(0);
    expect((await r.store.list(3, all.state.now))[0]!.docCheck!.deviations[0]!.published).toBe('duplicate');
    const missing = setup({ openIssues: open });
    await (await runnerFor(missing.port, missing.state, async () => answer('missing'))).runner.runDocsNightly();
    expect(missing.calls.issues).toHaveLength(0);
  });

  it('caps the doc-check runs at 5 USD a day, separate from the acceptance cap, and cuts the budget of a run to the rest', async () => {
    const assets = ['a', 'b', 'c'].map(id => ({ id, kind: 'readme' as const, audience: 'x', repository: `o/doc-${id}` }));
    const { port, state } = setup({ docs: docs({ assets, maxCostUsd: 3 }) });
    const { runner, requests, store } = await runnerFor(port, state, async () => answer('up-to-date', [], 2.9));
    await runner.runDocsNightly();
    expect(requests.map(r => r.maxCostUsd)).toEqual([3, 2.1]);
    state.now = new Date("2026-12-16T02:30:00Z");
    await runner.runDocsNightly();
    expect(requests).toHaveLength(2); // 5.8 USD spent: the third document waits for tomorrow
    expect((await store.list(3, state.now)).every(r => r.role === "doc-check")).toBe(true);
  });
});

describe('doc-check nightly: results that are none', () => {
  it('treats a limit as no result and checks again the next night', async () => {
    const { port, state } = setup();
    let limited = true;
    const { runner, requests, store } = await runnerFor(port, state, async () => limited ? { status: 'limit', reason: 'cost', costUsd: 0.3 } : answer('up-to-date'));
    await runner.runDocsNightly();
    expect((await store.list(3, state.now))[0]).toMatchObject({ status: 'deferred', reason: 'cost' });
    limited = false; state.now = new Date('2026-12-17T01:30:00Z');
    await runner.runDocsNightly();
    expect(requests).toHaveLength(2);
  });

  it('creates no issue for an invalid answer, tries again, and opens one sf:ops issue after 3 days', async () => {
    const { port, state, calls } = setup();
    const { runner, requests, store } = await runnerFor(port, state, async () => ({ status: 'invalid', costUsd: 0.2 }));
    for (const day of ['16', '17', '18', '19']) { state.now = new Date(`2026-12-${day}T01:30:00Z`); await runner.runDocsNightly(); }
    expect(requests).toHaveLength(4);
    expect(calls.issues).toHaveLength(0);
    expect(calls.ops).toHaveLength(1);
    expect(calls.ops[0]!.labels).toEqual(['sf:ops']);
    expect(calls.ops[0]!.title).toContain('handbuch');
    expect((await store.list(10, state.now)).map(r => r.status).sort()).toEqual(['escalated', 'invalid', 'invalid', 'invalid']);
  });

  it('stops for the night when the service is unavailable', async () => {
    const { port, state } = setup({ docs: docs({ assets: [{ id: 'a', kind: 'readme', audience: 'x' }, { id: 'b', kind: 'readme', audience: 'x' }] }) });
    const { runner, requests } = await runnerFor(port, state, async () => { throw new Error('down'); });
    await runner.runDocsNightly();
    expect(requests).toHaveLength(1);
  });
});

describe('doc-check in the list', () => {
  it('shows role, document, status, deviations, cost and the created issue', async () => {
    const { port, state } = setup();
    const { runner } = await runnerFor(port, state, async () => answer('drift', [deviation('Port falsch')]));
    await runner.runDocsNightly();
    const [run] = await runner.list(3) as Record<string, unknown>[];
    expect(run).toMatchObject({ role: 'doc-check', issue: { number: 0 }, pullRequest: 0, status: 'completed', costUsd: 0.5, followUpIssue: 501, docStatus: 'drift', document: { id: 'handbuch', kind: 'manual', repository: 'o/code-doku' } });
    expect((run!.deviations as unknown[])[0]).toMatchObject({ title: 'Port falsch', published: 'issue', reference: '501' });
  });
});

describe('doc-check: archive of the GitHub port', () => {
  const tarEntry = (name: string, content: string) => {
    const header = Buffer.alloc(512); header.write(name, 0); header.write('0000644\0', 100); header.write(content.length.toString(8).padStart(11, '0') + '\0', 124); header[156] = 0x30;
    header.write('        ', 148); let sum = 0; for (const b of header) sum += b; header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([header, Buffer.from(content), Buffer.alloc((512 - content.length % 512) % 512)]);
  };
  it('loads the tarball through the App client (no token in the broker code) and unpacks it read-only', async () => {
    const { gzipSync } = await import('node:zlib');
    const { githubAcceptancePort } = await import('../src/runtime/acceptance-github.js');
    const { readFile } = await import('node:fs/promises');
    const asked: unknown[] = [];
    const api = { request: async (route: string, parameters: unknown) => { asked.push([route, parameters]); return { data: new Response(gzipSync(Buffer.concat([tarEntry('repo-sha/docs/a.md', 'hallo'), Buffer.alloc(1024)]))).body }; } };
    const port = githubAcceptancePort({ repositoryId: 1, repository: 'o/code', api: api as never, config: async () => ({}) as never });
    const dest = join(await mkdtemp(join(tmpdir(), 'arch-')), 'code');
    expect(await port.docs!.archive('o/code-doku', 'a'.repeat(40), dest)).toMatchObject({ status: 'loaded', files: 1 });
    expect(await readFile(join(dest, 'docs/a.md'), 'utf8')).toBe('hallo');
    expect(asked[0]).toEqual(['GET /repos/{owner}/{repo}/tarball/{ref}', { owner: 'o', repo: 'code-doku', ref: 'a'.repeat(40), request: { parseSuccessResponseBody: false } }]);
    const failing = githubAcceptancePort({ repositoryId: 1, repository: 'o/code', api: { request: async () => { throw Object.assign(new Error('x'), { status: 404 }); } } as never, config: async () => ({}) as never });
    expect(await failing.docs!.archive('o/code', 'a'.repeat(40), join(dest, 'x'))).toEqual({ status: 'failed', reason: 'http-404', httpStatus: 404, message: 'x' });
    const { removeTree } = await import('../src/acceptance/source.js');
    await removeTree(dest);
  });
});

describe('doc-check on merge', () => {
  const pr = (number: number, files: string[], over: Partial<MergedPullRequest> = {}): MergedPullRequest => ({ number, title: `PR ${number}`, body: 'b', labels: [], mergedAt: '2026-12-16T01:00:00Z', files, ...over });
  const asset = (over: Partial<DocsAsset> = {}): DocsAsset => ({ id: 'handbuch', kind: 'manual', path: 'docs', audience: 'x', ...over });

  it('pre-filters by covers, or by everything outside the document path', () => {
    expect(touchesDocument(asset({ covers: ['src/**'] }), ['src/a/b.ts'], 'o/code')).toBe(true);
    expect(touchesDocument(asset({ covers: ['src/**'] }), ['README.md', 'docs/a.md'], 'o/code')).toBe(false);
    expect(touchesDocument(asset(), ['docs/a.md'], 'o/code')).toBe(false);
    expect(touchesDocument(asset(), ['docs/a.md', 'src/x.ts'], 'o/code')).toBe(true);
    expect(touchesDocument(asset({ repository: 'o/other' }), ['docs/a.md'], 'o/code')).toBe(true);
  });
  it('loop protection: label sf:doku and pure document changes trigger nothing', () => {
    expect(isDocLoop(pr(1, ['src/a.ts'], { labels: ['sf:doku'] }), ['docs'])).toBe(true);
    expect(isDocLoop(pr(1, ['docs/a.md', 'docs/b/c.md']), ['docs'])).toBe(true);
    expect(isDocLoop(pr(1, ['docs/a.md', 'src/a.ts']), ['docs'])).toBe(false);
  });

  function merge(prs: () => MergedPullRequest[], over: Partial<DocsConfig> = {}) {
    const s = setup({ docs: docs({ onMerge: true, nightly: false, assets: [{ id: 'handbuch', kind: 'manual', path: 'docs/handbuch', repository: 'o/code-doku', audience: 'Betreiber', covers: ['src/**'] }], ...over }) });
    s.state.now = new Date('2026-12-16T10:00:00Z');
    s.port.docs!.mergedPullRequests = async since => prs().filter(p => Date.parse(p.mergedAt) > since.getTime());
    return s;
  }

  it('does nothing without onMerge or without a covered change', async () => {
    const a = setup({ docs: docs({ onMerge: false }) });
    a.port.docs!.mergedPullRequests = async () => [pr(1, ['src/a.ts'])];
    const ra = await runnerFor(a.port, a.state, async () => answer('up-to-date'));
    await ra.runner.runDocsOnMerge(); expect(ra.requests).toHaveLength(0);
    const b = merge(() => [pr(1, ['README.md']), pr(2, ['src/a.ts'], { labels: ['sf:doku'] })]);
    const rb = await runnerFor(b.port, b.state, async () => answer('up-to-date'));
    await rb.runner.runDocsOnMerge(); expect(rb.requests).toHaveLength(0);
  });

  it('bundles: one run per hour, later merges come along as recentChanges, open doku items do not block', async () => {
    const list = [pr(1, ['src/a.ts'], { mergedAt: '2026-12-16T09:00:00Z' })];
    const s = merge(() => list);
    s.state.now = new Date('2026-12-16T09:30:00Z');
    const r = await runnerFor(s.port, s.state, async () => answer('up-to-date'));
    await r.runner.runDocsOnMerge();
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]!.docCheck!.recentChanges).toEqual([{ number: 1, title: 'PR 1', body: 'b', files: ['src/a.ts'] }]);
    list.push(pr(2, ['src/b.ts'], { mergedAt: '2026-12-16T09:40:00Z' }), pr(3, ['docs/handbuch/a.md', 'src/c.ts'], { mergedAt: '2026-12-16T09:45:00Z', labels: ['sf:doku'] }));
    s.state.shas.code = 'e'.repeat(40);
    s.state.now = new Date('2026-12-16T09:50:00Z');
    await r.runner.runDocsOnMerge(); // within the hour
    expect(r.requests).toHaveLength(1);
    s.state.now = new Date('2026-12-16T10:35:00Z');
    await r.runner.runDocsOnMerge();
    expect(r.requests).toHaveLength(2);
    expect(r.requests[1]!.docCheck!.recentChanges?.map(c => c.number)).toEqual([2]);
    expect(r.requests[1]!.docCheck!.inProgress?.pullRequests.map(p => p.number)).toEqual([7]);
    const records = await r.store.list(3, s.state.now);
    expect(records.every(x => x.docCheck?.trigger === 'merge')).toBe(true);
    await r.runner.runDocsOnMerge(); // nothing new
    expect(r.requests).toHaveLength(2);
  });

  it('shares the daily cap and does not make up a run stopped by a limit', async () => {
    const list = [pr(1, ['src/a.ts'], { mergedAt: '2026-12-16T09:00:00Z' })];
    const s = merge(() => list);
    s.state.now = new Date('2026-12-16T09:30:00Z');
    const r = await runnerFor(s.port, s.state, async () => ({ status: 'limit', reason: 'cost', costUsd: 1 }));
    await r.runner.runDocsOnMerge();
    expect(r.requests).toHaveLength(1);
    s.state.now = new Date('2026-12-16T11:30:00Z');
    await r.runner.runDocsOnMerge(); // no new merge since the attempt: not repeated
    expect(r.requests).toHaveLength(1);
    // the nightly run is not blocked by the event run of the same day
    const night = setup(); night.state.now = new Date('2026-12-16T20:30:00Z');
    const n = await runnerFor(night.port, night.state, async () => answer('up-to-date'));
    await n.runner.runDocsNightly();
    expect(n.requests).toHaveLength(1);
  });
});
