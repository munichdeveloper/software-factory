import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ClaudeError, claudeCode, type ClaudeCall } from './claude.js';
import { recordLlmCall } from './analytics.js';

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
}
export const claudeCodeSettings = (env: Record<string, string | undefined>): ClaudeCodeSettings | undefined =>
  env.CLAUDE_CODE_OAUTH_TOKEN && env.CLAUDE_CODE_BIN ? { token: env.CLAUDE_CODE_OAUTH_TOKEN, bin: env.CLAUDE_CODE_BIN } : undefined;

export type ProcessRunner = (command: string, args: string[], options: { env: Record<string, string>; cwd: string; stdin: string; timeoutMs: number })
  => Promise<{ code: number; stdout: string }>;
/** At most this much output is read from the CLI; a structured answer is far smaller. */
const maxOutput = 4 << 20;
const runProcess: ProcessRunner = (command, args, { env, cwd, stdin, timeoutMs }) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'], timeout: timeoutMs, killSignal: 'SIGKILL' });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { if (stdout.length < maxOutput) stdout += chunk; });
  child.on('error', reject);
  child.on('close', code => resolve({ code: code ?? 1, stdout }));
  child.stdin.on('error', () => { /* the CLI ended early; its exit code tells why */ });
  child.stdin.end(stdin);
});

/** The last JSON line of `--output-format json`: the result object of the print-mode run. */
const resultSchema = z.object({ is_error: z.boolean().optional(), subtype: z.string().optional(), result: z.unknown().optional(),
  structured_output: z.unknown().optional(), api_error_status: z.number().nullable().optional(),
  usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().nullable().optional(), cache_creation_input_tokens: z.number().nullable().optional() }).partial().optional() }).passthrough();

/** One structured request over the Claude subscription. Throws ClaudeError with fixed codes only. */
export function claudeCodeStructured(settings: ClaudeCodeSettings, run: ProcessRunner = runProcess): ClaudeCall {
  return async request => {
    const home = await mkdtemp(join(tmpdir(), 'sf-claude-code-'));
    try {
      const systemFile = join(home, 'system.txt');
      await writeFile(systemFile, request.system, { mode: 0o600 });
      const schema = JSON.stringify(z.toJSONSchema(request.schema));
      const args = ['--print', '--model', request.model, '--output-format', 'json', '--json-schema', schema,
        '--system-prompt-file', systemFile, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
        '--disable-slash-commands', '--no-session-persistence', ...(request.effort ? ['--effort', request.effort] : [])];
      const result = await run(settings.bin, args, { cwd: home, stdin: request.input, timeoutMs: request.timeoutMs, env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CLAUDE_CODE_OAUTH_TOKEN: settings.token, CLAUDE_CODE_MAX_RETRIES: '0',
        DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
        ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}) } })
        .catch(() => { throw new ClaudeError('CLAUDE_CODE_UNAVAILABLE'); });
      let parsed: z.infer<typeof resultSchema>;
      try { parsed = resultSchema.parse(JSON.parse(result.stdout.trim().split('\n').pop() ?? '')); }
      catch { throw new ClaudeError(result.code === 0 ? 'CLAUDE_INVALID_OUTPUT' : 'CLAUDE_CODE_FAILED'); }
      const usage = parsed.usage;
      const tokens = usage && typeof usage.input_tokens === 'number' && typeof usage.output_tokens === 'number'
        ? { input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 } : null;
      if (parsed.api_error_status) {
        recordLlmCall('claude', request.model, request.effort, tokens, 'failed');
        throw new ClaudeError(`CLAUDE_HTTP_${parsed.api_error_status}`, parsed.api_error_status);
      }
      // The structured answer; an older CLI may put the JSON into the result text instead.
      let answer = parsed.structured_output;
      if (answer === undefined && typeof parsed.result === 'string') { try { answer = JSON.parse(parsed.result); } catch { answer = undefined; } }
      const valid = request.schema.safeParse(answer);
      const failure = parsed.is_error ? (parsed.subtype === 'error_max_turns' ? 'CLAUDE_INCOMPLETE' : 'CLAUDE_CODE_FAILED') : !valid.success ? 'CLAUDE_INVALID_OUTPUT' : null;
      recordLlmCall('claude', request.model, request.effort, tokens, failure ? 'failed' : 'success');
      console.log(JSON.stringify({ event: 'factory-llm-usage', provider: 'claude-subscription', model: request.model, input: tokens?.input ?? null, output: tokens?.output ?? null }));
      if (failure || !valid.success) throw new ClaudeError(failure ?? 'CLAUDE_INVALID_OUTPUT');
      return valid.data;
    } finally { await rm(home, { recursive: true, force: true }); }
  };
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
