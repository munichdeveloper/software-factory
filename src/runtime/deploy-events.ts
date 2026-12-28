import { z } from 'zod';

/**
 * Production deploys from the Business OS event bus (software-factory#1106): the broker polls
 * `GET /api/events`, keeps the state per repository and environment and the cursor in its database, and the ops agent
 * reports a deploy that stays failed (`deploy-failed`). A deploy that did not reach its server is restarted
 * (deploy-rerun.ts). Without both settings nothing is polled.
 */

export const eventBusIntervalMs = 5 * 60000;
export const eventBusTimeoutMs = 15000;
/** Failed deploys kept per environment since the last success; the earliest ones count, later ones beyond this are not stored. */
export const deployFailuresMax = 500;

export interface DeployEvent {
  source: string; id: string; failed: boolean; at: string; repositoryId: number; environment: string; commit: string | null; url: string | null;
}
type Failure = { source: string; id: string; at: string; commit: string | null; url: string | null };
/** One environment of one repository: the latest success and every failure after it. */
export interface DeployState { succeededAt: string | null; failures: Failure[] }
export interface DeployFailure { environment: string; since: string; commit: string | null; url: string | null }

/**
 * The state after one more event. Only `time` decides, so duplicates (same source and id) and events that arrive late never
 * move the state wrongly: a success drops the failures up to its time, a failure not after the latest success is ignored.
 */
export function applyDeploy(state: DeployState | null, e: DeployEvent): DeployState {
  const current = state ?? { succeededAt: null, failures: [] };
  const time = Date.parse(e.at), succeeded = current.succeededAt === null ? -Infinity : Date.parse(current.succeededAt);
  if (time <= succeeded) return current;
  if (!e.failed) return { succeededAt: e.at, failures: current.failures.filter(f => Date.parse(f.at) > time) };
  if (current.failures.some(f => f.source === e.source && f.id === e.id)) return current;
  const failures = [...current.failures, { source: e.source, id: e.id, at: e.at, commit: e.commit, url: e.url }]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(0, deployFailuresMax);
  return { succeededAt: current.succeededAt, failures };
}
/** The failing deploy of an environment, from its first failure after the latest success; null where the last deploy did not fail. */
export function deployFailureOf(environment: string, state: DeployState): DeployFailure | null {
  const first = state.failures[0];
  return first ? { environment, since: first.at, commit: first.commit, url: first.url } : null;
}

const cursorSchema = z.string().regex(/^[0-9]{1,30}$/);
/** Unknown fields are ignored everywhere. */
const pageSchema = z.object({ events: z.array(z.object({ event: z.unknown() })), nextCursor: cursorSchema.nullable(), hasMore: z.boolean() });
const eventSchema = z.object({
  specversion: z.literal('1.0'), id: z.string().min(1).max(500), source: z.string().min(1).max(500),
  type: z.enum(['deployment.completed', 'deployment.failed']), time: z.iso.datetime({ offset: true }),
  data: z.object({ version: z.literal(1), production: z.literal(true), repositoryId: z.number().int().positive(), environment: z.string().min(1),
    commit: z.string().optional(), url: z.string().nullable().optional() }),
});
/** Event texts are untrusted: one line, no backticks (they are shown as inline code), bounded. */
const inert = (text: string) => [...text].map(c => c < ' ' || c === String.fromCharCode(127) || c === '`' ? ' ' : c).join('').replace(/\s+/g, ' ').trim().slice(0, 100);
/** Only a plain GitHub link is shown as a link; anything else is dropped. */
const githubLink = /^https:\/\/github\.com\/[A-Za-z0-9._/-]{1,150}$/;

/** A deploy the Factory counts; null for unknown types and versions, non-production and malformed events. */
export function deployEventOf(value: unknown): DeployEvent | null {
  const parsed = eventSchema.safeParse(value);
  if (!parsed.success) return null;
  const { source, id, type, time, data } = parsed.data, environment = inert(data.environment);
  if (!environment) return null;
  return { source, id, failed: type === 'deployment.failed', at: new Date(time).toISOString(), repositoryId: data.repositoryId, environment,
    commit: data.commit && /^[0-9a-f]{7,64}$/i.test(data.commit) ? data.commit : null, url: data.url && githubLink.test(data.url) ? data.url : null };
}

export interface EventBusSettings { url: URL; token: string }
/** null (off) unless FACTORY_EVENT_BUS_URL and FACTORY_EVENT_BUS_TOKEN are both set and the address is usable. */
export function eventBusSettings(env: Record<string, string | undefined>, log: (line: string) => void = console.warn): EventBusSettings | null {
  const address = env.FACTORY_EVENT_BUS_URL?.trim(), token = env.FACTORY_EVENT_BUS_TOKEN?.trim();
  if (!address || !token) return null;
  try {
    const url = new URL('api/events', address.endsWith('/') ? address : `${address}/`);
    if (url.protocol === 'https:' || url.protocol === 'http:') return { url, token };
  } catch { /* logged below */ }
  log(JSON.stringify({ event: 'factory-event-bus-failed', code: 'INVALID_URL' }));
  return null;
}

export interface DeployStore {
  deployCursor(): Promise<string | null>;
  /** Applies the events and stores the cursor in one transaction: never the cursor without the state. */
  deployApply(cursor: string, events: DeployEvent[]): Promise<void>;
}
export interface DeployPollerOptions {
  settings: EventBusSettings; store: DeployStore;
  /** The ids of the registered repositories; events of others are skipped. */
  repositories(): Promise<ReadonlySet<number>>;
  fetch?: typeof fetch; timeoutMs?: number; log?: (line: string) => void;
  /** Restarts a deploy that did not reach its server (deploy-rerun.ts); must not throw. */
  rerun?: (e: DeployEvent) => Promise<void>;
}

class BusError extends Error {}

export class DeployPoller {
  private timer: NodeJS.Timeout | undefined;
  private abort = new AbortController();
  private running = false;
  constructor(private readonly options: DeployPollerOptions) {}

  /** Fetches every page since the stored cursor. Never throws: a failure is logged, keeps the cursor and is tried again later. */
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const failed: DeployEvent[] = [];
    try {
      let after = await this.options.store.deployCursor();
      for (let more = true; more && !this.abort.signal.aborted;) {
        const page = await this.page(after);
        const known = await this.options.repositories();
        const events = page.events.flatMap(x => { const e = deployEventOf(x.event); return e && known.has(e.repositoryId) ? [e] : []; });
        if (page.hasMore && (page.nextCursor === null || page.nextCursor === after)) throw new BusError('NO_PROGRESS');
        if (page.nextCursor !== null && page.nextCursor !== after) {
          await this.options.store.deployApply(page.nextCursor, events);
          failed.push(...events.filter(e => e.failed));
        }
        after = page.nextCursor ?? after;
        more = page.hasMore;
      }
    } catch (error) {
      // Fixed codes only: an error's own text may name the address or carry the token.
      const code = error instanceof BusError ? error.message : error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'FAILED';
      if (!this.abort.signal.aborted) (this.options.log ?? console.warn)(JSON.stringify({ event: 'factory-event-bus-failed', code }));
    }
    try {
      // After all pages, so that a newer deploy of the same poll is already in the state.
      for (const e of failed) if (!this.abort.signal.aborted) await this.options.rerun?.(e);
    } finally { this.running = false; }
  }

  private async page(after: string | null): Promise<z.infer<typeof pageSchema>> {
    const url = new URL(this.options.settings.url);
    if (after !== null) url.searchParams.set('after', after);
    for (const type of eventSchema.shape.type.options) url.searchParams.append('type', type);
    url.searchParams.set('limit', '200');
    const response = await (this.options.fetch ?? fetch)(url, { redirect: 'error', headers: { authorization: `Bearer ${this.options.settings.token}`, accept: 'application/json' },
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(this.options.timeoutMs ?? eventBusTimeoutMs)]) });
    if (response.status !== 200) throw new BusError(`HTTP_${response.status}`);
    let body: unknown;
    try { body = await response.json(); }
    catch (error) { if (error instanceof SyntaxError) throw new BusError('INVALID_JSON'); throw error; }
    const parsed = pageSchema.safeParse(body);
    if (!parsed.success) throw new BusError('INVALID_RESPONSE');
    return parsed.data;
  }

  start(intervalMs = eventBusIntervalMs) {
    void this.poll();
    this.timer = setInterval(() => { void this.poll(); }, intervalMs);
    this.timer.unref();
  }
  stop() { clearInterval(this.timer); this.abort.abort(); }
}
