import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config/index.js';
import { knownModelName, modelCatalog, resolveModel } from '../src/llm/model-catalog.js';
import { claudeModels, claudeRiskModel, claudeStructured } from '../src/llm/claude.js';
import { priceCall } from '../src/llm/analytics.js';
import { describeOption } from '../src/llm/router.js';
import { probeClaude, probeCodex } from '../src/runtime/agent-selection.js';
import { costEvalSettings } from '../src/runtime/cost-eval.js';
import { hash } from '../src/state/identity.js';

const original = { ...modelCatalog.opus! };
afterEach(() => { modelCatalog.opus = { ...original }; });

const yaml = (rest: string) => `version: 1\nfactory: {scope: test}\nexecution: {engine: temporal}\n${rest}`;
const coding = (value: string) => yaml(`workers: {coding: {enabled: true, ${value}}}\n`);

describe('the model list', () => {
  it('maps the short names to exact IDs and leaves exact IDs alone', () => {
    expect(Object.fromEntries(Object.keys(modelCatalog).map(n => [n, resolveModel(n)]))).toEqual({ opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6',
      haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2', sol: 'gpt-6.2-sol', astra: 'gpt-6.3-astra', terra: 'gpt-6.1-terra', luna: 'gpt-6-luna' });
    expect(resolveModel('claude-opus-5')).toBe('claude-opus-5');
    expect(resolveModel('constructor')).toBe('constructor');
    expect(knownModelName('constructor')).toBe(false);
  });
  it('accepts short names wherever the configuration names a model, without resolving them', () => {
    const config = loadConfig(yaml(`llm: {model: terra}
workers: {coding: {enabled: true, agents: [{agent: claude, model: opus}, {agent: codex, model: sol}], retryAgents: [{agent: claude, model: fable}]}}
merge: {review: {model: astra}, risk: {assessor: {model: luna}}}
router:
  coding: {candidates: [{id: a, agent: claude, model: sonnet, reasoningEffort: low}, {id: b, agent: codex, model: sol, reasoningEffort: low}]}
  review: {candidates: [{id: a, provider: claude, model: haiku, reasoningEffort: low}, {id: b, provider: openai, model: luna, reasoningEffort: low}]}
`));
    expect(config.llm.model).toBe('terra');
    expect(config.merge.review.model).toBe('astra');
    expect(config.merge.risk.assessor.model).toBe('luna');
    expect(config.workers.coding && config.workers.coding.agents?.map(a => a.model)).toEqual(['opus', 'sol']);
  });
  it('checks the provider of short names', () => {
    expect(() => loadConfig(coding('agent: claude, model: sol'))).toThrow('agent claude needs a Claude model');
    expect(() => loadConfig(coding('agent: codex, model: opus'))).toThrow('a Claude model needs agent claude');
    expect(() => loadConfig(yaml('router: {review: {candidates: [{id: a, provider: openai, model: opus, reasoningEffort: low}, {id: b, provider: openai, model: sol, reasoningEffort: low}]}}\n')))
      .toThrow('provider claude needs a Claude model');
  });
  it('refuses an unknown name without a version number and lists the short names', () => {
    for (const source of [coding('agent: codex, model: sonet'), yaml('merge: {review: {model: sonet}}\n'), yaml('llm: {model: sonet}\n')])
      expect(() => loadConfig(source)).toThrow('unknown model "sonet": use a short name (opus, sonnet, haiku, fable, sol, astra, terra, luna) or an exact model ID');
  });
  it('keeps the configuration hash when the list changes', () => {
    const source = coding('agent: claude, model: opus'), before = hash(loadConfig(source));
    modelCatalog.opus = { provider: 'claude', model: 'claude-opus-9' };
    expect(hash(loadConfig(source))).toBe(before);
  });
  it('sends exact IDs to Anthropic, OpenAI and the probes, and names them to the router and for prices', async () => {
    const asked: string[] = [];
    const client = { messages: { create: vi.fn(async (r: { model: string }) => { asked.push(r.model); return {}; }),
      parse: vi.fn(async (r: { model: string }) => { asked.push(r.model); return { parsed_output: { ok: true } }; }) } } as never;
    await probeClaude('test-key', 'opus', client);
    await claudeStructured('test-key', client)({ model: 'sonnet', maxTokens: 16, timeoutMs: 1000, system: 's', input: 'i', schema: z.object({ ok: z.boolean() }) });
    await probeCodex('test-key', 'sol', async (_url, init) => { asked.push((JSON.parse(String(init.body)) as { model: string }).model); return new Response('{}'); });
    expect(asked).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6', 'gpt-6.2-sol']);
    expect(describeOption({ id: 'a', model: 'opus' })).toBe('Model claude-opus-5-6.');
    const tokens = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 };
    expect(priceCall('opus', tokens)).toEqual(priceCall('claude-opus-5-6', tokens));
  });
  it('gives the fixed models of the broker as before, and takes short names from the environment', () => {
    expect(claudeRiskModel).toBe('claude-haiku-5-5');
    expect(claudeModels({})).toEqual({ planner: 'claude-opus-5-6', review: 'claude-opus-5-6', risk: 'claude-haiku-5-5' });
    expect(claudeModels({ FACTORY_CLAUDE_PLANNER_MODEL: 'fable', FACTORY_CLAUDE_REVIEW_MODEL: 'claude-sonnet-5' })).toMatchObject({ planner: 'claude-fable-5-2', review: 'claude-sonnet-5' });
    expect(costEvalSettings({}).model).toBe('claude-sonnet-5-6');
    expect(costEvalSettings({ FACTORY_COST_EVAL_MODEL: 'haiku' }).model).toBe('claude-haiku-5-5');
  });
});
