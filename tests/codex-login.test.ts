import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexLogin, CodexLoginError, codexLoginSettings, codexResetAt, decryptLogin, encryptLogin, markRunExhausted, renewalNeeded, type CodexLoginStore } from '../src/runtime/codex-login.js';
import { ProviderHolds } from '../src/runtime/provider-hold.js';

const key = Buffer.alloc(32, 7);
const hour = 3600000, day = 24 * hour;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const jwt = (exp: number) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`;
const authOf = (expAt: number, lastRefresh: number, refresh = 'test-refresh-token') => ({ auth_mode: 'chatgpt',
  tokens: { access_token: jwt(Math.floor(expAt / 1000)), refresh_token: refresh, id_token: 'test-id-token' }, last_refresh: new Date(lastRefresh).toISOString() });

class Memory implements CodexLoginStore {
  login: { ciphertext: string; renewedAt: Date; exhaustedAt: Date | null; exhaustedUntil: Date | null } | null = null;
  lease: { holder: string; expiresAt: number } | null = null;
  alerts = new Set<string>();
  async codexLogin() { return this.login; }
  async insertCodexLogin(ciphertext: string, at: Date) { if (this.login) return false; this.login = { ciphertext, renewedAt: at, exhaustedAt: null, exhaustedUntil: null }; return true; }
  async saveCodexLogin(ciphertext: string, at: Date) { this.login = { ...this.login!, ciphertext, renewedAt: at }; }
  async deleteCodexLogin() { this.login = null; }
  async markCodexExhausted(e: { at: Date; until: Date | null } | null) { this.login = { ...this.login!, exhaustedAt: e?.at ?? null, exhaustedUntil: e?.until ?? null }; }
  async tryCodexLease(holder: string, now: Date, expiresAt: Date) {
    if (this.lease && this.lease.holder !== holder && this.lease.expiresAt > now.getTime()) return false;
    this.lease = { holder, expiresAt: expiresAt.getTime() }; return true;
  }
  async codexLeaseHolder(now: Date) { return this.lease && this.lease.expiresAt > now.getTime() ? this.lease.holder : null; }
  async releaseCodexLease(holder: string) { if (this.lease?.holder === holder) this.lease = null; }
  async claimUsageAlert(k: string, kind: string) { const id = `${k}:${kind}`; if (this.alerts.has(id)) return false; this.alerts.add(id); return true; }
}

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'sf-codex-test-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

/** A stub for the Codex CLI: `mode` ok rewrites auth.json with a new refresh; the others print a message. */
async function stub(mode: 'ok' | 'limit' | 'revoked' | 'renewed-401' | 'rate', now = NOW) {
  const script = join(dir, 'codex-stub.sh');
  const fresh = JSON.stringify(authOf(now + 10 * day, now, 'test-refresh-token-new'));
  const body = {
    ok: `printf '%s' '${fresh}' > "$CODEX_HOME/auth.json"; stat -c %a "$CODEX_HOME" > "${dir}/mode"; echo ok`,
    limit: `echo "You've hit your usage limit. Try again at Dec 9th, 2026 3:15 PM." >&2; exit 1`,
    'renewed-401': `printf '%s' '${fresh}' > "$CODEX_HOME/auth.json"; echo "401 Unauthorized: token invalidated" >&2; exit 1`,
    rate: `echo "429 Too Many Requests: rate limit reached, try again in 20 seconds" >&2; exit 1`,
    revoked: `echo "401 Unauthorized: refresh token was revoked $(sed -n 's/.*"refresh_token":"\\([^"]*\\)".*/\\1/p' "$CODEX_HOME/auth.json")" >&2; exit 1`,
  }[mode];
  await writeFile(script, `#!/bin/sh\n${body}\n`); await chmod(script, 0o755);
  return script;
}
const make = (store: Memory, bin: string, extra = {}) => new CodexLogin(store, { authJson: JSON.stringify(authOf(NOW + hour, NOW - 7 * day)), key, bin }, { now: () => NOW, sleep: async () => {}, ...extra });

describe('encryption', () => {
  it('round-trips and rejects a wrong key or tampering', () => {
    const text = JSON.stringify(authOf(NOW, NOW));
    const stored = encryptLogin(text, key);
    expect(stored).not.toContain('test-refresh-token');
    expect(decryptLogin(stored, key)).toBe(text);
    expect(() => decryptLogin(stored, Buffer.alloc(32, 8))).toThrow(CodexLoginError);
    expect(() => decryptLogin(stored.slice(0, -4) + 'AAAA', key)).toThrow(CodexLoginError);
  });
  it('is off without both secrets or the CLI', () => {
    expect(codexLoginSettings({ CODEX_AUTH_JSON: '{}', CODEX_BIN: '/x' })).toBeUndefined();
    expect(codexLoginSettings({ CODEX_AUTH_KEY: 'a'.repeat(64), CODEX_BIN: '/x' })).toBeUndefined();
    expect(codexLoginSettings({ CODEX_AUTH_JSON: '{}', CODEX_AUTH_KEY: 'a'.repeat(64), CODEX_BIN: '/x' })?.key.length).toBe(32);
    expect(() => codexLoginSettings({ CODEX_AUTH_JSON: '{}', CODEX_AUTH_KEY: 'short', CODEX_BIN: '/x' })).toThrow();
  });
});

describe('bootstrap', () => {
  it('stores the secret only without a stored login', async () => {
    const store = new Memory(), login = make(store, '/none');
    expect(await login.bootstrap()).toBe(true);
    const first = store.login!.ciphertext;
    expect(first).not.toContain('refresh');
    expect(await make(store, '/none').bootstrap()).toBe(false);
    expect(store.login!.ciphertext).toBe(first);
  });
});

describe('renewal decision', () => {
  const renewed = new Date(NOW - day);
  it('renews on near expiry, old last_refresh and after a week', () => {
    expect(renewalNeeded(authOf(NOW + 2 * hour, NOW - day), renewed, NOW)).toBe(true);
    expect(renewalNeeded(authOf(NOW + 4 * hour, NOW - day), renewed, NOW)).toBe(false);
    expect(renewalNeeded(authOf(NOW + 10 * day, NOW - 7 * day), renewed, NOW)).toBe(true);
    expect(renewalNeeded(authOf(NOW + 10 * day, NOW - 5 * day), renewed, NOW)).toBe(false);
    expect(renewalNeeded(authOf(NOW + 10 * day, NOW - 5 * day), new Date(NOW - 8 * day), NOW)).toBe(true);
    expect(renewalNeeded({ tokens: { refresh_token: 'x', access_token: 'garbage' }, last_refresh: new Date(NOW).toISOString() }, renewed, NOW)).toBe(true);
  });
});

describe('renewal through the CLI stub', () => {
  it('stores the written-back login encrypted and removes the temporary home', async () => {
    const store = new Memory(), bin = await stub('ok'), login = make(store, bin, { }), log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = (await readdir(tmpdir())).filter(n => n.startsWith('sf-codex-'));
    expect(await login.maintain()).toBe('renewed');
    expect(JSON.parse(decryptLogin(store.login!.ciphertext, key)).tokens.refresh_token).toBe('test-refresh-token-new');
    expect((await readdir(tmpdir())).filter(n => n.startsWith('sf-codex-'))).toEqual(before);
    expect(String(await import('node:fs/promises').then(f => f.readFile(join(dir, 'mode'), 'utf8'))).trim()).toBe('700');
    expect(store.lease).toBeNull();
    expect(JSON.stringify(log.mock.calls)).not.toContain('refresh-token');
  });
  it('skips a login that is not due', async () => {
    const store = new Memory(), bin = await stub('ok');
    await store.insertCodexLogin(encryptLogin(JSON.stringify(authOf(NOW + 5 * day, NOW - day)), key), new Date(NOW - day));
    expect(await make(store, bin).maintain()).toBe('skipped');
  });
});

describe('limit', () => {
  it('records the exhaustion with its reset time and reports ChatGPT-Abo to the provider hold', async () => {
    const store = new Memory(), login = make(store, await stub('limit'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(login.maintain()).rejects.toMatchObject({ code: 'CODEX_USAGE_LIMIT' });
    expect(store.login!.exhaustedUntil?.toISOString()).toBe('2026-12-09T15:15:00.000Z');
    const exhaustion = await login.exhaustion();
    expect(exhaustion).toEqual({ account: 'chatgpt', resetAt: '2026-12-09T15:15:00.000Z' });
    const holds = new ProviderHolds({ now: () => NOW });
    holds.exhaustedAnswer({ repositoryId: 1, repository: 'o/r' }, 'coding', exhaustion!);
    const decision = await holds.coding({ repositoryId: 1, repository: 'o/r' }, [{ account: 'chatgpt' }]);
    expect(decision).toMatchObject({ held: true });
    expect((decision as { reason: string }).reason).toContain('ChatGPT-Abo');
    await expect(login.acquire('exec-1', hour)).rejects.toMatchObject({ code: 'CODEX_EXHAUSTED' });
    expect(store.lease).toBeNull();
  });
  it('a coding run at the usage limit marks only the ChatGPT subscription, and never fails the run', async () => {
    const store = new Memory(), login = make(store, await stub('ok'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await store.insertCodexLogin(encryptLogin(JSON.stringify(authOf(NOW + 5 * day, NOW - day)), key), new Date(NOW - day));
    const hook = markRunExhausted(login);
    await hook('openai', null); await hook('subscription', null);
    expect(await login.exhaustion()).toBeNull();
    await hook('chatgpt', '2026-12-09T15:15:00.000Z');
    expect(await login.exhaustion()).toEqual({ account: 'chatgpt', resetAt: '2026-12-09T15:15:00.000Z' });
    await expect(markRunExhausted({ markExhausted: async () => { throw new Error('store down'); } })('chatgpt', null)).resolves.toBeUndefined();
    await expect(markRunExhausted(undefined)('chatgpt', null)).resolves.toBeUndefined();
  });
  it('parses reset times', () => {
    expect(codexResetAt('try again in 1 day 2 hours 30 minutes', NOW)).toBe(new Date(NOW + day + 2.5 * hour).toISOString());
    expect(codexResetAt('{"resets_in_seconds":600}', NOW)).toBe(new Date(NOW + 600000).toISOString());
    expect(codexResetAt('{"resets_at":1796000000}', NOW)).toBe(new Date(1796000000000).toISOString());
    expect(codexResetAt('limit reached', NOW)).toBeNull();
  });
  it('clears after the reset time', async () => {
    const store = new Memory(); let now = NOW;
    const login = new CodexLogin(store, { authJson: JSON.stringify(authOf(NOW + day, NOW)), key, bin: '/none' }, { now: () => now });
    await login.bootstrap();
    await store.markCodexExhausted({ at: new Date(NOW), until: new Date(NOW + hour) });
    expect(await login.exhaustion()).not.toBeNull();
    now = NOW + 2 * hour;
    expect(await login.exhaustion()).toBeNull();
  });
});

describe('revoked login', () => {
  it('posts one Slack message without tokens, drops the login and reads the secret again', async () => {
    const store = new Memory(), posts: string[] = [];
    const sink = { post: async (_c: string, text: string) => { posts.push(text); } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const login = make(store, await stub('revoked'), { sink, channel: 'C1' });
    await expect(login.maintain()).rejects.toMatchObject({ code: 'CODEX_RENEWAL_FAILED' });
    expect(store.login).toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('BROKER_CODEX_AUTH_JSON');
    await expect(login.maintain()).rejects.toThrow();
    expect(posts).toHaveLength(1);
    const everything = JSON.stringify([posts, log.mock.calls]);
    expect(everything).not.toContain('test-refresh-token');
    expect(everything).not.toContain('eyJ');
  });
});

describe('renewed login with a failing request', () => {
  it('keeps the renewed login and neither alerts nor reads the secret again', async () => {
    const store = new Memory(), posts: string[] = [];
    const sink = { post: async (_c: string, text: string) => { posts.push(text); } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const login = make(store, await stub('renewed-401'), { sink, channel: 'C1' });
    expect(await login.maintain()).toBe('renewed');
    expect(JSON.parse(decryptLogin(store.login!.ciphertext, key)).tokens.refresh_token).toBe('test-refresh-token-new');
    expect(posts).toHaveLength(0);
    expect(store.login!.exhaustedAt).toBeNull();
    expect(JSON.stringify(log.mock.calls)).not.toContain('test-refresh-token');
  });
});

describe('rate limit', () => {
  it('does not mark the account as used up', async () => {
    const store = new Memory(), posts: string[] = [];
    const sink = { post: async (_c: string, text: string) => { posts.push(text); } };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const login = make(store, await stub('rate'), { sink, channel: 'C1' });
    await expect(login.maintain()).rejects.toMatchObject({ code: 'CODEX_RENEWAL_FAILED' });
    expect(store.login).not.toBeNull();
    expect(store.login!.exhaustedAt).toBeNull();
    expect(await login.exhaustion()).toBeNull();
    expect(posts).toHaveLength(0);
  });
});

describe('lease', () => {
  it('lets a second run wait, then take over after release or expiry', async () => {
    const store = new Memory(); let now = NOW;
    const login = new CodexLogin(store, { authJson: JSON.stringify(authOf(NOW + 5 * day, NOW)), key, bin: '/none' }, { now: () => now, waitMs: 60000, pollMs: 1000,
      sleep: async ms => { now += ms; } });
    await login.acquire('exec-1', hour);
    expect(store.lease).toMatchObject({ holder: 'exec-1', expiresAt: NOW + hour + 15 * 60000 });
    await expect(login.acquire('exec-2', hour)).rejects.toMatchObject({ code: 'CODEX_LEASE_BUSY' });
    expect(await login.maintain()).toBe('busy');
    await login.release('exec-1');
    await login.acquire('exec-2', hour);
    expect(store.lease?.holder).toBe('exec-2');
    // An orphaned lease lapses after the run limit plus 15 minutes.
    now += hour + 16 * 60000;
    await login.acquire('exec-3', hour);
    expect(store.lease?.holder).toBe('exec-3');
  });
  it('renews first when the token would expire before the run ends', async () => {
    const store = new Memory(), bin = await stub('ok');
    await store.insertCodexLogin(encryptLogin(JSON.stringify(authOf(NOW + 5 * hour, NOW - day)), key), new Date(NOW - day));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await make(store, bin).acquire('exec-1', 4 * hour);
    expect(JSON.parse(decryptLogin(store.login!.ciphertext, key)).tokens.refresh_token).toBe('test-refresh-token-new');
    expect(store.lease?.holder).toBe('exec-1');
  });
});

describe('forced refresh', () => {
  const store = async (expAt: number) => {
    const memory = new Memory(), text = JSON.stringify(authOf(expAt, NOW - 7 * day));
    await memory.insertCodexLogin(encryptLogin(text, key), new Date(NOW - day));
    return { memory, text };
  };
  /** A CLI that records the temporary auth.json and then runs `then`. */
  const recording = async (then: string) => {
    const script = join(dir, 'codex-record.sh');
    await writeFile(script, `#!/bin/sh\ncp "$CODEX_HOME/auth.json" "${dir}/seen.json"\n${then}\n`); await chmod(script, 0o755);
    return script;
  };
  const seen = async () => JSON.parse(await readFile(join(dir, 'seen.json'), 'utf8')) as ReturnType<typeof authOf>;
  const expOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { exp: number }).exp * 1000;

  it('gives the CLI an expired access token and leaves the stored login as it was', async () => {
    const { memory, text } = await store(NOW + 4 * day), log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stored = memory.login!.ciphertext;
    await expect(make(memory, await recording('exit 0')).maintain()).rejects.toMatchObject({ code: 'CODEX_RENEWAL_FAILED' });
    const temporary = await seen(), original = JSON.parse(text) as ReturnType<typeof authOf>;
    expect(expOf(temporary.tokens.access_token)).toBeLessThan(NOW);
    expect(temporary.tokens).toEqual({ ...original.tokens, access_token: temporary.tokens.access_token });
    expect(memory.login!.ciphertext).toBe(stored);
    expect(JSON.stringify(log.mock.calls)).not.toContain('eyJ');
  });
  it('never stores the temporary access token, also when the CLI renews only the rest', async () => {
    const { memory, text } = await store(NOW + 4 * day);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const bin = await recording(`sed -i 's/"last_refresh":"[^"]*"/"last_refresh":"${new Date(NOW).toISOString()}"/' "$CODEX_HOME/auth.json"`);
    expect(await make(memory, bin).maintain()).toBe('renewed');
    expect(JSON.parse(decryptLogin(memory.login!.ciphertext, key)).tokens).toEqual(JSON.parse(text).tokens);
  });
  it.each([['CODEX_RENEWAL_FAILED', false], ['CODEX_UNAVAILABLE', true]])('grants a long enough token after %s', async (_code, missing) => {
    const { memory, text } = await store(NOW + 4 * day), log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const login = make(memory, missing ? join(dir, 'no-such-cli') : await recording('exit 1'));
    await expect(login.grant('exec-1', hour)).resolves.toMatchObject({ accessToken: JSON.parse(text).tokens.access_token });
    expect(memory.lease?.holder).toBe('exec-1');
    expect(JSON.stringify(log.mock.calls)).toContain('renewal-failed');
  });
  it('refuses when the token does not outlast the run', async () => {
    const { memory } = await store(NOW + hour + 15 * 60000);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(make(memory, await recording('exit 1')).grant('exec-1', hour)).rejects.toMatchObject({ code: 'CODEX_RENEWAL_FAILED' });
    expect(memory.lease).toBeNull();
  });
  it('keeps the login when the temporary token is answered with 401 after a passing refresh failure', async () => {
    const { memory, text } = await store(NOW + 4 * day), posts: string[] = [];
    const sink = { post: async (_c: string, message: string) => { posts.push(message); } };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const stored = memory.login!.ciphertext;
    const bin = await recording(`echo "Failed to refresh token: 503 Service Unavailable" >&2; echo "401 Unauthorized: token_expired, please sign in again" >&2; exit 1`);
    await expect(make(memory, bin, { sink, channel: 'C1' }).grant('exec-1', hour)).resolves.toMatchObject({ accessToken: JSON.parse(text).tokens.access_token });
    expect(memory.login!.ciphertext).toBe(stored);
    expect(posts).toHaveLength(0);
  });
  it.each([
    ['a refused refresh', 4 * day, 'Your access token could not be refreshed. Please log out and sign in again.'],
    ['a reused refresh token code', 4 * day, '401 Unauthorized: refresh_token_reused'],
    ['a plain 401 once the stored token has expired', -hour, '401 Unauthorized'],
  ])('drops the login on %s', async (_case, left, message) => {
    const { memory } = await store(NOW + left);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(make(memory, await recording(`echo "${message}" >&2; exit 1`)).maintain()).rejects.toMatchObject({ code: 'CODEX_RENEWAL_FAILED' });
    expect(memory.login).toBeNull();
  });
  it('refuses a revoked login even with a long enough token', async () => {
    const { memory } = await store(NOW + 4 * day);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(make(memory, await stub('revoked')).acquire('exec-1', hour)).rejects.toMatchObject({ code: 'CODEX_RENEWAL_FAILED' });
    expect(memory.login).toBeNull();
    expect(memory.lease).toBeNull();
  });
});
