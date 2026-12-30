import { Octokit } from '@octokit/rest';
import type { GitHubPort } from './port.js';
import { type BlockLabelEvent, type Comment, type ContentEdit, type Issue, type PullRequest, type Snapshot, type WorkflowRun } from '../types.js';
import { authorizeManagedLabel, readyApprovalOf } from '../runtime/ready-approval.js';
import { followupOrigin } from '../state/reconstruct.js';
import type { ReadyApproval } from '../runtime/contract.js';
import { allLabels, declaredDependencies, dokuLabel, externalDependencies, managedLabel } from '../state/lifecycle.js';
import { parseMeta } from '../state/meta.js';
import { encodeEvent, type HarnessEvent } from '../state/events.js';
import { frozenSnapshot } from '../state/frozen-text.js';

type RawIssue = { number: number; title: string; body?: string | null; state: string; labels: (string | { name?: string })[]; updated_at: string; created_at?: string; user?: { type?: string; login?: string } | null };
const normalizeIssue = (i: RawIssue): Issue => ({ number: i.number, title: i.title, body: i.body ?? '',
  state: i.state === 'closed' ? 'closed' : 'open', labels: i.labels.map(l => typeof l === 'string' ? l : l.name ?? ''), updatedAt: i.updated_at,
  createdAt: i.created_at, authorType: i.user?.type, authorLogin: i.user?.login });
type PRNode = { number: number; state: string; merged: boolean; mergedAt: string | null; body: string; title?: string;
  headRefName?: string; headRefOid?: string; baseRefName?: string; headRepository?: { nameWithOwner: string } | null; author?: { login: string } | null; editor?: { login: string } | null; lastEditedAt?: string | null; mergedBy?: { login: string; __typename: string } | null;
  closingIssuesReferences: { nodes: { number: number; repository: { nameWithOwner: string } }[]; pageInfo: { hasNextPage: boolean } } };

const settledAfterMs = 48 * 60 * 60 * 1000;
export class GitHubClient implements GitHubPort {
  private api: Octokit;
  private target: { owner: string; repo: string };
  constructor(readonly repository: string, token: string, timeoutMs = 30000, fetcher: typeof fetch = fetch, api?: Octokit) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Repository must be owner/name');
    if (!token && !api) throw new Error('GITHUB_TOKEN is required');
    const [owner, repo] = repository.split('/') as [string, string];
    this.target = { owner, repo };
    this.api = api ?? new Octokit({ auth: token, request: { timeout: timeoutMs, fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  }
  async readConfig(path: string, ref?: string): Promise<string> {
    if (!/^\.github\/[\w./-]+\.ya?ml$/.test(path) || path.includes('..')) throw new Error('Configuration must be a YAML file under .github/');
    const { data: repo } = await this.api.repos.get(this.target);
    const { data } = await this.api.repos.getContent({ ...this.target, path, ref: ref ?? repo.default_branch });
    if (!('content' in data) || data.encoding !== 'base64') throw new Error(`Cannot read config ${path}`);
    return Buffer.from(data.content, 'base64').toString('utf8');
  }
  async getIssue(number: number): Promise<Issue> {
    const { data } = await this.api.issues.get({ ...this.target, issue_number: number });
    if (data.pull_request) throw new Error(`#${number} is a pull request, not a task`);
    const issue = normalizeIssue(data);
    return issue.labels.includes(managedLabel) ? this.withTimeline(issue) : issue;
  }
  private readonly timelines = new Map<number, { at: number; rows: ReturnType<GitHubClient['readTimeline']> }>();
  private readTimeline(number: number) { return this.api.paginate(this.api.issues.listEventsForTimeline, { ...this.target, issue_number: number, per_page: 100 }); }
  /**
   * The timeline of an issue, shared by the reads of one check (the task, its ready grant and its managed grant each read it): a task with
   * hundreds of Factory comments has seven pages, and the repeated reads made a dispatch slower than the worker's timeout (software-factory#663).
   * Kept for a few seconds only, so a label change is seen by the next check.
   */
  private timelineOf(number: number) {
    const now = Date.now(), hit = this.timelines.get(number);
    if (hit && now - hit.at < 5000) return hit.rows;
    for (const [n, e] of this.timelines) if (now - e.at >= 5000) this.timelines.delete(n);
    const rows = this.readTimeline(number);
    this.timelines.set(number, { at: now, rows });
    rows.catch(() => { if (this.timelines.get(number)?.rows === rows) this.timelines.delete(number); });
    return rows;
  }
  private async withTimeline(issue: Issue): Promise<Issue> {
    const timeline = await this.timelineOf(issue.number);
    const reopenings = timeline.flatMap(e => e.event === 'reopened' && 'created_at' in e && typeof e.created_at === 'string' ? [e.created_at] : []);
    issue.reopenedAt = reopenings.sort().at(-1);
    issue.blockedLabelEvents = timeline.flatMap(e => {
      if ((e.event !== 'labeled' && e.event !== 'unlabeled') || !('label' in e) || e.label?.name !== 'harness:blocked' ||
          !('id' in e) || typeof e.id !== 'number' || !('created_at' in e) || typeof e.created_at !== 'string') return [];
      return [{ id: e.id, event: e.event as 'labeled' | 'unlabeled', actor: 'actor' in e ? e.actor?.login ?? '' : '', createdAt: e.created_at }];
    });
    issue.managedAt = timeline.flatMap(e => e.event === 'labeled' && 'label' in e && e.label?.name === managedLabel &&
      'created_at' in e && typeof e.created_at === 'string' ? [e.created_at] : []).sort().at(-1);
    issue.dokuLabelActors = timeline.flatMap(e => e.event === 'labeled' && 'label' in e && e.label?.name === dokuLabel
      ? ['actor' in e ? e.actor?.login ?? '' : ''] : []);
    issue.readyAt = timeline.flatMap(e => e.event === 'labeled' && 'label' in e && e.label?.name === 'harness:ready' &&
      'created_at' in e && typeof e.created_at === 'string' ? [e.created_at] : []).sort().at(-1);
    // Title changes are native timeline events; body changes are only exposed as GraphQL content edits.
    const renames = timeline.flatMap(e => e.event === 'renamed' && 'created_at' in e && typeof e.created_at === 'string'
      ? [{ actor: 'actor' in e ? e.actor?.login ?? '' : '', at: e.created_at }] : []);
    const edits: { actor: string; at: string }[] = [...renames, ...await this.bodyEdits(issue.number)];
    const trust = new Map<string, Promise<boolean>>();
    const trusted = (actor: string) => { if (!trust.has(actor)) trust.set(actor, actor ? this.canApprove(actor) : Promise.resolve(false)); return trust.get(actor)!; };
    issue.contentEdits = await Promise.all(edits.map(async (e): Promise<ContentEdit> => ({ ...e, trusted: await trusted(e.actor) })));
    return issue;
  }
  /** Every body revision with its editor. Fails rather than reporting an incomplete history. */
  private async bodyEdits(number: number): Promise<{ actor: string; at: string }[]> {
    type Page = { repository: { issue: { userContentEdits: { nodes: ({ editedAt: string; editor: { login: string } | null } | null)[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null } };
    const result: { actor: string; at: string }[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await this.api.graphql<Page>(`query($owner:String!,$repo:String!,$number:Int!,$cursor:String) { repository(owner:$owner,name:$repo) {
        issue(number:$number) { userContentEdits(first:100, after:$cursor) { nodes { editedAt editor { login } } pageInfo { hasNextPage endCursor } } } } }`,
        { ...this.target, number, cursor });
      const connection = page.repository.issue?.userContentEdits;
      if (!connection) throw new Error(`Content history of #${number} is unavailable`);
      // GitHub also lists the original text as a revision; it predates any approval and is ignored by time.
      for (const node of connection.nodes) if (node) result.push({ actor: node.editor?.login ?? '', at: node.editedAt });
      cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    } while (cursor);
    return result;
  }
  async comments(number: number): Promise<Comment[]> {
    const rows = await this.api.paginate(this.api.issues.listComments, { ...this.target, issue_number: number, per_page: 100 });
    return rows.map(c => ({ id: c.id, body: c.body ?? '', author: c.user?.login ?? '', createdAt: c.created_at }));
  }
  async canApprove(login: string): Promise<boolean> {
    try {
      const { data } = await this.api.repos.getCollaboratorPermissionLevel({ ...this.target, username: login });
      return ['admin', 'maintain', 'write'].includes(data.permission);
    } catch { return false; }
  }
  async readyApproval(number: number, trustedActors: string[], expected?: ReadyApproval, rework?: ReadyApproval): Promise<ReadyApproval> {
    // A risk or size split part inherits its origin's ready grant (SF #210, #315).
    return readyApprovalOf(number, { getIssue: n => this.getIssue(n), readyEvents: n => this.readyEvents(n), canApprove: actor => this.canApprove(actor) },
      trustedActors, expected, rework);
  }
  private async readyEvents(number: number): Promise<BlockLabelEvent[]> {
    const timeline = await this.timelineOf(number);
    return timeline.flatMap(e => {
      if ((e.event !== 'labeled' && e.event !== 'unlabeled') || !('label' in e) || e.label?.name !== 'harness:ready' ||
        !('id' in e) || typeof e.id !== 'number' || !('created_at' in e) || typeof e.created_at !== 'string') return [];
      return [{ id: e.id, event: e.event as 'labeled' | 'unlabeled', actor: 'actor' in e ? e.actor?.login ?? '' : '', createdAt: e.created_at }];
    });
  }
  /** The `managed-label` grant: who applied `harness:managed`; Factory follow-ups inherit their origin's, at most three levels deep. */
  async managedApproval(number: number, trustedActors: string[], depth = 0): Promise<ReadyApproval> {
    const issue = await this.getIssue(number);
    const timeline = await this.timelineOf(number);
    const events: BlockLabelEvent[] = timeline.flatMap(e => {
      if ((e.event !== 'labeled' && e.event !== 'unlabeled') || !('label' in e) || e.label?.name !== managedLabel ||
        !('id' in e) || typeof e.id !== 'number' || !('created_at' in e) || typeof e.created_at !== 'string') return [];
      return [{ id: e.id, event: e.event as 'labeled' | 'unlabeled', actor: 'actor' in e ? e.actor?.login ?? '' : '', createdAt: e.created_at }];
    });
    const origin = followupOrigin(issue.body);
    return authorizeManagedLabel(issue, events, actor => this.canApprove(actor), trustedActors,
      origin && origin !== number && depth < 3 ? () => this.managedApproval(origin, trustedActors, depth + 1) : undefined, depth > 0);
  }
  async runs(workflow: string): Promise<WorkflowRun[]> {
    const rows = await this.api.paginate(this.api.actions.listWorkflowRuns, { ...this.target, workflow_id: workflow, event: 'workflow_dispatch', per_page: 100 });
    return rows.map(r => ({ id: r.id, title: r.display_title ?? '', status: r.status ?? 'unknown', conclusion: r.conclusion,
      createdAt: r.created_at, url: r.html_url }));
  }
  private async pullRequests(): Promise<PullRequest[]> {
    const result: PullRequest[] = [];
    let cursor: string | null = null;
    // Write access per account, asked once per pass (not per page).
    const writers = new Map<string, Promise<boolean>>();
    const writer = (login: string) => { if (!writers.has(login)) writers.set(login, this.canApprove(login)); return writers.get(login)!; };
    do {
      const data: { repository: { pullRequests: { nodes: PRNode[]; pageInfo: { hasNextPage: boolean; endCursor: string } } } } = await this.api.graphql(`
        query($owner:String!, $repo:String!, $cursor:String) {
          repository(owner:$owner, name:$repo) {
            pullRequests(first:50, after:$cursor, orderBy:{field:UPDATED_AT,direction:DESC}) {
              nodes { number state merged mergedAt body title headRefName headRefOid baseRefName headRepository { nameWithOwner } author { login } editor { login } lastEditedAt mergedBy { login __typename } closingIssuesReferences(first:100) {
                nodes { number repository { nameWithOwner } } pageInfo { hasNextPage }
              }} pageInfo { hasNextPage endCursor }
            }
          }
        }`, { ...this.target, cursor });
      const connection = data.repository.pullRequests;
      for (const pr of connection.nodes) {
        // The block names a task only in text written by an account with write access and, if edited since, last edited
        // by an account with write access too (the author or another maintainer).
        const block = parseMeta(pr.body ?? '');
        const hasBlock = block.problems.length > 0 || block.meta.task !== undefined;
        // Unedited is proven by an empty lastEditedAt; an edited description whose editor GitHub no longer resolves is
        // not trusted (fail closed).
        const editor = pr.editor?.login, edited = !!pr.lastEditedAt;
        const trusted = hasBlock && !!pr.author?.login && await writer(pr.author.login)
          && (!edited || (!!editor && (editor === pr.author.login || await writer(editor))));
        if (pr.closingIssuesReferences.pageInfo.hasNextPage) throw new Error(`PR #${pr.number} has over 100 closing links; refusing incomplete reconciliation`);
        result.push({ number: pr.number, state: pr.state === 'OPEN' ? 'open' : 'closed', merged: pr.merged, mergedAt: pr.mergedAt ?? undefined,
          title: pr.title, headRefName: pr.headRefName, headSha: pr.headRefOid, ...(pr.baseRefName ? { baseRefName: pr.baseRefName } : {}),
          ...(pr.headRepository?.nameWithOwner.toLowerCase() === this.repository.toLowerCase() ? {} : { foreignHead: true }), mergedBy: pr.mergedBy ? {
            login: pr.mergedBy.__typename === 'Bot' && !pr.mergedBy.login.endsWith('[bot]') ? `${pr.mergedBy.login}[bot]` : pr.mergedBy.login,
            type: pr.mergedBy.__typename } : undefined,
          closingIssues: pr.closingIssuesReferences.nodes.filter(i => i.repository.nameWithOwner.toLowerCase() === this.repository.toLowerCase()).map(i => i.number),
          // Prose mentions are context only; they never link (software-factory#324).
          referencedIssues: [...pr.body.matchAll(/(?<![\w/])#(\d+)\b/g)].map(m => Number(m[1])),
          ...(trusted && block.meta.task !== undefined ? { metaTask: block.meta.task } : {}),
          ...(trusted && block.problems.length ? { metaProblems: block.problems } : {}) });
      }
      cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    } while (cursor);
    return result;
  }
  /**
   * GitHub's native "blocked by" relations of every open managed task, and the state of each blocker. One GraphQL request
   * per 100 open managed tasks and pass (no request per issue); the blockers' states come with it, so they need no
   * further request either.
   */
  private async nativeDependencies(): Promise<{ blockers: Map<number, number[]>; closed: Map<number, boolean>; external: Map<number, string[]> }> {
    const blockers = new Map<number, number[]>(), closed = new Map<number, boolean>(), external = new Map<number, string[]>();
    let cursor: string | null = null;
    do {
      const data: { repository?: { issues?: { nodes: { number: number; blockedBy?: { nodes: { number: number; state: string; repository: { nameWithOwner: string } }[]; pageInfo: { hasNextPage: boolean } } }[];
        pageInfo: { hasNextPage: boolean; endCursor: string } } } } = await this.api.graphql(`
        query($owner:String!, $repo:String!, $cursor:String, $labels:[String!]) {
          repository(owner:$owner, name:$repo) {
            issues(first:100, after:$cursor, states:OPEN, labels:$labels) {
              nodes { number blockedBy(first:50) { nodes { number state repository { nameWithOwner } } pageInfo { hasNextPage } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`, { ...this.target, cursor, labels: [managedLabel] });
      const connection = data.repository?.issues;
      if (!connection) break;
      for (const issue of connection.nodes) {
        if (issue.blockedBy?.pageInfo.hasNextPage) throw new Error(`Issue #${issue.number} has over 50 blockers; refusing incomplete reconciliation`);
        const own = (issue.blockedBy?.nodes ?? []).filter(b => b.repository.nameWithOwner.toLowerCase() === this.repository.toLowerCase());
        if (own.length) blockers.set(issue.number, own.map(b => b.number));
        for (const b of own) closed.set(b.number, b.state !== 'OPEN');
        // A blocker in another repository holds the task as long as it is open (fail closed, named with its repository).
        const foreign = (issue.blockedBy?.nodes ?? []).filter(b => b.repository.nameWithOwner.toLowerCase() !== this.repository.toLowerCase() && b.state === 'OPEN');
        if (foreign.length) external.set(issue.number, foreign.map(b => `${b.repository.nameWithOwner}#${b.number}`));
      }
      cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    } while (cursor);
    return { blockers, closed, external };
  }
  async snapshot(workflow: string | null, trustedActors: string[] = []): Promise<Snapshot> {
    const [{ data: repo }, rows, prs, runs] = await Promise.all([
      this.api.repos.get(this.target),
      this.api.paginate(this.api.issues.listForRepo, { ...this.target, labels: managedLabel, state: 'all', per_page: 100 }),
      this.pullRequests(), workflow === null ? Promise.resolve([]) : this.runs(workflow)
    ]);
    if (!repo.has_issues) throw new Error('GitHub Issues must be enabled');
    // Repository push is contents-write, not issues/actions-write. A least-privilege
    // GITHUB_TOKEN intentionally has push=false; concrete APIs enforce their own scopes.
    const live = rows.filter(i => !i.pull_request).map(normalizeIssue);
    // Native label events identify the current block; comments alone cannot prove its origin.
    // A task closed and untouched for two days is settled: its journal cannot change what the Manager does, and
    // reading the timeline and comments of every task ever closed on each reconciliation is what exhausts the
    // installation's rate limit as a repository ages. Any write to such an issue makes it current again.
    const current = live.filter(i => i.state === 'open' || Date.now() - Date.parse(i.updatedAt) < settledAfterMs);
    // Same set as the comments: the Manager compares a task's block history with the live issue before it acts,
    // also on a closed task it still moves to done; a task without that history would never pass the check.
    for (const issue of current) await this.withTimeline(issue);
    const comments = new Map<number, Comment[]>(live.map(i => [i.number, []]));
    for (const issue of current) comments.set(issue.number, await this.comments(issue.number));
    // Dependencies are those of the text a task was started with (state/frozen-text.ts).
    const { issues } = frozenSnapshot({ issues: live, comments, prs, runs, defaultBranch: repo.default_branch, dependencyStates: new Map() }, trustedActors);
    const dependencyStates = new Map<number, boolean>();
    const native = await this.nativeDependencies();
    for (const [n, isClosed] of native.closed) dependencyStates.set(n, isClosed);
    for (const n of new Set(issues.flatMap(i => declaredDependencies(i)))) {
      if (dependencyStates.has(n)) continue;
      // Only the state counts, so a `Depends on:` naming a pull request resolves once it is merged or closed (controla #235).
      try { dependencyStates.set(n, (await this.api.issues.get({ ...this.target, issue_number: n })).data.state === 'closed'); }
      catch { dependencyStates.set(n, false); }
    }
    // `Depends on: owner/repo#n` (also naming this repository): held while open; a repository the installation cannot read is named, never
    // counted as open or done silently. The state of a pull request is its merge/close state, like for a same-repository one.
    const external = new Map(native.external), foreignStates = new Map<string, string>();
    for (const issue of issues.filter(i => i.state === 'open')) {
      for (const ref of externalDependencies(issue.body)) {
        const [repoName, num] = ref.split('#') as [string, string], [owner, name] = repoName.split('/') as [string, string];
        if (!foreignStates.has(ref)) {
          try { foreignStates.set(ref, (await this.api.issues.get({ owner, repo: name, issue_number: Number(num) })).data.state === 'closed' ? 'closed' : 'open'); }
          catch { foreignStates.set(ref, 'unreadable'); }
        }
        const state = foreignStates.get(ref);
        if (state === 'closed') continue;
        const label = state === 'unreadable' ? `${ref} (not readable: repository or issue not accessible to the installation)` : ref;
        external.set(issue.number, [...new Set([...external.get(issue.number) ?? [], label])]);
      }
    }
    // The base commit is part of a run's input fingerprint; without it a change of the base cannot release a loop hold.
    const baseCommit = await this.api.repos.getBranch({ ...this.target, branch: repo.default_branch }).then(r => r.data.commit?.sha as string | undefined).catch(() => undefined);
    return { issues, comments, prs, runs, defaultBranch: repo.default_branch, dependencyStates, nativeDependencies: native.blockers, ...(baseCommit ? { baseCommit } : {}),
      ...(external.size ? { externalBlockers: external } : {}) };
  }
  async writeEvent(issue: number, event: HarnessEvent): Promise<void> {
    await this.api.issues.createComment({ ...this.target, issue_number: issue, body: encodeEvent(event) });
  }
  async writeComment(issue: number, body: string, id?: number): Promise<void> {
    if (id === undefined) await this.api.issues.createComment({ ...this.target, issue_number: issue, body });
    else await this.api.issues.updateComment({ ...this.target, comment_id: id, body });
  }
  async updateIssue(issue: number, update: { labels?: string[]; state?: 'open' | 'closed'; stateReason?: 'completed' | 'not_planned' }): Promise<void> {
    const { stateReason, ...rest } = update;
    await this.api.issues.update({ ...this.target, issue_number: issue, ...rest, ...(stateReason ? { state_reason: stateReason } : {}) });
  }
  async createIssue(title: string, body: string, labels: string[]): Promise<Issue> {
    return normalizeIssue((await this.api.issues.create({ ...this.target, title, body, labels })).data);
  }
  async bootstrap(): Promise<string[]> {
    const existing = await this.api.paginate(this.api.issues.listLabelsForRepo, { ...this.target, per_page: 100 });
    const created: string[] = [];
    for (const name of allLabels) {
      if (existing.some(l => l.name === name)) continue;
      try {
        await this.api.issues.createLabel({ ...this.target, name, color: name === managedLabel ? '5319e7' : 'ededed', description: `Software Factory ${name.replace(/^(harness|sf):/, '')}` });
        created.push(name);
      } catch (error) {
        // Another bootstrap can create a label between list and create.
        if (!(error instanceof Error && 'status' in error && error.status === 422)) throw error;
        const labels = await this.api.paginate(this.api.issues.listLabelsForRepo, { ...this.target, per_page: 100 });
        if (!labels.some(l => l.name === name)) throw error;
      }
    }
    return created;
  }
  async dispatch(workflow: string, ref: string, id: string, issue: number): Promise<void> {
    // A timeout is ambiguous: callers must keep the durable intent and never blindly retry this request.
    await this.api.actions.createWorkflowDispatch({ ...this.target, workflow_id: workflow, ref,
      inputs: { mode: 'worker', execution_id: id, issue_number: String(issue) } });
  }
  async pullRequestFiles(number: number): Promise<string[]> {
    const rows = await this.api.paginate(this.api.pulls.listFiles, { ...this.target, pull_number: number, per_page: 100 });
    return [...new Set(rows.flatMap(f => f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]))];
  }
  /** Paths the validation plan declares as regenerated or summarized output; none without a plan or when it cannot be read. */
  async generatedPaths(): Promise<string[]> {
    try {
      const { data: repo } = await this.api.repos.get(this.target);
      const { data } = await this.api.repos.getContent({ ...this.target, path: '.github/software-factory.validation.json', ref: repo.default_branch });
      if (!('content' in data) || data.encoding !== 'base64') return [];
      const plan = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')) as { generated?: { paths?: unknown; regenerate?: unknown; summarize?: unknown }[] };
      return (plan.generated ?? []).filter(e => e.regenerate || e.summarize).flatMap(e => Array.isArray(e.paths) ? e.paths.filter((p): p is string => typeof p === 'string') : []);
    } catch { return []; }
  }
  async cancelRun(id: number): Promise<void> {
    await this.api.actions.cancelWorkflowRun({ ...this.target, run_id: id });
  }
}
