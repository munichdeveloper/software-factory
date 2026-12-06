import { expect, it } from 'vitest';
import { objectionInstructions, objectionPrompt, normalizeAnswer } from '../src/merge/objection.js';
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
