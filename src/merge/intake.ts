import { hash } from '../state/identity.js';
import { stackBranch, stackBranchOrigin, stackOf } from '../state/stack.js';
import type { MergeFacts } from './contract.js';
import { dependencies } from '../state/lifecycle.js';
import type { MergeManager } from './manager.js';
import type { Work, Intake } from './shared.js';

/**
 * `Depends on: #n` in the pull request text: why the pull request must wait for a predecessor (or a person must look), or
 * null when every predecessor is done (PR merged, issue closed). Cycles block like a predecessor closed without merge.
 */
export async function predecessors(this: MergeManager, f: MergeFacts): Promise<{ step: 'waiting' | 'handover'; detail: string } | null> {
  const direct = dependencies(f.body);
  if (!direct.length || !this.api.predecessor) return null;
  const lookup = this.api.predecessor.bind(this.api), known = new Map<number, Awaited<ReturnType<typeof lookup>>>();
  const get = async (n: number) => { if (!known.has(n)) known.set(n, await lookup(n)); return known.get(n)!; };
  // A cycle runs back to this pull request through open predecessors only; done ones never wait.
  const visited = new Set<number>();
  const walk = async (n: number, path: number[]): Promise<number[] | null> => {
    if (n === f.number) return [...path, n];
    if (visited.has(n) || path.length > 50) return null;
    visited.add(n);
    const p = await get(n);
    if (!p || p.state !== 'open') return null;
    for (const next of dependencies(p.body)) { const found = await walk(next, [...path, n]); if (found) return found; }
    return null;
  };
  for (const n of direct) {
    const cycle = await walk(n, [f.number]);
    if (cycle) return { step: 'handover', detail: `Zyklus bei \`Depends on:\` erkannt (${cycle.map(x => `#${x}`).join(' → ')}); der PR bleibt blockiert, bis ein Mensch den Zyklus auflöst.` };
  }
  const infos = await Promise.all(direct.map(async n => [n, await get(n)] as const));
  const abandoned = infos.find(([, p]) => p?.kind === 'pr' && p.state === 'closed' && !p.merged);
  if (abandoned) return { step: 'handover', detail: `Vorgänger #${abandoned[0]} ohne Merge geschlossen; der PR bleibt blockiert, bis ein Mensch entscheidet.` };
  const open = infos.filter(([, p]) => !p || p.state === 'open').map(([n]) => n);
  return open.length ? { step: 'waiting', detail: `Wartet auf Vorgänger ${open.map(n => `#${n}`).join(', ')}` } : null;
}
/** Ownership, stack, predecessors, conflict and the state of the attempt that published the pull request, before anything is read of its change. */
export async function intake(this: MergeManager, c: Work): Promise<Intake | null> {
  const { f, number, snapshot, at } = c;
  const ownership = this.ownership(f, snapshot), owner = ownership?.task;
  // Stacks (state/stack.ts): a part goes into its stack branch only, and nothing else goes into a stack branch.
  const stackOrigin = stackBranchOrigin(f.baseBranch), member = owner ? stackOf(owner) : null;
  if (member ? stackOrigin !== member.origin : stackOrigin !== null) {
    const why = member ? `Die Aufgabe #${owner!.number} ist Teil des Stacks von #${member.origin}: sie geht nur über den Stack-Branch \`${stackBranch(member.origin)}\` und den gemeinsamen Stack-PR nach ${snapshot.defaultBranch || 'main'}, nie einzeln. Die Factory mergt diesen PR nicht.`
      : `Der PR zielt auf den Stack-Branch \`${f.baseBranch}\`, gehört aber zu keinem Teil dieses Stacks. Die Factory mergt ihn nicht.`;
    this.note(number, 'stopped', why); await this.explain(f, why); return null;
  }
  // Predecessors first: no review, no risk assessment and no merge while one is open (a person gets a closed or cyclic one).
  at.phase = 'Vorgänger prüfen';
  const predecessor = await this.predecessors(f);
  if (predecessor) {
    this.note(number, predecessor.step, predecessor.detail);
    if (predecessor.step === 'handover') {
      await this.event(f, `merge-handover:${hash({ protocol: 'sf-merge-depends-v1', head: f.head, reason: predecessor.detail })}`, { type: 'merge_handover', prNumber: number, head: f.head, base: f.base, reviewKey: hash(predecessor.detail), decision: 'defer' });
      await this.needsHuman(f, true);
    } else await this.needsHuman(f, false);
    await this.explain(f, predecessor.detail); return null;
  }
  // A conflict is mechanical, so a Factory pull request of an open task gets its conflict rework whatever its state: draft,
  // failed validation, task harness:blocked or harness:failed, attempts used (software-factory#495). A person's lock on the
  // pull request (`sf:blocked`) still stops it; held-back GitHub folder files wait for the rework's new pull request.
  if (f.state === 'open' && f.sameRepository && f.mergeState === 'DIRTY' && ownership && !this.adoptedBy(f) && owner?.state === 'open' && !f.labels.includes('sf:blocked')) {
    at.phase = 'Merge-Konflikt behandeln';
    this.note(number, 'conflict');
    await this.conflict(f, snapshot, ownership, false); return null;
  }
  at.phase = 'GitHub-Zustand lesen';
  // The published head of a blocked run whose branch was repaired afterwards (its PR text describes that head).
  let revalidated: string | null = null;
  if (owner && (owner.state === 'closed' || owner.labels.includes('harness:blocked'))) { this.note(number, 'stopped', 'Die zugehörige Aufgabe wurde geschlossen oder blockiert.'); await this.explain(f, 'Die zugehörige Aufgabe wurde geschlossen oder blockiert.'); return null; }
  const adopted = this.adoptedBy(f);
  if (ownership && !adopted) {
    // A rework publishes on this pull request and its result is journaled only after the run: until then the pull
    // request's status still belongs to the earlier attempt while its head may already be the rework's, unvalidated commit.
    const pending = ownership.unjournaled ? 'running' : this.pendingRework(f, snapshot, ownership);
    if (pending === 'running') {
      const why = 'Eine Nacharbeit dieses PR läuft oder ihr Ergebnis ist noch nicht verbucht; Review und Merge folgen, sobald ihr Ergebnis vorliegt.';
      this.note(number, 'waiting', why); await this.explain(f, why); return null;
    }
    // Only a successful run whose independent validation passed is a merge candidate; a draft kept for review is not.
    // Exception (issue #188 step 6, concept 6.4): a blocked run whose branch people with write access repaired
    // afterwards. Its new head is validated again (validationWorkflow), must pass the required checks and gets a new
    // AI review, like any later commit on a successful run.
    const repaired = ownership.status === 'blocked' && !!ownership.publishedHead && f.head !== ownership.publishedHead;
    if (ownership.status !== 'success' && !repaired) { this.note(number, 'stopped', `Lauf mit Status ${ownership.status} veröffentlicht, nicht als erfolgreich validiert.`); await this.explain(f, `Der Lauf wurde mit Status ${ownership.status} veröffentlicht, nicht als erfolgreich validiert; die Factory mergt ihn nicht. Ein neuer Commit auf dem Branch (von jemandem mit Schreibrecht) wird erneut validiert und geprüft.`); return null; }
    if (repaired) revalidated = ownership.publishedHead;
    // A later rework that journaled no result for this pull request may still have moved its branch (its publication failed
    // after the branch update): any other head could be its unvalidated commit, also on top of a base update, so none is taken.
    if (ownership.publishedHead && f.head !== ownership.publishedHead && pending === 'unjournaled') {
      const refusal = 'Der Head entspricht nicht dem veröffentlichten, validierten Commit, und eine spätere Nacharbeit dieses PR hat kein Ergebnis für ihn verbucht; der Head könnte ihr nicht validierter Commit sein. Die Factory übernimmt ihn nicht.';
      this.note(number, 'stopped', refusal); await this.explain(f, refusal); return null;
    }
    // The published, validated commit or a base update the Factory itself requested; nothing pushed by others.
    // All attempts publish on one pull request, so its journal holds branch updates of earlier heads too: only an update of
    // the published head itself is the Factory's own commit on top of it.
    if (ownership.publishedHead && f.head !== ownership.publishedHead && (repaired || !this.events(f).some(e => e.data.type === 'branch_update' && e.data.head === ownership.publishedHead))) {
      at.phase = 'Nachträgliche Commits prüfen';
      const refusal = await this.laterCommits(f, ownership.publishedHead);
      if (refusal) { this.note(number, 'stopped', refusal); await this.explain(f, refusal); return null; }
    }
    if (f.draft && f.state === 'open' && this.api.ready && !f.labels.some(l => ['sf:blocked', 'harness:blocked'].includes(l))) {
      at.phase = 'Entwurf freigeben';
      await this.api.ready(number, f.head);
      this.note(number, 'checks', 'Entwurf zur Prüfung freigegeben.');
      // Carry on in this pass with the released pull request (checks, review, merge) instead of waiting for the next one.
      // Checks that restart on the release are still pending in the fresh facts, so the checks step waits for them.
      const fresh = await this.read(number);
      if (fresh.draft || fresh.state !== 'open' || fresh.head !== f.head) {
        await this.explain(f, 'Der validierte Entwurf wurde zur Prüfung freigegeben; Review und Merge folgen im nächsten Durchlauf.'); return null;
      }
      return { ownership, owner, adopted, revalidated, stackOrigin, f: fresh };
    }
  }
  return { ownership, owner, adopted, revalidated, stackOrigin };
}