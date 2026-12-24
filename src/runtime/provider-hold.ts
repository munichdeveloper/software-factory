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
 * Account limits are global (SF #590): one state per account across all repositories and purposes, kept in the optional
 * ledger (database), so a broker restart does not lose it. A subscription account (Claude, ChatGPT) works again at its
 * reported reset time; without one the existing probe asks again. An API account (Anthropic API, OpenAI) is deactivated
 * on exhaustion. A person can reactivate it at once (reactivate(), the broker's POST /v1/limits/reactivate); besides,
 * the broker asks a deactivated API account once an hour with the minimal probe request and reactivates it by itself
 * as soon as the probe answers (probeDeactivated(), after a top-up nobody has to remember the reactivation).
 * The holds themselves (which repository is paused for which purpose) are derived from that state.
 */
export type HoldPurpose = 'coding' | 'review';
/** Queue and status code of a start the hold kept back; nothing was dispatched and no attempt counted. */
export const providerHoldCode = 'PROVIDER_HOLD';
/**
 * The ChatGPT subscription serves one run at a time. While another run holds its lease the account is busy, never used
 * up: nothing is remembered and no hold starts. A start without another usable account is refused with this code.
 */
export const chatgptBusyCode = 'CHATGPT_BUSY';
export const chatgptBusyReason = 'Das ChatGPT-Abo wird gerade von einem anderen Lauf genutzt';
export const holdProbeIntervalMs = 15 * 60000;
/** How often a deactivated API account is asked again with the minimal probe request. */
export const apiReactivationProbeIntervalMs = 60 * 60000;
/** The merge pass's status of a pull request waiting for a review while the review accounts are used up. */
export const reviewPausedText = 'KI-Review pausiert: alle Review-Konten erschöpft';
const accountLabels: Record<Account, string> = { anthropic: 'Anthropic API', subscription: 'Abo', openai: 'OpenAI', chatgpt: 'ChatGPT-Abo' };

export type AccountKind = 'subscription' | 'api';
/** Subscription accounts (Claude, ChatGPT) recover by themselves; API accounts (Anthropic, OpenAI) need a person after a top-up. */
export const accountKind = (account: Account): AccountKind => account === 'subscription' || account === 'chatgpt' ? 'subscription' : 'api';
/** One remembered limit: the account, its kind, when it was seen and, for subscriptions, the reported reset time. */
export interface LimitRecord { account: Account; kind: AccountKind; at: string; resetAt: string | null }
/** Durable storage of the global limit state (RuntimeStore); a failing ledger never fails a run. */
export interface LimitLedger { load(): Promise<LimitRecord[]>; save(record: LimitRecord): Promise<void>; remove(account: Account): Promise<void> }
/** What the monitor queue shows of one remembered limit. resumesAt: when the account is expected back; null for a deactivated API account. */
export interface AccountLimitView { account: Account; label: string; kind: AccountKind; state: 'exhausted' | 'disabled'; since: string; resetAt: string | null; resumesAt: string | null }
/** A time as people in Munich read it: "07.12. 21:30 Uhr (Europe/Berlin)". */
export const berlinTime = (value: string | number | Date) => `${new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value)).replace(',', '')} Uhr (Europe/Berlin)`;

/** One configured account of a purpose. capped: the Factory's own daily cap of subscription runs left it out. */
export interface AccountMark { account: Account; capped?: boolean }
/** The account of a coding agent: the Claude subscription, the ChatGPT subscription (Codex), the Anthropic API key or OpenAI (Codex). */
export const accountOf = (agent: { agent?: string; worker?: string; credential?: string }): Account =>
  agent.credential === 'subscription' ? (agent.agent ?? agent.worker) === 'codex' ? 'chatgpt' : 'subscription' : (agent.agent ?? agent.worker) === 'claude' ? 'anthropic' : 'openai';
const label = (mark: AccountMark & { resetAt?: string | null }) => mark.account !== 'subscription' ? accountLabels[mark.account]
  : mark.capped ? 'Abo (Tageslimit)' : mark.resetAt ? `Abo (Nutzungslimit bis ${mark.resetAt.slice(11, 16)} UTC)` : 'Abo (Nutzungslimit)';
/**
 * Whether a start must wait for the busy ChatGPT subscription: the list names it, it is not used up (that is the hold's
 * case), and no other account of the list is usable (capped, or left out of the request as used up).
 */
export const waitsForChatgpt = (listed: AccountMark[], skipped: (account: Account) => boolean) =>
  listed.some(m => m.account === 'chatgpt') && !skipped('chatgpt') && !listed.some(m => m.account !== 'chatgpt' && !m.capped && !skipped(m.account));
/** The hold reason a held task shows, e.g. "Alle konfigurierten Konten erschöpft: Anthropic API, Abo (Tageslimit), OpenAI". */
export const holdReason = (marks: (AccountMark & { resetAt?: string | null })[]) => `Alle konfigurierten Konten erschöpft: ${marks.map(label).join(', ')}`;

/** When the pause is expected to end: the earliest reported reset time of a subscription account; null when none is named. */
const resumeAtOf = (marks: { account: Account; resetAt?: string | null }[]) => {
  const times = marks.filter(m => accountKind(m.account) === 'subscription' && m.resetAt).map(m => Date.parse(m.resetAt!)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
};
export type HoldDecision = { held: false } | { held: true; reason: string;
  /** This start is the one probe of the interval: it runs, with the credit probe of every agent, instead of being held. */
  probe: boolean };
/** What the monitor queue shows of a hold. */
export interface ProviderHoldView { purpose: HoldPurpose; since: string; reason: string; accounts: string[]; nextProbeAt: string }
interface Target { repositoryId: number; repository: string }
interface Active { since: number; probedAt: number; resumeAt?: number | null; marks: (AccountMark & { resetAt?: string | null })[] }
/** A cheap probe of one account (the existing probe request); 'unknown' for anything that is no definite answer. */
export type AccountProbe = (target: Target, purpose: HoldPurpose, account: Account) => Promise<'available' | 'exhausted' | 'unknown'>;

export class ProviderHolds {
  /** Exhaustion answers per account, global: when seen, and when the account works again where named. */
  private answers = new Map<Account, { at: number; resetAt: number | null }>();
  /** The latest successful answer per account: an older exhaustion answer arriving later is ignored. */
  private successAt = new Map<Account, number>();
  /** When a deactivated API account was last asked again (probeDeactivated). */
  private apiProbedAt = new Map<Account, number>();
  private active = new Map<string, Active>();
  /** The repository that got the start notice of a paused purpose; its end notice goes there too. */
  private noticed = new Map<HoldPurpose, Target>();
  private otherHolds(purpose: HoldPurpose, key: string) { return [...this.active.keys()].some(k => k !== key && k.endsWith(`:${purpose}`)); }
  constructor(private options: {
    /** One message per hold start and end (Slack #factory-todo where the repository configures it); must not throw. */
    notice?: (target: Target, text: string) => Promise<void>;
    /** Probes an account of a review hold; without it the one call per interval is the probe. */
    probe?: AccountProbe;
    /** The strict probe of a deactivated API account: 'available' only for a real answer (falls back to probe). */
    reactivationProbe?: AccountProbe;
    /** Where the global limit state is kept across restarts (SF #590). */
    ledger?: LimitLedger;
    now?: () => number;
  } = {}) {}
  private now() { return this.options.now?.() ?? Date.now(); }
  private key(target: Target, purpose: HoldPurpose, account?: Account) { return `${target.repositoryId}:${purpose}${account ? `:${account}` : ''}`; }
  /** The account's exhaustion while it lasts; a named reset time that has passed ends it (an API account never expires by itself). */
  private exhausted(_target: Target, _purpose: HoldPurpose, account: Account) {
    const answer = this.answers.get(account);
    if (answer?.resetAt !== null && answer?.resetAt !== undefined && answer.resetAt <= this.now()) { this.forget(account); return null; }
    return answer ?? null;
  }
  private forget(account: Account) {
    this.answers.delete(account);
    void Promise.resolve(this.options.ledger?.remove(account)).catch(() => { /* the ledger never fails a run */ });
  }
  /** Loads the remembered limits at the broker start; a failing ledger starts without them. */
  async restore() {
    try {
      for (const r of await this.options.ledger?.load() ?? []) {
        const at = Date.parse(r.at), resetAt = r.resetAt ? Date.parse(r.resetAt) : null;
        if (Number.isFinite(at)) this.answers.set(r.account, { at, resetAt: resetAt !== null && Number.isFinite(resetAt) ? resetAt : null });
      }
      console.log(JSON.stringify({ event: 'factory-account-limits', outcome: 'restored', accounts: [...this.answers.keys()] }));
    } catch { /* start without remembered limits */ }
  }
  /**
   * Whether a run or review call must leave the account out now: a deactivated API account, a subscription until its
   * reported reset time, or (no reset time reported) for 15 minutes after the answer, when the next call asks again.
   */
  skip(account: Account): boolean {
    const answer = this.exhausted({ repositoryId: 0, repository: '' }, 'coding', account);
    if (!answer) return false;
    return accountKind(account) === 'api' || answer.resetAt !== null || this.now() - answer.at < holdProbeIntervalMs;
  }
  /** The accounts to leave out of a request now (see skip). */
  skipped(): Account[] { return (['subscription', 'chatgpt', 'anthropic', 'openai'] as const).filter(a => this.skip(a)); }
  /** The exhaustion remembered for an account, with the reported reset time while it lasts; null when the account is not used up. */
  exhaustionOf(account: Account): Exhaustion | null {
    const answer = this.exhausted({ repositoryId: 0, repository: '' }, 'coding', account);
    return answer ? { account, resetAt: answer.resetAt === null ? null : new Date(answer.resetAt).toISOString() } : null;
  }
  /** A person reactivates an account (after a top-up): it is used again. True when it was remembered as used up. */
  reactivate(account: Account, actor = 'unknown'): boolean {
    const known = this.answers.has(account);
    this.forget(account);
    this.apiProbedAt.delete(account);
    this.successAt.delete(account);
    console.log(JSON.stringify({ event: 'factory-account-limits', outcome: 'reactivated', account, actor, wasRemembered: known }));
    return known;
  }
  /**
   * Asks every deactivated API account again, each at most once per hour (from the time it was deactivated, or at once after a
   * broker restart that restored an older deactivation). A probe that answers reactivates the account; any other answer keeps it
   * deactivated. Returns the accounts reactivated.
   */
  async probeDeactivated(): Promise<Account[]> {
    const probe = this.options.reactivationProbe ?? this.options.probe, reactivated: Account[] = [];
    if (!probe) return reactivated;
    for (const account of ['anthropic', 'openai'] as const) {
      const answer = this.answers.get(account);
      if (!answer) { this.apiProbedAt.delete(account); continue; }
      if (this.now() - (this.apiProbedAt.get(account) ?? answer.at) < apiReactivationProbeIntervalMs) continue;
      this.apiProbedAt.set(account, this.now());
      const outcome = await probe({ repositoryId: 0, repository: '' }, 'coding', account).catch(() => 'unknown' as const);
      console.log(JSON.stringify({ event: 'factory-account-limits', outcome: 'reactivation-probe', account, answer: outcome }));
      if (outcome === 'available' && this.answers.has(account)) { this.reactivate(account, 'probe'); reactivated.push(account); }
    }
    return reactivated;
  }
  /** A definite exhaustion answer of an account, observed at `at` (an older answer than the last success is ignored). */
  exhaustedAnswer(target: Target, purpose: HoldPurpose, exhaustion: Exhaustion, at = this.now()) {
    const key = exhaustion.account, previous = this.answers.get(key);
    if (previous && previous.at > at) return;
    if (this.successAt.get(key) !== undefined && this.successAt.get(key)! > at) return;
    const kind = accountKind(exhaustion.account), resetAt = kind === 'subscription' && exhaustion.resetAt ? Date.parse(exhaustion.resetAt) : null;
    const reset = resetAt !== null && Number.isFinite(resetAt) ? resetAt : null;
    // What is remembered already stays: a deactivated API account, a subscription's reported reset time that has not passed and a
    // subscription seen used up within the last probe interval. A repeated answer, e.g. the rejection of a skipped account, never
    // replaces a reset time with none or moves the time the account was seen (that would postpone its next probe for good).
    if (previous && (kind === 'api' || (reset === null || reset === previous.resetAt) && (previous.resetAt !== null ? previous.resetAt > at : at - previous.at < holdProbeIntervalMs))) return;
    this.answers.set(key, { at, resetAt: reset });
    void Promise.resolve(this.options.ledger?.save({ account: key, kind, at: new Date(at).toISOString(), resetAt: reset === null ? null : new Date(reset).toISOString() }))
      .catch(() => { /* the ledger never fails a run */ });
    if (kind === 'api' && !previous) {
      console.log(JSON.stringify({ event: 'factory-account-limits', outcome: 'disabled', account: key, repositoryId: target.repositoryId, purpose }));
      void this.notify(target, [`SF API-Konto deaktiviert: ${accountLabels[key]}`, `${accountLabels[key]} meldet erschöpftes Guthaben bzw. Kontingent und wurde deaktiviert; die Factory nutzt es nicht mehr.`,
        `Die Factory fragt das Konto stündlich mit einer kleinen Anfrage ab und nutzt es nach dem Aufladen von selbst wieder; sofort geht es mit POST /v1/limits/reactivate am Broker mit {"account":"${key}"}. Bis dahin laufen Aufgaben auf den übrigen Konten oder bleiben in der Warteschlange.`]);
    }
  }
  /** A successful answer (a probe, a run or a call) of an account: it is no longer used up, and a hold of the purpose ends. A deactivated API account stays so. */
  async workingAnswer(target: Target, purpose: HoldPurpose, account: Account, at = this.now()) {
    if (!this.accountWorked(account, at)) return;
    await this.end(target, purpose);
  }
  /**
   * An account answered successfully: it is no longer used up (a deactivated API account stays so). False when the answer is
   * older than the exhaustion remembered, which then stands.
   */
  accountWorked(account: Account, at = this.now()): boolean {
    const previous = this.answers.get(account);
    if (previous && accountKind(account) === 'api') return true;
    this.successAt.set(account, Math.max(at, this.successAt.get(account) ?? at));
    if (previous && previous.at > at) return false;
    if (previous) this.forget(account);
    return true;
  }
  private async begin(target: Target, purpose: HoldPurpose, marks: Active['marks']): Promise<Active> {
    const key = this.key(target, purpose), current = this.active.get(key);
    if (current) { current.marks = marks; return current; }
    const now = this.now(), hold: Active = { since: now, probedAt: now, marks, resumeAt: resumeAtOf(marks) };
    const until = hold.resumeAt ? ` Voraussichtlich weiter ab ${berlinTime(hold.resumeAt)}.` : '';
    const first = !this.otherHolds(purpose, key);
    this.active.set(key, hold);
    console.log(JSON.stringify({ event: 'factory-provider-hold', repositoryId: target.repositoryId, purpose, outcome: 'started', accounts: marks.map(m => m.account) }));
    // The limits are global: one notice when the purpose pauses (its first repository), never one per repository or task.
    if (!first) return hold;
    this.noticed.set(purpose, target);
    await this.notify(target, purpose === 'coding'
      ? [`SF Coding pausiert: ${target.repository}`, `${holdReason(marks)}.`,
        'Die Factory startet keine Coding-Läufe, verbraucht keine Versuche und setzt kein harness:failed. Sie fragt höchstens alle 15 Minuten mit einer kleinen Anfrage nach und setzt die Warteschlange in ihrer Reihenfolge von selbst fort, sobald ein Konto wieder antwortet.' + until]
      : [`SF ${reviewPausedText}: ${target.repository}`, `${holdReason(marks).replace('konfigurierten Konten', 'Review-Konten')}.`,
        'Die Merge-Durchläufe machen keine KI-Review- und Risiko-Aufrufe mehr; die wartenden Pull Requests behalten ihre Reihenfolge. Die Factory fragt höchstens alle 15 Minuten mit einer kleinen Anfrage nach und prüft von selbst weiter, sobald ein Konto wieder antwortet.' + until]);
    return hold;
  }
  private async end(target: Target, purpose: HoldPurpose) {
    const key = this.key(target, purpose), hold = this.active.get(key);
    if (!hold) return;
    this.active.delete(key);
    console.log(JSON.stringify({ event: 'factory-provider-hold', repositoryId: target.repositoryId, purpose, outcome: 'ended' }));
    // One notice when the purpose runs again (its last repository), to the repository that got the start notice.
    if (this.otherHolds(purpose, key)) return;
    const noticed = this.noticed.get(purpose); this.noticed.delete(purpose);
    const since = berlinTime(hold.since), reset = hold.resumeAt ? ` Gemeldete Reset-Zeit: ${berlinTime(hold.resumeAt)}.` : '';
    await this.notify(noticed ?? target, purpose === 'coding'
      ? [`SF Coding läuft wieder: ${target.repository}`, `Ein Konto ist wieder verfügbar (Pause seit ${since}).${reset} Die Warteschlange läuft in ihrer bisherigen Reihenfolge weiter.`]
      : [`SF KI-Review läuft wieder: ${target.repository}`, `Ein Review-Konto ist wieder verfügbar (Pause seit ${since}).${reset} Die wartenden Pull Requests werden in ihrer Reihenfolge geprüft.`]);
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
    // Only a subscription without a reported reset time is probed: with one it works again at that time by itself, and a deactivated
    // API account is lifted by a person alone. Capped subscriptions and API accounts alone leave nothing to ask.
    const probeable = states.some(s => !s.capped && s.answer && s.answer.resetAt === null && accountKind(s.account) === 'subscription');
    if (!probeable || this.now() - hold.probedAt < holdProbeIntervalMs) return { held: true, reason, probe: false };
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
  /** A review or risk call succeeded: the hold ends. The account that answered is released by accountWorked, no other. */
  async reviewSucceeded(target: Target) { await this.end(target, 'review'); }
  /**
   * Review: true while the hold lasts and the pass must make no review call. Once per interval the accounts are probed;
   * the first that answers lifts the hold. Without a probe the call itself is the probe. A passed reset time ends it.
   */
  async reviewHeld(target: Target): Promise<boolean> {
    const hold = this.active.get(this.key(target, 'review'));
    if (!hold) return false;
    if (hold.marks.some(m => !this.exhausted(target, 'review', m.account))) { await this.end(target, 'review'); return false; }
    // Only a subscription without a reported reset time is asked again; the others come back at their time or by a person.
    const probeable = hold.marks.filter(m => accountKind(m.account) === 'subscription' && this.answers.get(m.account)?.resetAt === null);
    if (!probeable.length || this.now() - hold.probedAt < holdProbeIntervalMs) return true;
    hold.probedAt = this.now();
    if (!this.options.probe) return false;
    for (const mark of probeable) {
      const outcome = await this.options.probe(target, 'review', mark.account).catch(() => 'unknown' as const);
      if (outcome === 'available') { this.accountWorked(mark.account); await this.reviewSucceeded(target); return false; }
      if (outcome === 'exhausted') this.exhaustedAnswer(target, 'review', { account: mark.account, resetAt: mark.resetAt ?? null });
    }
    return true;
  }
  /** The remembered limits for the monitor queue: exhausted subscriptions and deactivated API accounts, with the expected end. */
  limits(): AccountLimitView[] {
    return (['subscription', 'chatgpt', 'anthropic', 'openai'] as const).flatMap(account => {
      const answer = this.exhausted({ repositoryId: 0, repository: '' }, 'coding', account);
      if (!answer) return [];
      const kind = accountKind(account), resetAt = answer.resetAt === null ? null : new Date(answer.resetAt).toISOString();
      return [{ account, label: accountLabels[account], kind, state: kind === 'api' ? 'disabled' as const : 'exhausted' as const, since: new Date(answer.at).toISOString(), resetAt,
        resumesAt: kind === 'api' ? null : resetAt ?? new Date(answer.at + holdProbeIntervalMs).toISOString() }];
    });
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
