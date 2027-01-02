import type { Account } from '../llm/exhaustion.js';
import { applyDeploy, deployFailureOf, type DeployEvent, type DeployFailure, type DeployState } from './deploy-events.js';
import { Pool, type PoolClient } from 'pg';
import { usageRecordSchema, type UsageEntry, type UsageRecord } from './usage.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { snapshotSchema, type RunSnapshot } from './contract.js';
import { workerResultSchema, type WorkerResult } from '../workers/contract.js';
import { codingArtifactSchema, type CodingArtifact } from '../workers/coding.js';
import { hash } from '../state/identity.js';
import { validationReportSchema, type ValidationReport } from './validation-contract.js';
import type { Finding, FindingKind, SanityStore } from './sanity.js';
import type { LlmCallRecord, LlmVerdictRecord } from '../llm/analytics.js';
import { tokensOf, type AnalyticsCall, type AnalyticsIssue, type AnalyticsVerdict, type StoredCostReport } from './analytics.js';
import { costJudgementSchema, costReportSchema, type CostEvalInput, type CostEvalRow, type CostMetrics, type CostReport } from './cost-eval.js';
import { outcomeClasses, type Outcome, type OutcomeResult, type PendingOutcome, type WaitKind, type WaitPhase } from './outcomes.js';
import { escalationMarker, opsReworkMarker } from './coding-context.js';
import type { Incident, IncidentApproval, IncidentStore } from './incidents.js';
import type { ReviewAuditRow, ReviewCompletedRow, ReviewRunRow } from './ops-review.js';
import { opsAuditRetentionDays, opsDecisionRetentionDays, type NewOpsAuditEntry, type OpsAuditAction, type OpsAuditEntry, type OpsAuditQuery } from './ops-audit.js';
import type { OpsInboxEvent, RuntimeEvent, RuntimeEventStore, RuntimeEventType, StoredRuntimeEvent } from './events.js';

export interface Registration { repositoryId: number; repository: string; githubInstallationId: number }
export interface StoredRun {
  snapshot: RunSnapshot; binding: string; workflowId: string; runId: string | null; createdAt: string;
  approved: boolean; cancelled: boolean; terminal: boolean; result: WorkerResult | null;
}
type Row = { snapshot: unknown; binding: string; workflow_id: string; run_id: string | null; created_at: Date;
  approved: boolean; cancelled: boolean; terminal: boolean; result: unknown };
const decode = (row: Row): StoredRun => ({ snapshot: snapshotSchema.parse(row.snapshot), binding: row.binding,
  workflowId: row.workflow_id, runId: row.run_id, createdAt: row.created_at.toISOString(), approved: row.approved,
  cancelled: row.cancelled, terminal: row.terminal, result: row.result === null ? null : workerResultSchema.parse(row.result) });
export interface StoredFinding extends Finding { firstSeen: string; lastSeen: string; resolvedAt: string | null }
export class RuntimeStore implements SanityStore, RuntimeEventStore, IncidentStore {
  private context = new AsyncLocalStorage<PoolClient>();
  private db() { return this.context.getStore() ?? this.pool; }
  constructor(readonly pool: Pool) {}
  async migrate() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS factory_runtime_runs (
      repository_id bigint NOT NULL, execution_id text NOT NULL, snapshot jsonb NOT NULL, binding text NOT NULL,
      workflow_id text NOT NULL UNIQUE, run_id uuid, approved boolean NOT NULL DEFAULT false,
      cancelled boolean NOT NULL DEFAULT false, terminal boolean NOT NULL DEFAULT false,
      result jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(repository_id,execution_id));
      CREATE TABLE IF NOT EXISTS factory_runtime_effects (
        repository_id bigint NOT NULL, execution_id text NOT NULL, effect text NOT NULL,
        payload_hash text NOT NULL, phase text NOT NULL, PRIMARY KEY(repository_id,execution_id,effect));
      CREATE TABLE IF NOT EXISTS factory_runtime_approvals (
        repository_id bigint NOT NULL, execution_id text NOT NULL, binding text NOT NULL, actor text NOT NULL,
        approved boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      ALTER TABLE factory_runtime_effects ADD COLUMN IF NOT EXISTS receipt jsonb;
      CREATE TABLE IF NOT EXISTS factory_runtime_artifacts (
        repository_id bigint NOT NULL, execution_id text NOT NULL, digest text NOT NULL, artifact jsonb NOT NULL,
        PRIMARY KEY(repository_id,execution_id));
      ALTER TABLE factory_runtime_artifacts ADD COLUMN IF NOT EXISTS validation jsonb;
      ALTER TABLE factory_runtime_artifacts ADD COLUMN IF NOT EXISTS validation_digest text;
      CREATE TABLE IF NOT EXISTS factory_runtime_registrations (
        repository_id bigint PRIMARY KEY, repository text NOT NULL, installation_id bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS factory_runtime_findings (
        repository_id bigint NOT NULL, key text NOT NULL, kind text NOT NULL, issue_number integer, detail text NOT NULL,
        first_seen timestamptz NOT NULL, last_seen timestamptz NOT NULL, resolved_at timestamptz,
        PRIMARY KEY(repository_id,key));
      CREATE TABLE IF NOT EXISTS factory_runtime_credit_alerts (
        agent text NOT NULL, kind text NOT NULL, sent integer NOT NULL DEFAULT 0, last_execution text,
        updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(agent,kind));
      CREATE TABLE IF NOT EXISTS factory_runtime_usage (
        repository_id bigint NOT NULL, execution_id text NOT NULL, repository text NOT NULL, issue_number integer NOT NULL,
        run_id bigint NOT NULL, record jsonb NOT NULL, cost_usd double precision, recorded_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(repository_id,execution_id));
      CREATE INDEX IF NOT EXISTS factory_runtime_usage_day ON factory_runtime_usage(repository_id, recorded_at);
      ALTER TABLE factory_runtime_usage ADD COLUMN IF NOT EXISTS billing text NOT NULL DEFAULT 'api';
      CREATE TABLE IF NOT EXISTS factory_runtime_usage_alerts (
        key text NOT NULL, kind text NOT NULL, sent_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(key,kind));
      CREATE TABLE IF NOT EXISTS factory_analytics_calls (
        id bigserial PRIMARY KEY, repository text NOT NULL, step text NOT NULL, pr_number integer, issue_number integer,
        selection text NOT NULL, router_choice text, router_probability double precision, provider text NOT NULL, model text NOT NULL,
        effort text, tokens jsonb, cost_usd double precision, outcome text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS factory_analytics_calls_time ON factory_analytics_calls(recorded_at);
      CREATE TABLE IF NOT EXISTS factory_analytics_issues (
        repository text NOT NULL, issue_number integer NOT NULL, title text NOT NULL, state text NOT NULL, pr_number integer,
        merged_at timestamptz, merged_by text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(repository,issue_number));
      ALTER TABLE factory_analytics_calls ADD COLUMN IF NOT EXISTS price_source text;
      ALTER TABLE factory_analytics_issues ADD COLUMN IF NOT EXISTS qualified_at timestamptz;
      ALTER TABLE factory_analytics_issues ADD COLUMN IF NOT EXISTS handover_at timestamptz;
      ALTER TABLE factory_analytics_issues ADD COLUMN IF NOT EXISTS outcome text;
      ALTER TABLE factory_analytics_issues ADD COLUMN IF NOT EXISTS outcome_at timestamptz;
      ALTER TABLE factory_analytics_issues ADD COLUMN IF NOT EXISTS closed_at timestamptz;
      CREATE TABLE IF NOT EXISTS factory_analytics_waits (
        repository text NOT NULL, issue_number integer NOT NULL, kind text NOT NULL, started_at timestamptz NOT NULL, ended_at timestamptz NOT NULL,
        PRIMARY KEY(repository,issue_number,kind,started_at));
      CREATE TABLE IF NOT EXISTS factory_analytics_verdicts (
        id bigserial PRIMARY KEY, repository text NOT NULL, step text NOT NULL, pr_number integer, issue_number integer,
        decision text NOT NULL, rejected boolean NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS factory_analytics_verdicts_time ON factory_analytics_verdicts(recorded_at);
      CREATE TABLE IF NOT EXISTS factory_analytics_cost_evals (
        execution_id text NOT NULL, eval_model text NOT NULL, shadow boolean NOT NULL, repository text, issue_number integer,
        model text, effort text, cost_usd double precision, outcome text, metrics jsonb, judgement jsonb, error text,
        state text NOT NULL DEFAULT 'pending', recorded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(execution_id, eval_model));
      CREATE INDEX IF NOT EXISTS factory_analytics_cost_evals_time ON factory_analytics_cost_evals(recorded_at);
      CREATE TABLE IF NOT EXISTS factory_analytics_cost_reports (
        week text PRIMARY KEY, model text NOT NULL, report jsonb, error text, recorded_at timestamptz NOT NULL DEFAULT now());
      ALTER TABLE factory_runtime_usage ADD COLUMN IF NOT EXISTS price_source text;
      ALTER TABLE factory_runtime_usage ADD COLUMN IF NOT EXISTS agent_estimate_usd double precision;
      CREATE TABLE IF NOT EXISTS factory_runtime_events (
        id bigserial PRIMARY KEY, repository_id bigint NOT NULL, repository text NOT NULL, key text NOT NULL, type text NOT NULL,
        issue_number integer NOT NULL, task_version text NOT NULL, execution_id text, data jsonb NOT NULL,
        occurred_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(), UNIQUE(repository_id,key));
      CREATE INDEX IF NOT EXISTS factory_runtime_events_time ON factory_runtime_events(recorded_at);
      CREATE TABLE IF NOT EXISTS factory_runtime_broker_life (
        id integer PRIMARY KEY CHECK (id = 1), instance text NOT NULL, started_at timestamptz NOT NULL, seen_at timestamptz NOT NULL,
        ended boolean NOT NULL DEFAULT false);
      CREATE TABLE IF NOT EXISTS factory_incidents (
        id bigserial PRIMARY KEY, repository text NOT NULL, issue_number integer NOT NULL, pr_number integer, trigger text NOT NULL,
        symptom text NOT NULL, cause text NOT NULL DEFAULT 'unklar', measure text NOT NULL, actor text NOT NULL, result text NOT NULL,
        actions integer NOT NULL DEFAULT 1, module text NOT NULL, escalation boolean NOT NULL, occurred_at timestamptz NOT NULL,
        last_action_at timestamptz NOT NULL, resolved_at timestamptz, keys text[] NOT NULL DEFAULT '{}');
      CREATE INDEX IF NOT EXISTS factory_incidents_issue ON factory_incidents(repository, issue_number);
      CREATE INDEX IF NOT EXISTS factory_incidents_time ON factory_incidents(occurred_at);
      CREATE TABLE IF NOT EXISTS factory_incident_approvals (
        repository text NOT NULL, key text NOT NULL, kind text NOT NULL, at timestamptz NOT NULL, PRIMARY KEY(repository,key));
      CREATE INDEX IF NOT EXISTS factory_incident_approvals_time ON factory_incident_approvals(at);
      CREATE TABLE IF NOT EXISTS factory_ops_actions (
        repository text NOT NULL, kind text NOT NULL, key text NOT NULL, pr_number integer, at timestamptz NOT NULL, result text,
        PRIMARY KEY(repository, kind, key));
      CREATE INDEX IF NOT EXISTS factory_ops_actions_time ON factory_ops_actions(kind, at);
      CREATE TABLE IF NOT EXISTS factory_ops_audit (
        id bigserial PRIMARY KEY, at timestamptz NOT NULL, repository text NOT NULL, issue_number integer, pr_number integer, action text NOT NULL,
        summary text NOT NULL, details jsonb NOT NULL, item_key text, execution_id text);
      CREATE INDEX IF NOT EXISTS factory_ops_audit_time ON factory_ops_audit(at);
      CREATE INDEX IF NOT EXISTS factory_ops_audit_issue ON factory_ops_audit(repository, issue_number);
      CREATE UNIQUE INDEX IF NOT EXISTS factory_ops_audit_result ON factory_ops_audit(execution_id) WHERE action = 'ops-run-result';
      CREATE TABLE IF NOT EXISTS factory_ops_inbox (
        id bigserial PRIMARY KEY, repository_id bigint NOT NULL, repository text NOT NULL, key text NOT NULL, type text NOT NULL,
        issue_number integer NOT NULL, task_version text NOT NULL, data jsonb NOT NULL, occurred_at timestamptz NOT NULL,
        queued_at timestamptz NOT NULL DEFAULT now(), consumed_at timestamptz, UNIQUE(repository_id, key));
      CREATE TABLE IF NOT EXISTS factory_runtime_codex_login (
        id integer PRIMARY KEY CHECK (id = 1), ciphertext text NOT NULL, renewed_at timestamptz NOT NULL,
        exhausted_at timestamptz, exhausted_until timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS factory_runtime_codex_lease (
        id integer PRIMARY KEY CHECK (id = 1), holder text NOT NULL, expires_at timestamptz NOT NULL);
      CREATE TABLE IF NOT EXISTS factory_runtime_account_limits (
        account text PRIMARY KEY, kind text NOT NULL, exhausted_at timestamptz NOT NULL, reset_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS factory_ops_seen (key text PRIMARY KEY, fingerprint text NOT NULL, since timestamptz NOT NULL);
      CREATE TABLE IF NOT EXISTS factory_deploy_state (
        repository_id bigint NOT NULL, environment text NOT NULL, state jsonb NOT NULL, PRIMARY KEY(repository_id, environment));
      CREATE TABLE IF NOT EXISTS factory_deploy_cursor (id integer PRIMARY KEY CHECK (id = 1), cursor text NOT NULL);`);
  }
  /** The last processed cursor of the event bus (deploy-events.ts); null before the first one. */
  async deployCursor(): Promise<string | null> {
    const { rows } = await this.pool.query<{ cursor: string }>('SELECT cursor FROM factory_deploy_cursor WHERE id=1');
    return rows[0]?.cursor ?? null;
  }
  /** Applies deploy events to the state per repository and environment and stores the cursor, in one transaction. */
  async deployApply(cursor: string, events: DeployEvent[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const e of events) {
        const { rows } = await client.query<{ state: DeployState }>('SELECT state FROM factory_deploy_state WHERE repository_id=$1 AND environment=$2 FOR UPDATE', [e.repositoryId, e.environment]);
        await client.query(`INSERT INTO factory_deploy_state(repository_id,environment,state) VALUES($1,$2,$3)
          ON CONFLICT(repository_id,environment) DO UPDATE SET state=$3`, [e.repositoryId, e.environment, JSON.stringify(applyDeploy(rows[0]?.state ?? null, e))]);
      }
      await client.query('INSERT INTO factory_deploy_cursor(id,cursor) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET cursor=$1', [cursor]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  /** The deploy state of one environment (deploy-events.ts); null before its first event. */
  async deployState(repositoryId: number, environment: string): Promise<DeployState | null> {
    const { rows } = await this.pool.query<{ state: DeployState }>('SELECT state FROM factory_deploy_state WHERE repository_id=$1 AND environment=$2', [repositoryId, environment]);
    return rows[0]?.state ?? null;
  }
  /** The environments of a repository whose last production deploy failed. */
  async deployFailures(repositoryId: number): Promise<DeployFailure[]> {
    const { rows } = await this.db().query<{ environment: string; state: DeployState }>('SELECT environment, state FROM factory_deploy_state WHERE repository_id=$1 ORDER BY environment', [repositoryId]);
    return rows.flatMap(r => deployFailureOf(r.environment, r.state) ?? []);
  }
  /** The global account limits (provider-hold.ts, SF #590): one row per exhausted or deactivated account, across all repositories. */
  async accountLimits(): Promise<{ account: Account; kind: 'subscription' | 'api'; at: string; resetAt: string | null }[]> {
    const { rows } = await this.pool.query<{ account: string; kind: string; exhausted_at: Date; reset_at: Date | null }>('SELECT account, kind, exhausted_at, reset_at FROM factory_runtime_account_limits');
    return rows.flatMap(r => (['anthropic', 'openai', 'subscription', 'chatgpt'].includes(r.account) && (r.kind === 'api' || r.kind === 'subscription'))
      ? [{ account: r.account as Account, kind: r.kind, at: r.exhausted_at.toISOString(), resetAt: r.reset_at?.toISOString() ?? null }] : []);
  }
  async saveAccountLimit(record: { account: Account; kind: 'subscription' | 'api'; at: string; resetAt: string | null }): Promise<void> {
    await this.pool.query(`INSERT INTO factory_runtime_account_limits(account, kind, exhausted_at, reset_at) VALUES($1,$2,$3,$4)
      ON CONFLICT (account) DO UPDATE SET kind=$2, exhausted_at=$3, reset_at=$4, updated_at=now()`, [record.account, record.kind, record.at, record.resetAt]);
  }
  async removeAccountLimit(account: Account): Promise<void> { await this.pool.query('DELETE FROM factory_runtime_account_limits WHERE account=$1', [account]); }
  /** The encrypted ChatGPT login (codex-login.ts); null while none is stored. */
  async codexLogin(): Promise<{ ciphertext: string; renewedAt: Date; exhaustedAt: Date | null; exhaustedUntil: Date | null } | null> {
    const { rows } = await this.pool.query<{ ciphertext: string; renewed_at: Date; exhausted_at: Date | null; exhausted_until: Date | null }>(
      'SELECT ciphertext, renewed_at, exhausted_at, exhausted_until FROM factory_runtime_codex_login WHERE id=1');
    const r = rows[0];
    return r ? { ciphertext: r.ciphertext, renewedAt: r.renewed_at, exhaustedAt: r.exhausted_at, exhaustedUntil: r.exhausted_until } : null;
  }
  /** Stores the first login; false when one is stored already. */
  async insertCodexLogin(ciphertext: string, at: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query('INSERT INTO factory_runtime_codex_login(id,ciphertext,renewed_at) VALUES(1,$1,$2) ON CONFLICT DO NOTHING', [ciphertext, at]);
    return (rowCount ?? 0) > 0;
  }
  async saveCodexLogin(ciphertext: string, at: Date): Promise<void> {
    await this.pool.query('UPDATE factory_runtime_codex_login SET ciphertext=$1, renewed_at=$2, updated_at=now() WHERE id=1', [ciphertext, at]);
  }
  async deleteCodexLogin(): Promise<void> { await this.pool.query('DELETE FROM factory_runtime_codex_login WHERE id=1'); }
  async markCodexExhausted(exhausted: { at: Date; until: Date | null } | null): Promise<void> {
    await this.pool.query('UPDATE factory_runtime_codex_login SET exhausted_at=$1, exhausted_until=$2 WHERE id=1', [exhausted?.at ?? null, exhausted?.until ?? null]);
  }
  /** The one lease of the ChatGPT login: taken when free, expired or already held by the same holder. */
  async tryCodexLease(holder: string, now: Date, expiresAt: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(`INSERT INTO factory_runtime_codex_lease(id,holder,expires_at) VALUES(1,$1,$3)
      ON CONFLICT (id) DO UPDATE SET holder=$1, expires_at=$3 WHERE factory_runtime_codex_lease.holder=$1 OR factory_runtime_codex_lease.expires_at <= $2`, [holder, now, expiresAt]);
    return (rowCount ?? 0) > 0;
  }
  async codexLeaseHolder(now: Date): Promise<string | null> {
    const { rows } = await this.pool.query<{ holder: string }>('SELECT holder FROM factory_runtime_codex_lease WHERE id=1 AND expires_at > $1', [now]);
    return rows[0]?.holder ?? null;
  }
  /** Told when a held lease was released, so a task that waited for the ChatGPT subscription starts at once. */
  onCodexLeaseReleased?: () => void;
  async releaseCodexLease(holder: string): Promise<void> {
    const { rowCount } = await this.pool.query('DELETE FROM factory_runtime_codex_lease WHERE id=1 AND holder=$1', [holder]);
    if (rowCount) this.onCodexLeaseReleased?.();
  }
  /** The broker's own start (software-factory#194); the previous instance when it ended without a clean shutdown. */
  async brokerStarted(instance: string, at: Date): Promise<{ startedAt: Date; seenAt: Date } | null> {
    const { rows } = await this.pool.query<{ started_at: Date; seen_at: Date; ended: boolean }>(
      `WITH previous AS (SELECT started_at, seen_at, ended FROM factory_runtime_broker_life WHERE id=1)
       , replaced AS (INSERT INTO factory_runtime_broker_life(id,instance,started_at,seen_at,ended) VALUES(1,$1,$2,$2,false)
         ON CONFLICT (id) DO UPDATE SET instance=$1, started_at=$2, seen_at=$2, ended=false)
       SELECT * FROM previous`, [instance, at]);
    const previous = rows[0];
    return previous && !previous.ended ? { startedAt: previous.started_at, seenAt: previous.seen_at } : null;
  }
  async brokerAlive(instance: string, at: Date): Promise<void> {
    await this.pool.query('UPDATE factory_runtime_broker_life SET seen_at=$2 WHERE id=1 AND instance=$1', [instance, at]);
  }
  async brokerStopped(instance: string): Promise<void> {
    await this.pool.query('UPDATE factory_runtime_broker_life SET ended=true WHERE id=1 AND instance=$1', [instance]);
  }
  /** One broker model call (merge review, risk assessment, planner) for the cost analytics. */
  async recordLlmCall(r: LlmCallRecord): Promise<void> {
    await this.pool.query(`INSERT INTO factory_analytics_calls(repository,step,pr_number,issue_number,selection,router_choice,router_probability,provider,model,effort,tokens,cost_usd,outcome,price_source)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [r.repository, r.step, r.prNumber, r.issueNumber, r.selection, r.routerChoice, r.routerProbability,
      r.provider, r.model, r.effort, r.tokens === null ? null : JSON.stringify(r.tokens), r.costUsd, r.outcome, r.priceSource]);
  }
  /** The decision of a fresh merge review (router evaluation). */
  async recordLlmVerdict(r: LlmVerdictRecord): Promise<void> {
    await this.pool.query('INSERT INTO factory_analytics_verdicts(repository,step,pr_number,issue_number,decision,rejected) VALUES($1,$2,$3,$4,$5,$6)',
      [r.repository, r.step, r.prNumber, r.issueNumber, r.decision, r.rejected]);
  }
  async analyticsVerdicts(since: Date): Promise<AnalyticsVerdict[]> {
    const { rows } = await this.pool.query<{ repository: string; step: string; pr_number: number | null; issue_number: number | null; decision: string; rejected: boolean; recorded_at: Date }>(
      'SELECT repository,step,pr_number,issue_number,decision,rejected,recorded_at FROM factory_analytics_verdicts WHERE recorded_at >= $1 ORDER BY recorded_at LIMIT 50000', [since]);
    return rows.map(r => ({ repository: r.repository, step: r.step, prNumber: r.pr_number, issueNumber: r.issue_number, decision: r.decision, rejected: r.rejected, at: r.recorded_at.toISOString() }));
  }
  /** Cost evaluation (#231): one row per execution and evaluating model, claimed before the model is asked. */
  async claimCostEval(executionId: string, evalModel: string, shadow: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query('INSERT INTO factory_analytics_cost_evals(execution_id,eval_model,shadow) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [executionId, evalModel, shadow]);
    return (rowCount ?? 0) > 0;
  }
  async saveCostEval(row: Omit<CostEvalRow, 'at'>): Promise<void> {
    await this.pool.query(`UPDATE factory_analytics_cost_evals SET repository=$3, issue_number=$4, model=$5, effort=$6, cost_usd=$7, outcome=$8, metrics=$9,
      judgement=$10, error=$11, state='done', recorded_at=now() WHERE execution_id=$1 AND eval_model=$2`, [row.executionId, row.evalModel, row.repository, row.issueNumber,
      row.model, row.effort, row.costUsd, row.outcome, JSON.stringify(row.metrics), row.judgement ? JSON.stringify(row.judgement) : null, row.error]);
  }
  /** The recorded cost (USD, subscription runs at their list-price estimate) of these executions of one task: what the ops agent's cost ceiling sums (software-factory#579). */
  async usageCost(repositoryId: number, issueNumber: number, executionIds: string[]): Promise<number> {
    if (!executionIds.length) return 0;
    const { rows } = await this.pool.query<{ total: number | null }>(
      'SELECT sum(cost_usd) AS total FROM factory_runtime_usage WHERE repository_id=$1 AND issue_number=$2 AND execution_id = ANY($3::text[])', [repositoryId, issueNumber, executionIds]);
    return Number(rows[0]?.total ?? 0);
  }
  async previousAttempts(repositoryId: number, issueNumber: number, executionId: string): Promise<CostEvalInput['previous']> {
    const { rows } = await this.pool.query<{ model: string; effort: string; cost_usd: number | null; outcome: string | null }>(
      `SELECT record->>'model' AS model, record->>'effort' AS effort, cost_usd, record->>'outcome' AS outcome FROM factory_runtime_usage
        WHERE repository_id=$1 AND issue_number=$2 AND execution_id<>$3 AND recorded_at <= (SELECT coalesce(max(recorded_at), now()) FROM factory_runtime_usage WHERE repository_id=$1 AND execution_id=$3)
        ORDER BY recorded_at LIMIT 20`, [repositoryId, issueNumber, executionId]);
    return rows.map(r => ({ model: r.model, effort: r.effort, costUsd: r.cost_usd === null ? null : Number(r.cost_usd), outcome: r.outcome }));
  }
  async costEvals(since: Date): Promise<CostEvalRow[]> {
    const { rows } = await this.pool.query<{ repository: string; issue_number: number; execution_id: string; model: string; effort: string; cost_usd: number | null;
      outcome: string | null; metrics: unknown; judgement: unknown; eval_model: string; shadow: boolean; error: string | null; recorded_at: Date }>(
      `SELECT repository,issue_number,execution_id,model,effort,cost_usd,outcome,metrics,judgement,eval_model,shadow,error,recorded_at FROM factory_analytics_cost_evals
        WHERE state='done' AND recorded_at >= $1 ORDER BY recorded_at LIMIT 20000`, [since]);
    return rows.map(r => { const judgement = costJudgementSchema.safeParse(r.judgement);
      return { repository: r.repository, issueNumber: r.issue_number, executionId: r.execution_id, model: r.model, effort: r.effort,
        costUsd: r.cost_usd === null ? null : Number(r.cost_usd), outcome: r.outcome, metrics: r.metrics as CostMetrics, judgement: judgement.success ? judgement.data : null,
        evalModel: r.eval_model, shadow: r.shadow, error: r.error, at: r.recorded_at.toISOString() }; });
  }
  async saveCostReport(week: string, model: string, report: CostReport | null, error: string | null): Promise<void> {
    await this.pool.query(`INSERT INTO factory_analytics_cost_reports(week,model,report,error) VALUES($1,$2,$3,$4)
      ON CONFLICT (week) DO UPDATE SET model=EXCLUDED.model, report=EXCLUDED.report, error=EXCLUDED.error, recorded_at=now()`, [week, model, report ? JSON.stringify(report) : null, error]);
  }
  async latestCostReport(): Promise<StoredCostReport | null> {
    const { rows } = await this.pool.query<{ week: string; model: string; report: unknown; error: string | null; recorded_at: Date }>(
      'SELECT week,model,report,error,recorded_at FROM factory_analytics_cost_reports ORDER BY week DESC LIMIT 1');
    if (!rows[0]) return null;
    const report = costReportSchema.safeParse(rows[0].report);
    return { week: rows[0].week, model: rows[0].model, report: report.success ? report.data : null, error: rows[0].error, at: rows[0].recorded_at.toISOString() };
  }
  /** Title, state and merge of the issues the analytics name; written only when they changed. */
  async upsertAnalyticsIssues(repository: string, issues: AnalyticsIssue[]): Promise<void> {
    // Intake and handover keep the earliest instant ever seen: the timeline of a settled issue is no longer read, and the
    // broker only learns of a handover while it runs (LEAST ignores NULL).
    for (const i of issues) await this.pool.query(`INSERT INTO factory_analytics_issues(repository,issue_number,title,state,pr_number,merged_at,merged_by,qualified_at,handover_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (repository,issue_number) DO UPDATE SET title=EXCLUDED.title, state=EXCLUDED.state, pr_number=EXCLUDED.pr_number,
        merged_at=EXCLUDED.merged_at, merged_by=EXCLUDED.merged_by, qualified_at=LEAST(factory_analytics_issues.qualified_at, EXCLUDED.qualified_at),
        handover_at=LEAST(factory_analytics_issues.handover_at, EXCLUDED.handover_at), updated_at=now(),
        outcome_at=CASE WHEN EXCLUDED.state='open' OR EXCLUDED.merged_at IS DISTINCT FROM factory_analytics_issues.merged_at THEN NULL ELSE factory_analytics_issues.outcome_at END`,
      [repository, i.issueNumber, i.title, i.state, i.prNumber, i.mergedAt, i.mergedBy, i.qualifiedAt ?? null, i.handoverAt ?? null]);
  }
  async analyticsIssues(): Promise<(AnalyticsIssue & { repository: string })[]> {
    const { rows } = await this.pool.query<{ repository: string; issue_number: number; title: string; state: string; pr_number: number | null; merged_at: Date | null; merged_by: string | null;
      qualified_at: Date | null; handover_at: Date | null; outcome: string | null; closed_at: Date | null }>(
      'SELECT repository,issue_number,title,state,pr_number,merged_at,merged_by,qualified_at,handover_at,CASE WHEN outcome_at IS NULL THEN NULL ELSE outcome END AS outcome,closed_at FROM factory_analytics_issues');
    const waits = await this.pool.query<{ repository: string; issue_number: number; kind: string; started_at: Date; ended_at: Date }>(
      'SELECT w.repository,w.issue_number,w.kind,w.started_at,w.ended_at FROM factory_analytics_waits w JOIN factory_analytics_issues i USING (repository,issue_number) WHERE i.outcome_at IS NOT NULL');
    const waitsOf = new Map<string, WaitPhase[]>();
    for (const w of waits.rows) { const k = `${w.repository}#${w.issue_number}`;
      waitsOf.set(k, [...waitsOf.get(k) ?? [], { kind: w.kind as WaitKind, startedAt: w.started_at.toISOString(), endedAt: w.ended_at.toISOString() }]); }
    return rows.map(r => ({ repository: r.repository, issueNumber: r.issue_number, title: r.title, state: r.state === 'closed' ? 'closed' : 'open',
      prNumber: r.pr_number, mergedAt: r.merged_at?.toISOString() ?? null, mergedBy: r.merged_by === 'human' ? 'human' : r.merged_by === 'factory' ? 'factory' : null,
      qualifiedAt: r.qualified_at?.toISOString() ?? null, handoverAt: r.handover_at?.toISOString() ?? null,
      outcome: (outcomeClasses as readonly string[]).includes(r.outcome ?? '') ? r.outcome as Outcome : null, closedAt: r.closed_at?.toISOString() ?? null,
      waits: waitsOf.get(`${r.repository}#${r.issue_number}`) ?? [] }));
  }
  /** Closed issues whose outcome was never derived: new closes and, once, the issues stored before the outcome existed (backfill). */
  async pendingAnalyticsOutcomes(repository: string, limit: number, exclude: number[]): Promise<PendingOutcome[]> {
    const { rows } = await this.pool.query<{ issue_number: number; pr_number: number | null; merged_at: Date | null; merged_by: string | null; handover_at: Date | null; had_run: boolean }>(
      `SELECT i.issue_number,i.pr_number,i.merged_at,i.merged_by,i.handover_at,
        (EXISTS(SELECT 1 FROM factory_analytics_calls c WHERE c.repository=i.repository AND c.issue_number=i.issue_number) OR
         EXISTS(SELECT 1 FROM factory_runtime_usage u WHERE u.repository=i.repository AND u.issue_number=i.issue_number)) AS had_run
       FROM factory_analytics_issues i WHERE i.repository=$1 AND i.state='closed' AND i.outcome_at IS NULL AND NOT (i.issue_number = ANY($3::int[]))
       ORDER BY COALESCE(i.merged_at, i.updated_at) DESC LIMIT $2`, [repository, limit, exclude]);
    return rows.map(r => ({ issueNumber: r.issue_number, prNumber: r.pr_number, mergedAt: r.merged_at?.toISOString() ?? null,
      mergedBy: r.merged_by === 'human' ? 'human' : r.merged_by === 'factory' ? 'factory' : null, handoverAt: r.handover_at?.toISOString() ?? null, hadRun: r.had_run }));
  }
  /** Outcome and wait phases of an issue in one transaction; the issue counts as derived afterwards. */
  async saveAnalyticsOutcome(repository: string, issueNumber: number, result: OutcomeResult): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM factory_analytics_waits WHERE repository=$1 AND issue_number=$2', [repository, issueNumber]);
      for (const w of result.waits) await client.query(
        'INSERT INTO factory_analytics_waits(repository,issue_number,kind,started_at,ended_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [repository, issueNumber, w.kind, w.startedAt, w.endedAt]);
      await client.query('UPDATE factory_analytics_issues SET outcome=$3, closed_at=$4, outcome_at=now() WHERE repository=$1 AND issue_number=$2', [repository, issueNumber, result.outcome, result.closedAt]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  /**
   * Every priced model call since `since`: the coding runs (factory_runtime_usage, with the stored routing decision and
   * whether the attempt was an escalation; runs on the Claude subscription as agent claude-subscription at 0 $) and the
   * broker's own calls.
   */
  async analyticsCalls(since: Date): Promise<AnalyticsCall[]> {
    const { rows } = await this.pool.query<{ repository: string; step: string; issue_number: number | null; pr_number: number | null; execution_id: string | null;
      selection: string; router_choice: string | null; router_probability: number | null; agent: string; model: string; effort: string | null;
      tokens: unknown; cost_usd: number | null; price_source: string | null; outcome: string | null; recorded_at: Date; duration_ms: string | null }>(`
      SELECT u.repository,
        -- An ops run (a rework the ops agent ordered, software-factory#540) counts under the step ops-agent, not coding.
        CASE WHEN jsonb_exists(r.snapshot->'admission'->'input'->'contextReferences', $3) THEN 'ops-agent' ELSE 'coding' END AS step, u.issue_number, NULL::integer AS pr_number, u.execution_id,
        -- With the per-account choice (receipt accounts), the run counts as routed only when its account ran the candidate
        -- picked for it; a run with the configured model (no candidate for its provider) counts as configured.
        CASE WHEN jsonb_exists(r.snapshot->'admission'->'input'->'contextReferences', $2) THEN 'escalation'
          WHEN jsonb_typeof(e.receipt->'accounts') = 'array' THEN CASE WHEN ra.pick IS NULL THEN 'configured' ELSE 'router' END
          WHEN jsonb_typeof(e.receipt->'agent') = 'object' THEN 'router' ELSE 'configured' END AS selection,
        -- The candidate that ran: the one picked for the run's account; only older receipts (no accounts) fall back to Jev's top choice.
        CASE WHEN jsonb_typeof(e.receipt->'accounts') = 'array' THEN ra.pick->>'candidate' ELSE e.receipt->'route'->>'choice' END AS router_choice,
        CASE WHEN jsonb_typeof(e.receipt->'accounts') = 'array' THEN (ra.pick->>'probability')::double precision
          ELSE (e.receipt->'route'->>'confidence')::double precision END AS router_probability,
        CASE WHEN u.billing='subscription' THEN (u.record->>'worker') || '-subscription' ELSE u.record->>'worker' END AS agent,
        u.record->>'model' AS model, u.record->>'effort' AS effort, u.record->'tokens' AS tokens,
        -- A run on the Claude subscription is not billed: its estimate stays in the usage report, not in the cost.
        CASE WHEN u.billing='subscription' THEN 0 ELSE u.cost_usd END AS cost_usd, u.price_source, u.record->>'outcome' AS outcome, u.recorded_at,
        u.record->>'durationMs' AS duration_ms
      FROM factory_runtime_usage u
        LEFT JOIN factory_runtime_effects e ON e.repository_id=u.repository_id AND e.execution_id=u.execution_id AND e.effect='coding-route' AND e.phase='confirmed'
        LEFT JOIN factory_runtime_runs r ON r.repository_id=u.repository_id AND r.execution_id=u.execution_id
        LEFT JOIN LATERAL (SELECT a AS pick FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.receipt->'accounts')='array' THEN e.receipt->'accounts' ELSE '[]'::jsonb END) a
          WHERE a->>'agent'=u.record->>'worker' AND COALESCE(a->>'credential','')=CASE WHEN u.billing='subscription' THEN 'subscription' ELSE '' END
            AND a->>'model'=u.record->>'model' AND a->>'reasoningEffort'=u.record->>'effort' LIMIT 1) ra ON true
      WHERE u.recorded_at >= $1
      UNION ALL
      SELECT repository, step, issue_number, pr_number, NULL, selection, router_choice, router_probability, provider, model, effort, tokens,
        cost_usd, price_source, outcome, recorded_at, NULL FROM factory_analytics_calls WHERE recorded_at >= $1
      ORDER BY recorded_at LIMIT 50000`, [since, escalationMarker, opsReworkMarker]);
    return rows.map(r => ({ repository: r.repository, step: r.step as AnalyticsCall['step'], issueNumber: r.issue_number, prNumber: r.pr_number, executionId: r.execution_id,
      selection: r.selection as AnalyticsCall['selection'], routerChoice: r.router_choice, routerProbability: r.router_probability,
      agent: r.agent, model: r.model, effort: r.effort, tokens: tokensOf(r.tokens), costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
      priceSource: r.price_source, outcome: r.outcome, at: r.recorded_at.toISOString(),
      durationMs: r.duration_ms !== null && Number.isFinite(Number(r.duration_ms)) ? Number(r.duration_ms) : null }));
  }
  /** Token usage of coding runs (UsageAlerts): stored once per execution. */
  async recordUsage(entry: UsageEntry): Promise<boolean> {
    const { rowCount } = await this.pool.query(`INSERT INTO factory_runtime_usage(repository_id,execution_id,repository,issue_number,run_id,record,cost_usd,billing,price_source,agent_estimate_usd)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, [entry.repositoryId, entry.record.executionId, entry.repository, entry.issueNumber,
      entry.runId, JSON.stringify(entry.record), entry.record.costUsd, entry.billing, entry.priceSource ?? null, entry.agentEstimateUsd ?? null]);
    return (rowCount ?? 0) > 0;
  }
  async usageDay(repositoryId: number, day: string): Promise<{ costUsd: number; runs: number; unknownCost: number }> {
    const { rows } = await this.pool.query<{ cost: number | null; runs: string; unknown: string }>(
      `SELECT sum(cost_usd) AS cost, count(*) AS runs, count(*) FILTER (WHERE cost_usd IS NULL) AS unknown FROM factory_runtime_usage
        WHERE repository_id=$1 AND billing='api' AND recorded_at >= $2::date AND recorded_at < $2::date + 1`, [repositoryId, day]);
    return { costUsd: Number(rows[0]?.cost ?? 0), runs: Number(rows[0]?.runs ?? 0), unknownCost: Number(rows[0]?.unknown ?? 0) };
  }
  async claimUsageAlert(key: string, kind: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('INSERT INTO factory_runtime_usage_alerts(key,kind) VALUES($1,$2) ON CONFLICT DO NOTHING', [key, kind]);
    return (rowCount ?? 0) > 0;
  }
  /** The stored usage of one execution, for the status comment. */
  async usage(repositoryId: number, executionId: string): Promise<{ record: UsageRecord; billing: UsageEntry['billing'] } | null> {
    const { rows } = await this.pool.query<{ record: unknown; billing: string }>('SELECT record, billing FROM factory_runtime_usage WHERE repository_id=$1 AND execution_id=$2', [repositoryId, executionId]);
    const parsed = rows[0] ? usageRecordSchema.safeParse(rows[0].record) : null;
    return parsed?.success ? { record: parsed.data, billing: rows[0]!.billing === 'subscription' ? 'subscription' : 'api' } : null;
  }
  /** Spend per repository between two instants, for the daily report. */
  async usageReport(from: Date, to: Date): Promise<{ repository: string; runs: number; costUsd: number; unknownCost: number; maxCostUsd: number; budgetStops: number; subscriptionRuns: number; subscriptionCostUsd: number; chatgptRuns: number; chatgptCostUsd: number }[]> {
    const { rows } = await this.pool.query<{ repository: string; runs: string; cost: number | null; unknown: string; max: number | null; stops: string; abo: string; abo_cost: number | null; chatgpt: string; chatgpt_cost: number | null }>(
      `SELECT repository, count(*) AS runs, sum(cost_usd) FILTER (WHERE billing='api') AS cost,
        count(*) FILTER (WHERE cost_usd IS NULL AND billing='api') AS unknown, max(cost_usd) FILTER (WHERE billing='api') AS max,
        count(*) FILTER (WHERE (record->>'budgetReached')::boolean) AS stops,
        count(*) FILTER (WHERE billing='subscription') AS abo, sum(cost_usd) FILTER (WHERE billing='subscription') AS abo_cost,
        count(*) FILTER (WHERE billing='subscription' AND record->>'worker'='codex') AS chatgpt,
        sum(cost_usd) FILTER (WHERE billing='subscription' AND record->>'worker'='codex') AS chatgpt_cost
        FROM factory_runtime_usage WHERE recorded_at >= $1 AND recorded_at < $2 GROUP BY repository ORDER BY repository`, [from, to]);
    return rows.map(r => ({ repository: r.repository, runs: Number(r.runs), costUsd: Number(r.cost ?? 0), unknownCost: Number(r.unknown),
      maxCostUsd: Number(r.max ?? 0), budgetStops: Number(r.stops), subscriptionRuns: Number(r.abo), subscriptionCostUsd: Number(r.abo_cost ?? 0),
      chatgptRuns: Number(r.chatgpt ?? 0), chatgptCostUsd: Number(r.chatgpt_cost ?? 0) }));
  }
  /** Runs on the Claude subscription across all repositories since an instant, for the daily cap (SubscriptionCap). */
  async subscriptionRunsSince(from: Date): Promise<number> {
    const { rows } = await this.pool.query<{ runs: string }>(`SELECT count(*) AS runs FROM factory_runtime_usage WHERE billing='subscription' AND record->>'worker'='claude' AND recorded_at >= $1`, [from]);
    return Number(rows[0]?.runs ?? 0);
  }
  /** Claims the next credit alert of an agent (CreditAlerts); null at the limit or when this execution already had one. */
  async claimCreditAlert(agent: string, kind: string, executionId: string, limit: number): Promise<number | null> {
    await this.pool.query('INSERT INTO factory_runtime_credit_alerts(agent,kind) VALUES($1,$2) ON CONFLICT DO NOTHING', [agent, kind]);
    const { rows } = await this.pool.query<{ sent: number }>(
      `UPDATE factory_runtime_credit_alerts SET sent=sent+1, last_execution=$3, updated_at=now()
        WHERE agent=$1 AND kind=$2 AND sent<$4 AND last_execution IS DISTINCT FROM $3 RETURNING sent`, [agent, kind, executionId, limit]);
    return rows[0] ? rows[0].sent : null;
  }
  async resetCreditAlerts(agent: string, kind: string): Promise<void> {
    await this.pool.query('UPDATE factory_runtime_credit_alerts SET sent=0, updated_at=now() WHERE agent=$1 AND kind=$2 AND sent>0', [agent, kind]);
  }
  /** Repositories the SF Manager registered with this runtime, in addition to the host's static registry. */
  async registrations(): Promise<Registration[]> {
    const { rows } = await this.pool.query<{ repository_id: string; repository: string; installation_id: string }>(
      'SELECT repository_id, repository, installation_id FROM factory_runtime_registrations ORDER BY repository_id');
    return rows.map(r => ({ repositoryId: Number(r.repository_id), repository: r.repository, githubInstallationId: Number(r.installation_id) }));
  }
  /** Idempotent; a repository ID is bound to one name and installation for good (a rename re-registers nothing). */
  async register(item: Registration): Promise<void> {
    const { rows } = await this.pool.query<{ repository: string; installation_id: string }>(
      `INSERT INTO factory_runtime_registrations(repository_id, repository, installation_id) VALUES($1,$2,$3)
       ON CONFLICT(repository_id) DO UPDATE SET repository_id=excluded.repository_id RETURNING repository, installation_id`,
      [item.repositoryId, item.repository, item.githubInstallationId]);
    if (rows[0]?.repository !== item.repository || Number(rows[0]?.installation_id) !== item.githubInstallationId) throw new Error('REGISTRATION_CONFLICT');
  }
  /**
   * Like locked(), but never waits: when another holder has the lock it fails with BUSY at once. A caller that may
   * repeat while a long holder runs (scheduled reconciliations) must not park one pool connection per waiting request.
   */
  async tryLocked<T>(repositoryId: number, executionId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect(), key = `${repositoryId}:${executionId}`;
    try {
      const { rows } = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [key]);
      if (!rows[0]?.acquired) throw new Error('BUSY');
      try { return await this.context.run(client, () => work(client)); }
      finally { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); }
    } finally { client.release(); }
  }
  async locked<T>(repositoryId: number, executionId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const inherited = this.context.getStore(), client = inherited ?? await this.pool.connect(), key = `${repositoryId}:${executionId}`;
    try {
      // A session lock survives deliberate commits around external side effects; never auto-retry work().
      await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
      return await this.context.run(client, () => work(client));
    } finally {
      try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); }
      finally { if (!inherited) client.release(); }
    }
  }
  async get(repositoryId: number, executionId: string): Promise<StoredRun | null> {
    const { rows } = await this.db().query<Row>('SELECT * FROM factory_runtime_runs WHERE repository_id=$1 AND execution_id=$2', [repositoryId, executionId]);
    return rows[0] ? decode(rows[0]) : null;
  }
  async insert(snapshot: RunSnapshot, binding: string, workflowId: string) {
    await this.db().query(`INSERT INTO factory_runtime_runs(repository_id,execution_id,snapshot,binding,workflow_id)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(repository_id,execution_id) DO NOTHING`,
    [snapshot.repositoryId, snapshot.admission.input.executionId, JSON.stringify(snapshot), binding, workflowId]);
    const stored = await this.get(snapshot.repositoryId, snapshot.admission.input.executionId);
    if (!stored || stored.binding !== binding) throw new Error('SNAPSHOT_CONFLICT');
    return stored;
  }
  async started(repositoryId: number, executionId: string, runId: string) {
    const { rowCount } = await this.db().query(`UPDATE factory_runtime_runs SET run_id=$3 WHERE repository_id=$1 AND execution_id=$2 AND (run_id IS NULL OR run_id=$3)`, [repositoryId, executionId, runId]);
    if (rowCount !== 1) throw new Error('RUN_ID_CONFLICT');
  }
  async gate(repositoryId: number, executionId: string, binding: string, actor: string, approved: boolean) {
    await this.locked(repositoryId, executionId, async client => {
      await client.query('BEGIN');
      try {
        const { rowCount } = await client.query(`UPDATE factory_runtime_runs SET approved=$4 WHERE repository_id=$1 AND execution_id=$2 AND binding=$3 AND NOT terminal AND NOT cancelled`, [repositoryId, executionId, binding, approved]);
        if (rowCount !== 1) throw new Error('STALE_APPROVAL');
        await client.query('INSERT INTO factory_runtime_approvals(repository_id,execution_id,binding,actor,approved) VALUES($1,$2,$3,$4,$5)', [repositoryId, executionId, binding, actor, approved]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    });
  }
  async list(repositoryId: number): Promise<StoredRun[]> {
    const { rows } = await this.db().query<Row>('SELECT * FROM factory_runtime_runs WHERE repository_id=$1 ORDER BY created_at DESC LIMIT 1000', [repositoryId]);
    return rows.map(decode);
  }
  async *inFlight(repositoryId: number): AsyncGenerator<StoredRun> {
    let after = '';
    for (;;) {
      const { rows } = await this.db().query<Row & { execution_id: string }>(
        'SELECT * FROM factory_runtime_runs WHERE repository_id=$1 AND NOT terminal AND execution_id>$2 ORDER BY execution_id LIMIT 100', [repositoryId, after]);
      if (!rows.length) return;
      for (const row of rows) yield decode(row);
      after = rows.at(-1)!.execution_id;
    }
  }
  async cancel(repositoryId: number, executionId: string) {
    await this.db().query('UPDATE factory_runtime_runs SET cancelled=true,approved=false WHERE repository_id=$1 AND execution_id=$2 AND NOT terminal', [repositoryId, executionId]);
    await this.releaseCodexLease(executionId);
  }
  async complete(repositoryId: number, executionId: string, result: WorkerResult) {
    await this.db().query('UPDATE factory_runtime_runs SET result=$3,terminal=true WHERE repository_id=$1 AND execution_id=$2', [repositoryId, executionId, JSON.stringify(result)]);
    await this.releaseCodexLease(executionId);
  }
  async terminal(repositoryId: number, executionId: string) {
    await this.db().query('UPDATE factory_runtime_runs SET terminal=true WHERE repository_id=$1 AND execution_id=$2', [repositoryId, executionId]);
    await this.releaseCodexLease(executionId);
  }
  /** The confirmed receipt of one runtime effect of an execution, or null when it has none (yet). */
  async effectReceipt(repositoryId: number, executionId: string, effect: string): Promise<unknown> {
    const { rows } = await this.db().query<{ receipt: unknown }>("SELECT receipt FROM factory_runtime_effects WHERE repository_id=$1 AND execution_id=$2 AND effect=$3 AND phase='confirmed'",
      [repositoryId, executionId, effect]);
    return rows[0]?.receipt ?? null;
  }
  /** Whether an execution ever claimed this runtime effect, in any phase (attempted or confirmed). */
  async effectClaimed(repositoryId: number, executionId: string, effect: string): Promise<boolean> {
    const { rows } = await this.db().query('SELECT 1 FROM factory_runtime_effects WHERE repository_id=$1 AND execution_id=$2 AND effect=$3', [repositoryId, executionId, effect]);
    return rows.length > 0;
  }
  async artifact(repositoryId: number, executionId: string): Promise<CodingArtifact | null> {
    const { rows } = await this.db().query<{ artifact: unknown; digest: string }>('SELECT artifact,digest FROM factory_runtime_artifacts WHERE repository_id=$1 AND execution_id=$2', [repositoryId, executionId]);
    if (!rows[0]) return null;
    const artifact = codingArtifactSchema.parse(rows[0].artifact);
    if (hash(artifact) !== rows[0].digest) throw new Error('STORED_ARTIFACT_INTEGRITY_FAILED');
    return artifact;
  }
  async saveArtifact(repositoryId: number, executionId: string, value: CodingArtifact) {
    const artifact = codingArtifactSchema.parse(value), digest = hash(artifact);
    await this.db().query('INSERT INTO factory_runtime_artifacts(repository_id,execution_id,digest,artifact) VALUES($1,$2,$3,$4) ON CONFLICT(repository_id,execution_id) DO NOTHING', [repositoryId, executionId, digest, JSON.stringify(artifact)]);
    if (hash(await this.artifact(repositoryId, executionId)) !== digest) throw new Error('CODING_ARTIFACT_CONFLICT');
  }
  async validation(repositoryId: number, executionId: string): Promise<ValidationReport | null> {
    const { rows } = await this.db().query('SELECT validation,validation_digest FROM factory_runtime_artifacts WHERE repository_id=$1 AND execution_id=$2', [repositoryId, executionId]);
    if (!rows[0]?.validation) return null;
    const report = validationReportSchema.parse(rows[0].validation);
    if (hash(report) !== rows[0].validation_digest) throw new Error('STORED_VALIDATION_INTEGRITY_FAILED');
    return report;
  }
  async saveValidation(repositoryId: number, executionId: string, value: ValidationReport) {
    const report = validationReportSchema.parse(value), digest = hash(report), artifact = await this.artifact(repositoryId, executionId);
    if (!artifact || hash(artifact) !== report.artifactHash) throw new Error('VALIDATION_ARTIFACT_CONFLICT');
    await this.db().query('UPDATE factory_runtime_artifacts SET validation=$3,validation_digest=$4 WHERE repository_id=$1 AND execution_id=$2 AND (validation IS NULL OR validation_digest=$4)', [repositoryId, executionId, JSON.stringify(report), digest]);
    if (hash(await this.validation(repositoryId, executionId)) !== digest) throw new Error('VALIDATION_REPORT_CONFLICT');
  }
  /** Runtime events (issue #188): stored once per key; returns the ones this call added. */
  async recordEvents(repositoryId: number, repository: string, events: RuntimeEvent[]): Promise<RuntimeEvent[]> {
    const added: RuntimeEvent[] = [];
    for (const e of events) {
      const { rowCount } = await this.pool.query(`INSERT INTO factory_runtime_events(repository_id,repository,key,type,issue_number,task_version,execution_id,data,occurred_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(repository_id,key) DO NOTHING`,
      [repositoryId, repository, e.key, e.type, e.issueNumber, e.taskVersion, e.executionId, JSON.stringify(e.data), e.at]);
      if (rowCount) added.push(e);
    }
    return added;
  }
  /** The ops agent's inbox: events the agent wakes up for, kept until it consumes them (once). */
  async opsInboxAdd(repositoryId: number, repository: string, events: RuntimeEvent[]): Promise<void> {
    for (const e of events) await this.db().query(`INSERT INTO factory_ops_inbox(repository_id,repository,key,type,issue_number,task_version,data,occurred_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(repository_id,key) DO NOTHING`, [repositoryId, repository, e.key, e.type, e.issueNumber, e.taskVersion, JSON.stringify(e.data), e.at]);
  }
  /** The inbox events not consumed yet (oldest first) of every repository not named in `except` (lower case): a database read only. */
  async opsInboxPending(except: string[] = [], limit = 100): Promise<OpsInboxEvent[]> {
    return this.opsInboxRows('consumed_at IS NULL AND NOT (lower(repository) = ANY($1::text[])) ORDER BY id LIMIT $2', [except, limit]);
  }
  /** Every inbox event (consumed or not, oldest first) of these repositories (lower case), of all without a list. */
  async opsInboxEvents(repositories: string[] | null): Promise<OpsInboxEvent[]> {
    return repositories ? this.opsInboxRows('lower(repository) = ANY($1::text[]) ORDER BY id', [repositories]) : this.opsInboxRows('true ORDER BY id', []);
  }
  /** Marks events consumed (they woke the agent once) and removes the ones that no longer apply. */
  async opsInboxDone(consumed: number[], dropped: number[]): Promise<void> {
    if (dropped.length) await this.db().query('DELETE FROM factory_ops_inbox WHERE id = ANY($1::bigint[])', [dropped]);
    if (consumed.length) await this.db().query('UPDATE factory_ops_inbox SET consumed_at = now() WHERE id = ANY($1::bigint[]) AND consumed_at IS NULL', [consumed]);
  }
  private async opsInboxRows(where: string, values: unknown[]): Promise<OpsInboxEvent[]> {
    const { rows } = await this.db().query<{ id: string; repository_id: string; repository: string; key: string; type: RuntimeEventType; issue_number: number; task_version: string; data: RuntimeEvent['data']; occurred_at: Date; consumed_at: Date | null }>(
      `SELECT * FROM factory_ops_inbox WHERE ${where}`, values);
    return rows.map(r => ({ id: Number(r.id), repositoryId: Number(r.repository_id), repository: r.repository, key: r.key, type: r.type, issueNumber: r.issue_number,
      taskVersion: r.task_version, executionId: null, at: r.occurred_at.toISOString(), data: r.data, consumedAt: r.consumed_at?.toISOString() ?? null }));
  }
  /** The ops agent's first-seen times of states (stalled clock): they survive a restart. */
  async opsSeenLoad(): Promise<{ key: string; fingerprint: string; since: string }[]> {
    const { rows } = await this.db().query<{ key: string; fingerprint: string; since: Date }>('SELECT key, fingerprint, since FROM factory_ops_seen');
    return rows.map(r => ({ key: r.key, fingerprint: r.fingerprint, since: r.since.toISOString() }));
  }
  /** Replaces the stored first-seen times with exactly `rows`. */
  async opsSeenSave(rows: { key: string; fingerprint: string; since: string }[]): Promise<void> {
    await this.db().query('DELETE FROM factory_ops_seen WHERE NOT (key = ANY($1::text[]))', [rows.map(r => r.key)]);
    if (!rows.length) return;
    await this.db().query(`INSERT INTO factory_ops_seen(key,fingerprint,since) SELECT * FROM unnest($1::text[],$2::text[],$3::timestamptz[])
      ON CONFLICT(key) DO UPDATE SET fingerprint=EXCLUDED.fingerprint, since=EXCLUDED.since`, [rows.map(r => r.key), rows.map(r => r.fingerprint), rows.map(r => r.since)]);
  }
  /** Events recorded since `since` (all repositories without `repositoryId`), oldest first, at most `limit`. */
  async events(repositoryId: number | null, since: Date, limit = 500, types?: readonly string[]): Promise<StoredRuntimeEvent[]> {
    const { rows } = await this.db().query<{ id: string; repository: string; key: string; type: RuntimeEventType; issue_number: number; task_version: string;
      execution_id: string | null; data: RuntimeEvent['data']; occurred_at: Date; recorded_at: Date }>(
      `SELECT * FROM factory_runtime_events WHERE recorded_at > $1 AND ($2::bigint IS NULL OR repository_id=$2) AND ($4::text[] IS NULL OR type = ANY($4)) ORDER BY recorded_at, id LIMIT $3`,
      [since, repositoryId, limit, types ?? null]);
    return rows.map(r => ({ id: Number(r.id), repository: r.repository, key: r.key, type: r.type, issueNumber: r.issue_number, taskVersion: r.task_version,
      executionId: r.execution_id, data: r.data, at: r.occurred_at.toISOString(), recordedAt: r.recorded_at.toISOString() }));
  }
  /** The intervention log (software-factory#437): incidents are stored once per action key; see runtime/incidents.ts. */
  private incidentOf(r: { id: string; repository: string; issue_number: number; pr_number: number | null; trigger: string; symptom: string; cause: string; measure: string;
    actor: string; result: string; actions: number; module: string; escalation: boolean; occurred_at: Date; last_action_at: Date; resolved_at: Date | null; keys: string[] }): Incident {
    return { id: Number(r.id), repository: r.repository, issueNumber: r.issue_number, prNumber: r.pr_number, trigger: r.trigger as Incident['trigger'], symptom: r.symptom,
      cause: r.cause, measure: r.measure, actor: r.actor as Incident['actor'], result: r.result as Incident['result'], actions: r.actions, module: r.module as Incident['module'],
      escalation: r.escalation, occurredAt: r.occurred_at.toISOString(), lastActionAt: r.last_action_at.toISOString(), resolvedAt: r.resolved_at?.toISOString() ?? null, keys: r.keys };
  }
  /** Serialises the log's read-then-write for one task across concurrent reconciliations (session advisory lock, like locked()). */
  async incidentLocked<T>(repository: string, issueNumber: number, work: () => Promise<T>): Promise<T> {
    const inherited = this.context.getStore(), client = inherited ?? await this.pool.connect(), key = `incident:${repository.toLowerCase()}:${issueNumber}`;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
      return await this.context.run(client, work);
    } finally {
      try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); }
      finally { if (!inherited) client.release(); }
    }
  }
  async incidentsOfIssue(repository: string, issueNumber: number): Promise<Incident[]> {
    const { rows } = await this.db().query('SELECT * FROM factory_incidents WHERE repository=$1 AND issue_number=$2 ORDER BY occurred_at, id', [repository, issueNumber]);
    return rows.map(r => this.incidentOf(r));
  }
  async openIncidents(repository: string): Promise<Incident[]> {
    const { rows } = await this.db().query("SELECT * FROM factory_incidents WHERE repository=$1 AND result IN ('offen','eskaliert') ORDER BY occurred_at, id", [repository]);
    return rows.map(r => this.incidentOf(r));
  }
  async saveIncident(i: Incident): Promise<Incident> {
    const values = [i.repository, i.issueNumber, i.prNumber, i.trigger, i.symptom, i.cause, i.measure, i.actor, i.result, i.actions, i.module, i.escalation,
      i.occurredAt, i.lastActionAt, i.resolvedAt, i.keys];
    if (i.id === null) {
      const { rows } = await this.db().query(`INSERT INTO factory_incidents(repository,issue_number,pr_number,trigger,symptom,cause,measure,actor,result,actions,module,escalation,occurred_at,last_action_at,resolved_at,keys)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, values);
      return this.incidentOf(rows[0]);
    }
    await this.db().query(`UPDATE factory_incidents SET repository=$1,issue_number=$2,pr_number=$3,trigger=$4,symptom=$5,cause=$6,measure=$7,actor=$8,result=$9,actions=$10,module=$11,
      escalation=$12,occurred_at=$13,last_action_at=$14,resolved_at=$15,keys=$16 WHERE id=$17`, [...values, i.id]);
    return i;
  }
  /** Incidents that occurred since `since`, newest first. */
  async incidents(since: Date, repository?: string | null): Promise<Incident[]> {
    const { rows } = await this.db().query('SELECT * FROM factory_incidents WHERE occurred_at >= $1 AND ($2::text IS NULL OR lower(repository)=lower($2)) ORDER BY occurred_at DESC, id DESC', [since, repository ?? null]);
    return rows.map(r => this.incidentOf(r));
  }
  async recordApprovals(repository: string, approvals: IncidentApproval[]): Promise<void> {
    for (const a of approvals) await this.db().query('INSERT INTO factory_incident_approvals(repository,key,kind,at) VALUES($1,$2,$3,$4) ON CONFLICT(repository,key) DO NOTHING', [repository, a.key, a.kind, a.at]);
  }
  async incidentApprovals(since: Date): Promise<(IncidentApproval & { repository: string })[]> {
    const { rows } = await this.db().query<{ repository: string; key: string; kind: string; at: Date }>('SELECT repository,key,kind,at FROM factory_incident_approvals WHERE at >= $1', [since]);
    return rows.map(r => ({ repository: r.repository, key: r.key, kind: r.kind as IncidentApproval['kind'], at: r.at.toISOString() }));
  }
  /** The ops agent's actions (conflict runs, issues): what it did, once per key, and the counts behind its daily limits. */
  async opsClaim(a: { repository: string; kind: string; key: string; pullRequest: number | null; at: string }): Promise<boolean> {
    const { rowCount } = await this.db().query('INSERT INTO factory_ops_actions(repository,kind,key,pr_number,at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [a.repository.toLowerCase(), a.kind, a.key, a.pullRequest, a.at]);
    return (rowCount ?? 0) > 0;
  }
  async opsResult(repository: string, kind: string, key: string, result: string): Promise<void> {
    await this.db().query('UPDATE factory_ops_actions SET result=$4 WHERE repository=$1 AND kind=$2 AND key=$3', [repository.toLowerCase(), kind, key, result]);
  }
  async opsPending(repository: string, kind: string): Promise<{ key: string; pullRequest: number | null }[]> {
    const { rows } = await this.db().query<{ key: string; pr_number: number | null }>('SELECT key, pr_number FROM factory_ops_actions WHERE repository=$1 AND kind=$2 AND result IS NULL ORDER BY at LIMIT 100', [repository.toLowerCase(), kind]);
    return rows.map(r => ({ key: r.key, pullRequest: r.pr_number }));
  }
  async opsFind(repository: string, kind: string, key: string): Promise<{ at: string; result: string | null } | null> {
    const { rows } = await this.db().query<{ at: Date; result: string | null }>('SELECT at, result FROM factory_ops_actions WHERE repository=$1 AND kind=$2 AND key=$3', [repository.toLowerCase(), kind, key]);
    return rows[0] ? { at: rows[0].at.toISOString(), result: rows[0].result } : null;
  }
  async opsCount(kind: string, since: Date, filter: { repository?: string; pullRequest?: number } = {}): Promise<number> {
    const { rows } = await this.db().query<{ n: string }>('SELECT count(*) AS n FROM factory_ops_actions WHERE kind=$1 AND at >= $2 AND ($3::text IS NULL OR repository=$3) AND ($4::int IS NULL OR pr_number=$4)',
      [kind, since, filter.repository?.toLowerCase() ?? null, filter.pullRequest ?? null]);
    return Number(rows[0]?.n ?? 0);
  }
  /** The ops audit log (ops-audit.ts): insert only. A result entry exists once per execution. */
  async opsAuditAdd(e: NewOpsAuditEntry): Promise<void> {
    await this.db().query('INSERT INTO factory_ops_audit(at,repository,issue_number,pr_number,action,summary,details,item_key,execution_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING',
      [e.at, e.repository, e.issueNumber, e.prNumber, e.action, e.summary, JSON.stringify(e.details), e.itemKey, e.executionId ?? null]);
  }
  async opsAuditList(q: OpsAuditQuery): Promise<OpsAuditEntry[]> {
    const { rows } = await this.db().query<{ id: string; at: Date; repository: string; issue_number: number | null; pr_number: number | null; action: OpsAuditAction; summary: string;
      details: Record<string, unknown>; item_key: string | null; execution_id: string | null }>(
      `SELECT * FROM factory_ops_audit WHERE at >= $1 AND ($2::text IS NULL OR lower(repository)=lower($2)) AND ($3::int IS NULL OR issue_number=$3) AND ($4::text IS NULL OR action=$4)
        AND ($5::bigint IS NULL OR id < $5) ORDER BY id DESC LIMIT $6`, [q.since, q.repository, q.issue, q.action, q.before, q.limit]);
    return rows.map(r => ({ id: Number(r.id), at: r.at.toISOString(), repository: r.repository, issueNumber: r.issue_number, prNumber: r.pr_number, action: r.action, summary: r.summary,
      details: r.details, itemKey: r.item_key, executionId: r.execution_id }));
  }
  /** The records of one week for the weekly review (ops-review.ts): the week's runs, the ops audit entries it counts and the tasks closed in it. */
  async opsReviewData(from: Date, to: Date): Promise<{ runs: ReviewRunRow[]; audit: ReviewAuditRow[]; completed: ReviewCompletedRow[] }> {
    const runs = await this.db().query<{ repository: string; issue_number: number; execution_id: string; created_at: Date; refs: string[]; terminal: boolean; cancelled: boolean; status: string | null }>(
      `SELECT snapshot->>'repository' AS repository, (snapshot->'admission'->'input'->>'issueNumber')::int AS issue_number, execution_id, created_at,
        snapshot->'admission'->'input'->'contextReferences' AS refs, terminal, cancelled, result->>'status' AS status
      FROM factory_runtime_runs WHERE created_at >= $1 AND created_at < $2 ORDER BY created_at`, [from, to]);
    const audit = await this.db().query<{ repository: string; issue_number: number | null; action: string; execution_id: string | null; details: Record<string, unknown> }>(
      `SELECT repository, issue_number, action, execution_id, details FROM factory_ops_audit WHERE at >= $1 AND at < $2 AND action IN ('ops-run-result','ops-action','dead-end') ORDER BY id`, [from, to]);
    const completed = await this.db().query<{ repository: string; issue_number: number; runs: string }>(
      `SELECT i.repository, i.issue_number, (SELECT count(*) FROM factory_runtime_runs r WHERE lower(r.snapshot->>'repository')=lower(i.repository)
          AND (r.snapshot->'admission'->'input'->>'issueNumber')::int=i.issue_number) AS runs
      FROM factory_analytics_issues i WHERE (i.closed_at >= $1 AND i.closed_at < $2) OR (i.closed_at IS NULL AND i.merged_at >= $1 AND i.merged_at < $2) ORDER BY i.repository, i.issue_number`, [from, to]);
    return { runs: runs.rows.map(r => ({ repository: r.repository, issueNumber: r.issue_number, executionId: r.execution_id, at: r.created_at.toISOString(), contextReferences: r.refs ?? [],
        terminal: r.terminal, cancelled: r.cancelled, resultStatus: r.status })),
      audit: audit.rows.map(r => ({ repository: r.repository, issueNumber: r.issue_number, action: r.action, executionId: r.execution_id, details: r.details })),
      completed: completed.rows.map(r => ({ repository: r.repository, issueNumber: r.issue_number, runs: Number(r.runs) })) };
  }
  /** `before` is the cutoff of the usual retention; decisions are kept until the longer one of theirs. */
  async opsAuditPrune(before: Date): Promise<void> {
    const decisionsBefore = new Date(before.getTime() - (opsDecisionRetentionDays - opsAuditRetentionDays) * 86400000);
    await this.db().query("DELETE FROM factory_ops_audit WHERE at < CASE WHEN action='ops-decision' THEN $2::timestamptz ELSE $1::timestamptz END", [before, decisionsBefore]);
  }
  /** Open findings and those resolved in the last week, newest first. */
  async findings(repositoryId: number): Promise<StoredFinding[]> {
    const { rows } = await this.db().query<{ key: string; kind: FindingKind; issue_number: number | null; detail: string; first_seen: Date; last_seen: Date; resolved_at: Date | null }>(
      `SELECT * FROM factory_runtime_findings WHERE repository_id=$1 AND (resolved_at IS NULL OR resolved_at > now() - interval '7 days')
       ORDER BY resolved_at IS NULL DESC, first_seen DESC LIMIT 200`, [repositoryId]);
    return rows.map(r => ({ key: r.key, kind: r.kind, issueNumber: r.issue_number, detail: r.detail, firstSeen: r.first_seen.toISOString(),
      lastSeen: r.last_seen.toISOString(), resolvedAt: r.resolved_at?.toISOString() ?? null }));
  }
  async syncFindings(repositoryId: number, findings: Finding[], kinds: readonly FindingKind[], now: Date) {
    const { rows } = await this.pool.query<{ key: string; kind: FindingKind; issue_number: number | null; detail: string }>(
      'SELECT key, kind, issue_number, detail FROM factory_runtime_findings WHERE repository_id=$1 AND resolved_at IS NULL AND kind = ANY($2)', [repositoryId, [...kinds]]);
    const open = new Map(rows.map(r => [r.key, { key: r.key, kind: r.kind, issueNumber: r.issue_number, detail: r.detail }]));
    const current = new Set(findings.map(f => f.key));
    const opened = findings.filter(f => !open.has(f.key)), resolved = [...open.values()].filter(f => !current.has(f.key));
    for (const f of findings) await this.pool.query(`INSERT INTO factory_runtime_findings(repository_id,key,kind,issue_number,detail,first_seen,last_seen)
      VALUES($1,$2,$3,$4,$5,$6,$6) ON CONFLICT(repository_id,key) DO UPDATE SET detail=excluded.detail, last_seen=excluded.last_seen,
      first_seen=CASE WHEN factory_runtime_findings.resolved_at IS NULL THEN factory_runtime_findings.first_seen ELSE excluded.first_seen END, resolved_at=NULL`,
    [repositoryId, f.key, f.kind, f.issueNumber, f.detail, now]);
    if (resolved.length) await this.pool.query('UPDATE factory_runtime_findings SET resolved_at=$3 WHERE repository_id=$1 AND key = ANY($2) AND resolved_at IS NULL',
      [repositoryId, resolved.map(f => f.key), now]);
    return { opened, resolved };
  }
}
