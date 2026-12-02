import { describe, expect, it } from 'vitest';
import { routedAgents } from '../src/runtime/coding-executor.js';

const api = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' } as const;
const codex = { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' } as const;
const subscription = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', credential: 'subscription' } as const;

describe('routedAgents', () => {
  it('keeps the configured list without a routed agent', () => {
    expect(routedAgents(null, [api, codex, subscription])).toEqual([api, codex, subscription]);
  });

  it('replaces the identical API agent by the routed one', () => {
    expect(routedAgents({ ...api }, [api, codex, subscription])).toEqual([api, codex, subscription]);
  });

  it('keeps the subscription when the routed agent differs from every listed one (letterflow#105, 2026-12-02)', () => {
    const routed = { agent: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'high' } as const;
    expect(routedAgents(routed, [api, codex, subscription])).toEqual([routed, api, subscription]);
  });

  it('never returns more than three agents and at most one subscription', () => {
    const routed = { agent: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' } as const;
    const second = { ...subscription, model: 'claude-opus-5-5' };
    expect(routedAgents(routed, [api, codex, subscription, second])).toEqual([routed, api, subscription]);
    expect(routedAgents(routed, [api, codex])).toEqual([routed, api, codex]);
  });
});
