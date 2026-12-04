import type { Octokit } from '@octokit/rest';
import type { Config } from '../config/index.js';
import type { MergePort } from '../merge/contract.js';
import type { QueueBoard } from './queue.js';
import type { RuntimeMerge } from './merge.js';
import type { RuntimeStore } from './store.js';
import { factoryPullRequest } from './incidents.js';
import { opsLabel, type ConflictRunner, type OpsIssue, type OpsObservation, type OpsRepository } from './ops-agent.js';

/**
 * The ops agent's view of one repository, from data the broker already has: the queue view, the merge pass's last steps,
 * the sanity findings and the open pull requests from the GitHub API. Nothing here calls a model.
 */
export function githubOpsRepository(a: { repositoryId: number; repository: string; api: Octokit; config(): Promise<Config>; queue: QueueBoard; merge?: RuntimeMerge;
  store: RuntimeStore; mergePort(config: Config): MergePort; conflictRun?: ConflictRunner }): OpsRepository {
  const [owner, repo] = a.repository.split('/') as [string, string];
  const issue = (i: { number: number; title: string; body?: string | null; html_url: string }): OpsIssue => ({ number: i.number, title: i.title, body: i.body ?? '', url: i.html_url });
  return {
    repository: a.repository, repositoryId: a.repositoryId, ...(a.conflictRun ? { conflictRun: a.conflictRun } : {}),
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
        const f = await port.facts(p.number), step = progress?.get(p.number);
        pulls.push({ number: f.number, title: f.title, headBranch: f.headBranch, head: f.head, base: f.base, baseBranch: f.baseBranch, draft: f.draft, sameRepository: f.sameRepository,
          labels: f.labels, mergeState: f.mergeState, checks: f.checks.map(c => ({ name: c.name, state: c.state })), mergeStep: step?.step ?? null, mergeDetail: step?.detail ?? null, adopted });
      }
      const findings = (await a.store.findings(a.repositoryId)).filter(f => !f.resolvedAt)
        .map(f => ({ key: f.key, kind: f.kind, issueNumber: f.issueNumber, detail: f.detail, firstSeen: f.firstSeen }));
      return { ...empty, tasks, pulls, findings, failure: view?.failure ?? null, maxCostUsd: (config.workers.coding && config.workers.coding.maxCostUsd) || null };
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
