import type { Octokit } from '@octokit/rest';
import type { AcceptanceCandidate, AcceptancePort } from './acceptance.js';
import type { Config } from '../config/index.js';

/** The acceptance run's GitHub access for one repository (software-factory#602). Only the broker holds these credentials. */
export function githubAcceptancePort(a: { repositoryId: number; repository: string; api: Octokit; config(): Promise<Config> }): AcceptancePort {
  const [owner, repo] = a.repository.split('/') as [string, string];
  return {
    repository: a.repository, repositoryId: a.repositoryId, config: a.config,
    async candidates(now) {
      const issues = await a.api.paginate(a.api.issues.listForRepo, { owner, repo, state: 'closed', labels: 'harness:done', sort: 'updated', direction: 'desc',
        since: new Date(now.getTime() - 30 * 86400000).toISOString(), per_page: 100 }, (r, done) => { if (r.data.length < 100) done(); return r.data; });
      const byNumber = new Map(issues.filter(i => !i.pull_request).map(i => [i.number, i] as const));
      const out: AcceptanceCandidate[] = [];
      // Factory pull requests are named sf/issue-<n>/…; the newest merged one of a task is its acceptance subject.
      const seen = new Set<number>();
      for (let page = 1; page <= 5; page++) {
        const { data } = await a.api.pulls.list({ owner, repo, state: 'closed', sort: 'updated', direction: 'desc', per_page: 100, page });
        for (const p of data) {
          const n = Number(/^sf\/issue-(\d+)\//.exec(p.head.ref)?.[1]);
          const issue = byNumber.get(n);
          if (!issue || !p.merged_at || !p.merge_commit_sha || seen.has(n)) continue;
          seen.add(n);
          out.push({ issue: { number: issue.number, title: issue.title, body: issue.body ?? '', labels: issue.labels.map(l => typeof l === 'string' ? l : l.name ?? '') },
            pullRequest: { number: p.number, title: p.title, body: p.body ?? '', mergedAt: p.merged_at, mergeSha: p.merge_commit_sha } });
        }
        if (data.length < 100 || data.every(p => Date.parse(p.updated_at) < now.getTime() - 14 * 86400000)) break;
      }
      return out;
    },
    async deployed(mergeSha) {
      // Only production deployments count (not the previews of pull request branches), and only commits on the default branch.
      const { data: info } = await a.api.repos.get({ owner, repo });
      const deployments = await a.api.repos.listDeployments({ owner, repo, environment: 'production', per_page: 30 });
      const onMain = async (sha: string) => {
        try {
          const { data } = await a.api.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${sha}...${info.default_branch}` });
          return data.status === 'ahead' || data.status === 'identical';
        } catch { return false; }
      };
      let checked = 0;
      for (const d of deployments.data) {
        if (checked >= 10) break;
        const { data: statuses } = await a.api.repos.listDeploymentStatuses({ owner, repo, deployment_id: d.id, per_page: 1 });
        if (statuses[0]?.state !== 'success') continue;
        checked++;
        if (d.sha !== mergeSha) {
          try {
            const { data } = await a.api.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${mergeSha}...${d.sha}` });
            if (data.status !== 'ahead') continue;
          } catch { continue; /* a deployed commit that cannot be compared is not after the merge */ }
        }
        if (await onMain(d.sha)) return true;
      }
      return false;
    },
    async files(pullRequest) { return (await a.api.paginate(a.api.pulls.listFiles, { owner, repo, pull_number: pullRequest, per_page: 100 })).map(f => f.filename); },
    async comment(issue, body) { await a.api.issues.createComment({ owner, repo, issue_number: issue, body }); },
    async addLabel(issue, label) { await a.api.issues.addLabels({ owner, repo, issue_number: issue, labels: [label] }); },
    async createIssue(title, body, labels) { return (await a.api.issues.create({ owner, repo, title, body, labels })).data.number; }
  };
}
