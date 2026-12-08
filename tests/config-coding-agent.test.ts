import { expect, it } from 'vitest';
import { codingAgents, configSchema } from '../src/config/index.js';

const base = (coding: Record<string, unknown>, engine = 'temporal') =>
  ({ version: 1, factory: { scope: 'test' }, execution: { engine }, workers: { coding: { enabled: true, ...coding } } });
const issues = (input: unknown) => { const result = configSchema.safeParse(input); return result.success ? [] : result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`); };

it('keeps Codex as before and accepts Claude with a Claude model and effort up to max on Temporal', () => {
  const codex = configSchema.parse(base({ agent: 'codex' }, 'github-actions'));
  expect(codex.workers.coding).toMatchObject({ agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' });
  const claude = configSchema.parse(base({ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'max' }));
  expect(claude.workers.coding).toMatchObject({ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'max' });
});
it('refuses mismatched agents, models and efforts, and Claude outside the Temporal engine', () => {
  expect(issues(base({ agent: 'claude' }))).toEqual(['workers.coding.model: agent claude needs a Claude model, for example claude-opus-5-5']);
  expect(issues(base({ agent: 'codex', model: 'claude-opus-5-5' }))).toEqual(['workers.coding.model: a Claude model needs agent claude']);
  expect(issues(base({ agent: 'codex', reasoningEffort: 'max' }))).toEqual(['workers.coding.reasoningEffort: max is available for agent claude only']);
  expect(issues(base({ agent: 'claude', model: 'claude-opus-5-5' }, 'github-actions'))).toEqual(['workers.coding.agent: agent claude requires execution.engine temporal']);
  expect(issues(base({ agent: 'gemini' }))).toHaveLength(1);
});
it('accepts a priority list of agents on Temporal and keeps configurations without one unchanged', async () => {
  const { codingAgents } = await import('../src/config/index.js');
  const list = configSchema.parse(base({ agents: [{ agent: 'claude', model: 'claude-opus-5-5' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }] }));
  const coding = list.workers.coding as Exclude<typeof list.workers.coding, false>;
  expect(codingAgents(coding)).toEqual([{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }]);
  const single = configSchema.parse(base({ agent: 'codex' })).workers.coding as Exclude<typeof list.workers.coding, false>;
  expect(single).not.toHaveProperty('agents');
  expect(codingAgents(single)).toEqual([{ agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }]);
});
it('refuses a list with agent beside it, twice the same agent, mismatched models, or outside Temporal', () => {
  const pair = [{ agent: 'claude', model: 'claude-opus-5-5' }, { agent: 'codex', model: 'gpt-6.1-sol' }];
  expect(issues(base({ agent: 'codex', agents: pair }))).toEqual(['workers.coding.agent: name either agent or agents, not both']);
  expect(issues(base({}))).toEqual(['workers.coding.agent: name agent or agents']);
  expect(issues(base({ agents: [pair[0], pair[0]] }))).toEqual(['workers.coding.agents.1.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
  expect(issues(base({ agents: [{ agent: 'codex', model: 'claude-opus-5-5' }] }))).toEqual(['workers.coding.agents.0.model: a Claude model needs agent claude']);
  expect(issues(base({ agents: [{ agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'max' }] }))).toEqual(['workers.coding.agents.0.reasoningEffort: max is available for agent claude only']);
  expect(issues(base({ agents: [] }))).toHaveLength(1);
  expect(issues(base({ agents: pair }, 'github-actions'))).toEqual(['workers.coding.agents: agents requires execution.engine temporal']);
});
it('accepts retryAgents for further attempts, Temporal only, and leaves configurations without it unchanged', async () => {
  const { attemptAgents } = await import('../src/config/index.js');
  const first = [{ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' }, { agent: 'codex', model: 'gpt-6.1-sol' }];
  const retry = [{ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' }, { agent: 'codex', model: 'gpt-6.1-sol' }];
  const parsed = configSchema.parse(base({ agents: first, retryAgents: retry }));
  const coding = parsed.workers.coding as Exclude<typeof parsed.workers.coding, false>;
  expect(attemptAgents(coding, false)[0]).toEqual({ agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' });
  expect(attemptAgents(coding, true)[0]).toEqual({ agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' });
  const plain = configSchema.parse(base({ agents: first })).workers.coding as Exclude<typeof parsed.workers.coding, false>;
  expect(plain).not.toHaveProperty('retryAgents');
  expect(attemptAgents(plain, true)).toEqual(attemptAgents(plain, false));
  expect(issues(base({ agents: first, retryAgents: [retry[0], retry[0]] }))).toEqual(['workers.coding.retryAgents.1.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
  expect(issues(base({ agents: first, retryAgents: [{ agent: 'codex', model: 'claude-opus-5-5' }] }))).toEqual(['workers.coding.retryAgents.0.model: a Claude model needs agent claude']);
  expect(issues(base({ agent: 'codex', retryAgents: [{ agent: 'codex', model: 'gpt-6.1-sol' }] }, 'github-actions'))).toEqual(['workers.coding.retryAgents: retryAgents requires execution.engine temporal']);
});
it('accepts the Claude subscription of agent claude only, in any position', () => {
  const sub = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' };
  const api = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' };
  const parsed = configSchema.parse(base({ agents: [api, { agent: 'codex', model: 'gpt-6.1-sol' }, sub], retryAgents: [{ agent: 'claude', model: 'claude-opus-5-5' }, sub] }));
  const coding = parsed.workers.coding as Exclude<typeof parsed.workers.coding, false>;
  expect(codingAgents(coding)[2]).toEqual(sub);
  expect(codingAgents(coding)[0]).not.toHaveProperty('credential');
  expect(issues(base({ agents: [sub, api], retryAgents: [sub, api] }))).toEqual([]);
  // The lists take four entries: claude and codex each with API key and subscription are the four agent/credential pairs,
  // so a fifth entry always meets the rule that each pair appears once.
  const codex = { agent: 'codex', model: 'gpt-6.1-sol' };
  const four = [sub, api, codex, { agent: 'codex', model: 'gpt-6.1-terra' }];
  expect(issues(base({ agents: four }))).toEqual(['workers.coding.agents.3.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
  expect(issues(base({ agents: [sub, api], retryAgents: four }))).toEqual(['workers.coding.retryAgents.3.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
  const five = [...four, { agent: 'codex', model: 'gpt-6.1-luna' }];
  expect(issues(base({ agents: five }))).toContain('workers.coding.agents: at most 4 agents per list (got 5)');
  expect(issues(base({ agents: [sub, api], retryAgents: five }))).toContain('workers.coding.retryAgents: at most 4 agents per list (got 5)');
  // The ChatGPT subscription is a second codex entry; the same pair twice stays invalid.
  const codexSub = { agent: 'codex', model: 'gpt-6.1-sol', credential: 'subscription' };
  expect(issues(base({ agents: [{ agent: 'codex', model: 'gpt-6.1-sol' }, codexSub], retryAgents: [codexSub, api] }))).toEqual([]);
  expect(issues(base({ agents: [sub, api, codex, codexSub] }))).toEqual([]);
  expect(issues(base({ agents: [codexSub, codexSub] }))).toEqual(['workers.coding.agents.1.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
  expect(issues(base({ agents: [api, sub, sub] }))).toEqual(['workers.coding.agents.2.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
});
it('accepts enabled: false per entry, leaves it out of the list, and keeps configurations without it unchanged', async () => {
  const { attemptAgents, allAttemptAgents } = await import('../src/config/index.js');
  const claude = { agent: 'claude', model: 'claude-opus-5-5' }, codex = { agent: 'codex', model: 'gpt-6.1-sol' };
  const parsed = configSchema.parse(base({ agents: [{ ...claude, enabled: false }, codex], retryAgents: [claude, { ...codex, enabled: false }] }));
  const coding = parsed.workers.coding as Exclude<typeof parsed.workers.coding, false>;
  expect(codingAgents(coding)).toEqual([{ ...codex, reasoningEffort: 'high' }]);
  expect(attemptAgents(coding, true)).toEqual([{ ...claude, reasoningEffort: 'high' }]);
  expect(allAttemptAgents(coding, false)).toHaveLength(2);
  expect(issues(base({ agents: [{ ...claude, enabled: false }, { ...codex, enabled: false }] }))).toEqual(['workers.coding.agents: agents needs at least one entry that is not switched off (enabled: false)']);
  expect(issues(base({ agents: [claude], retryAgents: [{ ...claude, enabled: false }] }))).toEqual(['workers.coding.retryAgents: retryAgents needs at least one entry that is not switched off (enabled: false)']);
  expect(issues(base({ agents: [claude, codex], retryAgents: [{ ...claude, enabled: false }, claude] }))).toEqual(['workers.coding.retryAgents.1.agent: each agent may appear once (claude or codex may appear once more with credential subscription)']);
  expect(issues(base({ agents: [claude, { ...codex, enabled: true }] }))).toHaveLength(1);
  const plain = configSchema.parse(base({ agents: [claude, codex] })).workers.coding as Exclude<typeof parsed.workers.coding, false>;
  expect(JSON.stringify(plain)).not.toContain('enabled":false');
  expect(plain.agents![0]).not.toHaveProperty('enabled');
});
