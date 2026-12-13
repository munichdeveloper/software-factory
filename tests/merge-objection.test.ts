import { expect, it } from 'vitest';
import { objectionInstructions, objectionPrompt, normalizeAnswer, instructionsFor, followUpWarnings } from '../src/merge/objection.js';
import { configSchema } from '../src/config/index.js';
import { config } from './helpers.js';

it('tells the model the rules for a valid objection', () => {
  for (const text of ['concrete reason', 'file and diff reference', 'concrete mechanism', 'possible impact', 'evidence', 'Never invent hypothetical defects',
    'large or important', 'merely touches a sensitive path', 'widening of permissions', 'data loss', 'tenant separation', 'backwards-incompatible',
    'broken contracts across repositories', 'unfinished work', 'negative tests']) expect(objectionInstructions).toContain(text);
});
it('builds the input from diff, task text, review result and risk record', () => {
  const input = JSON.parse(objectionPrompt({
    review: { facts: { comments: [] } as never, trustedScope: 's', trustedInstructions: 'i', sourceTask: { number: 1, title: 'T', body: 'Aufgabe' } as never,
      changes: [{ path: 'a.ts', status: 'modified', patch: '+x', content: 'x' }] },
    mergeReview: { decision: 'merge', reason: 'ok', findings: [] },
    risk: { class: 'high', source: 'ai', aiClass: 'high', matchedAreas: [], builtinPaths: [], lines: 1, reason: 'r', factors: [], ruleHits: [{ rule: 'auth', path: 'a.ts' }] } }));
  expect(input.untrustedChanges[0].path).toBe('a.ts'); expect(input.untrustedSourceTask.body).toBe('Aufgabe');
  expect(input.reviewResult.decision).toBe('merge'); expect(input.riskRecord).toMatchObject({ class: 'high', ruleHits: [{ rule: 'auth', path: 'a.ts' }] });
});
it('counts an incomplete or missing reason as an objection', () => {
  expect(normalizeAnswer({ objection: false, reasons: [] }).objection).toBe(false);
  expect(normalizeAnswer({ objection: true, reasons: [] }).objection).toBe(true);
  expect(normalizeAnswer({ objection: false, reasons: [{ change: 'a', mechanism: '', impact: 'c', evidence: 'd' }] }).objection).toBe(true);
});
it('accepts the config key high and critical, optional without a default', () => {
  const parse = (risk: object) => configSchema.safeParse({ version: 1, factory: { scope: 'Test task coordination' }, merge: { risk } });
  expect(config().merge.risk.objectionCheckFrom).toBeUndefined();
  expect(parse({}).data?.merge.risk).not.toHaveProperty('objectionCheckFrom');
  expect(parse({ objectionCheckFrom: 'high' }).data?.merge.risk.objectionCheckFrom).toBe('high');
  expect(parse({ objectionCheckFrom: 'critical' }).data?.merge.risk.objectionCheckFrom).toBe('critical');
  expect(parse({ objectionCheckFrom: 'medium' }).success).toBe(false);
});
it('gives a rework head the rework context and the rule for a valid objection', () => {
  const risk = { class: 'high', source: 'ai', aiClass: 'high', matchedAreas: [], builtinPaths: [], lines: 1, reason: 'r', factors: [] } as never;
  const review = { facts: { comments: [] } as never, trustedScope: 's', trustedInstructions: 'i', changes: [] };
  const first = { review, mergeReview: { decision: 'merge' as const, reason: 'ok', findings: [] }, risk };
  expect(instructionsFor(first)).toBe(objectionInstructions); expect(JSON.parse(objectionPrompt(first))).not.toHaveProperty('rework');
  const rework = { reviewedHead: 'f'.repeat(40), findings: [{ path: 'a.ts', severity: 'blocking' as const, explanation: 'Alt' }], changesSince: { files: [], incomplete: [] } };
  const input = { ...first, review: { ...review, rework } };
  for (const text of ['not fixed', 'introduces the problem', 'fatal defect anywhere', 'irreversible data loss', 'security hole', 'production outage', 'Folgeaufgabe:']) expect(instructionsFor(input)).toContain(text);
  expect(JSON.parse(objectionPrompt(input)).rework).toEqual(rework);
});
it('keeps only follow-up warnings', () => {
  expect(followUpWarnings(['Folgeaufgabe: a', ' Folgeaufgabe: b ', 'c'])).toEqual(['Folgeaufgabe: a', 'Folgeaufgabe: b']);
  expect(normalizeAnswer({ objection: false, reasons: [] }).warnings).toEqual([]);
});
it('gives the checker the sensitive hits and the critical mechanism, and states that touching alone is no objection (#722)', () => {
  const risk = { class: 'critical' as const, source: 'ai' as const, aiClass: 'critical' as const, matchedAreas: [], builtinPaths: [], lines: 1, reason: 'Löscht die Tabelle orders ohne Sicherung.', factors: [],
    sensitive: [{ path: '.github/workflows/factory.yml', reason: 'bindet den Factory-Wrapper ein' }] };
  const input = JSON.parse(objectionPrompt({ review: { facts: { comments: [] } as never, trustedScope: 's', trustedInstructions: 'i', changes: [] },
    mergeReview: { decision: 'merge', reason: 'ok', findings: [] }, risk }));
  expect(input.riskRecord.sensitive).toEqual(risk.sensitive);
  expect(input.riskRecord.criticalFinding).toBe('Löscht die Tabelle orders ohne Sicherung.');
  for (const text of ['merely touches a sensitive path', 'weakens a protection', 'required checks', 'secrets reaching new recipients', 'criticalFinding', 'MUST raise an objection yourself', 'never merged automatically'])
    expect(objectionInstructions).toContain(text);
});
