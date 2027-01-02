import { createHash } from 'node:crypto';
import type { Octokit } from '@octokit/rest';
import { decodeEvent, encodeEvent, type HarnessEvent } from '../state/events.js';
import type { Config } from '../config/index.js';
import type { MergePort } from '../merge/contract.js';
import { permission } from '../policies/engine.js';
import { recoveredMergeStep } from '../merge/recover.js';
import type { QueueBoard } from './queue.js';
import type { RuntimeMerge } from './merge.js';
import type { RuntimeStore } from './store.js';
import { factoryPullRequest } from './incidents.js';
import { infrastructureFailure } from '../state/reconstruct.js';
import { opsRefusalOf, refusedExecutions, waitingRefusal } from './ops-refusal.js';
import { opsOrdered } from './coding-context.js';
import { frozenIssue } from '../state/frozen-text.js';
import { opsDecisionOf, refusedDecisionOf } from './ops-decision.js';
import { opsRunHistoryMax, activeRunMaxAgeMs, checkExcerptMax, opsActionOf, opsAskOf, opsAskMarker, opsFollowUpOf, stuckAfterMs, opsLabel, opsRunContextLimits, untrustedText, type AskAnswer, type CheckOutput, type ConflictRunner, type OpsContext, type OpsIssue, type OpsObservation,
  type OpsRepository } from './ops-agent.js';

/**
 * The ops agent's view of one repository, from data the broker already has: the queue view, the merge pass's last steps,
 * the sanity findings and the open pull requests from the GitHub API. Nothing here calls a model.
 */
export function githubOpsRepository(a: { repositoryId: number; repository: string; api: Octokit; config(): Promise<Config>; queue: QueueBoard; merge?: RuntimeMerge;
  store: RuntimeStore; mergePort(config: Config): MergePort; deploys?: boolean; conflictRun?: ConflictRunner; notice?(text: string): Promise<void> }): OpsRepository {
  const [owner, repo] = a.repository.split('/') as [string, string];
  /** Output of a check is data: no control characters, one line, bounded. */
  const inert = (text: string, max: number) => [...text].map(c => c < ' ' || c === String.fromCharCode(127) ? ' ' : c).join('').replace(/\s+/g, ' ').trim().slice(0, max);
  const issue = (i: { number: number; title: string; body?: string | null; html_url: string }): OpsIssue => ({ number: i.number, title: i.title, body: i.body ?? '', url: i.html_url });
  const forbidden = (error: unknown) => !!error && typeof error === 'object' && 'status' in error && [403, 404].includes(error.status as number);
  /** The tail of an Actions job's log (the check run's id is the job's id), secrets masked; null where it cannot be read. */
  const jobLog = async (jobId: number) => {
    try {
      const response = await a.api.actions.downloadJobLogsForWorkflowRun({ owner, repo, job_id: jobId });
      const text = typeof response.data === 'string' ? response.data : String(response.data);
      // Only the end matters: a very long log is cut before it is cleaned.
      return untrustedText(text.length > 2000000 ? text.slice(-2000000) : text, opsRunContextLimits.jobLogTail);
    } catch { return null; }
  };
  /** The annotations of a check run as `Finding: path:line detector` lines (detector = annotation title, else its message); '' where none can be read. */
  const annotations = async (checkRunId: number) => {
    try {
      const list = await a.api.paginate(a.api.checks.listAnnotations, { owner, repo, check_run_id: checkRunId, per_page: 50 });
      const lines = list.slice(0, 20).map(n => `Finding: ${inert(n.path, 200)}:${n.start_line} ${inert([n.title, n.message].find(Boolean) ?? 'unknown detector', 200)}`);
      return lines.length ? untrustedText(lines.join('\n'), opsRunContextLimits.checkOutput, false) : '';
    } catch { return ''; }
  };
  return {
    repository: a.repository, repositoryId: a.repositoryId, opsWaits: waits => a.queue.setOpsWaits(a.repositoryId, waits), ...(a.notice ? { notify: a.notice } : {}),
    async pullState(number) {
      const { data } = await a.api.pulls.get({ owner, repo, pull_number: number });
      return data.merged_at ? 'merged' : data.state === 'closed' ? 'closed' : 'open';
    },
    /** Follow-up issues of ops runs (#840): never a start label; the pull-request view of the issues API is not accepted as an issue. */
    followUp: {
      async create({ title, body, labels }) {
        if (labels.some(l => l.toLowerCase().startsWith('harness:'))) throw new Error('START_LABEL_REFUSED');
        const { data } = await a.api.issues.create({ owner, repo, title, body, labels: [...labels] });
        return { number: data.number, url: data.html_url };
      },
      async isClosed(number) {
        const { data } = await a.api.issues.get({ owner, repo, issue_number: number });
        return data.state === 'closed';
      }
    },
    /** Answers to an ops run's question (#839): comments of people (no bots) with write access to the repository, made after the question. */
    async askAnswers({ issue: number, since }) {
      const comments = await a.api.paginate(a.api.issues.listComments, { owner, repo, issue_number: number, since, per_page: 100 });
      const answers: AskAnswer[] = [], allowed = new Map<string, boolean>();
      for (const c of comments) {
        const login = c.user?.login;
        if (!login || c.user?.type !== 'User' || Date.parse(c.created_at) <= Date.parse(since) || !(c.body ?? '').trim() || (c.body ?? '').includes(opsAskMarker)) continue;
        if (!allowed.has(login)) {
          try { const { data } = await a.api.repos.getCollaboratorPermissionLevel({ owner, repo, username: login }); allowed.set(login, ['admin', 'write', 'maintain'].includes(data.permission) || ['admin', 'maintain', 'write'].includes(data.role_name ?? '')); }
          catch { allowed.set(login, false); }
        }
        if (allowed.get(login)) answers.push({ id: String(c.id), author: login, at: c.created_at, text: untrustedText(c.body ?? '', 1500, false) });
      }
      return answers;
    },...(a.conflictRun ? { conflictRun: a.conflictRun } : {}),
    /** What the agent reads about one item: the task text, its attempts, the latest review and an active run, from the task's own comment log. */
    async context({ task, pullRequest }): Promise<OpsContext> {
      const config = await a.config();
      const head = pullRequest === null ? null : (await a.api.pulls.get({ owner, repo, pull_number: pullRequest })).data;
      const branchAttempt = head ? /^sf\/issue-\d+\/([a-f0-9]{32})$/.exec(head.head.ref)?.[1] ?? null : null;
      const events: HarnessEvent[] = [];
      let taskText = '', startedVersion: string | undefined;
      if (task !== null) {
        const { data } = await a.api.issues.get({ owner, repo, issue_number: task });
        const comments = await a.api.paginate(a.api.issues.listComments, { owner, repo, issue_number: task, per_page: 100 });
        for (const c of comments) { const e = decodeEvent({ id: c.id, body: c.body ?? '', author: c.user?.login ?? '', createdAt: c.created_at }, config.manager.trustedActors); if (e) events.push(e); }
        // The text the task was started with, as the Manager runs it (state/frozen-text.ts).
        const frozen = frozenIssue({ number: task, title: data.title ?? '', body: data.body ?? '', state: 'open', labels: [], updatedAt: '' }, events);
        taskText = frozen.body; startedVersion = frozen.taskVersion;
      }
      // The latest stored AI review of the pull request's current head (journaled on the pull request), also a deferral without findings (#977).
      let lastReview: OpsContext['lastReview'] = null;
      if (pullRequest !== null && head) {
        try {
          const comments = await a.api.paginate(a.api.issues.listComments, { owner, repo, issue_number: pullRequest, per_page: 100 });
          const reviews = comments.flatMap(c => { const e = decodeEvent({ id: c.id, body: c.body ?? '', author: c.user?.login ?? '', createdAt: c.created_at }, config.manager.trustedActors); return e?.data.type === 'merge_review' && e.data.head === head.head.sha ? [e.data] : []; });
          const r = reviews.at(-1);
          if (r) lastReview = { head: r.head, base: r.base, decision: r.review.decision, reason: r.review.reason, findings: r.review.findings.map(x => ({ path: x.path, severity: x.severity, explanation: x.explanation })) };
        } catch { lastReview = null; }
      }
      const intents = events.flatMap(e => e.data.type === 'intent' ? [e.data] : []);
      const results = new Map(events.flatMap(e => e.data.type === 'result' ? [[e.data.result.executionId, e.data.result] as const] : []));
      // A rework publishes on the first attempt's branch: the attempt of the pull request is the newest one that published it.
      // The results name the pull request in the configured spelling of owner/repo; GitHub's html_url may differ in letter case.
      const url = `https://github.com/${a.repository}/pull/${pullRequest}`.toLowerCase();
      const executionId = branchAttempt && head ? [...results.values()].filter(r => r.artifacts.some(x => x.toLowerCase() === url)).at(-1)?.executionId ?? branchAttempt : branchAttempt;
      const attempts = intents.slice(-6).map(i => ({ attempt: i.attempt, status: results.get(i.input.executionId)?.status ?? 'running', summary: (results.get(i.input.executionId)?.summary ?? '').slice(0, 300) }));
      // Only a rejection by the merge review of the current head counts: a conflict, red checks or open threads are no review that asked for changes.
      const requested = events.flatMap(e => e.data.type === 'merge_changes_requested' && !!executionId && e.data.executionId === executionId &&
        (e.data.cause ?? 'review') === 'review' && e.data.head === head?.head.sha ? [e.data] : []).at(-1);
      // Work in progress: the latest run has no result yet, or a rework (ops or conflict) was ordered after it and has not started. Both end after activeRunMaxAgeMs.
      const lastIntent = events.findLastIndex(e => e.data.type === 'intent'), recent = (i: number) => i >= 0 && Date.now() - Date.parse(events[i]!.at) < activeRunMaxAgeMs;
      const refusedIds = refusedExecutions(events), lastId = (events[lastIntent]?.data as { input: { executionId: string } } | undefined)?.input.executionId ?? '';
      const running = lastIntent >= 0 && recent(lastIntent) && !results.has(lastId) && !refusedIds.has(lastId);
      const orderedAt = events.findLastIndex(e => e.data.type === 'ops_run_requested' || e.data.type === 'merge_changes_requested' && ['ops', 'conflict'].includes(e.data.cause ?? 'review'));
      // A refused order is over at once (#1167); one refused for a provider limit or a release switch still waits for the Manager.
      const ordered = events[orderedAt]?.data, orderKey = ordered?.type === 'ops_run_requested' || ordered?.type === 'merge_changes_requested' ? ordered.reviewKey : '';
      const refusedOrder = events.some(e => e.data.type === 'ops_order_refused' && e.data.reviewKey === orderKey && !waitingRefusal(e.data.code));
      const pending = orderedAt > lastIntent && !refusedOrder;
      const activeRun = running || pending && recent(orderedAt);
      // An order the Manager has not started within stuckAfterMs: still work in progress for the start decision, but a hang without a run for the metric.
      const orderNotStarted = !running && pending && Date.now() - Date.parse(events[orderedAt]!.at) >= stuckAfterMs;
      // The latest real attempt at the latest attempt's text, as the Manager sees it: a start the runtime refused or one held for the
      // subscription approval is none (reconstruct).
      const version = startedVersion ?? intents.at(-1)?.input.taskVersion;
      const refused = (i: (typeof intents)[number]) => refusedIds.has(i.input.executionId);
      const real = intents.filter(i => i.input.taskVersion === version && !refused(i)).sort((x, y) => x.attempt - y.attempt).at(-1);
      const latestResult = real ? results.get(real.input.executionId) : undefined;
      const latestAttempt = real ? { executionId: real.input.executionId, status: latestResult?.status ?? 'running',
        infrastructure: latestResult?.status === 'failed' && infrastructureFailure(latestResult.error), opsRun: opsOrdered(real.input) } : null;
      // The latest attempt ended blocked by a failed independent validation and its branch is this pull request's: the failed checks and their output.
      const latest = latestAttempt?.executionId;
      let failedValidation: OpsContext['failedValidation'] = null;
      // Without a pull request of the task the latest attempt's own validation is the context.
      if (latest && (latest === executionId || pullRequest === null) && latestAttempt?.status === 'blocked') {
        try {
          const report = await a.store.validation(a.repositoryId, latest);
          if (report?.status === 'failed' && (report.reason === 'CHECK_FAILED' || report.reason === 'TEST_INFRASTRUCTURE_FAILED' && report.checks.some(c => c.cause))) {
            failedValidation = { checks: report.checks.filter(c => c.status === 'failed').slice(0, 5).map(c => ({ name: c.name, excerpt: untrustedText(c.output ?? '', opsRunContextLimits.validationOutput),
              ...(c.cause ? { cause: c.cause, command: c.command } : {}) })), ...(report.reason === 'TEST_INFRASTRUCTURE_FAILED' ? { environment: true } : {}) };
          }
        } catch { failedValidation = null; }
      }
      // The latest attempt is an ops run that reported blocked itself, not through a failed validation: its summary is the run's explanation.
      let opsBlocked: OpsContext['opsBlocked'] = null;
      // A change the Factory did not publish for lack of a valid decision (#1216) is no `blocked` of the run: the next run is told why.
      const problem = real && latestResult && opsOrdered(real.input) ? refusedDecisionOf(latestResult.artifacts) : null;
      const decisionRefused = problem ? { executionId: real!.input.executionId, problem } : null;
      if (real && !problem && latestResult?.status === 'blocked' && opsOrdered(real.input)) {
        const report = await a.store.validation(a.repositoryId, real.input.executionId).catch(() => null);
        if (report?.status !== 'failed') opsBlocked = { executionId: real.input.executionId, explanation: untrustedText(latestResult.summary, 1500, false) };
      }
      // The latest attempt is an ops run that proposed an action instead of a change (#817).
      const proposedAction = real && !problem && latestResult && opsOrdered(real.input) ? opsActionOf(latestResult.summary) : null;
      const ask = proposedAction === 'ask' && latestResult ? opsAskOf(latestResult.summary) : null;
      const opsAction = real && proposedAction ? { executionId: real.input.executionId, kind: proposedAction, ...(proposedAction === 'ask' ? { ask } : {}), ...(proposedAction !== 'wait' && latestResult ? { decision: opsDecisionOf(latestResult.summary, ask) } : {}), ...(proposedAction === 'follow_up_issue' && latestResult ? { followUp: opsFollowUpOf(latestResult.summary) } : {}) } : null;
      // Cost of all runs of the current task version (the ops agent's cost ceiling), and the starts the runtime refused or held.
      const versionIds = intents.filter(i => i.input.taskVersion === version).map(i => i.input.executionId);
      const refusedStarts = intents.filter(i => i.input.taskVersion === version && refused(i) && !opsOrdered(i.input)).length;
      // Ops orders refused since the last real run (#855, #1167).
      const opsRefusals = opsRefusalOf(events, version);
      // A loop (#644): only while the Manager's loop check holds the task (state/loop.ts, it knows the input, #1011). The last two runs
      // are handed to the ops agent's run, and whether its one run on this loop was already spent.
      const done = intents.filter(i => i.input.taskVersion === version && !refused(i) && results.has(i.input.executionId)).sort((x, y) => x.attempt - y.attempt);
      const last = done.slice(-2).map(i => ({ i, r: results.get(i.input.executionId)! }));
      const hold = last.length === 2 ? a.queue.view([{ repositoryId: a.repositoryId, repository: a.repository }]).repositories[0]?.entries.find(e => e.issueNumber === task)?.loopDetected : undefined;
      const loop: OpsContext['loop'] = hold?.kind === 'result'
        ? { repeated: hold.repeated, results: last.map(x => ({ executionId: x.i.input.executionId, status: x.r.status, summary: untrustedText(x.r.summary, 600, false) })),
          opsRunSpent: opsOrdered(last[1]!.i.input) } : null;
      // The ops runs of this task version: ordered at (intent) and run minutes until their result, newest first.
      const resultAt = new Map(events.flatMap(e => e.data.type === 'result' ? [[e.data.result.executionId, e.at] as const] : []));
      const opsIntents = intents.filter(i => i.input.taskVersion === version && opsOrdered(i.input) && !refused(i));
      const opsEvents = new Map(events.flatMap(e => e.data.type === 'intent' ? [[e.data.input.executionId, e.at] as const] : []));
      const opsRuns = opsIntents.map(i => { const r = results.get(i.input.executionId); return { at: opsEvents.get(i.input.executionId) ?? '', status: r?.status ?? 'running', ...(r?.error ? { error: r.error } : {}), summary: untrustedText(r?.summary ?? '', 300, false) }; })
        .reverse().slice(0, opsRunHistoryMax);
      const opsMinutes = opsIntents.reduce((sum, i) => { const from = Date.parse(opsEvents.get(i.input.executionId) ?? ''), to = Date.parse(resultAt.get(i.input.executionId) ?? '');
        return Number.isFinite(from) && Number.isFinite(to) && to > from ? sum + (to - from) / 60000 : sum; }, 0);
      let costUsd: number | undefined;
      if (task !== null && versionIds.length) try { costUsd = await a.store.usageCost(a.repositoryId, task, versionIds); } catch { costUsd = undefined; }
      return { decisionRefused, failedValidation, latestAttempt, activeRun, orderNotStarted, opsBlocked, opsAction, refusedStarts, loop, opsRuns, opsMinutes, ...(opsRefusals ? { opsRefusals } : {}), ...(costUsd === undefined ? {} : { costUsd }), branchStatus: executionId ? results.get(executionId)?.status ?? null : null, taskVersion: version ?? null, taskText, attempts, executionId,
        review: requested ? { ...requested.review, cause: requested.cause ?? 'review' } : null, lastReview };
    },
    /**
     * Journals the ops run on the task, like the merge pass does for a review: a `merge_changes_requested` event with cause `ops` for the
     * execution that published the branch, with the hang context. The Manager's next reconciliation starts the run from it as a rework
     * (no attempt, no rescue, no new grant) and puts the context into its description.
     */
    async rework({ task, pullRequest, head, executionId, review, key, context }) {
      const reviewKey = createHash('sha256').update(`ops-rework:${a.repository.toLowerCase()}:${key}`).digest('hex');
      const journal = encodeEvent({ version: 1, key: `merge-changes-requested:${reviewKey}`, at: new Date().toISOString(), correlationId: 'ops-agent',
        data: { type: 'merge_changes_requested', prNumber: pullRequest, head, executionId, reviewKey, review, cause: 'ops', ...(context ? { opsContext: context } : {}) } });
      const summary = `\n\n### Software Factory – Ops-Lauf\n\nDer Ops-Agent hat für #${pullRequest} einen Ops-Lauf angeordnet: eine Nacharbeit auf dem Branch des PR, die die Ursache des Hängers sucht und im Code behebt (oder \`blocked\` mit einer Erklärung meldet). Sie bekommt die Job-Logs der roten Pflichtprüfungen, die fehlgeschlagene Validierung und die Befunde des Reviews und verbraucht keinen Versuch der Aufgabe.`;
      await a.api.issues.createComment({ owner, repo, issue_number: task, body: journal + summary });
    },
    /**
     * Journals the ops run of a task without an open pull request (software-factory#579) on the task: an `ops_run_requested` event with the hang
     * context. The Manager's next reconciliation starts a run of the task from it on a new branch from the base (no attempt, no new grant).
     */
    async run({ task, key, context }) {
      const reviewKey = createHash('sha256').update(`ops-run:${a.repository.toLowerCase()}:${key}`).digest('hex');
      const journal = encodeEvent({ version: 1, key: `ops-run-requested:${reviewKey}`, at: new Date().toISOString(), correlationId: 'ops-agent',
        data: { type: 'ops_run_requested', reviewKey, ...(context ? { opsContext: context } : {}) } });
      const summary = `\n\n### Software Factory – Ops-Lauf\n\nDer Ops-Agent hat für diese Aufgabe einen Ops-Lauf angeordnet: einen Lauf auf einem neuen Branch von der Basis, der klärt, wo und warum die Aufgabe hängt, und die Schritte einleitet, die es lösen (oder \`blocked\` mit einer Erklärung meldet). Er bekommt die Begründung der Factory, die fehlgeschlagene Validierung und die Ausgaben der Prüfungen und verbraucht keinen Versuch der Aufgabe.`;
      await a.api.issues.createComment({ owner, repo, issue_number: task, body: journal + summary });
    },
    /** The ops run proposed `update_branch` (#838): the merge flow's own branch update (GitHub update-branch with the head as expected sha). */
    async updateBranch({ pullRequest, head }) { return a.mergePort(await a.config()).update(pullRequest, head); },
    /** The ops run proposed `ready_for_review` (#838): the merge flow's own release of a draft. */
    async markReady({ pullRequest, head }) { await a.mergePort(await a.config()).ready!(pullRequest, head); },
    /** The ops run proposed `rereview` (#977): a `merge_rereview` event on the pull request; the next merge pass reviews the head again. */
    async rereview({ pullRequest, head, base, executionId }) {
      const journal = encodeEvent({ version: 1, key: `merge-rereview:${head}:${base}`, at: new Date().toISOString(), correlationId: 'ops-agent', data: { type: 'merge_rereview', head, base, executionId } });
      await a.mergePort(await a.config()).comment(pullRequest, `${journal}\n\n### Software Factory – Mergeprüfung\n\nNeues KI-Review auf Anforderung des Ops-Laufs ${executionId.slice(0, 7)}: Der nächste Merge-Durchlauf prüft Head \`${head}\` gegen die Basis \`${base}\` neu, ohne neuen Commit.`);
    },
    /** The ops run proposed `rerun_failed_checks` (#817): the failed jobs of the head's workflow runs that hold a named check are restarted; no commit. */
    async rerunFailedChecks({ pullRequest, head, checks }) {
      const runs = await a.api.paginate(a.api.actions.listWorkflowRunsForRepo, { owner, repo, head_sha: head, event: 'pull_request', per_page: 100 });
      let count = 0;
      for (const run of runs.filter(r => r.head_sha === head && r.status === 'completed' && ['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(r.conclusion ?? '') &&
        r.pull_requests?.some(p => p.number === pullRequest))) {
        const jobs = await a.api.paginate(a.api.actions.listJobsForWorkflowRun, { owner, repo, run_id: run.id, filter: 'latest', per_page: 100 });
        if (!jobs.some(j => checks.includes(j.name) && j.conclusion !== 'success')) continue;
        await a.api.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: run.id });
        count++;
      }
      return count;
    },
    /**
     * What the red checks of the head report, for an ops run: an Actions job's log tail (the check run's id is the job's id), or a
     * non-Actions check's output (title, summary, text). Without checks:read the head's Actions jobs are found by name.
     */
    async checkOutputs({ head, checks }) {
      const out: CheckOutput[] = [];
      let runs: { id: number; name: string; app?: { slug?: string } | null; output?: { title?: string | null; summary?: string | null; text?: string | null; annotations_count?: number } }[] | null = null;
      try { runs = await a.api.paginate(a.api.checks.listForRef, { owner, repo, ref: head, filter: 'latest', per_page: 100 }); } catch (error) { if (!forbidden(error)) throw error; }
      let jobs: { id: number; name: string }[] | null = null;
      const actionJobs = async () => {
        if (jobs) return jobs;
        const found: { id: number; name: string }[] = [];
        const workflowRuns = await a.api.paginate(a.api.actions.listWorkflowRunsForRepo, { owner, repo, head_sha: head, per_page: 100 });
        for (const run of workflowRuns.filter(r => r.head_sha === head)) found.push(...await a.api.paginate(a.api.actions.listJobsForWorkflowRun, { owner, repo, run_id: run.id, filter: 'latest', per_page: 100 }));
        return jobs = found;
      };
      for (const name of checks.slice(0, opsRunContextLimits.checks)) {
        const run = runs?.find(r => r.name === name);
        // A scanner's findings (file, line, detector) are the check's annotations; they go in as findings of their own.
        const findings = run && (run.output?.annotations_count ?? 0) > 0 ? await annotations(run.id) : '';
        if (findings) out.push({ name, source: 'check-output', text: findings });
        const output = run ? [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join('\n\n') : '';
        if (run && run.app?.slug !== 'github-actions') { if (output) out.push({ name, source: 'check-output', text: untrustedText(output, opsRunContextLimits.checkOutput, false) }); continue; }
        const jobId = run?.id ?? (runs ? undefined : (await actionJobs()).find(j => j.name === name)?.id);
        const log = jobId === undefined ? null : await jobLog(jobId);
        if (log) out.push({ name, source: 'actions-log', text: log });
        else if (output) out.push({ name, source: 'check-output', text: untrustedText(output, opsRunContextLimits.checkOutput, false) });
      }
      return out;
    },
    async observe(): Promise<OpsObservation> {
      const config = await a.config();
      const empty = { repository: a.repository, repositoryId: a.repositoryId, tasks: [], pulls: [], findings: [], failure: null, maxCostUsd: null };
      if (config.execution.engine !== 'temporal') return empty;
      const view = a.queue.view([{ repositoryId: a.repositoryId, repository: a.repository }]).repositories[0];
      const tasks = (view?.entries ?? []).map(e => ({ number: e.issueNumber, title: e.title, stage: e.stage, status: e.status, labels: e.labels, since: e.since, reason: e.reason, ...(e.refusedOrder ? { refusedOrder: e.refusedOrder } : {}),
        pullRequests: e.pullRequests.map(url => Number(/\/pull\/(\d+)$/.exec(url)?.[1] ?? url.split('/').pop())).filter(n => Number.isInteger(n) && n > 0) }));
      const progress = a.merge?.progress();
      const listed = await a.api.paginate(a.api.pulls.list, { owner, repo, state: 'open', per_page: 100 });
      const port = a.mergePort(config), pulls = [];
      for (const p of listed) {
        const adopted = p.labels.some(l => l.name === config.merge.adoptLabel);
        // Factory pull requests (sf/issue-<n>/… and sf/stack-<n>) and the ones taken over with the adopt label.
        if (!adopted && !factoryPullRequest({ headRefName: p.head.ref, foreignHead: p.head.repo?.full_name.toLowerCase() !== a.repository.toLowerCase() })) continue;
        const f = await port.facts(p.number), required = new Set([...config.merge.requiredChecks ?? [], ...f.nativeRequiredChecks ?? []]);
        // The merge pass's progress is in memory: after a broker restart it is rebuilt from the journal until the pass reaches the pull request again (software-factory#889).
        const step = progress?.get(p.number) ?? recoveredMergeStep(f, config.manager.trustedActors);
        pulls.push({ number: f.number, title: f.title, headBranch: f.headBranch, head: f.head, base: f.base, baseBranch: f.baseBranch, draft: f.draft, sameRepository: f.sameRepository,
          labels: f.labels, mergeState: f.mergeState, checks: f.checks.map(c => ({ name: c.name, state: c.state, required: required.has(c.name), ...(c.summary ? { summary: inert(c.summary, checkExcerptMax) } : {}) })), mergeStep: step?.step ?? null, mergeDetail: step?.detail ?? null, adopted, humanMerge: !config.merge.enabled || permission(config, 'merge_pr') === 'deny',
          behindBy: f.behindBy ?? null, unresolvedThreads: f.unresolvedThreads?.length });
      }
      // Required checks that are red on the base commit as well (the merge pass waits for the base): one entry per base commit.
      const redBases: { branch: string; base: string; checks: string[] }[] = [];
      for (const p of pulls) {
        const isRed = (state: string) => ['failure', 'timed_out', 'startup_failure', 'error'].includes(state);
        const red = p.checks.filter(c => c.required && isRed(c.state));
        if (!red.length || !port.baseChecks || redBases.some(r => r.base === p.base)) continue;
        const onBase = await port.baseChecks(p.base, p.baseBranch).then(list => new Set(list.filter(c => isRed(c.state)).map(c => c.name)), () => new Set<string>());
        const same = red.filter(c => onBase.has(c.name));
        if (same.length === red.length) redBases.push({ branch: p.baseBranch, base: p.base, checks: same.map(c => c.name) });
      }
      const findings = (await a.store.findings(a.repositoryId)).filter(f => !f.resolvedAt)
        .map(f => ({ key: f.key, kind: f.kind, issueNumber: f.issueNumber, detail: f.detail, firstSeen: f.firstSeen }));
      // Only with a configured event bus: without it a stored state would never be updated.
      const deploys = a.deploys ? await a.store.deployFailures(a.repositoryId) : [];
      return { ...empty, tasks, pulls, findings, redBases, deploys, failure: view?.failure ?? null, maxCostUsd: (config.workers.coding && config.workers.coding.maxCostUsd) || null };
    },
    issues: {
      async open() { return (await a.api.paginate(a.api.issues.listForRepo, { owner, repo, labels: opsLabel, state: 'open', per_page: 100 })).filter(i => !i.pull_request).map(issue); },
      async create(title, body, labels) { return issue((await a.api.issues.create({ owner, repo, title, body, labels })).data); },
      async update(number, body) { await a.api.issues.update({ owner, repo, issue_number: number, body }); },
      async comment(number, body) { await a.api.issues.createComment({ owner, repo, issue_number: number, body }); },
      async find(label, marker) { const hit = (await a.api.paginate(a.api.issues.listForRepo, { owner, repo, labels: label, state: 'all', per_page: 100 })).find(i => !i.pull_request && (i.body ?? '').includes(marker)); return hit ? issue(hit) : null; },
      async close(number) { await a.api.issues.update({ owner, repo, issue_number: number, state: 'closed', state_reason: 'completed' }); },
    },
  };
}
