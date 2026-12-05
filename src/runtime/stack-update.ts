import type { Octokit } from '@octokit/rest';
import type { StackUpdate } from './controller.js';

/**
 * Merges the default branch `base` into the stack branch `branch` (software-factory#368), as GitHub's branch update does
 * for a pull request that is behind. The merge brings the default branch's executor workflow along, and GitHub lets an
 * app change workflow files only with `workflows: write`, also through the merge API: `api` must be a token with
 * `contents: write` and `workflows: write`.
 *
 * 201: a merge commit was made; 204: the branch already contains the base; 409: a conflict. 403 and 422 (GitHub declined
 * the merge, for example for a missing permission) are a defined outcome as well, so the caller hands the stack over
 * instead of failing the start without a code.
 */
export async function mergeBaseIntoStack(api: Pick<Octokit, 'repos'>, target: { owner: string; repo: string }, branch: string, base: string): Promise<StackUpdate> {
  try {
    const merged = await api.repos.merge({ ...target, base: branch, head: base, commit_message: `Merge ${base} into ${branch}` });
    return merged.status === 201 ? 'updated' : 'current';
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
    if (status === 409) return 'conflict';
    if (status === 403 || status === 422) return 'refused';
    throw error;
  }
}
