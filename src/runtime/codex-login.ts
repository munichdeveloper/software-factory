import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SanityAlertSink } from '../notifications/sanity-alerts.js';
import type { Account, Exhaustion } from '../llm/exhaustion.js';
import { runProcess, type ProcessRunner } from '../llm/claude-code.js';

/**
 * The broker's ChatGPT login (Codex subscription, concept #440). The broker is the only owner of the `auth.json` of
 * `codex login`: it is stored AES-256-GCM encrypted in the broker database, renewed by the official Codex CLI in a private
 * temporary CODEX_HOME, and handed to at most one run at a time (the lease). Neither the file nor any token in it is
 * ever logged, posted or put into an error: errors carry fixed codes only.
 */
export const renewBeforeExpiryMs = 3 * 3600000;
export const renewAfterLastRefreshMs = 6 * 86400000;
export const renewAtLeastEveryMs = 7 * 86400000;
export const leaseGraceMs = 15 * 60000;
/** An exhaustion without a named reset time is asked again after this long. */
export const exhaustedRetryMs = 3600000;
export const codexAccountLabel = 'ChatGPT-Abo';

export interface CodexLoginSettings { authJson: string; key: Buffer; bin: string; tmp?: string }
/** Both deploy secrets (CODEX_AUTH_JSON, CODEX_AUTH_KEY: 32 bytes as 64 hex characters or base64) and the CLI (CODEX_BIN) switch it on. */
export const codexLoginSettings = (env: Record<string, string | undefined>): CodexLoginSettings | undefined => {
  const raw = env.CODEX_AUTH_KEY?.trim();
  if (!env.CODEX_AUTH_JSON?.trim() || !raw || !env.CODEX_BIN) return undefined;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new CodexLoginError('CODEX_KEY_INVALID');
  return { authJson: env.CODEX_AUTH_JSON, key, bin: env.CODEX_BIN, ...(env.CODEX_TMP ? { tmp: env.CODEX_TMP } : {}) };
};

export class CodexLoginError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'CodexLoginError'; }
}

export const encryptLogin = (plain: string, key: Buffer): string => {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
};
export const decryptLogin = (stored: string, key: Buffer): string => {
  const [version, iv, tag, body] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || body === undefined) throw new CodexLoginError('CODEX_LOGIN_UNREADABLE');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
  } catch { throw new CodexLoginError('CODEX_LOGIN_UNREADABLE'); }
};

interface AuthFile { tokens?: { access_token?: string; refresh_token?: string; id_token?: string; [k: string]: unknown }; last_refresh?: string; [k: string]: unknown }
const parseAuth = (text: string): AuthFile => {
  try {
    const value = JSON.parse(text) as AuthFile;
    if (value && typeof value === 'object' && value.tokens && typeof value.tokens.refresh_token === 'string') return value;
  } catch { /* fixed code below */ }
  throw new CodexLoginError('CODEX_AUTH_INVALID');
};
const tokensOf = (auth: AuthFile) => [auth.tokens?.access_token, auth.tokens?.refresh_token, auth.tokens?.id_token].filter((s): s is string => typeof s === 'string' && s.length > 0);
/** The `exp` claim of the access token (JWT) in milliseconds; null when unreadable. */
export const accessTokenExpiry = (auth: AuthFile): number | null => {
  try {
    const payload = JSON.parse(Buffer.from(String(auth.tokens?.access_token).split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch { return null; }
};
/** A copy of the access token (JWT) whose `exp` claim is `exp` (seconds); header and signature stay. Undefined when unreadable. */
const withExpiry = (token: unknown, exp: number): string | undefined => {
  try {
    const [header, body, ...rest] = String(token).split('.');
    const payload = JSON.parse(Buffer.from(body ?? '', 'base64url').toString('utf8')) as unknown;
    if (!payload || typeof payload !== 'object') return undefined;
    return [header, Buffer.from(JSON.stringify({ ...payload, exp })).toString('base64url'), ...rest].join('.');
  } catch { return undefined; }
};
/** Whether the login must be renewed now: token expiring within 3 hours, last_refresh over 6 days, or no renewal for a week. */
export const renewalNeeded = (auth: AuthFile, renewedAt: Date, now: number, horizonMs = renewBeforeExpiryMs): boolean => {
  const exp = accessTokenExpiry(auth), last = auth.last_refresh ? Date.parse(auth.last_refresh) : NaN;
  return exp === null || exp - now < horizonMs || !Number.isFinite(last) || now - last > renewAfterLastRefreshMs || now - renewedAt.getTime() >= renewAtLeastEveryMs;
};

/** Only an unambiguous usage limit marks the account used up; a plain rate limit (429 without a quota code) never does. */
const limitText = /usage limit|usage_limit_reached|insufficient_quota|quota exceeded/i;
const revokedText = /\b401\b|unauthori[sz]ed|refresh token.{0,40}(?:expired|revoked|reused|invalid|already used)|token_expired|token_revoked|invalidated|log ?in again|sign in again|not logged in|logged out/i;
/** The refresh server's refusal as the CLI words it, without the plain 401 answers an access token alone can cause. */
const refreshRejectedText = /refresh[ _]token[ _](?:(?:has|was|is)(?: been)? )?(?:expired|revoked|reused|invalid|already used)|access token could not be refreshed/i;
const units: Record<string, number> = { day: 86400000, hour: 3600000, minute: 60000, min: 60000, second: 1000, sec: 1000 };
/** The reset time of a usage limit answer ("try again at Dec 9th, 2026 3:15 PM", "try again in 2 days 3 hours 4 minutes", `resets_at`/`resets_in_seconds`). */
export const codexResetAt = (text: string, now: number): string | null => {
  const seconds = /"resets_in_seconds"\s*:\s*(\d+)/.exec(text), epoch = /"resets_at"\s*:\s*(\d{9,11})\b/.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  if (seconds) return new Date(now + Number(seconds[1]) * 1000).toISOString();
  const relative = /try again in ((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)[\s,and]*)+)/i.exec(text);
  if (relative) {
    let ms = 0;
    for (const m of relative[1]!.matchAll(/(\d+)\s*(day|hour|hr|minute|min|second|sec)/gi)) ms += Number(m[1]) * (units[m[2]!.toLowerCase() === 'hr' ? 'hour' : m[2]!.toLowerCase()] ?? 0);
    return ms > 0 ? new Date(now + ms).toISOString() : null;
  }
  const absolute = /try again at ([^\n]{3,50}?)(?:\.(?:\s|$)|\s*$)/im.exec(text);
  if (absolute) {
    const parsed = Date.parse(`${absolute[1]!.replace(/(\d)(?:st|nd|rd|th)\b/g, '$1')} UTC`.replace(/ UTC UTC$/, ' UTC'));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
};

export interface CodexLoginStore {
  codexLogin(): Promise<{ ciphertext: string; renewedAt: Date; exhaustedAt: Date | null; exhaustedUntil: Date | null } | null>;
  insertCodexLogin(ciphertext: string, at: Date): Promise<boolean>;
  saveCodexLogin(ciphertext: string, at: Date): Promise<void>;
  deleteCodexLogin(): Promise<void>;
  markCodexExhausted(exhausted: { at: Date; until: Date | null } | null): Promise<void>;
  tryCodexLease(holder: string, now: Date, expiresAt: Date): Promise<boolean>;
  /** The execution holding an unexpired lease at `now`, or null. */
  codexLeaseHolder(now: Date): Promise<string | null>;
  releaseCodexLease(holder: string): Promise<void>;
  claimUsageAlert(key: string, kind: string): Promise<boolean>;
}
export interface CodexLoginOptions {
  now?: () => number; run?: ProcessRunner; sleep?: (ms: number) => Promise<void>;
  sink?: SanityAlertSink; channel?: string;
  /** How long acquire() waits for the lease, and how often it asks (defaults: 30 minutes, 15 seconds). */
  waitMs?: number; pollMs?: number; timeoutMs?: number;
}
const renewalHolder = 'codex-renewal';

/**
 * The coding hold's hook for a run whose agent met its account's usage limit during the run: only the ChatGPT
 * subscription is marked used up in the broker. Probe answers never come here (a 409 is another execution's lease, a
 * 429 comes from the broker's own mark). Never throws.
 */
export const markRunExhausted = (login: Pick<CodexLogin, 'markExhausted'> | undefined) => async (account: Account, resetAt: string | null): Promise<void> => {
  if (account !== 'chatgpt' || !login) return;
  try { await login.markExhausted(resetAt); } catch { /* the hold never fails a run */ }
};
export class CodexLogin {
  private now: () => number;
  private run: ProcessRunner;
  private sleep: (ms: number) => Promise<void>;
  /** Serializes the in-process work on the login (bootstrap, renewal). */
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private store: CodexLoginStore, private settings: CodexLoginSettings, private options: CodexLoginOptions = {}) {
    this.now = options.now ?? Date.now; this.run = options.run ?? runProcess;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }
  /** Stores the deploy secret as the login, only when none is stored. True when it did. */
  bootstrap(): Promise<boolean> {
    return this.serial(async () => {
      if (await this.store.codexLogin()) return false;
      parseAuth(this.settings.authJson);
      const stored = await this.store.insertCodexLogin(encryptLogin(this.settings.authJson, this.settings.key), new Date(this.now()));
      if (stored) this.log('bootstrapped');
      return stored;
    });
  }
  /** A coding run met the account's usage limit: marks it used up (until `resetAt` where named, else asked again after an hour). */
  async markExhausted(resetAt: string | null): Promise<void> {
    await this.store.markCodexExhausted({ at: new Date(this.now()), until: resetAt ? new Date(resetAt) : null });
    this.log('exhausted', { resetAt, source: 'run' });
  }
  /** The exhaustion of the account while it lasts, for the provider hold (account ChatGPT-Abo); null otherwise. */
  async exhaustion(): Promise<Exhaustion | null> {
    const login = await this.store.codexLogin();
    if (!login?.exhaustedAt) return null;
    const now = this.now();
    if (login.exhaustedUntil ? login.exhaustedUntil.getTime() <= now : login.exhaustedAt.getTime() + exhaustedRetryMs <= now) return null;
    return { account: 'chatgpt', resetAt: login.exhaustedUntil?.toISOString() ?? null };
  }
  /**
   * The scheduled pass (hourly, and at start): renews when due. A lease held by a run skips it; the run's own start
   * renews first when the token would expire before it ends.
   */
  async maintain(): Promise<'renewed' | 'skipped' | 'busy' | 'off'> {
    await this.bootstrap();
    const now = this.now();
    if (!await this.store.tryCodexLease(renewalHolder, new Date(now), new Date(now + 15 * 60000 + (this.options.timeoutMs ?? 120000)))) return 'busy';
    try { return await this.renewIfDue(0); } finally { await this.store.releaseCodexLease(renewalHolder); }
  }
  private async renewIfDue(runMs: number): Promise<'renewed' | 'skipped'> {
    const login = await this.store.codexLogin();
    if (!login) throw new CodexLoginError('CODEX_LOGIN_MISSING');
    const auth = parseAuth(decryptLogin(login.ciphertext, this.settings.key));
    if (!renewalNeeded(auth, login.renewedAt, this.now(), renewBeforeExpiryMs + runMs)) return 'skipped';
    await this.renew(auth);
    return 'renewed';
  }
  /**
   * Gives the lease to one execution (waits while another holds it) and renews first when due. A failed renewal is
   * passed over while the stored token outlasts the run. The lease expires `runLimitMs` + 15 minutes after the grant.
   */
  async acquire(executionId: string, runLimitMs: number, wait = true, releaseOnError = true): Promise<void> {
    const deadline = this.now() + (wait ? this.options.waitMs ?? 30 * 60000 : 0);
    for (;;) {
      const now = this.now();
      if (await this.store.tryCodexLease(executionId, new Date(now), new Date(now + runLimitMs + leaseGraceMs))) break;
      if (now >= deadline) throw new CodexLoginError('CODEX_LEASE_BUSY');
      await this.sleep(this.options.pollMs ?? 15000);
    }
    try {
      await this.bootstrap();
      const login = await this.store.codexLogin();
      if (!login) throw new CodexLoginError('CODEX_LOGIN_MISSING');
      if (await this.exhaustion()) throw new CodexLoginError('CODEX_EXHAUSTED');
      try { await this.renewIfDue(runLimitMs); } catch (error) { if (!await this.stillLasts(error, runLimitMs)) throw error; }
    } catch (error) { if (releaseOnError) await this.store.releaseCodexLease(executionId); throw error; }
  }
  /** Whether the stored token serves the run although the renewal failed; a dropped (revoked) login never does. */
  private async stillLasts(error: unknown, runLimitMs: number): Promise<boolean> {
    if (!(error instanceof CodexLoginError) || (error.code !== 'CODEX_RENEWAL_FAILED' && error.code !== 'CODEX_UNAVAILABLE')) return false;
    const login = await this.store.codexLogin();
    if (!login) return false;
    const expiry = accessTokenExpiry(parseAuth(decryptLogin(login.ciphertext, this.settings.key)));
    return expiry !== null && expiry - this.now() > runLimitMs + leaseGraceMs;
  }
  /**
   * The grant of the token route: the lease of this execution (the same one again on a repeated call; another holder
   * answers CODEX_LEASE_BUSY at once instead of waiting), renewed so the token outlasts the run limit plus 15 minutes.
   * Returns the access token, the account id of the login and the token's expiry; the refresh token never leaves.
   */
  async grant(executionId: string, runLimitMs: number): Promise<{ accessToken: string; accountId: string | null; expiresAt: string }> {
    // A repeated call (the code job after the validate job) keeps the lease when it fails: the first job still uses the token.
    const held = await this.store.codexLeaseHolder(new Date(this.now())) === executionId;
    await this.acquire(executionId, runLimitMs, false, !held);
    try {
      const login = await this.store.codexLogin();
      if (!login) throw new CodexLoginError('CODEX_LOGIN_MISSING');
      const auth = parseAuth(decryptLogin(login.ciphertext, this.settings.key));
      const accessToken = auth.tokens?.access_token, expiry = accessTokenExpiry(auth);
      if (typeof accessToken !== 'string' || !accessToken || expiry === null) throw new CodexLoginError('CODEX_AUTH_INVALID');
      const accountId = auth.tokens?.account_id;
      return { accessToken, accountId: typeof accountId === 'string' ? accountId : null, expiresAt: new Date(expiry).toISOString() };
    } catch (error) { if (!held) await this.store.releaseCodexLease(executionId); throw error; }
  }
  release(executionId: string): Promise<void> { return this.store.releaseCodexLease(executionId); }

  /** One renewal by the official CLI in a private temporary CODEX_HOME; the written-back auth.json is stored encrypted again. */
  private renew(auth: AuthFile): Promise<void> {
    return this.serial(async () => {
      const home = await mkdtemp(join(this.settings.tmp ?? tmpdir(), 'sf-codex-'));
      // The CLI refreshes only an expired access token (JWT `exp`): the temporary copy gets one, which is never stored.
      const expired = withExpiry(auth.tokens?.access_token, Math.floor(this.now() / 1000) - 3600);
      const temporary: AuthFile = expired ? { ...auth, tokens: { ...auth.tokens, access_token: expired } } : auth;
      const secrets = () => [...tokensOf(auth), ...tokensOf(temporary)];
      try {
        await chmod(home, 0o700);
        // The backdated last_refresh shows afterwards whether the CLI wrote a renewed login.
        const backdated = new Date(this.now() - 30 * 86400000).toISOString();
        await writeFile(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
        await writeFile(join(home, 'auth.json'), JSON.stringify({ ...temporary, last_refresh: backdated }), { mode: 0o600 });
        const result = await this.run(this.settings.bin, ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', 'Reply with one word: ok'], {
          cwd: home, stdin: '', timeoutMs: this.options.timeoutMs ?? 120000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: home, CODEX_HOME: home,
            ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
            ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}) } })
          .catch(() => { this.log('renewal-failed', { stage: 'spawn' }); throw new CodexLoginError('CODEX_UNAVAILABLE'); });
        const output = `${result.stdout}\n${result.stderr ?? ''}`;
        // The CLI may have written the file even when the request then hit the limit: keep what it wrote.
        let written: AuthFile | null = null;
        try { written = parseAuth(await readFile(join(home, 'auth.json'), 'utf8')); } catch { written = null; }
        const refreshed = !!written && written.last_refresh !== backdated && Number.isFinite(Date.parse(written.last_refresh ?? ''));
        // A refresh answer without a new access token leaves the expired copy in the file: keep the real one.
        if (expired && written?.tokens?.access_token === expired) written = { ...written, tokens: { ...written.tokens, access_token: auth.tokens?.access_token } };
        if (written && refreshed) await this.store.saveCodexLogin(encryptLogin(JSON.stringify(written), this.settings.key), new Date(this.now()));
        if (limitText.test(output) && result.code !== 0) {
          const until = codexResetAt(output, this.now());
          await this.store.markCodexExhausted({ at: new Date(this.now()), until: until ? new Date(until) : null });
          this.log('exhausted', { resetAt: until });
          throw new CodexLoginError('CODEX_USAGE_LIMIT');
        }
        if (!written || !refreshed) {
          this.log('renewal-failed', { stage: 'cli', exitCode: result.code, message: this.scrub(output, [...secrets(), ...(written ? tokensOf(written) : [])]) });
          // Only a renewal that failed for good drops the login: a login renewed in this pass is never dropped.
          // While the stored token is valid, the CLI held one the broker broke itself: after a passing refresh failure a
          // 401 only answers that copy, so only a refused refresh token counts.
          const revoked = expired && (accessTokenExpiry(auth) ?? 0) > this.now() ? refreshRejectedText : revokedText;
          if (result.code !== 0 && revoked.test(output)) await this.failed();
          throw new CodexLoginError('CODEX_RENEWAL_FAILED');
        }
        if (result.code !== 0) {
          // The renewal itself succeeded and is stored; only the one-word request failed afterwards.
          this.log('renewed', { request: 'failed', exitCode: result.code, message: this.scrub(output, [...secrets(), ...tokensOf(written)]) });
          return;
        }
        if (await this.store.codexLogin().then(l => l?.exhaustedAt)) await this.store.markCodexExhausted(null);
        this.log('renewed');
      } finally { await rm(home, { recursive: true, force: true }); }
    });
  }
  /** The login is gone for good (revoked): one Slack message per secret, then the stored login is dropped so the secret is read again. */
  private async failed() {
    const fingerprint = createHash('sha256').update(this.settings.authJson).digest('hex').slice(0, 16);
    await this.store.deleteCodexLogin();
    this.log('login-lost');
    if (this.options.sink && this.options.channel && await this.store.claimUsageAlert(`codex-login:${fingerprint}`, 'codex-login')) {
      await this.options.sink.post(this.options.channel, ['SF ChatGPT-Abo: der Login ist ungültig (Erneuerung endgültig fehlgeschlagen, z. B. Token widerrufen).',
        'Bitte lokal mit eigenem CODEX_HOME neu einloggen (`codex login`) und das Deploy-Secret BROKER_CODEX_AUTH_JSON durch die neue auth.json ersetzen; der Broker liest es danach wieder ein.',
        'Bis dahin läuft nichts auf dem ChatGPT-Abo.'].join('\n')).catch(() => undefined);
    }
  }
  private scrub(text: string, secrets: string[]): string {
    let out = text;
    for (const s of secrets) out = out.split(s).join('[token]');
    return out.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[token]').replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[token]').replace(/\s+/g, ' ').trim().slice(-200);
  }
  private log(outcome: string, details: Record<string, string | number | null> = {}) {
    console.log(JSON.stringify({ event: 'factory-codex-login', outcome, ...details }));
  }
}

/** Starts the scheduled pass (every hour; renews at the latest weekly even without runs). Returns the stop function. */
export function startCodexLogin(login: CodexLogin, intervalMs = 3600000): () => void {
  const pass = () => { void login.maintain().catch(error => console.warn(JSON.stringify({ event: 'factory-codex-login', outcome: 'pass-failed', code: error instanceof CodexLoginError ? error.code : 'unknown' }))); };
  pass();
  const timer = setInterval(pass, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
