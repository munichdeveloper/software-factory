import { expect, it } from 'vitest';
import { lookupRequest, maxContextFiles, repositoryFileList, sensitivePath } from '../src/merge/repository-context.js';
import type { ReviewInput } from '../src/merge/contract.js';

it('keeps environment, key and credential files away from the review', () => {
  for (const path of ['.env', 'app/.env.production', 'certs/server.pem', 'deploy/id_ed25519', '.npmrc', 'config/secrets/db.yml', 'credentials.json'])
    expect(sensitivePath(path), path).toBe(true);
  for (const path of ['.env.example', 'src/env.ts', 'supabase/migrations/1_init.sql', 'docs/keys.md', 'src/secrets-store.ts'])
    expect(sensitivePath(path), path).toBe(false);
});
it('lists the head paths sorted, without sensitive files, and marks a cut list as truncated', () => {
  expect(repositoryFileList(['b.ts', '.env', 'a.ts'], false)).toEqual({ paths: ['a.ts', 'b.ts'], truncated: false });
  const many = Array.from({ length: 5000 }, (_, i) => `src/module-${String(i).padStart(5, '0')}/index.ts`);
  const list = repositoryFileList(many, false); expect(list.truncated).toBe(true); expect(list.paths.length).toBeLessThan(5000);
});
it('asks for files only for a repository deferral, once, without diff paths and within the file limit', () => {
  const input = { changes: [{ path: 'src/a.ts' }] } as ReviewInput;
  const missing = Array.from({ length: 12 }, (_, i) => ({ path: `./lib/${i}.ts`, reason: '' }));
  const review = { decision: 'defer' as const, reason: 'x', findings: [], deferCause: 'repository' as const, missingContext: [{ path: 'src/a.ts', reason: '' }, ...missing] };
  expect(lookupRequest(review, input)).toEqual(missing.slice(0, maxContextFiles).map((_, i) => `lib/${i}.ts`));
  expect(lookupRequest({ ...review, deferCause: 'human' }, input)).toEqual([]);
  expect(lookupRequest({ ...review, decision: 'request_changes' }, input)).toEqual([]);
  expect(lookupRequest(review, { ...input, repositoryContext: [] })).toEqual([]);
});
