import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Step = { id?: string; run?: string; uses?: string; env?: Record<string, string> };

describe('coding executor OIDC credentials', () => {
  it('lets only the ChatGPT token step request OIDC tokens; every other run step and the harness get none', () => {
    const workflow = parse(readFileSync(new URL('../.github/workflows/temporal-coding-executor.yml', import.meta.url), 'utf8')) as
      { jobs: { code: { permissions: Record<string, string>; steps: Step[] } } };
    const code = workflow.jobs.code;
    expect(code.permissions['id-token']).toBe('write');
    const exposed = code.steps
      .filter(step => step.id !== 'chatgpt' && (step.run !== undefined || step.uses?.startsWith('./')))
      .filter(step => step.env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN !== '' || step.env?.ACTIONS_ID_TOKEN_REQUEST_URL !== '')
      .map(step => step.id ?? step.run?.slice(0, 40) ?? step.uses);
    expect(exposed).toEqual([]);
  });
});
