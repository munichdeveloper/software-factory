import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { z } from 'zod';
import { githubPause, lowFraction, pausedError, quota, quotaExhausted, quotaWaitMs, windowName, type QuotaReserve } from './quota.js';

/**
 * What the broker asks GitHub for, per route template, and what GitHub reports about the installation's limit.
 * The limit is shared with every other user of the same App installation, so an exhausted limit stops task
 * reconciliation; without these numbers the consumer can only be guessed. One line per minute with requests.
 */
export class GitHubUsage {
  private routes = new Map<string, number>(); private failures = new Map<number, number>(); private notModified = 0;
  private limits = new Map<string, { used: number; remaining: number }>();
  /** Per limit window: the highest `used` seen, the value before our first request, our counted requests, and the state of the interval. */
  private windows = new Map<string, { reset: number; base: number; max: number; own: number; intervalBase: number; intervalOwn: number; touched: boolean; lowLogged: boolean }>();
  constructor(private reserve: QuotaReserve = quota, private log: (line: Record<string, unknown>) => void = line => console.log(JSON.stringify(line)), private now: () => number = Date.now) {}
  record(route: string, headers: Record<string, unknown>, failedStatus?: number, unchanged = false) {
    this.routes.set(route, (this.routes.get(route) ?? 0) + 1);
    if (unchanged) this.notModified++;
    if (failedStatus !== undefined) this.failures.set(failedStatus, (this.failures.get(failedStatus) ?? 0) + 1);
    const used = Number(headers['x-ratelimit-used']), remaining = Number(headers['x-ratelimit-remaining']), reset = Number(headers['x-ratelimit-reset']);
    // GitHub reports more than one window for an installation; they differ by their reset time.
    if (!Number.isFinite(used) || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    const resource = String(headers['x-ratelimit-resource'] ?? 'core'), name = windowName(resource, reset);
    this.limits.set(name, { used, remaining });
    // A 304 answer does not count against the limit; neither does it say anything about who else used it.
    const counted = unchanged ? 0 : 1;
    let w = this.windows.get(name);
    if (!w) { w = { reset, base: used - counted, max: used - counted, own: 0, intervalBase: used - counted, intervalOwn: 0, touched: false, lowLogged: false }; this.windows.set(name, w); }
    w.max = Math.max(w.max, used); w.own += counted; w.intervalOwn += counted; w.touched = true;
    if (resource !== 'core') return;
    this.reserve.observe(used, remaining, reset);
    const limit = used + remaining;
    if (!w.lowLogged && limit > 0 && remaining < limit * lowFraction) {
      w.lowLogged = true;
      this.log({ event: 'github-quota-low', window: name, remaining, limit, own: w.own, foreign: Math.max(0, w.max - w.base - w.own) });
    }
  }
  /** The numbers since the last call, or null when nothing was requested. */
  flush() {
    if (!this.routes.size) return null;
    const total = [...this.routes.values()].reduce((a, b) => a + b, 0);
    // Foreign share: the growth of `used` in the interval minus what this broker counted itself (other users of the installation).
    const foreign: Record<string, number> = {};
    for (const [name, w] of this.windows) {
      if (w.touched) foreign[name] = Math.max(0, w.max - w.intervalBase - w.intervalOwn);
      w.intervalBase = w.max; w.intervalOwn = 0; w.touched = false;
      if (w.reset * 1000 < this.now() - 60000) this.windows.delete(name);
    }
    const summary = { event: 'github-requests', total, routes: Object.fromEntries([...this.routes].sort((a, b) => b[1] - a[1]).slice(0, 8)),
      notModified: this.notModified, failures: Object.fromEntries(this.failures), limits: Object.fromEntries(this.limits), foreign };
    this.routes.clear(); this.failures.clear(); this.limits.clear(); this.notModified = 0;
    return summary;
  }
}
const usage = new GitHubUsage();

/**
 * Conditional GET requests (software-factory, 2026-11-18): every reconciliation reads the same repository, configuration,
 * issues, timelines and permissions again, and one pass over six repositories cost about 450 requests, so the broker
 * alone used the installation's 5000 per hour. GitHub answers an unchanged resource with 304 when the request names its
 * ETag, and a 304 does not count against the limit. The cache keeps the last answer per URL and repository.
 *
 * Bounded by size, not only by count (software-factory#194, 2026-11-20): 3000 whole answers as live objects (issue
 * lists and timelines of 100 items with their bodies) filled the broker's 505 MB heap in about 4.5 hours, and it died
 * with "JavaScript heap out of memory" twice a day. Answers are kept as their JSON text, which is smaller than the
 * object graph and gives every hit a fresh copy; the least recently used ones go first once `maxBytes` is reached.
 * Binary answers (ArrayBuffer) and single answers above an eighth of the budget are not cached.
 */
export class ConditionalCache {
  private entries = new Map<string, { etag: string; json: string }>();
  private size = 0;
  constructor(private maxBytes = 64 * 1024 * 1024, private maxEntries = 3000) {}
  etag(key: string) { return this.entries.get(key)?.etag; }
  /** A copy, so callers (Octokit's paginate normalises list responses in place) never change the cached answer. */
  cached<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key); this.entries.set(key, entry);
    return JSON.parse(entry.json) as T;
  }
  store(key: string, etag: unknown, response: { data?: unknown }) {
    this.remove(key);
    if (typeof etag !== 'string' || !etag || !cacheable(response.data)) return;
    let json: string;
    try { json = JSON.stringify(response); } catch { return; }
    // String length counts UTF-16 units; V8 keeps Latin-1 text in one byte per unit, so this errs on the large side.
    const bytes = json.length;
    if (bytes > this.maxBytes / 8) return;
    while (this.entries.size && (this.size + bytes > this.maxBytes || this.entries.size >= this.maxEntries)) this.remove(this.entries.keys().next().value!);
    this.entries.set(key, { etag, json }); this.size += bytes;
  }
  stats() { return { entries: this.entries.size, mb: Math.round(this.size / 104857.6) / 10 }; }
  private remove(key: string) {
    const entry = this.entries.get(key);
    if (entry) { this.size -= entry.json.length; this.entries.delete(key); }
  }
}
function cacheable(data: unknown) {
  return data === null || data === undefined || typeof data === 'string' || typeof data === 'number' || typeof data === 'boolean' ||
    (typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data) && !(data instanceof Blob));
}
function cacheBudget(value = process.env.FACTORY_GITHUB_CACHE_MB) {
  const mb = Number(value);
  return Number.isFinite(mb) && mb >= 1 && mb <= 512 ? mb * 1024 * 1024 : undefined;
}
const conditional = new ConditionalCache(cacheBudget());
/**
 * A full list page without a next link (controla#133, 2026-11-19): GitHub's ETag covers the page's items, not its Link
 * header. Cached when an issue had exactly 100 comments, page 1 stayed "unchanged" (304) after comment 101, the cached
 * answer named no next page, and pagination ended at 100: the broker never saw the newest intent (NO_MATCHING_INTENT)
 * and every later event on that issue. Such a page is never cached, so the next read sees the new Link header.
 */
/**
 * The run list is read fresh (software-factory#780, 2026-12-15): the runner pool finds waiting jobs only through
 * `GET /repos/{owner}/{repo}/actions/runs?status=queued|in_progress|waiting|pending`. Answered from the cache on a 304, the list
 * did not name a run that had been created since, and a job waited 95 minutes without a runner until the run was
 * restarted. One uncached request per pass and repository is the price of a list that cannot hide a run.
 * The same holds for one workflow's runs since a time (`created`, software-factory#1040): a newer deploy must not be hidden.
 */
export function volatileList(url: string): boolean {
  const { pathname, searchParams } = new URL(url, 'https://api.github.com');
  return /\/actions\/runs$/.test(pathname) || searchParams.has('created') && /\/actions\/workflows\/[^/]+\/runs$/.test(pathname);
}
export function openEndedPage(url: string, response: { data: unknown; headers: Record<string, unknown> }): boolean {
  if (!Array.isArray(response.data)) return false;
  const perPage = Number(new URL(url, 'https://api.github.com').searchParams.get('per_page') ?? 30);
  const link = typeof response.headers.link === 'string' ? response.headers.link : '';
  return response.data.length >= perPage && !/rel="next"/.test(link);
}
// The cache and the heap ride along, so a growing broker shows in its logs long before it runs out (software-factory#194).
setInterval(() => {
  const summary = usage.flush();
  if (summary) console.log(JSON.stringify({ ...summary, cache: conditional.stats(), heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
}, 60000).unref();
/** The App's installation on one repository, asked with the App's own JWT (no installation token is created). */
export async function appInstallationId(options: { appId: string; privateKey: string }, owner: string, repo: string, fetcher: typeof fetch = fetch): Promise<number> {
  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  const app = new Octokit({ authStrategy: createAppAuth, auth: { appId: options.appId, privateKey: options.privateKey.replaceAll('\\n', '\n') }, request: { timeout: 20000, fetch: fetcher }, log: silent });
  const { data } = await app.apps.getRepoInstallation({ owner, repo });
  return z.number().int().positive().safe().parse(data.id);
}
/** The App key stays in the broker; EVERY installation token is limited to one numeric repository. */
/** What the broker's coding, publishing and merge paths ask for. Other uses name their own, narrower permissions. */
export const runtimePermissions = { contents: 'write', issues: 'write', pull_requests: 'write', actions: 'write' } as const;
export function scopedRuntimeGitHub(options: { appId: string; privateKey: string; installationId: number; repositoryId: number;
  permissions?: Record<string, 'read' | 'write'> }, fetcher: typeof fetch = fetch): Octokit {
  if (!Number.isSafeInteger(options.installationId) || options.installationId <= 0 || !Number.isSafeInteger(options.repositoryId) || options.repositoryId <= 0) throw new Error('INVALID_APP_SCOPE');
  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  const app = new Octokit({ authStrategy: createAppAuth, auth: { appId: options.appId, privateKey: options.privateKey.replaceAll('\\n', '\n') }, request: { timeout: 20000, fetch: fetcher }, log: silent });
  const scoped = new Octokit({ request: { timeout: 20000, fetch: fetcher }, log: silent });
  scoped.hook.wrap('request', async (request, parameters) => {
    // An exhausted quota is a wait (software-factory#588): no request leaves the broker until the reset time.
    const paused = githubPause.until();
    if (paused !== null) throw pausedError(paused);
    const authentication = z.object({ token: z.string().min(1) }).parse(await app.auth({
      type: 'installation', installationId: options.installationId, repositoryIds: [options.repositoryId],
      permissions: options.permissions ?? runtimePermissions,
    }));
    // Hooks share the original options object; inner hooks may ignore a replacement object.
    parameters.headers.authorization = `token ${authentication.token}`;
    const route = `${parameters.method} ${parameters.url}`;
    // Streamed answers (artifact and log downloads, parseSuccessResponseBody: false) are neither cacheable nor clonable:
    // structuredClone of their ReadableStream threw DataCloneError, and every coding result failed as OPERATION_FAILED.
    const streamed = (parameters.request as { parseSuccessResponseBody?: boolean } | undefined)?.parseSuccessResponseBody === false;
    const url = scoped.request.endpoint(parameters).url;
    const key = parameters.method === 'GET' && !streamed && !volatileList(url) ? `${options.repositoryId} ${url}` : undefined;
    const etag = key ? conditional.etag(key) : undefined;
    if (etag) parameters.headers['if-none-match'] = etag;
    try {
      const response = await request(parameters); usage.record(route, response.headers);
      if (key && !openEndedPage(scoped.request.endpoint(parameters).url, response)) conditional.store(key, response.headers.etag, response);
      return response;
    } catch (error) {
      const failed = error as { status?: unknown; response?: { headers?: Record<string, unknown> } };
      const cached = key && failed.status === 304 ? conditional.cached<Awaited<ReturnType<typeof request>>>(key) : undefined;
      if (cached) { usage.record(route, failed.response?.headers ?? {}, undefined, true); return cached; }
      usage.record(route, failed.response?.headers ?? {}, typeof failed.status === 'number' ? failed.status : 0);
      const exhausted = quotaExhausted(error);
      if (exhausted) githubPause.pause(Date.now() + quotaWaitMs(exhausted.resetAt));
      throw error;
    }
  });
  return scoped;
}

/** Why the private companion repository cannot be used; `reason` is what the acceptance log names. */
export class CompanionUnavailable extends Error {
  constructor(readonly reason: 'app-not-installed' | 'installation-not-allowed' | 'unreachable', message: string) { super(message); this.name = 'CompanionUnavailable'; }
}
/** The permissions of the companion repository's token: issues only (reading the metadata is included). */
export const companionPermissions = { issues: 'write' } as const;
/**
 * The client for the private companion repository of `acceptance.privateRepository` (software-factory#995): the installation is looked up at run time with the
 * App's JWT (the repository is no Factory repository and not registered), must be on the allow list, and the token is limited to the repository's numeric id and
 * `issues: write`. Nothing is remembered: a later installation or allow-listing works on the next call.
 */
export async function companionGitHub(options: { appId: string; privateKey: string; slug: string; allowedInstallationIds: string | undefined }, fetcher: typeof fetch = fetch): Promise<Octokit> {
  const [owner, repo] = options.slug.split('/') as [string, string];
  let installationId: number;
  try { installationId = await appInstallationId(options, owner, repo, fetcher); }
  catch (error) {
    if ((error as { status?: number }).status === 404) throw new CompanionUnavailable('app-not-installed', 'App not installed on the companion repository');
    throw new CompanionUnavailable('unreachable', 'installation lookup failed');
  }
  if (!(options.allowedInstallationIds ?? '').split(',').map(x => x.trim()).includes(String(installationId))) throw new CompanionUnavailable('installation-not-allowed', 'installation not allow-listed');
  let repositoryId: number;
  try {
    // The numeric id is needed for the scoped token; it is read with a token for this one repository that may only read metadata.
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    const app = new Octokit({ authStrategy: createAppAuth, auth: { appId: options.appId, privateKey: options.privateKey.replaceAll('\\n', '\n') }, request: { timeout: 20000, fetch: fetcher }, log: silent });
    const { token } = z.object({ token: z.string().min(1) }).parse(await app.auth({ type: 'installation', installationId, repositoryNames: [repo], permissions: { metadata: 'read' } }));
    const reader = new Octokit({ auth: token, request: { timeout: 20000, fetch: fetcher }, log: silent });
    repositoryId = z.number().int().positive().safe().parse((await reader.repos.get({ owner, repo })).data.id);
  } catch { throw new CompanionUnavailable('unreachable', 'repository id lookup failed'); }
  return scopedRuntimeGitHub({ appId: options.appId, privateKey: options.privateKey, installationId, repositoryId, permissions: companionPermissions }, fetcher);
}

/**
 * The commit identity GitHub attributes to this App's bot user (`<id>+<slug>[bot]@users.noreply.github.com`), resolved
 * once per process: the slug from the App itself, the bot user's id from the public user record. A Factory commit
 * then shows the App as its author, not a stranger's account that happens to own a guessed noreply address.
 */
let commitIdentity: Promise<{ name: string; email: string }> | undefined;
export function appCommitIdentity(appId: string, privateKey: string, api: Octokit, fetcher: typeof fetch = fetch) {
  commitIdentity ??= (async () => {
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    const app = new Octokit({ authStrategy: createAppAuth, auth: { appId, privateKey: privateKey.replaceAll('\\n', '\n') }, request: { timeout: 20000, fetch: fetcher }, log: silent });
    const { slug } = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/) }).parse((await app.request('GET /app')).data);
    const login = `${slug}[bot]`;
    const { id } = z.object({ id: z.number().int().positive() }).parse((await api.users.getByUsername({ username: login })).data);
    return { name: login, email: `${id}+${login}@users.noreply.github.com` };
  })();
  // A failed lookup is tried again on the next publication.
  commitIdentity.catch(() => { commitIdentity = undefined; });
  return commitIdentity;
}
