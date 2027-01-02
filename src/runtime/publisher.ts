import { createHash } from 'node:crypto';
import type { Octokit } from '@octokit/rest';
import { z } from 'zod';
import { codingArtifactSchema, factoryWrapperContent, isGitHubFolderPath, protectedPathError, validateChanges, type CodingArtifact } from '../workers/coding.js';
import { heldBackBodyMarker, heldBackComment, heldBackId, type HeldBackFile } from '../merge/held-back.js';
import type { RunSnapshot } from './contract.js';
import type { EffectPort } from './effects.js';
import { hash } from '../state/identity.js';
import { bindValidation, type ValidationReport } from './validation-contract.js';
import { opsRework, replaceMarker, reworkOf } from './coding-context.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const objectReceipt = z.strictObject({ sha });
export const prReceipt = z.strictObject({ number: z.number().int().positive(), url: z.url(), head: sha });
const commentReceipt = z.strictObject({ id: z.number().int().positive() });
/** True when `ancestor` is reachable from `head`, so `head` only added commits on top of it. */
export async function containsCommit(api: Octokit, target: { owner: string; repo: string }, head: string, ancestor: string) {
  if (head === ancestor) return true;
  const { data } = await api.repos.compareCommits({ ...target, base: ancestor, head, per_page: 1 });
  return data.status === 'ahead' && data.merge_base_commit.sha === ancestor;
}
/** The author of commits published before the App identity was used; an interrupted publication keeps it. */
export const legacyCommitIdentity = { name: 'Software Factory', email: 'software-factory@users.noreply.github.com' };
/** The pull request title: the issue's title as admitted plus ` (#n)`, cut at a word boundary with "…" to GitHub's 256 characters. */
export function pullRequestTitle(issueTitle: string, issueNumber: number) {
  const suffix = ` (#${issueNumber})`, clean = issueTitle.replace(/\s+/g, ' ').trim() || 'Issue';
  if (clean.length + suffix.length <= 256) return clean + suffix;
  const room = 256 - suffix.length - 1, cut = clean.slice(0, room), space = cut.lastIndexOf(' ');
  return `${(clean[room] === ' ' || space <= 0 ? cut : cut.slice(0, space)).trimEnd()}…${suffix}`;
}
const missing = (error: unknown) => !!error && typeof error === 'object' && 'status' in error && error.status === 404;

/** Trusted broker only: validates artifacts and publishes API data, never executes target code. */
/** The run's tree equals the head of the continued pull request: nothing to publish; the run's own result still stands (#974). */
export class NoChangesOnContinuation extends Error { constructor() { super('NO_CHANGES'); } }
/**
 * Called once the run really changes something, before any commit, branch or pull request: with the npm packages the change adds
 * and the continued pull request. A rejection publishes nothing.
 */
export type PublicationGate = (change: { newPackages: string[]; pullRequest: number | null }) => Promise<void>;
/** The names of the dependencies a package.json declares; none where it is not valid JSON. */
function packagesOf(base64: string): string[] {
  try {
    const json = JSON.parse(Buffer.from(base64, 'base64').toString('utf8')) as Record<string, unknown>;
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap(k => Object.keys(json[k] ?? {}));
  } catch { return []; }
}
export class RuntimeCodingPublisher {
  constructor(private api: Octokit, private effects: EffectPort, private authorize: () => Promise<unknown>, private trustedActors: string[],
    /** Named in the commit and title; Codex runs keep their text unchanged. */
    private agent: 'codex' | 'claude' = 'codex',
    /** Author and committer of the published commit: the App's bot user where the broker resolved it. */
    private identity: { name: string; email: string } = legacyCommitIdentity,
    /** The draft PR receipt of an earlier attempt, from the broker's effect records; null where it published none. */
    private previousPublication: (executionId: string) => Promise<{ number: number; head: string } | null> = async () => null,
    /** The head of the earlier attempt's branch this execution's worker continued (its stored rework context); null where none was resolved. */
    private continuedHead: (executionId: string, previousId: string) => Promise<string | null> = async () => null) {}
  async publish(snapshot: RunSnapshot, source: unknown, createdAt: string, validation?: ValidationReport, gate?: PublicationGate) {
    const artifact: CodingArtifact = codingArtifactSchema.parse(source), input = snapshot.admission.input;
    if (input.worker !== 'codex' || artifact.baseSha !== snapshot.baseSha || artifact.result.executionId !== input.executionId ||
      artifact.result.taskVersion !== snapshot.specHash || artifact.result.taskId !== `github:${snapshot.repository}#${input.issueNumber}` ||
      (!snapshot.validationPlan && artifact.result.status !== 'success') || !['success', 'blocked'].includes(artifact.result.status) || !artifact.changes.length) throw new Error('UNRELATED_OR_UNSUCCESSFUL_ARTIFACT');
    if (snapshot.validationPlan) {
      if (!validation) throw new Error('VALIDATION_REPORT_REQUIRED');
      bindValidation(validation, artifact, snapshot.validationPlan);
    }
    validateChanges(artifact); z.iso.datetime().parse(createdAt);
    if (snapshot.allowedPaths && artifact.changes.some(c => !snapshot.allowedPaths!.includes(c.path))) throw new Error('ARTIFACT_OUTSIDE_RUNTIME_SCOPE');
    const [owner, repo] = snapshot.repository.split('/') as [string, string], target = { owner, repo };
    const live = (await this.api.repos.get(target)).data;
    if (live.id !== snapshot.repositoryId) throw new Error('REPOSITORY_ID_MISMATCH');
    // Executions admitted before the issue title was recorded finish with the earlier naming: own branch, own pull request.
    const legacy = !input.title;
    const baseBranch = snapshot.baseRef ?? live.default_branch;
    // A rework continues the open pull request of the attempt it follows: same branch, the earlier head as parent.
    const previousId = reworkOf(input);
    // An ops run that reports `Replace:` replaces the pull request: its complete change is one commit on a new branch from the base.
    // The decision and the replaced number come from the earlier attempt's receipt alone, so a retry after the old pull request
    // was closed decides the same (same body, same effect payloads); only the closing effect asks whether it is still open.
    // A `Replace:` that does not change the tree against the replaced pull request is ordinary rework on that pull request (decided below).
    const replacing = !legacy && !!previousId && opsRework(input) && artifact.result.summary.trimStart().startsWith(replaceMarker);
    let replaced = replacing ? await this.previousPublication(previousId!) : null;
    let continued: Awaited<ReturnType<RuntimeCodingPublisher['continuation']>> = null;
    let branch = `sf/issue-${input.issueNumber}/${input.executionId}`;
    const authorize = async () => {
      await this.authorize();
      const head = (await this.api.git.getRef({ ...target, ref: `heads/${baseBranch}` })).data.object.sha;
      // The default branch may move forward (see RuntimeController); a frozen base ref and a rewritten branch may not.
      if (head !== snapshot.baseSha && (snapshot.baseRef || !await containsCommit(this.api, target, head, snapshot.baseSha))) throw new Error('BASE_MOVED');
    };
    await authorize();
    // Blobs, the tree and the commit are content-addressed objects that no ref names yet: creating them changes nothing
    // anyone sees. They rely on the authorization above; every ref, pull request and comment below authorizes again.
    // Authorizing before each of them cost about ten GitHub requests per changed file (software-factory#93).
    const objects = async () => {};
    const parent = (await this.api.git.getCommit({ ...target, commit_sha: snapshot.baseSha })).data;
    const entries = (await this.api.git.getTree({ ...target, tree_sha: parent.tree.sha, recursive: '1' })).data;
    if (entries.truncated) throw new Error('BASE_TREE_TRUNCATED');
    // GitHub folder files never reach a branch here: they are held back until a person approves them (#320, merge/held-back.ts).
    const held: HeldBackFile[] = artifact.changes.filter(c => isGitHubFolderPath(c.path)).map(c => ({ path: c.path, mode: c.mode, content: c.content }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const heldBase = new Map<string, string | null>();
    for (const file of held) {
      const previous = entries.tree.find(e => e.path === file.path);
      if (previous && (previous.type !== 'blob' || !previous.sha)) throw new Error('NON_REGULAR_BASE_FILE');
      if (!previous && file.content === null) throw new Error('DELETE_MISSING_FILE');
      const content = previous ? (await this.api.git.getBlob({ ...target, file_sha: previous.sha! })).data.content.replaceAll('\n', '') : null;
      // Removing or rewriting a Factory wrapper is a rollout of the SF Manager, never a coding run.
      if (content !== null && factoryWrapperContent.test(Buffer.from(content, 'base64').toString('utf8'))) throw new Error(protectedPathError(file.path));
      heldBase.set(file.path, content);
    }
    const tree: { path: string; mode: '100644' | '100755'; type: 'blob'; sha: string | null }[] = [];
    for (const change of artifact.changes.filter(c => !isGitHubFolderPath(c.path)).sort((a, b) => a.path.localeCompare(b.path))) {
      const parts = change.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const ancestor = entries.tree.find(e => e.path === parts.slice(0, i).join('/'));
        if (ancestor && ancestor.type !== 'tree') throw new Error('NON_DIRECTORY_BASE_ANCESTOR');
      }
      const previous = entries.tree.find(e => e.path === change.path);
      if (previous && (previous.type !== 'blob' || !['100644', '100755'].includes(previous.mode ?? ''))) throw new Error('NON_REGULAR_BASE_FILE');
      let blob: string | null = null;
      if (change.content === null) { if (!previous) throw new Error('DELETE_MISSING_FILE'); }
      else {
        const bytes = Buffer.from(change.content, 'base64'), expected = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        const receipt = await this.effects.perform({ key: `blob:${expected}`, payload: { sha: expected }, authorize: objects,
          contentAddressed: true, validate: objectReceipt.parse,
          reconcile: async () => { try { const value = (await this.api.git.getBlob({ ...target, file_sha: expected })).data;
            if (value.sha !== expected || Buffer.from(value.content.replaceAll('\n', ''), 'base64').compare(bytes)) throw new Error('BLOB_CONFLICT'); return { sha: expected };
          } catch (error) { if (missing(error)) return null; throw error; } },
          apply: async () => { const value = (await this.api.git.createBlob({ ...target, content: change.content!, encoding: 'base64' })).data;
            if (value.sha !== expected) throw new Error('BLOB_CONFLICT'); return { sha: value.sha }; } });
        blob = receipt.sha;
      }
      tree.push({ path: change.path, mode: change.mode, type: 'blob', sha: blob });
    }
    // Only held-back files: the commit keeps the base tree, so the pull request exists to carry them (and their approval).
    const newTree = !tree.length && held.length ? { sha: parent.tree.sha } : await this.effects.perform({ key: 'tree', payload: { base: parent.tree.sha, tree }, authorize: objects, contentAddressed: true,
      validate: objectReceipt.parse, reconcile: async () => null,
      apply: async () => ({ sha: (await this.api.git.createTree({ ...target, base_tree: parent.tree.sha, tree })).data.sha }) });
    if (newTree.sha === parent.tree.sha && !held.length) throw new Error('NO_CHANGES');
    // The earlier head's tree is what a continuation (or a replacement) must change; an equal tree is no change at all.
    const treeOf = async (sha: string) => (await this.api.git.getCommit({ ...target, commit_sha: sha })).data.tree.sha;
    if (replaced && !held.length && await treeOf(replaced.head) === newTree.sha) replaced = null;
    if (!legacy && previousId && !replaced) {
      continued = await this.continuation(target, snapshot, previousId, baseBranch);
      if (continued) {
        if (!held.length && await treeOf(continued.head) === newTree.sha) throw new NoChangesOnContinuation();
        branch = continued.branch;
      }
    }
    if (gate) {
      // A package the base or the continued pull request already has is not new.
      const head = (continued ?? replaced)?.head, newPackages = new Set<string>();
      for (const change of artifact.changes.filter(c => c.content !== null && /(^|\/)package\.json$/.test(c.path))) {
        const previous = entries.tree.find(e => e.path === change.path);
        const known = new Set(previous ? packagesOf((await this.api.git.getBlob({ ...target, file_sha: previous.sha! })).data.content) : []);
        if (head) try {
          const { data } = await this.api.repos.getContent({ ...target, path: change.path, ref: head });
          if ('content' in data) for (const name of packagesOf(data.content)) known.add(name);
        } catch (error) { if (!missing(error)) throw error; }
        for (const name of packagesOf(change.content!)) if (!known.has(name)) newPackages.add(name);
      }
      await gate({ newPackages: [...newPackages], pullRequest: continued?.number ?? null });
    }
    const agentName = this.agent === 'claude' ? 'Claude' : 'Codex';
    const fingerprint = hash(artifact), message = `Implement #${input.issueNumber} with ${agentName}\n\nSF execution: ${input.executionId}\nBinding: ${hash(snapshot)}\nArtifact: ${fingerprint}`;
    // Explicit immutable author/committer dates make retries content-addressed, even after a lost response.
    const commitWith = (who: { name: string; email: string }) => {
      const identity = { ...who, date: createdAt };
      const commitInput = { message, tree: newTree.sha, parents: continued?.parents ?? [snapshot.baseSha], author: identity, committer: identity };
      return this.effects.perform({ key: 'commit', payload: commitInput, authorize: objects, contentAddressed: true,
        validate: objectReceipt.parse, reconcile: async () => null,
        apply: async () => ({ sha: (await this.api.git.createCommit({ ...target, ...commitInput })).data.sha }) });
    };
    // A publication that recorded its commit under the earlier identity before a broker update finishes with that one.
    const commit = await commitWith(this.identity).catch(error => {
      if (error instanceof Error && error.message === 'EFFECT_PAYLOAD_CONFLICT' && this.identity !== legacyCommitIdentity) return commitWith(legacyCommitIdentity);
      throw error;
    });
    const heldData = held.length ? { version: 1 as const, id: heldBackId(held), head: commit.sha, files: held } : null;
    // Rendered before any ref exists: a change too large to show for approval publishes nothing (HELD_BACK_TOO_LARGE).
    const heldText = heldData ? heldBackComment(heldData, heldBase) : null;
    // The branch the publication ends on: the run's commit, or (a base merge moved the branch meanwhile) its merge into the new head.
    let tip = commit.sha;
    if (continued) tip = (await this.effects.perform({ key: 'branch', payload: { branch, sha: commit.sha, from: continued.head }, authorize, validate: objectReceipt.parse,
      // A compare and swap that is never forced: the branch moves only from the head this attempt continued. Repeating it is harmless.
      // The one exception is a branch that moved only because the base was merged into it: the commit then goes on top of it.
      contentAddressed: true,
      reconcile: async () => {
        const current = (await this.api.git.getRef({ ...target, ref: `heads/${branch}` })).data.object.sha;
        if (current === commit.sha) return { sha: current };
        if (current === continued.head) return null;
        if ((await this.api.git.getCommit({ ...target, commit_sha: current })).data.parents.some(p => p.sha === commit.sha)) return { sha: current };
        if (!await this.movedByBaseMerge(target, baseBranch, continued.head, current)) throw new Error('EXECUTION_BRANCH_MOVED');
        return null;
      },
      apply: async () => {
        const current = (await this.api.git.getRef({ ...target, ref: `heads/${branch}` })).data.object.sha;
        if (current !== continued.head) {
          if (!await this.movedByBaseMerge(target, baseBranch, continued.head, current)) throw new Error('EXECUTION_BRANCH_MOVED');
          try {
            const merged = await this.api.repos.merge({ ...target, base: branch, head: commit.sha, commit_message: `Merge SF execution ${input.executionId} into ${branch}` });
            return { sha: (merged.status as number) === 204 ? current : merged.data.sha };
          } catch (error) { if (error && typeof error === 'object' && 'status' in error && error.status === 409) throw new Error('EXECUTION_BRANCH_MOVED', { cause: error }); throw error; }
        }
        try { return { sha: (await this.api.git.updateRef({ ...target, ref: `heads/${branch}`, sha: commit.sha, force: false })).data.object.sha }; }
        catch (error) { if (error && typeof error === 'object' && 'status' in error && error.status === 422) throw new Error('EXECUTION_BRANCH_MOVED', { cause: error }); throw error; }
      } })).sha;
    else await this.effects.perform({ key: 'branch', payload: { branch, sha: commit.sha }, authorize, validate: objectReceipt.parse,
      reconcile: async () => { try { const existing = (await this.api.git.getRef({ ...target, ref: `heads/${branch}` })).data;
        if (existing.object.sha !== commit.sha) throw new Error('EXECUTION_BRANCH_CONFLICT'); return { sha: existing.object.sha };
      } catch (error) { if (missing(error)) return null; throw error; } },
      apply: async () => { const value = (await this.api.git.createRef({ ...target, ref: `refs/heads/${branch}`, sha: commit.sha })).data;
        if (value.object.sha !== commit.sha) throw new Error('EXECUTION_BRANCH_CONFLICT'); return { sha: value.object.sha }; } });
    const marker = `<!-- sf-publication:${snapshot.repositoryId}:${input.executionId}:${hash(snapshot)}:${fingerprint} -->`;
    const summary = artifact.result.summary.replaceAll('@', '＠').replaceAll('<', '&lt;').replaceAll('>', '&gt;').split('\n').map(line => `> ${line}`).join('\n');
    const validationText = validation ? `\n\nOriginal model status: **${artifact.result.status}**\nIndependent automated validation: **${validation.status}**\n${validation.checks.map(c => `- ${c.name}: ${c.status}`).join('\n')}\n\nValidation run: https://github.com/${snapshot.repository}/actions/runs/${validation.workflowRunId}\nValidation digest: ${hash(validation)}\nPassing automated checks does not verify manual acceptance criteria.` : '';
    const heldNote = heldData ? `\n\n**Held back:** ${heldData.files.length} file(s) under \`.github/\` are not on this branch yet; they are pushed only after a person approves them (see the comment "Ausstehende Änderungen im GitHub-Ordner").\n${heldBackBodyMarker(heldData.id)}` : '';
    const replaceNote = replaced ? `Replaces #${replaced.number}: the ops run published its complete change as one commit on a new branch from the base.\n\n` : '';
    const body = `Closes #${input.issueNumber}\n\n${replaceNote}${summary}${validationText}${heldNote}\n\n${marker}\n\nReview changes and required checks before merging.`;
    const review = validation && (artifact.result.status !== 'success' || validation.status !== 'passed');
    // The validation result stays in the body; the title names the change.
    const title = legacy ? `${review ? 'Review' : 'Implement'} #${input.issueNumber} with ${agentName}` : pullRequestTitle(input.title!, input.issueNumber);
    const pr: z.infer<typeof prReceipt> = continued ? await this.effects.perform({ key: 'draft-pr', payload: { baseBranch, branch, head: tip, title, body, number: continued.number }, authorize,
      validate: prReceipt.parse, contentAddressed: true,
      reconcile: async () => {
        const value = (await this.api.pulls.get({ ...target, pull_number: continued.number })).data;
        if (value.state !== 'open' || value.merged_at || value.head.ref !== branch || !this.trustedActors.includes(value.user?.login ?? '')) throw new Error('EXECUTION_PR_CONFLICT');
        return value.title === title && value.body === body ? { number: value.number, url: value.html_url, head: tip } : null;
      },
      apply: async () => {
        const value = (await this.api.pulls.update({ ...target, pull_number: continued.number, title, body })).data;
        return { number: value.number, url: value.html_url, head: tip };
      } }) : await this.effects.perform({ key: 'draft-pr', payload: { baseBranch, branch, head: commit.sha, title, body, draft: true }, authorize,
      validate: prReceipt.parse, reconcile: async () => {
        const prs = await this.api.paginate(this.api.pulls.list, { ...target, state: 'all', head: `${owner}:${branch}`, base: baseBranch, per_page: 100 });
        if (prs.length > 1) throw new Error('MULTIPLE_EXECUTION_PRS');
        const value = prs[0]; if (!value) return null;
        if (value.head.sha !== commit.sha || value.body !== body || value.title !== title || !value.draft || value.state !== 'open' || value.merged_at ||
          !this.trustedActors.includes(value.user?.login ?? '')) throw new Error('EXECUTION_PR_CONFLICT');
        return { number: value.number, url: value.html_url, head: value.head.sha };
      }, apply: async () => {
        const value = (await this.api.pulls.create({ ...target, base: baseBranch, head: branch, title, body, draft: true })).data;
        if (value.head.sha !== commit.sha || !value.draft) throw new Error('EXECUTION_PR_CONFLICT');
        return { number: value.number, url: value.html_url, head: value.head.sha };
      } });
    // A rework replaces the pull request of the attempt it continues, so the task keeps exactly one open draft.
    if (legacy && previousId) await this.effects.perform({ key: 'supersede-pr', payload: { previous: previousId, by: pr.number }, authorize, contentAddressed: true,
      validate: z.strictObject({ closed: z.number().int().positive().array().max(10) }).parse, reconcile: async () => null,
      apply: async () => {
        const open = (await this.api.paginate(this.api.pulls.list, { ...target, state: 'open', head: `${owner}:sf/issue-${input.issueNumber}/${previousId}`, per_page: 100 }))
          .filter(p => p.number !== pr.number && this.trustedActors.includes(p.user?.login ?? '')).slice(0, 10);
        for (const old of open) {
          await this.api.issues.createComment({ ...target, issue_number: old.number, body: `Superseded by #${pr.number}: a further attempt that continues these changes after the failed validation.` });
          await this.api.pulls.update({ ...target, pull_number: old.number, state: 'closed' });
        }
        return { closed: open.map(p => p.number) };
      } });
    // The replaced pull request is closed only once the new one exists.
    if (replaced) await this.effects.perform({ key: 'replace-pr', payload: { replaced: replaced.number, by: pr.number }, authorize, contentAddressed: true,
      validate: z.strictObject({ closed: z.number().int().positive() }).parse, reconcile: async () => null,
      apply: async () => {
        const old = (await this.api.pulls.get({ ...target, pull_number: replaced.number })).data;
        if (old.state === 'open' && this.trustedActors.includes(old.user?.login ?? '')) {
          await this.api.issues.createComment({ ...target, issue_number: old.number, body: `Replaced by #${pr.number}: the ops run published its complete change as one commit on a new branch from the base.` });
          await this.api.pulls.update({ ...target, pull_number: old.number, state: 'closed' });
        }
        return { closed: old.number };
      } });
    if (heldData && heldText) await this.effects.perform({ key: 'held-back-comment', payload: { pr: pr.number, id: heldData.id }, authorize,
      validate: commentReceipt.parse, reconcile: async () => {
        const matches = (await this.api.paginate(this.api.issues.listComments, { ...target, issue_number: pr.number, per_page: 100 }))
          .filter(c => c.body?.startsWith(heldBackBodyMarker(heldData.id)));
        if (matches.length > 1) throw new Error('MULTIPLE_HELD_BACK_COMMENTS');
        const value = matches[0]; if (!value) return null;
        if (value.body !== heldText || !this.trustedActors.includes(value.user?.login ?? '')) throw new Error('HELD_BACK_COMMENT_CONFLICT');
        return { id: value.id };
      }, apply: async () => ({ id: (await this.api.issues.createComment({ ...target, issue_number: pr.number, body: heldText })).data.id }) });
    const journal = `Draft PR: ${pr.url}\nHead: ${pr.head}\n${marker}`;
    await this.effects.perform({ key: 'publication-comment', payload: { issue: input.issueNumber, body: journal }, authorize,
      validate: commentReceipt.parse, reconcile: async () => {
        const matches = (await this.api.paginate(this.api.issues.listComments, { ...target, issue_number: input.issueNumber, per_page: 100 }))
          .filter(c => c.body?.includes(marker));
        if (matches.length > 1) throw new Error('MULTIPLE_PUBLICATION_COMMENTS');
        const value = matches[0]; if (!value) return null;
        if (value.body !== journal || !this.trustedActors.includes(value.user?.login ?? '')) throw new Error('PUBLICATION_COMMENT_CONFLICT');
        return { id: value.id };
      }, apply: async () => ({ id: (await this.api.issues.createComment({ ...target, issue_number: input.issueNumber, body: journal })).data.id }) });
    // What the ops audit log records about the publication (the receipt itself stays as it is).
    return Object.assign({}, pr, { audit: { branch, mode: replaced ? 'replaced' as const : continued ? 'continued' as const : 'opened' as const, replacedPullRequest: replaced?.number ?? null } });
  }
  /**
   * True when `current` is a merge commit of `head` and a commit of the base branch (the Factory's base update): the branch
   * moved only because the base was merged into it. Any other move (a foreign commit, a rewritten branch) is false.
   */
  private async movedByBaseMerge(target: { owner: string; repo: string }, baseBranch: string, head: string, current: string) {
    const { parents } = (await this.api.git.getCommit({ ...target, commit_sha: current })).data;
    if (parents.length !== 2 || parents[0]!.sha !== head) return false;
    const baseHead = (await this.api.git.getRef({ ...target, ref: `heads/${baseBranch}` })).data.object.sha;
    return containsCommit(this.api, target, baseHead, parents[1]!.sha);
  }
  /** The earlier attempt's open pull request, when this attempt may publish on its branch; null starts a branch of its own. */
  private async continuation(target: { owner: string; repo: string }, snapshot: RunSnapshot, previousId: string, baseBranch: string) {
    const receipt = await this.previousPublication(previousId);
    if (!receipt) return null;
    let value;
    try { value = (await this.api.pulls.get({ ...target, pull_number: receipt.number })).data; } catch (error) { if (missing(error)) return null; throw error; }
    if (value.state !== 'open' || value.merged_at || value.base.ref !== baseBranch || value.head.repo?.id !== snapshot.repositoryId ||
      !value.head.ref.startsWith(`sf/issue-${snapshot.admission.input.issueNumber}/`) || !this.trustedActors.includes(value.user?.login ?? '')) return null;
    // The branch may only move from the head the worker continued: the earlier attempt's commit, or what the branch held
    // when this attempt started (for example after the Factory merged the base into it).
    const head = await this.continuedHead(snapshot.admission.input.executionId, previousId) ?? receipt.head;
    // The commit's tree is the base plus the change; where the branch does not contain the base yet (it moved, for example a
    // merge conflict), the base becomes the second parent, so the pull request shows only the change and merges cleanly.
    const parents = await containsCommit(this.api, target, head, snapshot.baseSha) ? [head] : [head, snapshot.baseSha];
    return { number: value.number, branch: value.head.ref, head, parents };
  }
}
