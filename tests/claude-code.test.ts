import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { claudeCodeSettings, claudeCodeStructured, claudeWithSubscription, type ProcessRunner } from '../src/llm/claude-code.js';
import { ClaudeError, type ClaudeCall } from '../src/llm/claude.js';
import { ClaudeMergeReviewer, FallbackMergeReviewer, OpenAIMergeReviewer } from '../src/merge/reviewer.js';
import { ClaudeRiskAssessor, FallbackRiskAssessor, OpenAIRiskAssessor, type RiskInput } from '../src/merge/risk.js';
import type { MergeReview, ReviewInput } from '../src/merge/contract.js';
import { config } from './helpers.js';

const schema = z.object({ ok: z.boolean() });
const request = { model: 'claude-opus-5-5', effort: 'high' as const, maxTokens: 1000, timeoutMs: 5000, system: 'Prüfe.', input: '{"x":1}', schema };
const settings = { token: 'sk-ant-oat-fixture', bin: '/opt/claude' };
const line = (value: unknown) => ({ code: 0, stdout: `${JSON.stringify(value)}\n` });

describe('Claude subscription through Claude Code', () => {
  it('runs one print-mode call without tools, settings or sessions, with the token only in its environment', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const run = vi.fn<ProcessRunner>(async () => line({ type: 'result', is_error: false, structured_output: { ok: true }, usage: { input_tokens: 10, output_tokens: 2 } }));
    expect(await claudeCodeStructured(settings, run)(request)).toEqual({ ok: true });
    const [bin, args, options] = run.mock.calls[0]!;
    expect(bin).toBe('/opt/claude');
    expect(args).toEqual(expect.arrayContaining(['--print', '--model', 'claude-opus-5-5', '--output-format', 'json', '--tools', '', '--strict-mcp-config',
      '--setting-sources', '', '--no-session-persistence', '--effort', 'high']));
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1]!)).toMatchObject({ type: 'object', required: ['ok'] });
    expect(args.join(' ')).not.toContain('sk-ant-oat');
    expect(options.stdin).toBe('{"x":1}');
    expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat-fixture'); expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env.HOME).toBe(options.cwd);
  });
  it('reads a JSON answer from the result text of an older CLI', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await claudeCodeStructured(settings, async () => line({ is_error: false, result: '{"ok":false}' }))(request)).toEqual({ ok: false });
  });
  it('fails with fixed codes: used-up window, invalid answer, broken CLI', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(claudeCodeStructured(settings, async () => line({ is_error: true, api_error_status: 429, result: 'limit reached' }))(request))
      .rejects.toMatchObject({ code: 'CLAUDE_HTTP_429' });
    await expect(claudeCodeStructured(settings, async () => line({ is_error: false, structured_output: { ok: 'yes' } }))(request))
      .rejects.toMatchObject({ code: 'CLAUDE_INVALID_OUTPUT' });
    await expect(claudeCodeStructured(settings, async () => ({ code: 1, stdout: 'boom' }))(request)).rejects.toMatchObject({ code: 'CLAUDE_CODE_FAILED' });
    await expect(claudeCodeStructured(settings, async () => { throw new Error('ENOENT secret path'); })(request)).rejects.toMatchObject({ code: 'CLAUDE_CODE_UNAVAILABLE' });
  });
  it('is configured only with token and CLI', () => {
    expect(claudeCodeSettings({ CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_BIN: '/b' })).toEqual({ token: 't', bin: '/b' });
    expect(claudeCodeSettings({ CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CODE_BIN: '/b' })).toBeUndefined();
    expect(claudeCodeSettings({ CLAUDE_CODE_OAUTH_TOKEN: 't' })).toBeUndefined();
  });
  it('asks the subscription only after the API key failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const api = vi.fn(async () => ({ ok: true })) as unknown as ClaudeCall, sub = vi.fn(async () => ({ ok: false })) as unknown as ClaudeCall;
    expect(await claudeWithSubscription(api, sub)!(request)).toEqual({ ok: true }); expect(sub).not.toHaveBeenCalled();
    const broken = vi.fn(async () => { throw new ClaudeError('CLAUDE_HTTP_400'); }) as unknown as ClaudeCall;
    expect(await claudeWithSubscription(broken, sub)!(request)).toEqual({ ok: false });
    expect(claudeWithSubscription(undefined, sub)).toBe(sub); expect(claudeWithSubscription(api, undefined)).toBe(api);
  });
});

describe('subscription as the last step of the merge chains', () => {
  const review: MergeReview = { decision: 'merge', reason: 'ok', findings: [] };
  const input = { facts: { comments: [] }, trustedScope: 's', trustedInstructions: 'i', changes: [] } as unknown as ReviewInput;
  it('reviews with the subscription when the API key and OpenAI fail, also without an OpenAI key', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = config(); cfg.llm.provider = 'openai';
    const broken = vi.fn(async () => { throw new ClaudeError('CLAUDE_HTTP_400'); }) as unknown as ClaudeCall;
    const sub = vi.fn(async () => review) as unknown as ClaudeCall;
    const chain = new FallbackMergeReviewer(new FallbackMergeReviewer(new ClaudeMergeReviewer(broken, 'claude-opus-5-5', cfg), new OpenAIMergeReviewer('', cfg)),
      new ClaudeMergeReviewer(sub, 'claude-opus-5-5', cfg), 'subscription');
    expect(await chain.review(input)).toEqual(review); expect(sub).toHaveBeenCalledTimes(1);
    // A static configuration is still never reviewed, not by the subscription either.
    const mock = config();
    const guarded = new FallbackMergeReviewer(new OpenAIMergeReviewer('', mock), new ClaudeMergeReviewer(sub, 'claude-opus-5-5', mock), 'subscription');
    await expect(guarded.review(input)).rejects.toThrow('real OpenAI'); expect(sub).toHaveBeenCalledTimes(1);
  });
  it('assesses risk with the subscription when the API key and OpenAI fail', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = config(); cfg.llm.provider = 'openai';
    const riskInput: RiskInput = { changes: [], touchedAreas: [], metrics: { files: 0, lines: 0, directories: [], testsChanged: false }, guidance: null };
    const broken = vi.fn(async () => { throw new ClaudeError('CLAUDE_HTTP_429'); }) as unknown as ClaudeCall;
    const sub = vi.fn(async () => ({ class: 'low', reason: 'Doku.', factors: [] })) as unknown as ClaudeCall;
    const chain = new FallbackRiskAssessor(new FallbackRiskAssessor(new ClaudeRiskAssessor(broken, 'claude-haiku-5-5', cfg), new OpenAIRiskAssessor('', cfg)),
      new ClaudeRiskAssessor(sub, 'claude-haiku-5-5', cfg), 'subscription');
    expect((await chain.assess(riskInput)).class).toBe('low'); expect(sub).toHaveBeenCalledTimes(1);
  });
});
