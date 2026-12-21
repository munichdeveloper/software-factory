import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcceptanceRunner } from '../src/runtime/acceptance.js';
import type { AcceptancePort, DocsPort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';
import { findDocInstallation, BoundRepositories } from '../src/runtime/acceptance-github.js';

const docsConfig = { onMerge: false, nightly: true, maxCostUsd: 3, assets: [{ id: 'handbuch', kind: 'manual' as const, path: 'docs', repository: 'o/doc', audience: 'Betreiber' }] };

async function run(docs: Partial<DocsPort>, repository = 'o/code') {
  const events: Record<string, unknown>[] = [];
  const port = { repository, repositoryId: 1, config: async () => ({ docs: docsConfig }),
    docs: { head: async () => 'a'.repeat(40), archive: async () => ({ status: 'loaded', files: 1, bytes: 1 }), openIssues: async () => [], openPullRequests: async () => [], createIssue: async () => 1, ...docs } } as unknown as AcceptancePort;
  const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'doc-diag-')));
  const runner = new AcceptanceRunner({ ports: () => [port], store, service: async () => { throw new Error('unused'); }, now: () => new Date('2026-12-16T01:30:00Z'), log: e => events.push(e) });
  await runner.runDocsNightly();
  return events;
}

describe('doc-check diagnostics', () => {
  it('logs repository, status, shortened message and client when head fails', async () => {
    const events = await run({ head: async r => { if (r === 'o/doc') throw Object.assign(new Error('Not Found '.repeat(60)), { status: 404 }); return 'a'.repeat(40); }, clientKind: () => 'doc-installation' });
    const event = events.find(e => e.outcome === 'head-unavailable')!;
    expect(event).toMatchObject({ docRepository: 'o/doc', httpStatus: 404, client: 'doc-installation' });
    expect((event.error as string).length).toBe(200);
  });

  it('logs the same fields when the archive download fails', async () => {
    const events = await run({ archive: async () => ({ status: 'failed', reason: 'http-404', httpStatus: 404, message: 'Not Found' }), clientKind: () => 'fallback' });
    expect(events.find(e => e.outcome === 'archive-failed')).toMatchObject({ docRepository: 'o/doc', httpStatus: 404, error: 'Not Found', client: 'fallback' });
  });

  it('reports a fallback client once per run as doc-repository-not-registered', async () => {
    const events = await run({ head: async () => { throw new Error('x'); }, clientKind: () => 'fallback' });
    expect(events.filter(e => e.outcome === 'doc-repository-not-registered')).toEqual([{ repository: 'o/code', role: 'doc-check', outcome: 'doc-repository-not-registered', docRepository: 'o/doc', client: 'fallback' }]);
  });

  it('does not report when the documentation repository has its own client', async () => {
    const events = await run({ clientKind: () => 'doc-installation' });
    expect(events.some(e => e.outcome === 'doc-repository-not-registered')).toBe(false);
  });
});

describe('findDocInstallation', () => {
  const repositories = [{ repository: 'Org/Doc-Repo', githubInstallationId: 5 }, { repository: 'org/noinstall' }];
  it('compares names without case', () => {
    expect(findDocInstallation(repositories, 'org/code', 'org/doc-repo')?.githubInstallationId).toBe(5);
  });
  it('finds nothing for the code repository, missing installations or unknown names', () => {
    expect(findDocInstallation(repositories, 'ORG/DOC-REPO', 'org/doc-repo')).toBeUndefined();
    expect(findDocInstallation(repositories, 'org/code', 'org/noinstall')).toBeUndefined();
    expect(findDocInstallation(repositories, 'org/code', 'org/other')).toBeUndefined();
  });
});

describe('BoundRepositories', () => {
  const item = (repositoryId: number, repository: string, githubInstallationId?: number) => ({ repositoryId, repository, githubInstallationId });

  it('serves a documentation repository that only an SF Manager registration bound, without doc-repository-not-registered', async () => {
    const bound = new BoundRepositories<ReturnType<typeof item>>();
    bound.add(item(1, 'o/code', 3));
    const clientKind = (repository: string) => bound.clientKind('o/code', repository);
    expect(clientKind('o/doc')).toBe('fallback');
    bound.add(item(2, 'O/Doc', 7)); // registered after the broker started
    expect(clientKind('o/doc')).toBe('doc-installation');
    const events = await run({ clientKind });
    expect(events.some(e => e.outcome === 'doc-repository-not-registered')).toBe(false);
  });

  it('reports a fallback while the documentation repository is not bound', async () => {
    const bound = new BoundRepositories<ReturnType<typeof item>>();
    bound.add(item(1, 'o/code', 3));
    const events = await run({ head: async () => { throw new Error('x'); }, clientKind: repository => bound.clientKind('o/code', repository) });
    expect(events.some(e => e.outcome === 'doc-repository-not-registered')).toBe(true);
  });

  it('replaces an earlier entry of the same repository id', () => {
    const bound = new BoundRepositories<ReturnType<typeof item>>();
    bound.add(item(2, 'o/doc', 7));
    bound.add(item(2, 'o/doc', 9));
    expect(bound.docInstallation('o/code', 'o/doc')?.githubInstallationId).toBe(9);
  });
});
