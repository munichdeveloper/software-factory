import type { Account, Exhaustion } from '../llm/exhaustion.js';

/**
 * The repository-wide provider hold (SF #393). Night of 2026-12-02: the Anthropic balance, the Claude subscription and
 * the OpenAI quota ran out one after another, and the Factory kept starting coding runs and merge reviews that each
 * failed on their own and spent an attempt. When every account configured for a purpose (coding: the repository's
 * workers.coding agents; review: the broker's reviewer chain) gave a definite exhaustion answer, the Factory holds that
 * purpose: no run is dispatched and no review call is made. At most one cheap probe per purpose and repository every
 * 15 minutes (the existing probe request) asks again; the first successful probe or call lifts the hold, and the queue
 * continues in its order. One notice when a hold starts and one when it ends, never one per task or pull request.
 *
 * The state is kept in memory: a broker restart starts without a hold, and the first run or review finds out again.
 */
export type HoldPurpose = 'coding' | 'review';
/** Queue and status code of a start the hold kept back; nothing was dispatched and no attempt counted. */
export const providerHoldCode = 'PROVIDER_HOLD';
export const holdProbeIntervalMs = 15 * 60000;
/** The merge pass's status of a pull request waiting for a review while the review accounts are used up. */
export const reviewPausedText = 'KI-Review pausiert: alle Review-Konten erschöpft';
const accountLabels: Record<Account, string> = { anthropic: 'Anthropic API', subscription: 'Abo', openai: 'OpenAI', chatgpt: 'ChatGPT-Abo' };

/** One configured account of a purpose. capped: the Factory's own daily cap of subscription runs left it out. */
export interface AccountMark { account: Account; capped?: boolean }
/** The account of a coding agent: the Claude subscription, the ChatGPT subscription (Codex), the Anthropic API key or OpenAI (Codex). */
export const accountOf = (agent: { agent?: string; worker?: string; credential?: string }): Account =>
  agent.credential === 'subscription' ? (agent.agent ?? agent.worker) === 'codex' ? 'chatgpt' : 'subscription' : (agent.agent ?? agent.worker) === 'claude' ? 'anthropic' : 'openai';
const label = (mark: AccountMark & { resetAt?: string | null }) => mark.account !== 'subscription' ? accountLabels[mark.account]
  : mark.capped ? 'Abo (Tageslimit)' : mark.resetAt ? `Abo (Nutzungslimit bis ${mark.resetAt.slice(11, 16)} UTC)` : 'Abo (Nutzungslimit)';
/** The hold reason a held task shows, e.g. "Alle konfigurierten Konten erschöpft: Anthropic API, Abo (Tageslimit), OpenAI". */
export const holdReason = (marks: (AccountMark & { resetAt?: string | null })[]) => `Alle konfigurierten Konten erschöpft: ${marks.map(label).join(', ')}`;

export type HoldDecision = { held: false } | { held: true; reason: string;
  /** This start is the one probe of the interval: it runs, with the credit probe of every agent, instead of being held. */
  probe: boolean };
/** What the monitor queue shows of a hold. */
export interface ProviderHoldView { purpose: HoldPurpose; since: string; reason: string; accounts: string[]; nextProbeAt: string }
interface Target { repositoryId: number; repository: string }
interface Active { since: number; probedAt: number; marks: (AccountMark & { resetAt?: string | null })[] }
/** A cheap probe of one account (the existing probe request); 'unknown' for anything that is no definite answer. */
export type AccountProbe = (target: Target, purpose: HoldPurpose, account: Account) => Promise<'available' | 'exhausted' | 'unknown'>;

export class ProviderHolds {
  /** Exhaustion answers per repository, purpose and account: when seen, and when the account works again where named. */
  private answers = new Map<string, { at: number; resetAt: number | null }>();
  /** The latest successful answer per repository, purpose and account: an older exhaustion answer arriving later is ignored. */
  private successAt = new Map<string, number>();
  private active = new Map<string, Active>();
  constructor(private options: {
    /** One message per hold start and end (Slack #factory-todo where the repository configures it); must not throw. */
    notice?: (target: Target, text: string) => Promise<void>;
    /** Probes an account of a review hold; without it the one call per interval is the probe. */
    probe?: AccountProbe;
    now?: () => number;
  } = {}) {}
  private now() { return this.options.now?.() ?? Date.now(); }
  private key(target: Target, purpose: HoldPurpose, account?: Account) { return `${target.repositoryId}:${purpose}${account ? `:${account}` : ''}`; }
  /** The account's exhaustion while it lasts; a named reset time that has passed ends it (the account is used again). */
  private exhausted(target: Target, purpose: HoldPurpose, account: Account) {
    const key = this.key(target, purpose, account), answer = this.answers.get(key);
    if (answer?.resetAt !== null && answer?.resetAt !== undefined && answer.resetAt <= this.now()) { this.answers.delete(key); return null; }
    return answer ?? null;
  }
  /** A definite exhaustion answer of an account, observed at `at` (an older answer than the last success is ignored). */
  exhaustedAnswer(target: Target, purpose: HoldPurpose, exhaustion: Exhaustion, at = this.now()) {
    const key = this.key(target, purpose, exhaustion.account), previous = this.answers.get(key);
    if (previous && previous.at > at) return;
    if (this.successAt.get(key) !== undefined && this.successAt.get(key)! > at) return;
    const resetAt = exhaustion.resetAt ? Date.parse(exhaustion.resetAt) : null;
    this.answers.set(key, { at, resetAt: resetAt !== null && Number.isFinite(resetAt) ? resetAt : null });
  }
  /** A successful answer (a probe, a run or a call) of an account: it is no longer used up, and a hold of the purpose ends. */
  async workingAnswer(target: Target, purpose: HoldPurpose, account: Account, at = this.now()) {
    const key = this.key(target, purpose, account), previous = this.answers.get(key);
    this.successAt.set(key, Math.max(at, this.successAt.get(key) ?? at));
    if (previous && previous.at > at) return;
    this.answers.delete(key);
    await this.end(target, purpose);
  }
  private async begin(target: Target, purpose: HoldPurpose, marks: Active['marks']): Promise<Active> {
    const key = this.key(target, purpose), current = this.active.get(key);
    if (current) { current.marks = marks; return current; }
    const now = this.now(), hold: Active = { since: now, probedAt: now, marks };
    this.active.set(key, hold);
    console.log(JSON.stringify({ event: 'factory-provider-hold', repositoryId: target.repositoryId, purpose, outcome: 'started', accounts: marks.map(m => m.account) }));
    await this.notify(target, purpose === 'coding'
      ? [`SF Coding pausiert: ${target.repository}`, `${holdReason(marks)}.`,
        'Die Factory startet keine Coding-Läufe, verbraucht keine Versuche und setzt kein harness:failed. Sie fragt höchstens alle 15 Minuten mit einer kleinen Anfrage nach und setzt die Warteschlange in ihrer Reihenfolge von selbst fort, sobald ein Konto wieder antwortet.']
      : [`SF ${reviewPausedText}: ${target.repository}`, `${holdReason(marks).replace('konfigurierten Konten', 'Review-Konten')}.`,
        'Die Merge-Durchläufe machen keine KI-Review- und Risiko-Aufrufe mehr; die wartenden Pull Requests behalten ihre Reihenfolge. Die Factory fragt höchstens alle 15 Minuten mit einer kleinen Anfrage nach und prüft von selbst weiter, sobald ein Konto wieder antwortet.']);
    return hold;
  }
  private async end(target: Target, purpose: HoldPurpose) {
    const key = this.key(target, purpose), hold = this.active.get(key);
    if (!hold) return;
    this.active.delete(key);
    console.log(JSON.stringify({ event: 'factory-provider-hold', repositoryId: target.repositoryId, purpose, outcome: 'ended' }));
    const since = new Date(hold.since).toISOString().slice(0, 16).replace('T', ' ');
    await this.notify(target, purpose === 'coding'
      ? [`SF Coding läuft wieder: ${target.repository}`, `Ein Konto antwortet wieder (Pause seit ${since} UTC). Die Warteschlange läuft in ihrer bisherigen Reihenfolge weiter.`]
      : [`SF KI-Review läuft wieder: ${target.repository}`, `Ein Review-Konto antwortet wieder (Pause seit ${since} UTC). Die wartenden Pull Requests werden in ihrer Reihenfolge geprüft.`]);
  }
  private async notify(target: Target, lines: string[]) {
    try { await this.options.notice?.(target, lines.join('\n')); } catch { /* a notice never holds the Factory back */ }
  }
  /**
   * Coding: whether every configured account (`marks`, the agents of the attempt) is used up or capped. Starts the hold
   * when so and ends it otherwise. While it holds, one start per interval is let through as the probe.
   */
  async coding(target: Target, marks: AccountMark[]): Promise<HoldDecision> {
    const unique = [...new Set(marks.map(m => m.account))].map(account => ({ account, capped: marks.some(m => m.account === account && m.capped) }));
    const states = unique.map(m => ({ ...m, answer: m.capped ? null : this.exhausted(target, 'coding', m.account) }));
    if (!states.length || states.some(s => !s.capped && !s.answer)) { await this.end(target, 'coding'); return { held: false }; }
    const hold = await this.begin(target, 'coding', states.map(s => ({ account: s.account, ...(s.capped ? { capped: true } : {}),
      resetAt: s.answer?.resetAt ? new Date(s.answer.resetAt).toISOString() : null })));
    const reason = holdReason(hold.marks);
    if (this.now() - hold.probedAt < holdProbeIntervalMs) return { held: true, reason, probe: false };
    hold.probedAt = this.now();
    return { held: true, reason, probe: true };
  }
  /** Whether a coding hold is active: its probe start asks the executor to probe every agent before the run. */
  held(target: Target, purpose: HoldPurpose): boolean { return this.active.has(this.key(target, purpose)); }
  /** Review: the configured chain answered only with exhaustion; the hold starts (or goes on) with its accounts. */
  async reviewExhausted(target: Target, accounts: Exhaustion[]) {
    for (const a of accounts) this.exhaustedAnswer(target, 'review', a);
    const hold = await this.begin(target, 'review', accounts.map(a => ({ account: a.account, resetAt: a.resetAt })));
    hold.probedAt = this.now();
  }
  /** A review or risk call succeeded: the review accounts work again. */
  async reviewSucceeded(target: Target) {
    for (const account of ['anthropic', 'openai', 'subscription'] as const) this.answers.delete(this.key(target, 'review', account));
    await this.end(target, 'review');
  }
  /**
   * Review: true while the hold lasts and the pass must make no review call. Once per interval the accounts are probed;
   * the first that answers lifts the hold. Without a probe the call itself is the probe. A passed reset time ends it.
   */
  async reviewHeld(target: Target): Promise<boolean> {
    const hold = this.active.get(this.key(target, 'review'));
    if (!hold) return false;
    if (hold.marks.some(m => !this.exhausted(target, 'review', m.account))) { await this.end(target, 'review'); return false; }
    if (this.now() - hold.probedAt < holdProbeIntervalMs) return true;
    hold.probedAt = this.now();
    if (!this.options.probe) return false;
    for (const mark of hold.marks) {
      const outcome = await this.options.probe(target, 'review', mark.account).catch(() => 'unknown' as const);
      if (outcome === 'available') { await this.reviewSucceeded(target); return false; }
      if (outcome === 'exhausted') this.exhaustedAnswer(target, 'review', { account: mark.account, resetAt: mark.resetAt ?? null });
    }
    return true;
  }
  /** The holds of one repository for the monitor queue. */
  view(repositoryId: number): ProviderHoldView[] {
    return (['coding', 'review'] as const).flatMap(purpose => {
      const hold = this.active.get(`${repositoryId}:${purpose}`);
      return hold ? [{ purpose, since: new Date(hold.since).toISOString(), reason: holdReason(hold.marks), accounts: hold.marks.map(label),
        nextProbeAt: new Date(hold.probedAt + holdProbeIntervalMs).toISOString() }] : [];
    });
  }
}
