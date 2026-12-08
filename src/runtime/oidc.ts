import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';

/** The audience a coding job asks its OIDC token for when it calls the broker. */
export const oidcAudience = 'software-factory-broker';
export const githubOidcIssuer = 'https://token.actions.githubusercontent.com';
const clockSkewMs = 60000, jwksTtlMs = 3600000, jwksRefetchMinMs = 60000;

export interface GithubOidcClaims { repository: string; repositoryVisibility: string; runId: string; workflowRef: string }
/** A fixed code only: what failed is never put into the error. */
export class OidcError extends Error { constructor(readonly code: 'OIDC_INVALID' | 'OIDC_UNAVAILABLE') { super(code); } }
interface Jwk { kid?: string; kty?: string; alg?: string; use?: string; n?: string; e?: string }
export type JwksFetch = (url: string) => Promise<unknown>;
const defaultFetch: JwksFetch = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('JWKS_HTTP');
  return response.json();
};

/** Verifies the OIDC token of a GitHub Actions job (RS256, issuer, audience, validity); the JWKS is cached and refetched for an unknown key id. */
export class GithubOidcVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private pending: Promise<void> | null = null;
  constructor(private options: { jwksUrl?: string; fetchJwks?: JwksFetch; now?: () => number; issuer?: string; audience?: string } = {}) {}
  private now() { return this.options.now?.() ?? Date.now(); }
  private async refresh(): Promise<void> {
    this.pending ??= (async () => {
      try {
        const body = await (this.options.fetchJwks ?? defaultFetch)(this.options.jwksUrl ?? `${githubOidcIssuer}/.well-known/jwks`) as { keys?: Jwk[] };
        const keys = new Map<string, KeyObject>();
        for (const jwk of body.keys ?? []) {
          if (jwk.kty !== 'RSA' || !jwk.kid || (jwk.use && jwk.use !== 'sig') || (jwk.alg && jwk.alg !== 'RS256')) continue;
          try { keys.set(jwk.kid, createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })); } catch { /* skip an unreadable key */ }
        }
        this.keys = keys; this.fetchedAt = this.now();
      } catch { throw new OidcError('OIDC_UNAVAILABLE'); } finally { this.pending = null; }
    })();
    return this.pending;
  }
  private async key(kid: string): Promise<KeyObject | undefined> {
    if (this.keys.size === 0 || this.now() - this.fetchedAt > jwksTtlMs) await this.refresh();
    else if (!this.keys.has(kid) && this.now() - this.fetchedAt > jwksRefetchMinMs) await this.refresh();
    return this.keys.get(kid);
  }
  async verify(token: string): Promise<GithubOidcClaims> {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new OidcError('OIDC_INVALID');
    let header: { alg?: unknown; kid?: unknown }, payload: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    } catch { throw new OidcError('OIDC_INVALID'); }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !payload || typeof payload !== 'object') throw new OidcError('OIDC_INVALID');
    const key = await this.key(header.kid);
    if (!key) throw new OidcError('OIDC_INVALID');
    const verifier = createVerify('RSA-SHA256').update(`${parts[0]}.${parts[1]}`);
    if (!verifier.verify(key, Buffer.from(parts[2]!, 'base64url'))) throw new OidcError('OIDC_INVALID');
    const now = this.now(), aud = payload.aud, audience = this.options.audience ?? oidcAudience;
    const { exp, nbf, iat } = payload as { exp?: unknown; nbf?: unknown; iat?: unknown };
    if (payload.iss !== (this.options.issuer ?? githubOidcIssuer)) throw new OidcError('OIDC_INVALID');
    if (!(typeof aud === 'string' ? aud === audience : Array.isArray(aud) && aud.includes(audience))) throw new OidcError('OIDC_INVALID');
    if (typeof exp !== 'number' || exp * 1000 + clockSkewMs <= now) throw new OidcError('OIDC_INVALID');
    if (typeof nbf === 'number' && nbf * 1000 - clockSkewMs > now) throw new OidcError('OIDC_INVALID');
    if (typeof iat === 'number' && iat * 1000 - clockSkewMs > now) throw new OidcError('OIDC_INVALID');
    const { repository, repository_visibility: visibility, run_id: runId, workflow_ref: workflowRef } = payload as Record<string, unknown>;
    if (typeof repository !== 'string' || typeof visibility !== 'string' || typeof workflowRef !== 'string' || (typeof runId !== 'string' && typeof runId !== 'number')) throw new OidcError('OIDC_INVALID');
    return { repository, repositoryVisibility: visibility, runId: String(runId), workflowRef };
  }
}
