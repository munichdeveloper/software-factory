import type { Snapshot } from '../types.js';
import { hash } from '../state/identity.js';
import type { MergeFacts } from './contract.js';
import type { MergeManager } from './manager.js';
import type { Ownership } from './shared.js';

/** How long a red base result is trusted: a re-run may turn the base green without a new base sha. */
export const baseRedTtlMs = 5 * 60_000;
/** Red check names of a base commit on the base branch, read once per repository, base sha and branch (a red result for at most 5 minutes). */
const baseRedCache = new Map<string, { at: number; red: Promise<Set<string>> }>();
/** Names of the checks that are red (failure) on the base commit of the base branch; an unreadable base counts as green. */
export function baseRed(this: MergeManager, base: string, branch?: string): Promise<Set<string>> {
  const id = `${this.api.repository.toLowerCase()}@${base}@${branch ?? ''}`;
  const now = Date.now();
  const hit = baseRedCache.get(id);
  if (hit && now - hit.at < baseRedTtlMs) return hit.red;
  const red = (this.api.baseChecks?.(base, branch) ?? Promise.resolve([])).then(list => new Set(list.filter(c => c.state === 'failure').map(c => c.name)), () => { baseRedCache.delete(id); return new Set<string>(); });
  baseRedCache.set(id, { at: now, red });
  if (baseRedCache.size > 50) baseRedCache.delete(baseRedCache.keys().next().value!);
  return red;
}
/**
 * Commits pushed onto a Factory pull request after it was published (a person fixed review findings, or updated the
 * branch). They are adopted when every one of them comes from an account that may write to the repository, which could
 * merge the pull request itself anyway: the new head then goes through the required checks, the validation workflow
 * and a fresh review like any other head. Returns why the head is refused, or null when it is adopted.
 */
export async function laterCommits(this: MergeManager, f: MergeFacts, publishedHead: string): Promise<string | null> {
  const refused = 'Der Head entspricht nicht dem veröffentlichten, validierten Commit; die Factory mergt keine fremden Änderungen.';
  if (!this.api.pushedSince) return refused;
  const authors = await this.api.pushedSince(publishedHead, f.head);
  if (!authors?.length) return `${refused} Der Head setzt den veröffentlichten Commit nicht fort (umgeschriebene Historie).`;
  const unique = [...new Set(authors)];
  const foreign = unique.filter(a => !this.config.manager.trustedActors.includes(a));
  if (foreign.length) this.intervene({ kind: 'foreign-commits', pullRequest: f.number, head: f.head, authors: foreign.map(a => a || 'unbekannt'), at: new Date().toISOString() });
  const trusted = await Promise.all(unique.map(a => !!a && (this.config.manager.trustedActors.includes(a) || this.api.canApprove(a))));
  const outsiders = unique.filter((_, i) => !trusted[i]).map(a => a || 'unbekannt');
  let who = unique.join(', ');
  if (outsiders.length) {
    // The author identity of a commit is free text (a Claude session commits as an unrelated public account); the account
    // that pushed the head is what GitHub authenticated. One extra request, only when the authors do not qualify.
    const pusher = await this.api.pusherOf?.(f.headBranch, f.head).catch(() => null) ?? null;
    if (!pusher || !(this.config.manager.trustedActors.includes(pusher) || await this.api.canApprove(pusher)))
      return `${refused} Nachträgliche Commits ohne Schreibrecht im Repository: ${outsiders.join(', ')} (gepusht von ${pusher ?? 'unbekannt'}).`;
    who = `${pusher} (Autoren: ${unique.map(a => a || 'unbekannt').join(', ')})`;
  }
  await this.dispatch(f, this.config.merge.validationWorkflow, f.headBranch, f.head);
  await this.explain(f, `Nachträgliche Commits von ${who} (Schreibrecht im Repository) werden übernommen: der neue Head durchläuft Pflichtprüfungen, Validierung und ein neues KI-Review.`);
  return null;
}
/** Merges the base into the branch (once per head and base), then dispatches the validation of the new head. */
export async function updateBranch(this: MergeManager, f: MergeFacts, snapshot: Snapshot, ownership: Ownership | undefined, adopted: boolean, done: string,
  onConflict: () => Promise<void> = () => this.conflict(f, snapshot, ownership, adopted)): Promise<boolean> {
  // A rework publishes on this branch and moves it only from the head it continued (compare and swap): updating the branch
  // meanwhile would make its publication fail (EXECUTION_BRANCH_MOVED). The update follows on the rework's new head.
  if (ownership && !adopted && this.reworkRunning(f, snapshot, ownership)) {
    const why = 'Eine Nacharbeit dieses PR läuft und veröffentlicht auf diesem Branch; die Branch-Aktualisierung folgt nach ihrer Veröffentlichung.';
    this.note(f.number, 'waiting', why); await this.explain(f, why); return false;
  }
  // The rework's intent may have been journaled after the snapshot of this pass was taken: read the task's journal again.
  if (ownership && !adopted && this.tasks?.comments) {
    const fresh = await this.tasks.comments(ownership.task.number);
    const live: Snapshot = { ...snapshot, comments: new Map(snapshot.comments).set(ownership.task.number, fresh) };
    if (this.reworkRunning(f, live, ownership)) {
      const why = 'Eine Nacharbeit dieses PR läuft und veröffentlicht auf diesem Branch; die Branch-Aktualisierung folgt nach ihrer Veröffentlichung.';
      this.note(f.number, 'waiting', why); await this.explain(f, why); return false;
    }
  }
  const key = `branch-update:${hash({ head: f.head, base: f.base })}`;
  if (this.events(f).some(e => e.key === key)) { await this.explain(f, 'Branch-Aktualisierung wurde bereits angefordert; GitHub-Status prüfen.'); return false; }
  await this.event(f, key, { type: 'branch_update', head: f.head, base: f.base });
  let head: string;
  try { head = await this.api.update(f.number, f.head); }
  catch (error) {
    if (!(error instanceof Error && error.message === 'MERGE_CONFLICT')) throw error;
    await onConflict(); return false;
  }
  const updated = await this.read(f.number);
  if (updated.head !== head) { await this.explain(updated, 'Branch wurde erneut verändert; keine Freigabe für den ungeprüften Stand.'); return true; }
  await this.dispatch(updated, this.config.merge.validationWorkflow, updated.headBranch, head);
  await this.explain(updated, done);
  return true;
}
/**
 * Starts `workflow` on `ref` once per commit. A workflow without a workflow_dispatch trigger on `ref` is skipped: GitHub
 * would refuse it with 422 in every pass, and the pull_request checks of the new head run without it (issue #195).
 */
export async function dispatch(this: MergeManager, f: MergeFacts, workflow: string | null, ref: string, sha: string) {
  if (!workflow) return;
  const key = `merge-ci:${hash({ workflow, ref, sha })}`;
  if (this.events(f).some(e => e.key === key)) return;
  if (!(await this.api.workflowAvailable(workflow, ref))) return;
  await this.api.dispatch(workflow, ref);
  await this.event(f, key, { type: 'workflow_dispatch', workflow, ref, sha });
}