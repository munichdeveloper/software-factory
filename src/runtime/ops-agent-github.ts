import { createHash } from 'node:crypto';
import type { Octokit } from '@octokit/rest';
import { decodeEvent, encodeEvent, type HarnessEvent } from '../state/events.js';
import type { Config } from '../config/index.js';
import type { MergePort } from '../merge/contract.js';
import type { QueueBoard } from './queue.js';
import type { RuntimeMerge } from './merge.js';
import type { RuntimeStore } from './store.js';
import { factoryPullRequest } from './incidents.js';
import { admissionRejectedSummary, infrastructureFailure } from '../state/reconstruct.js';
import { subscriptionApprovalCode } from '../state/subscription-approval.js';
import { maskSecrets } from './validation.js';
import { activeRunMaxAgeMs, checkExcerptMax, lookupMax, opsLabel, type ConflictRunner, type OpsContext, type OpsIssue, type OpsObservation, type OpsRepository } from './ops-agent.js';

/**
 * The ops agent's view of one repository, from data the broker already has: the queue view, the merge pass's last steps,
 * the sanity findings and the open pull requests from the GitHub API. Nothing here calls a model.
 */
export function githubOpsRepository(a: { repositoryId: number; repository: string; api: Octokit; config(): Promise<Config>; queue: QueueBoard; merge?: RuntimeMerge;
  store: RuntimeStore; mergePort(config: Config): MergePort; conflictRun?: ConflictRunner }): OpsRepository {
  const [owner, repo] = a.repository.split('/') as [string, string];
  /** Output of a check is data: no control characters, one line, bounded. */
  const inert = (text: string, max: number) => [...text].map(c => c < ' ' || c === String.fromCharCode(127) ? ' ' : c).join('').replace(/\s+/g, ' ').trim().slice(0, max);
  /** The stored output of a check for the lookup read_check_output: lines kept, no other control characters, secrets masked, its end. */
  const readable = (text: string) => maskSecrets([...text.replace(/\r\n?/g, '\n')].filter(c => c === '\n' || c === '\t' || c >= ' ' && c !== String.fromCharCode(127)).join('')).slice(-lookupMax.checkOutput);
  const issue = (i: { number: number; title: string; body?: string | null; html_url: string }): OpsIssue => ({ number: i.number, title: i.title, body: i.body ?? '', url: i.html_url });
  return {
    repository: a.repository, repositoryId: a.repositoryId, ...(a.conflictRun ? { conflictRun: a.conflictRun } : {}),
    /** What the decision step reads about one item: the task text, its attempts and the latest review, from the task's own comment log. */
    async context({ task, pullRequest }): Promise<OpsContext> {
      const config = await a.config();
      const head = pullRequest === null ? null : (await a.api.pulls.get({ owner, repo, pull_number: pullRequest })).data;
      const branchAttempt = head ? /^sf\/issue-\d+\/([a-f0-9]{32})$/.exec(head.head.ref)?.[1] ?? null : null;
      const events: HarnessEvent[] = [];
      let taskText = '';
      if (task !== null) {
        taskText = (await a.api.issues.get({ owner, repo, issue_number: task })).data.body ?? '';
        const comments = await a.api.paginate(a.api.issues.listComments, { owner, repo, issue_number: task, per_page: 100 });
        for (const c of comments) { const e = decodeEvent({ id: c.id, body: c.body ?? '', author: c.user?.login ?? '', createdAt: c.created_at }, config.manager.trustedActors); if (e) events.push(e); }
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
      const handover = events.flatMap(e => e.data.type === 'merge_handover' && e.data.prNumber === pullRequest && e.data.head === head?.head.sha ? [e.data] : []).at(-1);
      // Work in progress: the latest run has no result yet, or a rework (ops or conflict) was ordered after it and has not started. Both end after activeRunMaxAgeMs.
      const lastIntent = events.findLastIndex(e => e.data.type === 'intent'), recent = (i: number) => i >= 0 && Date.now() - Date.parse(events[i]!.at) < activeRunMaxAgeMs;
      const running = lastIntent >= 0 && recent(lastIntent) && !results.has((events[lastIntent]!.data as { input: { executionId: string } }).input.executionId);
      const orderedAt = events.findLastIndex(e => e.data.type === 'merge_changes_requested' && ['ops', 'conflict'].includes(e.data.cause ?? 'review'));
      const activeRun = running || orderedAt > lastIntent && recent(orderedAt);
      // The latest real attempt at the latest attempt's text, as the Manager sees it: a start the runtime refused or one held for the
      // subscription approval is none (reconstruct).
      const version = intents.at(-1)?.input.taskVersion;
      const real = intents.filter(i => {
        const r = results.get(i.input.executionId);
        return i.input.taskVersion === version && !(r?.status === 'cancelled' && r.summary.startsWith(admissionRejectedSummary)) && !(r?.status === 'failed' && r.error === subscriptionApprovalCode);
      }).sort((x, y) => x.attempt - y.attempt).at(-1);
      const latestResult = real ? results.get(real.input.executionId) : undefined;
      const latestAttempt = real ? { executionId: real.input.executionId, status: latestResult?.status ?? 'running',
        infrastructure: latestResult?.status === 'failed' && infrastructureFailure(latestResult.error) } : null;
      // The latest attempt ended blocked by a failed independent validation and its branch is this pull request's: the failed checks and their output.
      const latest = latestAttempt?.executionId;
      let failedValidation: OpsContext['failedValidation'] = null;
      if (latest && latest === executionId && latestAttempt?.status === 'blocked') {
        try {
          const report = await a.store.validation(a.repositoryId, latest);
          if (report?.status === 'failed' && report.reason === 'CHECK_FAILED') {
            failedValidation = { checks: report.checks.filter(c => c.status === 'failed').slice(0, 5).map(c => ({ name: c.name, excerpt: inert(c.output ?? '', checkExcerptMax), output: readable(c.output ?? '') })) };
          }
        } catch { failedValidation = null; }
      }
      return { failedValidation, latestAttempt, activeRun, branchStatus: executionId ? results.get(executionId)?.status ?? null : null, taskVersion: intents.at(-1)?.input.taskVersion ?? null, taskText, attempts, executionId,
        review: requested ? { ...requested.review, cause: requested.cause ?? 'review' } : null, deferred: handover?.decision === 'defer', reviewModel: config.merge.review.model };
    },
    /**
     * Journals the rework on the task, like the merge pass does for a review: a `merge_changes_requested` event with cause `ops` for the
     * execution that published the branch. The Manager's next reconciliation starts the rework from it (no attempt, no rescue, no new grant).
     */
    async rework({ task, pullRequest, head, executionId, review, key }) {
      const reviewKey = createHash('sha256').update(`ops-rework:${a.repository.toLowerCase()}:${key}`).digest('hex');
      const journal = encodeEvent({ version: 1, key: `merge-changes-requested:${reviewKey}`, at: new Date().toISOString(), correlationId: 'ops-agent',
        data: { type: 'merge_changes_requested', prNumber: pullRequest, head, executionId, reviewKey, review, cause: 'ops' } });
      const summary = `\n\n### Software Factory – Nacharbeit durch den Ops-Agenten\n\nDer Ops-Agent hat für #${pullRequest} eine Nacharbeit angeordnet. Sie setzt die Änderungen des PR fort, erhält die Befunde des Reviews und die Anweisung des Agenten und verbraucht keinen Versuch der Aufgabe.`;
      await a.api.issues.createComment({ owner, repo, issue_number: task, body: journal + summary });
    },
    async closePull({ pullRequest, reason }) {
      await a.api.issues.createComment({ owner, repo, issue_number: pullRequest, body: `Der Ops-Agent schließt diesen PR: ${reason}` });
      await a.api.pulls.update({ owner, repo, pull_number: pullRequest, state: 'closed' });
    },
    async restartTask({ task, pullRequest, instruction }) {
      if (pullRequest !== null) {
        await a.api.issues.createComment({ owner, repo, issue_number: pullRequest, body: `Der Ops-Agent schließt diesen PR und lässt die Aufgabe #${task} neu beginnen: ${instruction}` });
        await a.api.pulls.update({ owner, repo, pull_number: pullRequest, state: 'closed' });
      }
      await a.api.issues.createComment({ owner, repo, issue_number: task, body: `Der Ops-Agent hat einen Neustart der Aufgabe von der Hauptlinie angeordnet. Anweisung (Zitat): > ${instruction.replace(/\s+/g, ' ')}` });
    },
    async observe(): Promise<OpsObservation> {
      const config = await a.config();
      const empty = { repository: a.repository, repositoryId: a.repositoryId, tasks: [], pulls: [], findings: [], failure: null, maxCostUsd: null };
      if (config.execution.engine !== 'temporal') return empty;
      const view = a.queue.view([{ repositoryId: a.repositoryId, repository: a.repository }]).repositories[0];
      const tasks = (view?.entries ?? []).map(e => ({ number: e.issueNumber, title: e.title, stage: e.stage, status: e.status, labels: e.labels, since: e.since, reason: e.reason,
        pullRequests: e.pullRequests.map(url => Number(/\/pull\/(\d+)$/.exec(url)?.[1] ?? url.split('/').pop())).filter(n => Number.isInteger(n) && n > 0) }));
      const progress = a.merge?.progress();
      const listed = await a.api.paginate(a.api.pulls.list, { owner, repo, state: 'open', per_page: 100 });
      const port = a.mergePort(config), pulls = [];
      for (const p of listed) {
        const adopted = p.labels.some(l => l.name === config.merge.adoptLabel);
        // Factory pull requests (sf/issue-<n>/… and sf/stack-<n>) and the ones taken over with the adopt label.
        if (!adopted && !factoryPullRequest({ headRefName: p.head.ref, foreignHead: p.head.repo?.full_name.toLowerCase() !== a.repository.toLowerCase() })) continue;
        const f = await port.facts(p.number), step = progress?.get(p.number), required = new Set([...config.merge.requiredChecks ?? [], ...f.nativeRequiredChecks ?? []]);
        pulls.push({ number: f.number, title: f.title, headBranch: f.headBranch, head: f.head, base: f.base, baseBranch: f.baseBranch, draft: f.draft, sameRepository: f.sameRepository,
          labels: f.labels, mergeState: f.mergeState, checks: f.checks.map(c => ({ name: c.name, state: c.state, required: required.has(c.name), ...(c.summary ? { summary: inert(c.summary, checkExcerptMax) } : {}) })), mergeStep: step?.step ?? null, mergeDetail: step?.detail ?? null, adopted });
      }
      const findings = (await a.store.findings(a.repositoryId)).filter(f => !f.resolvedAt)
        .map(f => ({ key: f.key, kind: f.kind, issueNumber: f.issueNumber, detail: f.detail, firstSeen: f.firstSeen }));
      return { ...empty, tasks, pulls, findings, failure: view?.failure ?? null, maxCostUsd: (config.workers.coding && config.workers.coding.maxCostUsd) || null };
    },
    /**
     * The decision step's read-only lookups: GET requests only, through the repository's client (and with it the broker's ETag cache).
     * The diff is built from the files' patches: a request for the diff media type has the URL of the JSON answer and would share its cache entry.
     */
    lookups: {
      async files(pullRequest) {
        const files = await a.api.paginate(a.api.pulls.listFiles, { owner, repo, pull_number: pullRequest, per_page: 100 });
        return files.map(f => ({ path: f.filename, previousPath: f.previous_filename ?? null, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch ?? null }));
      },
      async file(path, ref) {
        try {
          const { data } = await a.api.repos.getContent({ owner, repo, path, ref });
          if (Array.isArray(data) || data.type !== 'file') return null;
          // Files above 1 MB come without content: say so instead of answering with an empty file.
          if (!('content' in data) || typeof data.content !== 'string' || (!data.content && data.size > 0)) return `(${path} has ${data.size} bytes: too large to read here)`;
          const bytes = Buffer.from(data.content, 'base64');
          return bytes.includes(0) ? `(${path} is a binary file of ${data.size} bytes)` : bytes.toString('utf8');
        } catch (error) { if ((error as { status?: unknown }).status === 404) return null; throw error; }
      },
    },
    issues: {
      async open() { return (await a.api.paginate(a.api.issues.listForRepo, { owner, repo, labels: opsLabel, state: 'open', per_page: 100 })).filter(i => !i.pull_request).map(issue); },
      async create(title, body, labels) { return issue((await a.api.issues.create({ owner, repo, title, body, labels })).data); },
      async update(number, body) { await a.api.issues.update({ owner, repo, issue_number: number, body }); },
      async comment(number, body) { await a.api.issues.createComment({ owner, repo, issue_number: number, body }); },
      async close(number) { await a.api.issues.update({ owner, repo, issue_number: number, state: 'closed', state_reason: 'completed' }); },
    },
  };
}
