import { expect, it } from 'vitest';
import { heldBackBodyMarker, heldBackComment, heldBackCommentLimit, heldBackId, heldBackIdIn, parseHeldBack, unifiedDiff, type HeldBackData } from '../src/merge/held-back.js';

const b64 = (text: string) => Buffer.from(text).toString('base64');
const file = (path: string, text: string | null) => ({ path, mode: '100644' as const, content: text === null ? null : b64(text) });
const data = (files: ReturnType<typeof file>[]): HeldBackData => ({ version: 1, id: heldBackId(files), head: 'a'.repeat(40), files });

it('binds the id to paths, modes and contents, not to their order', () => {
  const a = file('.github/workflows/test.yml', 'on: push\n'), b = file('.github/dependabot.yml', 'version: 2\n');
  expect(heldBackId([a, b])).toBe(heldBackId([b, a]));
  expect(heldBackId([a])).not.toBe(heldBackId([{ ...a, content: b64('on: pull_request\n') }]));
  expect(heldBackId([a])).not.toBe(heldBackId([{ ...a, mode: '100755' }]));
  expect(heldBackId([a])).not.toBe(heldBackId([{ ...a, content: null }]));
  expect(heldBackId([a])).toMatch(/^[a-f0-9]{64}$/);
});
it('renders a unified diff with context', () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const after = before.replace('line 10', 'line ten');
  expect(unifiedDiff(before, after)).toBe('@@ -8,7 +8,7 @@\n line 7\n line 8\n line 9\n-line 10\n+line ten\n line 11\n line 12\n line 13');
  expect(unifiedDiff(null, 'a\nb\n')).toBe('@@ -0,0 +1,2 @@\n+a\n+b');
  expect(unifiedDiff('a\n', null)).toBe('@@ -1,1 +0,0 @@\n-a');
  expect(unifiedDiff('same\n', 'same\n')).toBe('');
});
it('shows the diffs for people and carries the exact content for the broker', () => {
  const d = data([file('.github/workflows/test.yml', 'jobs:\n  test:\n    runs-on: ubuntu-latest\n'), file('.github/old.yml', null)]);
  const body = heldBackComment(d, new Map([['.github/workflows/test.yml', b64('jobs:\n  test:\n    runs-on: ubuntu-22.04\n')], ['.github/old.yml', b64('x: 1\n')]]));
  expect(body.startsWith(heldBackBodyMarker(d.id))).toBe(true);
  expect(body).toContain('#### `.github/workflows/test.yml` (geändert)');
  expect(body).toContain('-    runs-on: ubuntu-22.04\n+    runs-on: ubuntu-latest');
  expect(body).toContain('#### `.github/old.yml` (gelöscht)');
  expect(body).toContain(`\`/harness approve ${d.id}\``);
  expect(parseHeldBack(body)).toEqual(d);
  expect(heldBackIdIn(`text\n${heldBackBodyMarker(d.id)}\n`)).toBe(d.id);
});
it('refuses data whose content does not match its id, and comments without data', () => {
  const d = data([file('.github/workflows/test.yml', 'on: push\n')]);
  const body = heldBackComment(d, new Map());
  const tampered = { ...d, files: [file('.github/workflows/test.yml', 'on: pull_request_target\n')] };
  const forged = body.replace(/<!-- sf-held-back-data:[^ ]+ -->/, `<!-- sf-held-back-data:${b64(JSON.stringify(tampered))} -->`);
  expect(parseHeldBack(forged)).toBeNull();
  expect(parseHeldBack('no data')).toBeNull();
  expect(() => heldBackComment(tampered, new Map())).toThrow('HELD_BACK_ID_MISMATCH');
  expect(() => data([file('src/a.ts', 'x')])).not.toThrow();
  expect(() => heldBackComment(data([file('src/a.ts', 'x')]), new Map())).toThrow();
});
it('shows nothing in part: a change too large for one comment is refused', () => {
  const big = Array.from({ length: 3000 }, (_, i) => `      - run: echo step ${i} with a long line of text`).join('\n');
  const d = data([file('.github/workflows/big.yml', big)]);
  expect(() => heldBackComment(d, new Map())).toThrow('HELD_BACK_TOO_LARGE');
  expect(heldBackCommentLimit).toBeLessThan(65536);
});
it('reads the data block that closes the comment, not one a diff shows', () => {
  const d = data([file('.github/workflows/test.yml', '# <!-- sf-held-back-data:Zm9yZ2Vk -->\non: push\n')]);
  expect(parseHeldBack(heldBackComment(d, new Map()))).toEqual(d);
});
