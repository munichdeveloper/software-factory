import { Octokit } from '@octokit/rest';

export type CheckRun = { name: string; event: string; status: string; conclusion: string | null; createdAt: string };
export type DeploymentState = 'in_progress' | 'success' | 'failure' | 'error';
/**
 * Description prefix of the deployment record the action itself creates (`deploy.githubDeployment`). The wrapper job's
 * `environment:` makes GitHub record a deployment for every run, also for one that deployed nothing, so only a record
 * with this prefix and a `success` status proves that a deploy ran.
 */
export const DEPLOYMENT_MARKER = 'Software Factory docker-ssh deploy of';

export interface DeployPort {
  defaultBranch(): Promise<{ name: string; sha: string }>;
  workflowRuns(sha: string): Promise<CheckRun[]>;
  /** Tree of a commit. */
  commitTree(sha: string): Promise<string>;
  /** Head commits of the merged pull requests whose merge commit on the default branch is `sha` (none for a direct push). */
  mergedPullHeads(sha: string): Promise<string[]>;
  /** True when the action itself deployed exactly this commit successfully (see DEPLOYMENT_MARKER). */
  hasDeployed(sha: string): Promise<boolean>;
  /** Commit of the newest successful deployment by the action itself, or null when none can be determined. */
  lastDeployedSha(): Promise<string | null>;
  /** Files changed between two commits, or null when the list is unavailable or possibly incomplete. */
  changedFiles(base: string, head: string): Promise<string[] | null>;
  createDeployment(sha: string, environment: string, description: string): Promise<number>;
  setDeploymentStatus(id: number, state: DeploymentState, description: string, logUrl?: string): Promise<void>;
}

export class GitHubDeployPort implements DeployPort {
  private api: Octokit;
  private target: { owner: string; repo: string };
  constructor(repository: string, token: string, fetcher: typeof fetch = fetch) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Repository must be owner/name');
    if (!token) throw new Error('GITHUB_TOKEN is required');
    const [owner, repo] = repository.split('/') as [string, string];
    this.target = { owner, repo };
    this.api = new Octokit({ auth: token, request: { timeout: 30000, fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  }
  async defaultBranch() {
    const { data: repo } = await this.api.repos.get(this.target);
    const { data: ref } = await this.api.git.getRef({ ...this.target, ref: `heads/${repo.default_branch}` });
    return { name: repo.default_branch, sha: ref.object.sha };
  }
  async workflowRuns(sha: string) {
    const rows = await this.api.paginate(this.api.actions.listWorkflowRunsForRepo, { ...this.target, head_sha: sha, per_page: 100 });
    return rows.map(r => ({ name: r.name ?? '', event: r.event, status: r.status ?? 'unknown', conclusion: r.conclusion, createdAt: r.created_at }));
  }
  async commitTree(sha: string) {
    const { data } = await this.api.git.getCommit({ ...this.target, commit_sha: sha });
    return data.tree.sha;
  }
  async mergedPullHeads(sha: string) {
    const pulls = await this.api.paginate(this.api.repos.listPullRequestsAssociatedWithCommit, { ...this.target, commit_sha: sha, per_page: 100 });
    return pulls.filter(p => p.merged_at && p.merge_commit_sha === sha).map(p => p.head.sha);
  }
  async hasDeployed(sha: string) {
    const deployments = await this.api.paginate(this.api.repos.listDeployments, { ...this.target, sha, per_page: 100 });
    for (const d of deployments) {
      if (!d.description?.startsWith(DEPLOYMENT_MARKER)) continue;
      const { data } = await this.api.repos.listDeploymentStatuses({ ...this.target, deployment_id: d.id, per_page: 100 });
      // A successful status stays in the history when a later deployment turns it inactive.
      if (data.some(status => status.state === 'success')) return true;
    }
    return false;
  }
  async lastDeployedSha() {
    const deployments = await this.api.paginate(this.api.repos.listDeployments, { ...this.target, per_page: 100 }, (r, done) => { if (r.data.length) done(); return r.data; });
    for (const d of deployments) {
      if (!d.description?.startsWith(DEPLOYMENT_MARKER)) continue;
      const { data } = await this.api.repos.listDeploymentStatuses({ ...this.target, deployment_id: d.id, per_page: 100 });
      if (data.some(status => status.state === 'success')) return d.sha;
    }
    return null;
  }
  async changedFiles(base: string, head: string) {
    const { data } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${base}...${head}`, per_page: 100 });
    // The compare API lists at most 300 files; a full list may be truncated.
    if (data.files === undefined || data.files.length >= 300) return null;
    return data.files.flatMap(f => f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]);
  }
  async createDeployment(sha: string, environment: string, description: string) {
    const { data } = await this.api.repos.createDeployment({ ...this.target, ref: sha, environment, description,
      auto_merge: false, required_contexts: [], production_environment: environment === 'production' });
    if (!('id' in data)) throw new Error('Deployment record was not created');
    return data.id;
  }
  async setDeploymentStatus(id: number, state: DeploymentState, description: string, logUrl?: string) {
    await this.api.repos.createDeploymentStatus({ ...this.target, deployment_id: id, state,
      description: description.slice(0, 140), ...(logUrl ? { log_url: logUrl } : {}), auto_inactive: state === 'success' });
  }
}
