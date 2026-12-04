import { z } from 'zod';
import type { SanityAlertSink } from '../notifications/sanity-alerts.js';
import type { SubscriptionGate } from './coding-executor.js';
import { subscriptionApprovalLine } from '../state/subscription-approval.js';

/**
 * Daily cap of coding runs on the Claude subscription (workers.coding.agents entries with credential subscription;
 * Johannes, 2026-11-19; default raised from 6 to 12 on 2026-11-30). The subscription shares its 5-hour and weekly limits with Johannes' own Claude use, so the
 * Factory takes at most this many runs in any 24 hours across all repositories. Counted are finished runs (stored
 * usage); a run still going when the cap is checked is not, so parallel runs can exceed it by their number.
 */
/**
 * FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY: a number caps the runs, "unlimited" (or no value) leaves them uncapped (null).
 * Unlimited is the default since 2026-12-02 (Johannes): the subscription's own 5-hour and weekly limits still apply and
 * are seen by the credit probe, so a person no longer has to approve runs while he is away.
 */
export const subscriptionMaxRunsPerDay = (env: Record<string, string | undefined>): number | null => {
  const value = (env.FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY ?? '').trim().toLowerCase();
  return value === '' || value === 'unlimited' ? null : z.coerce.number().int().min(0).max(1000).parse(value);
};
export interface SubscriptionStore {
  subscriptionRunsSince(from: Date): Promise<number>;
  claimUsageAlert(key: string, kind: string): Promise<boolean>;
}
export class SubscriptionCap implements SubscriptionGate {
  constructor(private store: SubscriptionStore, private max: number | null, private sink?: SanityAlertSink, private channel?: string,
    private now: () => Date = () => new Date(),
    /** Slack channel of the approval requests for runs beyond the cap (FACTORY_SUBSCRIPTION_APPROVAL_CHANNEL); without it none is sent. */
    private approvalChannel?: string) {}
  async usage() { return { runs: await this.store.subscriptionRunsSince(new Date(this.now().getTime() - 86400000)), max: this.max ?? 0 }; }
  /**
   * A run beyond the cap waits for a person's approval (SF #330): one message per approval request, claimed by its id so
   * later polls and a restarted broker never repeat it. A failed post is not retried: the approval stays possible by
   * the line on the issue and by the monitor.
   */
  async approvalRequested(request: { repository: string; issueNumber: number; approvalId: string; runs: number; max: number }): Promise<void> {
    if (!this.sink || !this.approvalChannel || !await this.store.claimUsageAlert(`subscription-approval:${request.approvalId}`, 'subscription-approval')) return;
    const { repository, issueNumber, approvalId, runs, max } = request;
    await this.sink.post(this.approvalChannel, [`SF Claude-Abo: Freigabe für einen Lauf nötig (${runs} von ${max} Läufen in 24 Stunden).`,
      `Der Lauf in ${repository}, Issue https://github.com/${repository}/issues/${issueNumber}, wartet auf die Freigabe eines einzelnen Laufs über das Tageslimit des Claude-Abos. Ohne Freigabe läuft er nicht.`,
      'Freigeben: Button im SF Monitor oder dieser Kommentar am Issue (eine Person mit Schreibrecht):',
      subscriptionApprovalLine(approvalId)].join('\n'));
  }
  /** Whether the cap is reached now, without a notice: the provider hold counts the subscription as unavailable then (SF #393). */
  async capped(): Promise<boolean> {
    return this.max !== null && await this.store.subscriptionRunsSince(new Date(this.now().getTime() - 86400000)) >= this.max;
  }
  async allowed(repository: string): Promise<boolean> {
    if (this.max === null) return true;
    const now = this.now(), runs = await this.store.subscriptionRunsSince(new Date(now.getTime() - 86400000));
    if (runs < this.max) return true;
    console.log(JSON.stringify({ event: 'factory-subscription-cap', repository, runs, max: this.max }));
    // One message per UTC day.
    if (this.sink && this.channel && await this.store.claimUsageAlert(`subscription-cap:${now.toISOString().slice(0, 10)}`, 'subscription')) {
      await this.sink.post(this.channel, [`SF Claude-Abo: Tageslimit erreicht (${runs} von ${this.max} Läufen in 24 Stunden).`,
        `Der Lauf in ${repository} und weitere Läufe nutzen das Abo nicht mehr als Fallback, bis ältere Läufe aus dem 24-Stunden-Fenster fallen.`,
        'Limit änderbar über die Deploy-Variable FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY (Zahl oder unlimited).'].join('\n'));
    }
    return false;
  }
}
