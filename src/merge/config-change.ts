/**
 * The SF Manager's config pull requests. A person approved their content in the SF Manager, so no model judges them: the
 * pass merges them itself once the merge gate is open and no coding run of the repository is active.
 */
import { diffArrays } from 'diff';
import { hash } from '../state/identity.js';
import { reconstruct } from '../state/reconstruct.js';
import type { Snapshot } from '../types.js';
import type { Config } from '../config/index.js';
import { configBranch, type ConfigPullRequest, type MergeFacts } from './contract.js';
import { mergeGate } from './gate.js';
import type { MergeManager } from './manager.js';
import { behind, blockedLabel, factsKey, passingStates, type Work } from './shared.js';

const conflictHint = 'Der Branch hat Konflikte mit der Basis. Die Factory löst sie nicht auf; bitte im SF Manager eine neue Änderung vorbereiten.';

/** The merge gate, and every check passed: no review judges the check of an external app here, so it gates like any other. */
const closedGate = (f: MergeFacts, config: Config) => mergeGate(f, config) ??
  (f.checks.every(c => passingStates.has(c.state)) ? null : 'Mindestens eine weitere Prüfung ist offen oder fehlgeschlagen.');

/** The details of a config pull request of the SF Manager's own bot that changes the config file alone; null for anything else. */
async function configPullRequest(this: MergeManager, f: MergeFacts): Promise<ConfigPullRequest | null> {
  const path = this.options.configPath;
  if (!path || this.options.ownedOnly || !this.api.configPullRequest || f.state !== 'open' || !f.sameRepository || !configBranch.test(f.headBranch)) return null;
  const pr = await this.api.configPullRequest(f, path);
  const ownBot = pr.author.endsWith('[bot]') && pr.author !== 'github-actions[bot]' && this.config.manager.trustedActors.includes(pr.author);
  const configOnly = pr.files.length === 1 && pr.files[0]!.path === path && pr.files[0]!.status === 'modified';
  return ownBot && configOnly && pr.defaultBranch === f.baseBranch && pr.head === f.head ? pr : null;
}

/**
 * Whether the branch holds only its first commit and base updates of the Factory on top: a merge commit pushed and authored
 * by a trusted account, whose first parent is a head the journal holds a branch update for.
 */
function onlyBaseUpdates(this: MergeManager, f: MergeFacts, { commits, pushes }: ConfigPullRequest): boolean {
  // GitHub lists at most 100 per page: a longer branch is never a config change with base updates worth verifying.
  if (!commits.length || commits.length >= 100) return false;
  const trusted = this.config.manager.trustedActors;
  const updated = new Set(this.events(f).flatMap(e => e.data.type === 'branch_update' ? [e.data.head] : []));
  const own = new Set(commits.map(c => c.sha));
  const first = commits.filter(c => c.parents.length === 1 && !own.has(c.parents[0]!));
  if (first.length !== 1 || first[0] !== commits[0]) return false;
  let head = first[0]!.sha;
  for (let i = 1; i < commits.length; i++) {
    const next = commits.find(c => c.parents.length === 2 && c.parents[0] === head && !own.has(c.parents[1]!));
    if (!next || !updated.has(head) || !trusted.includes(next.author) || !pushes.some(p => p.after === next.sha && trusted.includes(p.actor))) return false;
    head = next.sha;
  }
  return head === f.head;
}

/** The replaced line ranges that turn `from` into `to`, in line numbers of `from`. */
function edits(from: string[], to: string[]) {
  const list: { start: number; end: number; lines: string[] }[] = [];
  let at = 0, open: (typeof list)[number] | undefined;
  for (const part of diffArrays(from, to)) {
    if (!part.added && !part.removed) { at += part.value.length; open = undefined; continue; }
    if (!open) list.push(open = { start: at, end: at, lines: [] });
    if (part.removed) { at += part.value.length; open.end = at; } else open.lines.push(...part.value);
  }
  return list;
}

/** `base` with the change from `before` to `changed` at its own place; null when both changed the same or adjacent lines. */
function appliedOn(before: string, changed: string, base: string): string | null {
  const [from, to, other] = [before, changed, base].map(text => text.split(/(?<=\n)/));
  const approved = edits(from!, to!), others = edits(from!, other!);
  if (approved.some(a => others.some(b => a.start <= b.end && b.start <= a.end))) return null;
  const merged = [...from!];
  // From the end, so the line numbers of the edits still to apply stay valid.
  for (const e of [...approved, ...others].sort((a, b) => b.start - a.start)) merged.splice(e.start, e.end - e.start, ...e.lines);
  return merged.join('');
}

/**
 * Why the branch does not hold the change the SF Manager's bot pushed; null when it does. The pull request stays the bot's
 * when someone else replaces its commit, and the author of a commit is free text: the account that pushed it counts. A
 * merge commit can carry any content, so the config file at the head must be exactly that first commit's change, at its
 * place, on the base the head contains; the pull request changes no other file.
 */
function branchProblem(this: MergeManager, f: MergeFacts, pr: ConfigPullRequest): string | null {
  if (!onlyBaseUpdates.call(this, f, pr)) return 'Der Branch enthält neben dem ersten Commit weitere Commits, die keine Basis-Aktualisierung der Factory sind; die Factory mergt ihn nicht automatisch.';
  const first = pr.commits[0]!.sha;
  if (!pr.pushes.some(p => p.after === first && p.actor === pr.author)) return 'Für den ersten Commit ist kein Push des SF-Manager-Bots belegt; die Factory mergt ihn nicht automatisch.';
  const c = pr.contents;
  if (f.head !== first && (!c || appliedOn(c.before, c.first, c.base) !== c.head))
    return 'Die Config-Datei enthält nicht genau die Änderung des ersten Commits auf der Basis; die Factory mergt den PR nicht automatisch. Bitte im SF Manager eine neue Änderung vorbereiten.';
  return null;
}

/** A coding run or rework of the repository is active; a task that only waits for its pull request has none. */
function codingActive(this: MergeManager, snapshot: Snapshot): boolean {
  return reconstruct(snapshot, this.config).some(t => t.executions.some(e => e.active));
}

/** The config step of the merge pass; true when the pull request is a config pull request and therefore done for this pass. */
export async function configStep(this: MergeManager, { f, number, snapshot, pass, at }: Work): Promise<boolean> {
  const pr = await configPullRequest.call(this, f);
  if (!pr) return false;
  const { report } = pass;
  const stay = async (step: 'stopped' | 'waiting' | 'gate', why: string) => { this.note(number, step, why); await this.explain(f, why); return true; };
  at.phase = 'Config-PR prüfen';
  const problem = branchProblem.call(this, f, pr);
  if (problem) return stay('stopped', problem);
  const conflict = async () => {
    this.note(number, 'conflict', conflictHint);
    await this.event(f, 'merge-config-conflict', { type: 'merge_status', head: f.head, base: f.base, reason: conflictHint }, `**Noch kein Merge.** ${conflictHint}`);
  };
  if (f.mergeState === 'DIRTY') { await conflict(); return true; }
  const busy = 'Im Repository läuft noch ein Coding-Lauf oder eine Nacharbeit; der Config-PR wartet bis zu dessen Ende.';
  if (codingActive.call(this, snapshot)) return stay('waiting', busy);
  if (this.config.merge.updateBranch && behind(f, this.config) && !f.draft && !blockedLabel(f) && !f.unresolvedThreads.length &&
    !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(f.reviewDecision ?? '')) {
    at.phase = 'Branch-Aktualisierung';
    this.note(number, 'branch-update', 'Branch wird auf die aktuelle Basis gebracht.');
    if (await this.updateBranch(f, snapshot, undefined, false, 'Der Branch wurde auf die aktuelle Basis gebracht; der Merge folgt nach den Prüfungen.', conflict)) report.updated++;
    return true;
  }
  const gate = closedGate(f, this.config);
  if (gate) return stay('gate', gate);
  if (report.merged >= this.config.merge.maxActionsPerRun) {
    this.waitedForBudget.add(number);
    this.note(number, 'waiting', 'Merge folgt im nächsten Durchlauf gegen die neue Basis (Merge-Kontingent dieses Durchlaufs ausgeschöpft).'); return true;
  }
  // Read everything again right before the merge; a change waits for the next pass.
  at.phase = 'Stand vor dem Merge prüfen';
  const live = await this.read(number);
  const still = await configPullRequest.call(this, live);
  if (!this.tasks?.snapshot) return stay('waiting', 'Die aktiven Läufe lassen sich vor dem Merge nicht neu lesen; die Factory mergt nicht.');
  // As the Manager reads it: the temporal engine has no legacy workflow runs to list.
  const current = { ...await this.tasks.snapshot(this.config.execution.engine === 'temporal' ? null : this.config.manager.workflow), runtimeExecutions: snapshot.runtimeExecutions };
  if (codingActive.call(this, current)) return stay('waiting', busy);
  if (!still || branchProblem.call(this, live, still) || closedGate(live, this.config) ||
    hash(factsKey(live)) !== hash(factsKey(f))) return stay('waiting', 'Der Stand des PR hat sich vor dem Merge geändert; der nächste Durchlauf prüft erneut.');
  at.phase = 'GitHub-Merge';
  this.note(number, 'merging');
  // A config change is one commit for the base, whatever merge.method says.
  const sha = await this.api.merge(number, f.head, 'squash'); report.merged++;
  this.note(number, 'merged');
  await this.event(live, `merge-completed:${f.head}`, { type: 'merge_completed', prNumber: number, head: f.head, mergeSha: sha },
    `**Gemergt.** Config-Änderung aus dem SF Manager, ohne KI-Review: \`${sha}\`.`);
  return true;
}
