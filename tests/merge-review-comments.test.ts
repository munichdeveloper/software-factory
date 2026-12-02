import { expect, it } from 'vitest';
import { anchorLine, findingMarker, pullRequestReview, reviewMarker, rightLines } from '../src/merge/review-comments.js';
import { locatedReviewSchema, mergeReviewSchema, plainReview, reviewOutputSchema } from '../src/merge/contract.js';
import { z } from 'zod';

const patch = '@@ -1,3 +1,4 @@\n import a from "a";\n-const x = 1;\n+const x = 2;\n+const token = read();\n export { x };\n@@ -20,2 +21,2 @@ function f() {\n-  return a;\n+  return token;\n }';
it('maps the head-version lines a unified diff shows', () => {
  expect([...rightLines(patch)]).toEqual([[1, 'import a from "a";'], [2, 'const x = 2;'], [3, 'const token = read();'], [4, 'export { x };'], [21, '  return token;'], [22, '}']]);
  expect(rightLines('-old\n+new').size).toBe(0);
});
it('anchors a finding by its excerpt first, then by a shown line, else not at all', () => {
  const shown = rightLines(patch);
  expect(anchorLine(shown, 2, 'const token = read();')).toBe(3);
  expect(anchorLine(shown, 22, '  return   token;')).toBe(21);
  expect(anchorLine(shown, 4, 'nicht vorhanden')).toBe(4);
  expect(anchorLine(shown, 10, null)).toBeNull();
  expect(anchorLine(shown, null, null)).toBeNull();
  // Several matches: the one closest to the stated line.
  expect(anchorLine(new Map([[5, 'x();'], [40, 'x();']]), 38, 'x();')).toBe(40);
});
it('places findings with a diff line inline and lists all others in the body, never inline in a lockfile', () => {
  const review = locatedReviewSchema.parse({ decision: 'request_changes', reason: 'Token wird ungeprüft gelesen @team <b>', findings: [
    { path: 'src/a.ts', severity: 'blocking', explanation: 'Token ohne Prüfung', line: 3, excerpt: 'const token = read();' },
    { path: 'src/a.ts', severity: 'warning', explanation: 'Name unklar', line: 99, excerpt: null },
    { path: 'package-lock.json', severity: 'warning', explanation: 'Paket unerwartet', line: 1, excerpt: null },
    { path: 'tests', severity: 'warning', explanation: 'Test fehlt' }] });
  const out = pullRequestReview(review, [{ path: 'src/a.ts', status: 'modified', patch, content: '' },
    { path: 'package-lock.json', status: 'modified', patch: '@@ -1 +1 @@\n+x', content: null, contentScope: 'lockfile' }], 'a'.repeat(40), 'Modell: x');
  expect(out.comments).toEqual([{ path: 'src/a.ts', line: 3, body: expect.stringContaining('Token ohne Prüfung') }]);
  expect(out.comments[0]!.body.startsWith(findingMarker)).toBe(true);
  expect(out.comments[0]!.body).toContain('Blockierend');
  expect(out.body.startsWith(reviewMarker)).toBe(true);
  expect(out.body).toContain('request_changes'); expect(out.body).toContain('@​team &lt;b&gt;');
  expect(out.body).toContain('Befunde ohne Zeile im Diff'); expect(out.body).toContain('Name unklar'); expect(out.body).toContain('Test fehlt');
  expect(out.body).not.toContain('Token ohne Prüfung'); expect(out.body).toContain('Modell: x');
  for (const text of ['Token ohne Prüfung', 'Name unklar', 'Paket unerwartet', 'Test fehlt']) expect(out.fallbackBody).toContain(text);
});
it('journals the review without locations, so the stored schema stays unchanged', () => {
  const located = reviewOutputSchema.parse({ decision: 'merge', reason: 'ok', findings: [{ path: 'a', severity: 'warning', explanation: 'e', line: 1, excerpt: 'x' }],
    deferCause: null, missingContext: [] });
  expect(mergeReviewSchema.parse(plainReview(located))).toEqual({ decision: 'merge', reason: 'ok', findings: [{ path: 'a', severity: 'warning', explanation: 'e' }] });
  // Strict structured output: every key of a finding is required (nullable instead of optional).
  const schema = z.toJSONSchema(reviewOutputSchema) as { properties: { findings: { items: { required: string[] } } } };
  expect(schema.properties.findings.items.required.sort()).toEqual(['excerpt', 'explanation', 'line', 'path', 'severity']);
  // The deferral fields are output only and required (nullable/empty) for strict structured output.
  expect((z.toJSONSchema(reviewOutputSchema) as { required: string[] }).required).toEqual(expect.arrayContaining(['deferCause', 'missingContext']));
});
