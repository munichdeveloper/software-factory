import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { maxWorkerTimeoutMinutes } from '../src/config/index.js';

describe('coding executor job limit', () => {
  it('leaves room for the longest agent limit the config allows, plus regeneration and preparation (software-factory#356)', () => {
    const workflow = parse(readFileSync(new URL('../.github/workflows/temporal-coding-executor.yml', import.meta.url), 'utf8')) as
      { jobs: { code: { 'timeout-minutes': number; steps: { id?: string; 'timeout-minutes'?: number }[] } } };
    const code = workflow.jobs.code;
    const regenerate = code.steps.find(s => s.id === 'regenerate')?.['timeout-minutes'];
    expect(regenerate).toBeGreaterThan(0);
    expect(code['timeout-minutes']).toBeGreaterThanOrEqual(maxWorkerTimeoutMinutes + regenerate! + 10);
  });
});
