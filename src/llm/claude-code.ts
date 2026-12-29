import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ClaudeError, claudeCode, type ClaudeCall } from './claude.js';
import { recordLlmCall } from './analytics.js';
import { subscriptionResetAt } from '../runtime/agent-selection.js';
import { resolveModel } from './model-catalog.js';

/**
 * The Claude subscription as the broker's last fallback (Johannes, 2026-12-02: "Das Abo soll überall als Ausweichweg
 * möglich sein"). Subscription tokens are meant for Claude Code, so the broker does not send the token to the API
 * itself: it runs one print-mode call of the pinned Claude Code CLI with structured output (--json-schema), without
 * tools, MCP, settings or session files, in an empty working directory and an empty HOME. The same request
 * (system, input, schema) as the API call; the answer is validated with the same schema.
 */
export interface ClaudeCodeSettings {
  /** The subscription's OAuth token (`claude setup-token`), deploy secret BROKER_CLAUDE_CODE_OAUTH_TOKEN. */
  token: string;
  /** Path of the Claude Code CLI installed in the image (CLAUDE_CODE_BIN). */
  bin: string;
  /**
   * Writable directory the CLI may also execute from (CLAUDE_CODE_TMP): its HOME and TMPDIR per call. The broker's /tmp is
   * a noexec tmpfs, and the CLI, a single-file executable, loads native parts from its temporary directory.
   */
  tmp?: string;
}
export const claudeCodeSettings = (env: Record<string, string | undefined>): ClaudeCodeSettings | undefined =>
  env.CLAUDE_CODE_OAUTH_TOKEN && env.CLAUDE_CODE_BIN
    ? { token: env.CLAUDE_CODE_OAUTH_TOKEN, bin: env.CLAUDE_CODE_BIN, ...(env.CLAUDE_CODE_TMP ? { tmp: env.CLAUDE_CODE_TMP } : {}) } : undefined;

export type ProcessRunner = (command: string, args: string[], options: { env: Record<string, string>; cwd: string; stdin: string; timeoutMs: number })
  => Promise<{ code: number; stdout: string; stderr?: string }>;
/** At most this much output is read from the CLI; a structured answer is far smaller. */
const maxOutput = 4 << 20;
/**
 * The least time one CLI call gets. The CLI answers only at the end (no streaming), and Opus with high effort needs
 * more than the API path's 120 s for a large review part: the merge review of SF #573 was killed at exactly 120 s on
 * every pass (2026-12-07, exit 128 without output) and the PR never merged.
 */
export const subscriptionMinTimeoutMs = 300000;
export const runProcess: ProcessRunner = (command, args, { env, cwd, stdin, timeoutMs }) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL' });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { if (stdout.length < maxOutput) stdout += chunk; });
  // Only the CLI's own messages (start-up, login, network); the request goes in through stdin and never back out here.
  child.stderr.on('data', (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
  child.on('error', reject);
  child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }));
  child.stdin.on('error', () => { /* the CLI ended early; its exit code tells why */ });
  child.stdin.end(stdin);
});

/** The last JSON line of `--output-format json`: the result object of the print-mode run. */
const resultSchema = z.object({ is_error: z.boolean().optional(), subtype: z.string().optional(), result: z.unknown().optional(),
  structured_output: z.unknown().optional(), api_error_status: z.number().nullable().optional(),
  usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().nullable().optional(), cache_creation_input_tokens: z.number().nullable().optional() }).partial().optional() }).passthrough();

/** Claude Code's answer that the subscription's usage limit is reached ("Claude AI usage limit reached|…", "You've hit your limit"). */
const usageLimitText = /usage limit reached|hit your (?:usage )?limit|(?:5-hour|weekly) limit reached/i;
/** One structured request over the Claude subscription. Throws ClaudeError with fixed codes only. */
export function claudeCodeStructured(settings: ClaudeCodeSettings, run: ProcessRunner = runProcess): ClaudeCall {
  return async input => {
    const request = { ...input, model: resolveModel(input.model) };
    const home = await mkdtemp(join(settings.tmp ?? tmpdir(), 'sf-claude-code-'));
    try {
      const systemFile = join(home, 'system.txt');
      await writeFile(systemFile, request.system, { mode: 0o600 });
      // Without $schema: the CLI's validator does not know draft 2020-12, which zod names, and refuses the whole call.
      const { $schema: _draft, ...jsonSchema } = z.toJSONSchema(request.schema) as Record<string, unknown>; void _draft;
      const schema = JSON.stringify(jsonSchema);
      const args = ['--print', '--model', request.model, '--output-format', 'json', '--json-schema', schema,
        '--system-prompt-file', systemFile, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
        '--disable-slash-commands', '--no-session-persistence', ...(request.effort ? ['--effort', request.effort] : [])];
      const timeoutMs = Math.max(request.timeoutMs, subscriptionMinTimeoutMs);
      const result = await run(settings.bin, args, { cwd: home, stdin: request.input, timeoutMs, env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: home, CLAUDE_CODE_OAUTH_TOKEN: settings.token, CLAUDE_CODE_MAX_RETRIES: '0',
        DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
        ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}) } })
        .catch((error: unknown) => { diagnose(settings, { stage: 'spawn', error: error instanceof Error ? error.message : 'unknown' }); throw new ClaudeError('CLAUDE_CODE_UNAVAILABLE'); });
      let parsed: z.infer<typeof resultSchema>;
      try { parsed = resultSchema.parse(JSON.parse(result.stdout.trim().split('\n').pop() ?? '')); }
      catch {
        // 128: runProcess's code for a process ended by a signal, here the SIGKILL of the timeout.
        const timedOut = result.code === 128 && !result.stdout;
        diagnose(settings, { stage: timedOut ? 'timeout' : 'output', exitCode: result.code, stdoutBytes: result.stdout.length,
          stderr: result.stderr ?? '', ...(timedOut ? { timeoutMs } : {}) });
        throw new ClaudeError(timedOut ? 'CLAUDE_TIMEOUT' : result.code === 0 ? 'CLAUDE_INVALID_OUTPUT' : 'CLAUDE_CODE_FAILED');
      }
      const usage = parsed.usage;
      const tokens = usage && typeof usage.input_tokens === 'number' && typeof usage.output_tokens === 'number'
        ? { input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 } : null;
      // The subscription's usage limit (its 5-hour or weekly window): Claude Code answers 429 or an error result with its
      // usage-limit message, often with the reset time (SF #393). The result text of an error is the CLI's own message.
      const message = parsed.is_error && typeof parsed.result === 'string' ? parsed.result : '';
      const status = parsed.api_error_status || (usageLimitText.test(message) ? 429 : null);
      if (status) {
        recordLlmCall('claude', request.model, request.effort, tokens, 'failed');
        throw new ClaudeError(`CLAUDE_HTTP_${status}`, status, { account: 'subscription', resetAt: subscriptionResetAt(message) });
      }
      // The structured answer; an older CLI may put the JSON into the result text instead.
      let answer = parsed.structured_output;
      if (answer === undefined && typeof parsed.result === 'string') { try { answer = JSON.parse(parsed.result); } catch { answer = undefined; } }
      const valid = request.schema.safeParse(answer);
      const failure = parsed.is_error ? (parsed.subtype === 'error_max_turns' ? 'CLAUDE_INCOMPLETE' : 'CLAUDE_CODE_FAILED') : !valid.success ? 'CLAUDE_INVALID_OUTPUT' : null;
      // An error result's text is the CLI's own message (e.g. "Not logged in"), never the model's answer to the request.
      if (parsed.is_error) diagnose(settings, { stage: 'result', exitCode: result.code, subtype: parsed.subtype ?? null,
        message: typeof parsed.result === 'string' ? parsed.result : null, stderr: result.stderr ?? '' });
      recordLlmCall('claude', request.model, request.effort, tokens, failure ? 'failed' : 'success');
      console.log(JSON.stringify({ event: 'factory-llm-usage', provider: 'claude-subscription', model: request.model, input: tokens?.input ?? null, output: tokens?.output ?? null }));
      if (failure || !valid.success) throw new ClaudeError(failure ?? 'CLAUDE_INVALID_OUTPUT');
      return valid.data;
    } finally { await rm(home, { recursive: true, force: true }); }
  };
}

/**
 * Why the CLI gave no answer, for the broker log (event factory-claude-code-failed): exit code and the CLI's own short
 * messages, cut to 300 characters, with the token and anything shaped like a key removed.
 */
function diagnose(settings: ClaudeCodeSettings, details: Record<string, string | number | null>) {
  const clean = (text: string) => text.split(settings.token).join('[token]').replace(/sk-ant-[A-Za-z0-9_-]+/g, '[key]').replace(/\s+/g, ' ').trim().slice(-300);
  console.warn(JSON.stringify({ event: 'factory-claude-code-failed',
    ...Object.fromEntries(Object.entries(details).map(([k, v]) => [k, typeof v === 'string' ? clean(v) : v])) }));
}

/** The API key first, the subscription when the API call fails (credit, limits, outage); one log line per fallback. */
export function claudeWithSubscription(api: ClaudeCall | undefined, subscription: ClaudeCall | undefined): ClaudeCall | undefined {
  if (!api || !subscription) return api ?? subscription;
  return async request => {
    try { return await api(request); }
    catch (error) {
      console.warn(JSON.stringify({ event: 'factory-llm-fallback', role: 'claude', from: 'claude', to: 'subscription', code: claudeCode(error) }));
      return subscription(request);
    }
  };
}
