import { heldBackTrailer, type HeldBackData } from './held-back.js';
import { Octokit } from '@octokit/rest';
import { parse } from 'yaml';
import { structuredPatch } from 'diff';
import { configBranch, emptyChangeError, needsHumanLabel, type ConfigPullRequest, type MergeFacts, type MergePort, type Predecessor, type ReviewComment, type ReviewInput } from './contract.js';
import { findingMarker } from './review-comments.js';
import { isWorkflowFile } from './workflow-risk.js';
import { safeRepoPath } from './base-files.js';
import { generatedHint, isBuiltinGenerated } from './parts.js';
import { isLockfile, lockfileSummary } from './lockfile.js';
import { validationPlanSchema } from '../runtime/validation-contract.js';
import { checkRunName } from './check-run.js';
import { stackBranch, stackBranchOrigin } from '../state/stack.js';

type ThreadAuthor = { login: string; __typename: string } | null;
type ThreadPage = { nodes: { isResolved: boolean; comments: { nodes: { body: string; author: ThreadAuthor }[] } }[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } };
const threadFields = 'nodes { isResolved comments(first:10) { nodes { body author { login __typename } } } } pageInfo { hasNextPage endCursor }';
/** At most this many pages of 100 review threads are read; beyond that the evidence counts as incomplete. */
const maxThreadPages = 10;
type CheckRun = { name: string; status: string; conclusion: string | null; app?: { slug?: string } | null; output?: { title?: string | null; summary?: string | null; text?: string | null } };
/** A check run of an app other than GitHub Actions and the Factory itself. */
const externalRun = (c: CheckRun) => !!c.app?.slug && c.app.slug !== 'github-actions' && c.name !== checkRunName;
const forbidden = (error: unknown) => !!error && typeof error === 'object' && 'status' in error && error.status === 403;

export class GitHubMergePort implements MergePort {
  private api: Octokit;
  /** Per pull request, from the last facts(): whether a ruleset requires resolved conversations before merging. */
  private threadResolution = new Map<number, boolean>();
  private target: { owner: string; repo: string };
  /** The missing right to read checks is logged once per port. */
  private checksReadLogged = false;
  /**
   * `token` is an Actions token or an already scoped client (the Temporal broker's installation client).
   * `settledAfterMs`: closed pull requests last updated longer ago are no candidates; only needed while a merge's
   * follow-up work may still be open. Without it every listed pull request is a candidate (the Actions merge job).
   */
  constructor(readonly repository: string, token: string | Octokit, private scope: string, private adoptLabel = 'sf:automerge', fetcher: typeof fetch = fetch,
    private settledAfterMs?: number, private now: () => number = Date.now,
    /** Logins whose inline comments with the finding marker are the Factory's own (manager.trustedActors); those threads are no review discussion. */
    private ownAuthors: string[] = [],
    /** A client whose token may also write workflow files; only pushHeldBack uses it (software-factory#320). */
    private workflowsApi?: Octokit,
    /** merge.additionalBaseBranches: side branches whose pull requests take the same path as those on the default branch. */
    private additionalBaseBranches: string[] = [],
    /** A client whose token may only read checks; the check runs of external apps are read with it (the main token has no checks:read). */
    private checksApi?: Octokit) {
    const [owner, repo] = repository.split('/') as [string, string]; this.target = { owner, repo };
    this.api = typeof token === 'string' ? new Octokit({ auth: token, request: { timeout: 30000, fetch: fetcher }, log: { debug() {}, info() {}, warn() {}, error() {} } }) : token;
  }
  async candidates() {
    const { data: listed } = await this.api.pulls.list({ ...this.target, state: 'all', sort: 'updated', direction: 'desc', per_page: 100 });
    const prs = this.settledAfterMs === undefined ? listed : listed.filter(p => p.state === 'open' || this.now() - Date.parse(p.updated_at) < this.settledAfterMs!);
    return prs.filter(p => p.labels.some(l => l.name === this.adoptLabel) || p.head.ref.startsWith('sf/issue-') || (p.state === 'open' && configBranch.test(p.head.ref)))
      .sort((a, b) => Number(b.labels.some(l => l.name === this.adoptLabel)) - Number(a.labels.some(l => l.name === this.adoptLabel)) || a.number - b.number)
      .map(p => p.number);
  }
  async configPullRequest({ number, base, head }: MergeFacts, path: string): Promise<ConfigPullRequest> {
    // One page each: a full list of commits is refused by the config step (merge/config-change.ts), as is any second file.
    const page = { ...this.target, pull_number: number, per_page: 100 };
    const { data: pr } = await this.api.pulls.get({ ...this.target, pull_number: number });
    const [{ data: repo }, { data: files }, { data: commits }, { data: activity }] = await Promise.all([
      this.api.repos.get(this.target), this.api.pulls.listFiles(page), this.api.pulls.listCommits(page),
      this.api.request('GET /repos/{owner}/{repo}/activity', { ...this.target, ref: `refs/heads/${pr.head.ref}`, per_page: 100 })
    ]);
    const contentAt = async (ref: string) => {
      const { data } = await this.api.repos.getContent({ ...this.target, path, ref });
      if (!('content' in data) || data.encoding !== 'base64') throw new Error('Config file cannot be read completely');
      return Buffer.from(data.content, 'base64').toString('utf8');
    };
    const first = commits[0];
    let contents: ConfigPullRequest['contents'];
    if (first?.parents[0] && first.sha !== head) {
      const { data: comparison } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${base}...${head}`, per_page: 1 });
      const [before, own, merged, tip] = await Promise.all([first.parents[0].sha, first.sha, comparison.merge_base_commit.sha, head].map(contentAt));
      contents = { before: before!, first: own!, base: merged!, head: tip! };
    }
    return { author: pr.user?.login ?? '', head: pr.head.sha, defaultBranch: repo.default_branch, files: files.map(f => ({ path: f.filename, status: f.status })),
      commits: commits.map(c => ({ sha: c.sha, parents: c.parents.map(p => p.sha), author: c.author?.login ?? '' })), ...(contents ? { contents } : {}),
      pushes: (activity as { after: string; actor?: { login?: string } | null }[]).map(a => ({ after: a.after, actor: a.actor?.login ?? '' })) };
  }
  async facts(number: number): Promise<MergeFacts> {
    const checkOf = (c: CheckRun) => ({ name: c.name, state: c.status === 'completed' ? c.conclusion ?? 'unknown' : c.status,
      // What the check itself reports; the rework of a red check quotes it.
      ...(c.output?.summary || c.output?.title ? { summary: [c.output.title, c.output.summary].filter(Boolean).join('\n') } : {}),
      ...(externalRun(c) ? { external: true, detail: { title: c.output?.title ?? '', summary: c.output?.summary ?? '', text: c.output?.text ?? '' } } : {}) });
    const [{ data: pr }, { data: repo }, comments] = await Promise.all([
      this.api.pulls.get({ ...this.target, pull_number: number }), this.api.repos.get(this.target),
      this.api.paginate(this.api.issues.listComments, { ...this.target, issue_number: number, per_page: 100 })
    ]);
    // A part of a stack is merged into its stack branch (state/stack.ts), one on a configured side branch into that branch
    // (its rules and required checks apply); every other pull request into the default branch.
    const stacked = stackBranchOrigin(pr.base.ref) !== null;
    const side = pr.base.ref !== repo.default_branch && this.additionalBaseBranches.includes(pr.base.ref);
    const target = stacked || side ? pr.base.ref : repo.default_branch;
    const branchRules = () => this.api.paginate(this.api.repos.getBranchRules, { ...this.target, branch: side ? target : repo.default_branch, per_page: 100 });
    const [ref, rules, checks, statuses, runs, graph] = await Promise.all([
      this.api.git.getRef({ ...this.target, ref: `heads/${target}` }),
      // Branch rules are unavailable on some plans for private repositories (403); they then count as absent.
      branchRules().catch((error: unknown) => {
        if (error && typeof error === 'object' && 'status' in error && error.status === 403) return [] as Awaited<ReturnType<typeof branchRules>>; throw error;
      }),
      // A token without checks:read (the Temporal broker's) reads the same states from the Actions jobs of the exact head.
      this.api.paginate(this.api.checks.listForRef, { ...this.target, ref: pr.head.sha, filter: 'latest', per_page: 100 })
        .then(runs => runs.map(c => checkOf(c)))
        .catch(async (error: unknown) => { if (!forbidden(error)) throw error; return [...await this.actionJobs(pr.head.sha), ...await this.externalChecks(pr.head.sha)]; }),
      // Without statuses:read no legacy commit status is visible; required checks are still enforced by name.
      this.api.paginate(this.api.repos.listCommitStatusesForRef, { ...this.target, ref: pr.head.sha, per_page: 100 })
        .catch((error: unknown) => { if (forbidden(error)) return [] as { context: string; state: string }[]; throw error; }),
      this.api.paginate(this.api.actions.listWorkflowRunsForRepo, { ...this.target, head_sha: pr.head.sha, event: 'pull_request', status: 'action_required', per_page: 100 }),
      this.api.graphql<{ repository: { pullRequest: { mergeStateStatus: string; reviewDecision: string | null; mergedBy: { __typename: string } | null; reviewThreads: ThreadPage } } }>(`
        query($owner:String!,$repo:String!,$number:Int!) { repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          mergeStateStatus reviewDecision mergedBy { __typename } reviewThreads(first:100) { ${threadFields} }
        } } }`, { ...this.target, number })
    ]);
    const native = graph.repository.pullRequest;
    // Every thread, page by page: each fresh review adds up to 15 Factory threads, so a long-running PR passes 100.
    const threads = [...native.reviewThreads.nodes];
    for (let page = native.reviewThreads.pageInfo, pages = 1; page.hasNextPage; pages++) {
      if (pages >= maxThreadPages) throw new Error('Too many review threads to verify');
      const next = (await this.api.graphql<{ repository: { pullRequest: { reviewThreads: ThreadPage } } }>(`
        query($owner:String!,$repo:String!,$number:Int!,$after:String) { repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          reviewThreads(first:100, after:$after) { ${threadFields} } } } }`, { ...this.target, number, after: page.endCursor ?? null })).repository.pullRequest.reviewThreads;
      threads.push(...next.nodes); page = next.pageInfo;
    }
    // Whether the head contains the current base, from immutable commit IDs (GitHub reports BEHIND only under strict rules).
    const behindBy = pr.state === 'open' ? (await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${ref.data.object.sha}...${pr.head.sha}`, per_page: 1 })).data.behind_by : null;
    // A ruleset that requires resolved conversations: GitHub then blocks the merge on any open thread, the Factory's own too.
    this.threadResolution.set(number, rules.some(r => r.type === 'pull_request' && !!(r.parameters as { required_review_thread_resolution?: boolean } | undefined)?.required_review_thread_resolution));
    const required = rules.filter(r => r.type === 'required_status_checks');
    const latestStatuses = new Map<string, string>();
    for (const status of statuses) if (!latestStatuses.has(status.context)) latestStatuses.set(status.context, status.state);
    return { number, title: pr.title, body: pr.body ?? '', head: pr.head.sha, base: ref.data.object.sha,
      headBranch: pr.head.ref, baseBranch: pr.base.ref, state: pr.state, draft: pr.draft ?? false,
      sameRepository: pr.head.repo?.full_name.toLowerCase() === this.repository.toLowerCase() && (pr.base.ref === repo.default_branch || stacked || side),
      labels: pr.labels.map(l => l.name ?? ''), mergeState: native.mergeStateStatus, reviewDecision: native.reviewDecision,
      unresolvedThreads: threads.filter(t => !t.isResolved && !this.ownThread(t.comments.nodes)).map(t => t.comments.nodes.map(c => c.body).join('\n')),
      mergeSha: pr.merged ? pr.merge_commit_sha : null, mergeActorType: native.mergedBy?.__typename ?? null,
      checks: [...checks,
        ...runs.filter(r => r.head_sha === pr.head.sha && r.conclusion === 'action_required' && r.pull_requests?.some(p => p.number === number))
          .map(r => ({ name: `Workflow-Freigabe erforderlich: ${r.name ?? r.path} (${r.html_url})`, state: 'action_required' })),
        ...[...latestStatuses].map(([name, state]) => ({ name, state }))],
      strictChecks: required.some(r => r.parameters?.strict_required_status_checks_policy) && rules.some(r => r.type === 'pull_request'),
      nativeRequiredChecks: required.flatMap(r => r.parameters?.required_status_checks.map(c => c.context) ?? []),
      comments: comments.map(c => ({ id: c.id, author: c.user?.login ?? '', body: c.body ?? '', createdAt: c.created_at })), behindBy };
  }
  /**
   * A thread of the Factory's own review (an inline finding): every comment carries the marker and comes from a trusted
   * author. Its blocking findings already reach rework through the journaled review; a reply by anyone else makes it a
   * review discussion again.
   */
  private ownThread(comments: { body: string; author: ThreadAuthor }[]) {
    // GraphQL names an App bot without the "[bot]" suffix that REST logins (and manager.trustedActors) carry.
    const login = (a: ThreadAuthor) => a ? (a.__typename === 'Bot' && !a.login.endsWith('[bot]') ? `${a.login}[bot]` : a.login) : '';
    return comments.length > 0 && comments.every(c => c.body.startsWith(findingMarker) && this.ownAuthors.includes(login(c.author)));
  }
  async review(number: number, head: string, body: string, comments: ReviewComment[], fallbackBody: string) {
    // Under "require conversation resolution" every inline comment would block GitHub's own merge (mergeState BLOCKED)
    // until someone resolves it; the findings then go into the body only. Unknown (no facts read) counts as required.
    if (comments.length && this.threadResolution.get(number) !== false) { comments = []; body = fallbackBody; }
    const post = (text: string, inline: ReviewComment[]) => this.api.pulls.createReview({ ...this.target, pull_number: number, commit_id: head, event: 'COMMENT', body: text,
      ...(inline.length ? { comments: inline.map(c => ({ path: c.path, line: c.line, side: 'RIGHT' as const, body: c.body })) } : {}) });
    try { await post(body, comments); }
    catch (error) {
      // 422: GitHub refuses a line it does not show in the diff of this head; the findings then go into the body.
      if (!(comments.length && error && typeof error === 'object' && 'status' in error && error.status === 422)) throw error;
      await post(fallbackBody, []);
    }
  }
  /** The check runs of external apps on `head`, read with the checks-only token; none (logged once) when the installation lacks the right. */
  private async externalChecks(head: string) {
    if (!this.checksApi) return [];
    try {
      const runs = await this.checksApi.paginate(this.checksApi.checks.listForRef, { ...this.target, ref: head, filter: 'latest', per_page: 100 });
      return runs.filter(externalRun).map(c => ({ name: c.name, state: c.status === 'completed' ? c.conclusion ?? 'unknown' : c.status,
        ...(c.output?.summary || c.output?.title ? { summary: [c.output.title, c.output.summary].filter(Boolean).join('\n') } : {}),
        external: true, detail: { title: c.output?.title ?? '', summary: c.output?.summary ?? '', text: c.output?.text ?? '' } }));
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error ? error.status : null;
      if (status !== 403 && status !== 422 && status !== 401) throw error;
      if (!this.checksReadLogged) { this.checksReadLogged = true;
        console.warn(JSON.stringify({ event: 'merge-external-checks-unreadable', repository: this.repository, status })); }
      return [];
    }
  }
  /** The latest attempt of every Actions job on `head`, named and reported like its check run. */
  private async actionJobs(head: string, branch?: string) {
    const runs = await this.api.paginate(this.api.actions.listWorkflowRunsForRepo, { ...this.target, head_sha: head, ...(branch ? { branch } : {}), per_page: 100 });
    const checks: { name: string; state: string; summary?: string }[] = [];
    // Oldest first, so that with `branch` a later run of the same job replaces an earlier one below.
    const mine = runs.filter(r => r.head_sha === head && (!branch || r.head_branch === branch)).sort((x, y) => x.id - y.id);
    for (const run of mine) {
      const jobs = await this.api.paginate(this.api.actions.listJobsForWorkflowRun, { ...this.target, run_id: run.id, filter: 'latest', per_page: 100 });
      checks.push(...jobs.map(j => {
        const steps = (j.steps ?? []).filter(x => x.conclusion === 'failure').map(x => x.name);
        return { name: j.name, state: j.status === 'completed' ? j.conclusion ?? 'unknown' : j.status,
          ...(steps.length ? { summary: `Fehlgeschlagene Schritte: ${steps.join(', ')} (${j.html_url ?? run.html_url})` } : {}) };
      }));
    }
    return branch ? [...new Map(checks.map(c => [c.name, c])).values()] : checks;
  }
  /** `maxBytes` bounds the whole loaded context; a context larger than one review part is split by merge/parts.ts. */
  async context(facts: MergeFacts, maxFiles: number, maxBytes: number, allowEmpty = false): Promise<ReviewInput> {
    // Compare immutable commit IDs, not a mutable pull-request diff endpoint.
    const { data: comparison } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${facts.base}...${facts.head}`, per_page: 1 });
    const files = comparison.files ?? [];
    if (!files.length && !allowEmpty) throw new Error(emptyChangeError);
    if (files.length > maxFiles) throw new Error('Change set exceeds review file limit');
    const read = async (path: string, ref: string, optional = false): Promise<string> => {
      try {
        const { data } = await this.api.repos.getContent({ ...this.target, path, ref });
        if (!('content' in data) || data.encoding !== 'base64' || data.size > maxBytes) throw Object.assign(new Error('File cannot be reviewed completely'), { path });
        const bytes = Buffer.from(data.content, 'base64');
        if (bytes.includes(0)) throw Object.assign(new Error('Binary file cannot be reviewed'), { path });
        return bytes.toString('utf8');
      } catch (error) { if (optional && error instanceof Error && 'status' in error && error.status === 404) return ''; throw error; }
    };
    const instructions = await read('AGENTS.md', facts.base, true);
    const changes: ReviewInput['changes'] = [];
    // Generated outputs are named by the validation plan of the base commit; a PR cannot declare its own files generated.
    const generated = await this.generatedEntries(facts.base, read);
    for (const file of files) {
      const entry = generated.find(e => e.paths.some(p => file.filename === p || file.filename.startsWith(`${p}/`)));
      if (entry) {
        const how = entry.regenerate ? 'CI erzeugt die Datei aus den Quellen neu und vergleicht sie mit dem eingecheckten Stand.'
          : 'CI führt den Befehl aus und schlägt fehl, wenn die eingecheckten Dateien davon abweichen.';
        const summary = generatedHint(file, `Erzeugt mit \`${entry.command}\`. ${how}`);
        changes.push({ path: file.filename, status: file.status, patch: summary, content: null, contentScope: 'generated' });
        continue;
      }
      if (isBuiltinGenerated(file.filename)) {
        changes.push({ path: file.filename, status: file.status, patch: generatedHint(file, 'Die Datei wird von einem Generator geschrieben (Drizzle); die Migrations-SQL-Dateien enthalten die Änderung.'), content: null, contentScope: 'generated' });
        continue;
      }
      // A generated lockfile is reviewed as its package list, not as a raw diff GitHub may not even return.
      if (isLockfile(file.filename) && (file.status === 'added' || file.status === 'modified' || file.status === 'removed')) {
        const before = file.status === 'added' ? '' : await read(file.filename, facts.base);
        const after = file.status === 'removed' ? '' : await read(file.filename, facts.head);
        const summary = lockfileSummary(file.filename, before, after, file.changes);
        if (summary !== null) {
          changes.push({ path: file.filename, status: file.status, patch: summary, content: null, contentScope: 'lockfile' });
          if (Buffer.byteLength(JSON.stringify({ facts: { ...facts, comments: [] }, instructions, changes })) > maxBytes) throw new Error('Review context exceeds limit; no truncated approval');
          continue;
        }
      }
      // GitHub leaves out the patch of a text file whose diff is too large (e.g. a module that moves 1300 lines out, #518):
      // the patch is built here from both versions. `read` still refuses binary and oversized files.
      const before = !file.patch && file.status !== 'added' ? await read(file.previous_filename ?? file.filename, facts.base) : undefined;
      const after = !file.patch && file.status !== 'removed' ? await read(file.filename, facts.head) : undefined;
      const patch = file.patch ?? textPatch(before ?? '', after ?? '');
      if (!patch) throw Object.assign(new Error('Diff is incomplete or contains binary changes'), { path: file.filename });
      const content = file.status === 'removed' ? before ?? await read(file.filename, facts.base) : after ?? await read(file.filename, facts.head);
      // A modified workflow file also carries its base version: the risk classification compares both (workflow-risk.ts).
      const baseContent = file.status === 'modified' && isWorkflowFile(file.filename) ? await read(file.filename, facts.base) : undefined;
      changes.push({ path: file.filename, status: file.status, patch, content, ...(baseContent !== undefined ? { baseContent } : {}),
        ...(file.previous_filename ? { previousPath: file.previous_filename } : {}) });
      if (Buffer.byteLength(JSON.stringify({ facts: { ...facts, comments: [] }, instructions, changes })) > maxBytes) throw new Error('Review context exceeds limit; no truncated approval');
    }
    return { facts, trustedScope: this.scope, trustedInstructions: instructions, changes };
  }
  async changesSince(from: string, to: string) {
    try {
      const { data } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${from}...${to}`, per_page: 100 });
      // GitHub compares from the merge base: only when `from` is an ancestor of `to` is that the diff between the two heads.
      if (data.status !== 'ahead' && data.status !== 'identical') return null;
      if (data.merge_base_commit?.sha && data.merge_base_commit.sha !== from) return null;
      const all = data.files ?? [], incomplete: string[] = []; let budget = 60000;
      const files = all.slice(0, 100).map(file => {
        const full = file.patch, patch = (full ?? '').slice(0, Math.max(0, Math.min(budget, 20000)));
        if (full === undefined || patch.length < full.length) incomplete.push(file.filename);
        budget -= patch.length; return { path: file.filename, status: file.status, patch };
      });
      if (all.length >= 100) incomplete.push('(weitere Dateien über dem Limit von 100)');
      return { files, incomplete };
    } catch (error) { if (error && typeof error === 'object' && 'status' in error && (error.status === 404 || error.status === 422)) return null; throw error; }
  }
  /** The paths of all files of the base commit (no contents); null when GitHub cuts the tree off: a partial list would hide files. */
  async basePaths(facts: MergeFacts): Promise<string[] | null> {
    const { data: commit } = await this.api.git.getCommit({ ...this.target, commit_sha: facts.base });
    const { data } = await this.api.git.getTree({ ...this.target, tree_sha: commit.tree.sha, recursive: '1' });
    return data.truncated ? null : data.tree.flatMap(e => e.type === 'blob' && e.path ? [e.path] : []);
  }
  /** Unchanged files of the base commit a review asked for: same size, binary and generated-file rules as `context`. */
  async baseFiles(facts: MergeFacts, paths: string[], maxBytes: number): Promise<NonNullable<ReviewInput['baseFiles']>> {
    const noRead = (path: string, ref: string) => this.api.repos.getContent({ ...this.target, path, ref });
    const out: NonNullable<ReviewInput['baseFiles']> = [];
    const read = async (path: string, ref: string, optional = false): Promise<string> => {
      const { data } = await noRead(path, ref).catch(error => {
        if (optional && error instanceof Error && 'status' in error && error.status === 404) return { data: null }; throw error; });
      if (!data) return '';
      if (!('content' in data) || data.encoding !== 'base64') throw new Error('not a file');
      return Buffer.from(data.content, 'base64').toString('utf8');
    };
    const generated = await this.generatedEntries(facts.base, read);
    let used = 0;
    for (const raw of [...new Set(paths)]) {
      const path = safeRepoPath(raw);
      if (!path) { out.push({ path: raw, content: null, refused: 'Pfad liegt außerhalb des Repositorys' }); continue; }
      if (isBuiltinGenerated(path) || generated.some(e => e.paths.some(p => path === p || path.startsWith(`${p}/`)))) { out.push({ path, content: null, refused: 'generierte Datei' }); continue; }
      if (isLockfile(path)) { out.push({ path, content: null, refused: 'generierte Lockfile' }); continue; }
      try {
        const { data } = await noRead(path, facts.base);
        if (Array.isArray(data) || !('content' in data) || data.encoding !== 'base64') { out.push({ path, content: null, refused: 'keine Datei' }); continue; }
        if (data.size > maxBytes - used) { out.push({ path, content: null, refused: 'zu groß für den Review-Kontext' }); continue; }
        const bytes = Buffer.from(data.content, 'base64');
        if (bytes.includes(0)) { out.push({ path, content: null, refused: 'Binärdatei' }); continue; }
        used += bytes.length; out.push({ path, content: bytes.toString('utf8') });
      } catch (error) {
        if (error instanceof Error && 'status' in error && error.status === 404) { out.push({ path, content: null, refused: 'existiert in der Basis nicht' }); continue; }
        throw error;
      }
    }
    return out;
  }
  /** The `generated` entries with `regenerate: true` or `summarize: true` of the base commit's validation plan; none when it is missing or invalid. */
  private async generatedEntries(base: string, read: (path: string, ref: string, optional?: boolean) => Promise<string>) {
    let text: string;
    try { text = await read('.github/software-factory.validation.json', base, true); }
    catch (error) { if (error && typeof error === 'object' && 'status' in error) throw error; return []; }
    try {
      const plan = validationPlanSchema.safeParse(JSON.parse(text));
      return plan.success ? (plan.data.generated ?? []).filter(e => e.regenerate || e.summarize) : [];
    } catch { return []; }
  }
  async stackPullRequest(origin: number, title: string, body: string) {
    const { data: repo } = await this.api.repos.get(this.target);
    const branch = stackBranch(origin);
    try { await this.api.git.getRef({ ...this.target, ref: `heads/${branch}` }); }
    catch (error) { if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null; throw error; }
    // One pull request per stack: an open one is it; a merged one delivered the stack, and one a person closed unmerged
    // stays closed (the Factory never reopens a stack against a person's decision).
    const { data: listed } = await this.api.pulls.list({ ...this.target, state: 'all', head: `${this.target.owner}:${branch}`, base: repo.default_branch, per_page: 10 });
    if (listed.length) return listed.find(p => p.state === 'open')?.number ?? null;
    const { data: comparison } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${repo.default_branch}...${branch}`, per_page: 1 });
    if (!comparison.ahead_by) return null;
    const { data: pr } = await this.api.pulls.create({ ...this.target, head: branch, base: repo.default_branch, title, body });
    await this.api.issues.addLabels({ ...this.target, issue_number: pr.number, labels: [this.adoptLabel] });
    return pr.number;
  }
  async closePullRequest(number: number) {
    await this.api.pulls.update({ ...this.target, pull_number: number, state: 'closed' });
  }
  async closeIssue(number: number, body: string) {
    await this.api.issues.createComment({ ...this.target, issue_number: number, body });
    await this.api.issues.update({ ...this.target, issue_number: number, state: 'closed', state_reason: 'completed' });
  }
  async comment(number: number, body: string) { await this.api.issues.createComment({ ...this.target, issue_number: number, body }); }
  async update(number: number, head: string) {
    try { await this.api.pulls.updateBranch({ ...this.target, pull_number: number, expected_head_sha: head }); }
    catch (error) {
      // GitHub refuses the update when head and base conflict (422 "merge conflict between base and head").
      if (error instanceof Error && 'status' in error && error.status === 422 && /conflict/i.test(error.message)) throw new Error('MERGE_CONFLICT', { cause: error });
      throw error;
    }
    // GitHub updates asynchronously. Never dispatch tests for the previous head.
    for (let i = 0; i < 15; i++) {
      const { data } = await this.api.pulls.get({ ...this.target, pull_number: number });
      if (data.head.sha !== head) return data.head.sha;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('Branch update pending; next run will recover');
  }
  async merge(number: number, head: string, method: 'squash' | 'merge' | 'rebase') {
    const { data } = await this.api.pulls.merge({ ...this.target, pull_number: number, sha: head, merge_method: method });
    if (!data.merged || !data.sha) throw new Error('GitHub did not confirm merge');
    return data.sha;
  }
  async dispatch(workflow: string, ref: string) { await this.api.actions.createWorkflowDispatch({ ...this.target, workflow_id: workflow, ref }); }
  async workflowAvailable(workflow: string, ref?: string) {
    const missing = (error: unknown) => { if (error instanceof Error && 'status' in error && error.status === 404) return null; throw error; };
    const found = await this.api.actions.getWorkflow({ ...this.target, workflow_id: workflow }).catch(missing);
    if (!found) return false;
    // GitHub dispatches the workflow file of `ref`; only one that declares workflow_dispatch there can be started (#195).
    const file = await this.api.repos.getContent({ ...this.target, path: found.data.path, ...(ref ? { ref } : {}) }).catch(missing);
    if (!file || Array.isArray(file.data) || file.data.type !== 'file' || !('content' in file.data)) return false;
    return dispatchTrigger(Buffer.from(file.data.content, 'base64').toString('utf8'));
  }
  async ready(number: number, head: string) {
    const { data: pr } = await this.api.pulls.get({ ...this.target, pull_number: number });
    if (pr.head.sha !== head || pr.state !== 'open') throw new Error('Pull request changed; next run will recheck');
    if (!pr.draft) return;
    await this.api.graphql('mutation($id:ID!) { markPullRequestReadyForReview(input:{pullRequestId:$id}) { pullRequest { isDraft } } }', { id: pr.node_id });
  }
  /** The checks of a base commit on the base branch `branch` (runs of other branches at the same commit are ignored); the newest run per name counts. */
  async baseChecks(base: string, branch?: string) {
    const runs = await this.api.paginate(this.api.checks.listForRef, { ...this.target, ref: base, filter: 'latest', per_page: 100 })
      .then(list => {
        const newest = new Map<string, { id: number; state: string }>();
        for (const c of list) {
          const on = (c.check_suite as { head_branch?: string | null } | null | undefined)?.head_branch;
          if (branch && on !== undefined && on !== null && on !== branch) continue;
          if (branch && !on) continue;
          if (newest.has(c.name) && newest.get(c.name)!.id > c.id) continue;
          newest.set(c.name, { id: c.id, state: c.status === 'completed' ? c.conclusion ?? 'unknown' : c.status });
        }
        return [...newest].map(([name, c]) => ({ name, state: c.state }));
      })
      .catch(async (error: unknown) => {
        if (!forbidden(error)) throw error;
        return (await this.actionJobs(base, branch)).map(({ name, state }) => ({ name, state }));
      });
    return runs;
  }
  async riskLabel(number: number, label: string) {
    const { data: labels } = await this.api.issues.listLabelsOnIssue({ ...this.target, issue_number: number, per_page: 100 });
    for (const stale of labels.map(l => l.name).filter(name => name.startsWith('sf:risk-') && name !== label)) {
      await this.api.issues.removeLabel({ ...this.target, issue_number: number, name: stale }).catch((error: unknown) => {
        if (!(error && typeof error === 'object' && 'status' in error && error.status === 404)) throw error;
      });
    }
    // GitHub creates a missing label when it is added to an issue or pull request.
    if (!labels.some(l => l.name === label)) await this.api.issues.addLabels({ ...this.target, issue_number: number, labels: [label] });
  }
  async predecessor(number: number): Promise<Predecessor | null> {
    try {
      const { data } = await this.api.issues.get({ ...this.target, issue_number: number });
      const pr = !!data.pull_request;
      return { kind: pr ? 'pr' : 'issue', state: data.state === 'closed' ? 'closed' : 'open', merged: pr && !!data.pull_request?.merged_at, body: data.body ?? '' };
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null;
      throw error;
    }
  }
  async pushedSince(from: string, head: string) {
    const commits: { author?: { login?: string } | null; committer?: { login?: string } | null }[] = [];
    let status: string | undefined;
    for (let page = 1; ; page++) {
      const { data } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${from}...${head}`, per_page: 100, page });
      status = data.status; commits.push(...data.commits);
      if (data.commits.length < 100 || commits.length >= data.total_commits) break;
    }
    // 'ahead': head is from plus commits; anything else (diverged, rewritten history) is no continuation of the published commit.
    if (status !== 'ahead') return null;
    return commits.map(c => c.author?.login ?? c.committer?.login ?? '');
  }
  async pusherOf(branch: string, head: string) {
    const { data } = await this.api.request('GET /repos/{owner}/{repo}/activity', { ...this.target, ref: `refs/heads/${branch}`, activity_type: 'push', per_page: 30 });
    return (data as { after?: string; actor?: { login?: string } | null }[]).find(a => a.after === head)?.actor?.login ?? null;
  }
  async pushHeldBack(facts: MergeFacts, data: HeldBackData, approver: string) {
    const api = this.workflowsApi;
    if (!api) throw new Error('HELD_BACK_NO_WORKFLOWS_TOKEN');
    const head = (await this.api.git.getCommit({ ...this.target, commit_sha: facts.head })).data;
    if (head.message.includes(heldBackTrailer(data.id))) return facts.head;
    if (facts.head !== data.head) {
      const { data: compare } = await this.api.repos.compareCommitsWithBasehead({ ...this.target, basehead: `${data.head}...${facts.head}`, per_page: 1 });
      if (compare.status !== 'ahead') throw new Error('HELD_BACK_STALE');
      // Nothing that touched a held path since the published commit: otherwise the approved content would overwrite it.
      const entries = async (sha: string) => {
        const { data: tree } = await this.api.git.getTree({ ...this.target, tree_sha: (await this.api.git.getCommit({ ...this.target, commit_sha: sha })).data.tree.sha, recursive: '1' });
        if (tree.truncated) throw new Error('HELD_BACK_STALE');
        return new Map(tree.tree.filter(e => data.files.some(f => f.path === e.path)).map(e => [e.path!, `${e.mode} ${e.sha}`]));
      };
      const [then, now] = await Promise.all([entries(data.head), entries(facts.head)]);
      if (data.files.some(f => then.get(f.path) !== now.get(f.path))) throw new Error('HELD_BACK_STALE');
    }
    const tree: { path: string; mode: '100644' | '100755'; type: 'blob'; sha: string | null }[] = [];
    for (const file of data.files) tree.push({ path: file.path, mode: file.mode, type: 'blob',
      sha: file.content === null ? null : (await api.git.createBlob({ ...this.target, content: file.content, encoding: 'base64' })).data.sha });
    const newTree = (await api.git.createTree({ ...this.target, base_tree: head.tree.sha, tree })).data.sha;
    const message = `Add the approved GitHub folder changes of #${facts.number}\n\nApproved by @${approver.replaceAll('@', '')}.\n\n${heldBackTrailer(data.id)}`;
    const commit = (await api.git.createCommit({ ...this.target, message, tree: newTree, parents: [facts.head] })).data.sha;
    // Not forced: a head that moved meanwhile makes GitHub refuse the update, and the next pass decides again.
    await api.git.updateRef({ ...this.target, ref: `heads/${facts.headBranch}`, sha: commit, force: false });
    return commit;
  }
  async addLabel(number: number, label: string) { await this.api.issues.addLabels({ ...this.target, issue_number: number, labels: [label] }); }
  async needsHuman(number: number, on: boolean) {
    if (on) { await this.api.issues.addLabels({ ...this.target, issue_number: number, labels: [needsHumanLabel] }); return; }
    await this.api.issues.removeLabel({ ...this.target, issue_number: number, name: needsHumanLabel }).catch((error: unknown) => {
      if (!(error && typeof error === 'object' && 'status' in error && error.status === 404)) throw error;
    });
  }
  async canApprove(login: string) {
    try { return ['admin', 'maintain', 'write'].includes((await this.api.repos.getCollaboratorPermissionLevel({ ...this.target, username: login })).data.permission); }
    catch { return false; }
  }
}

/** Whether a workflow file declares a workflow_dispatch trigger (`on:` as a string, a list or a map). */
export function dispatchTrigger(source: string): boolean {
  let on: unknown;
  try { on = (parse(source) as Record<string, unknown> | null)?.on; } catch { return false; }
  if (typeof on === 'string') return on === 'workflow_dispatch';
  if (Array.isArray(on)) return on.includes('workflow_dispatch');
  return !!on && typeof on === 'object' && Object.hasOwn(on, 'workflow_dispatch');
}

/** A unified diff in GitHub's patch format (hunks only, no file header); empty when both texts are equal. */
export function textPatch(before: string, after: string): string {
  return structuredPatch('a', 'b', before, after, '', '', { context: 3 }).hunks
    // An empty side starts one line earlier, as in `diff -u` and GitHub (`@@ -0,0 +1,2 @@`).
    .map(h => [`@@ -${h.oldLines ? h.oldStart : h.oldStart - 1},${h.oldLines} +${h.newLines ? h.newStart : h.newStart - 1},${h.newLines} @@`, ...h.lines].join('\n'))
    .join('\n');
}
