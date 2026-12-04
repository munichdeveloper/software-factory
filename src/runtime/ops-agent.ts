import { createHash } from 'node:crypto';
import type { QueueStage } from '../manager/status.js';
import { needsHumanLabel } from '../merge/contract.js';
import type { Status } from '../types.js';
import { recordLlmCall, withLlmContext, type LlmTokens } from '../llm/analytics.js';
import { factoryPullRequest, type Incident, type IncidentModule, type IncidentResult, type IncidentStore } from './incidents.js';

/**
 * Ops agent (software-factory#438, part of #380). The proactive part of the Factory: no other module calls it. Every 15
 * minutes it looks through all registered repositories for stuck work. The search is deterministic (the queue view, the
 * merge pass state, sanity findings and the GitHub API; never a language model). For a stuck item with an approved action
 * it runs that action; for every other stuck item it opens an issue and does nothing else.
 *
 * The approved actions are a fixed list in this file (`approvedActions`). In this slice it is empty: every stuck item
 * becomes an issue. The action "resolve a merge conflict" (resolveConflict, run through a ConflictRunner on the pull
 * request's branch) is built but not approved until a runner on the coding executor exists; until then the merge pass
 * keeps its own conflict rework. The agent never merges, never approves and sets no approval label.
 */
export const opsIntervalMs = 15 * 60000;
/** An item whose state did not change for this long is stuck. */
export const stuckAfterMs = 2 * 3600000;
/** Limits of the action "resolve a merge conflict", fixed here and not in the task text. */
export const conflictRunLimits = { perHeadAndBase: 1, perPullRequestAndDay: 2, perRepositoryAndDay: 10 } as const;
/** At most this many new issues per day over all repositories; beyond it one collective issue lists the rest. */
export const maxIssuesPerDay = 10;
export const opsLabel = 'sf:ops';
export type OpsActionName = 'resolve-conflict';
/** The approved actions. Empty in this slice: the conflict run needs a runner on the coding executor first. */
export const approvedActions: readonly OpsActionName[] = [];
/** Start labels the agent never puts on an issue. */
export const forbiddenIssueLabels = ['harness:managed', 'harness:ready'] as const;
const dayMs = 86400000;
/** The mark of the agent's own issues: the stuck item (key), the state last written, and the repository it was found in. */
const marker = (key: string, state: string, source: string) => `<!-- sf:ops-agent key=${keyHash(key)} state=${state} source=${source} -->`;
const markerPattern = /<!-- sf:ops-agent key=([a-f0-9]{16}) state=([a-f0-9]{16}) source=([\w./-]+) -->/;
const keyHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);
const collectiveKey = 'collective';

/** The one fixed order the agent gives the coding executor for a merge conflict. */
export const conflictInstruction = 'Merge the current base branch into this branch. Resolve the conflicts so that both changes are kept. '
  + 'Regenerate generated files and lockfiles with the repository\'s own commands. Change nothing else.';

export type StuckKind = 'conflict' | 'needs-human' | 'failed' | 'blocked' | 'stalled' | 'sanity' | 'starts-refused' | 'reconcile-failing';
const kindOrder: StuckKind[] = ['conflict', 'needs-human', 'failed', 'blocked', 'sanity', 'starts-refused', 'reconcile-failing', 'stalled'];
const kindText: Record<StuckKind, string> = {
  conflict: 'Merge-Konflikt mit der Basis', 'needs-human': 'Übergabe an einen Menschen (sf:needs-human)', failed: 'Aufgabe fehlgeschlagen (harness:failed)',
  blocked: 'Aufgabe blockiert (harness:blocked)', stalled: 'Zustand seit mindestens 2 Stunden unverändert', sanity: 'Auffälligkeit der Sanity-Prüfung',
  'starts-refused': 'Starts des Repositories werden verweigert', 'reconcile-failing': 'Abgleich des Repositories schlägt fehl',
};
const nextStep: Record<StuckKind, string> = {
  conflict: 'Den Konflikt von Hand auflösen (Basis in den Branch mergen, Konflikte lösen, pushen); danach durchläuft der PR wieder Pflichtprüfungen, Validierung und Review.',
  'needs-human': 'Den Grund im Status des PR oder der Aufgabe lesen, die Blockade beheben und `sf:needs-human` entfernen.',
  failed: 'Die Fehlerursache im Status der Aufgabe prüfen; Aufgabentext überarbeiten oder das Label `harness:failed` nach der Korrektur entfernen.',
  blocked: 'Den Blockadegrund im Status der Aufgabe prüfen und beheben (Aufgabentext, Abhängigkeiten) oder das Label `harness:blocked` entfernen.',
  stalled: 'Prüfen, worauf der Stand wartet (Prüfungen, Runner, Review) und die Blockade lösen oder die Aufgabe abbrechen.',
  sanity: 'Die genannte Auffälligkeit prüfen; die Sanity-Prüfung schließt sie selbst, sobald die Ursache behoben ist.',
  'starts-refused': 'Den Verweigerungsgrund (Start-Grant, Runner, Abo-Limit, Installation) im Repository prüfen und beheben.',
  'reconcile-failing': 'Den Fehlercode im Broker-Log prüfen (Token, Installation, Konfiguration) und beheben.',
};

// ---------------- Observation: what the broker already has ----------------

export interface OpsTask { number: number; title: string; stage: QueueStage; status: Status; labels: string[]; since: string; reason: string | null; pullRequests: number[] }
export interface OpsPull {
  number: number; title: string; headBranch: string; head: string; base: string; baseBranch: string; draft: boolean; sameRepository: boolean;
  labels: string[]; mergeState: string; checks: { name: string; state: string }[];
  /** The step the merge pass last left it at and its own reason (the Factory's text), where it knows the pull request. */
  mergeStep: string | null; mergeDetail: string | null;
  /** Whether the pull request carries the adopt label (sf:automerge). */
  adopted: boolean;
}
export interface OpsFinding { key: string; kind: string; issueNumber: number | null; detail: string; firstSeen: string }
export interface OpsObservation {
  repository: string; repositoryId: number; tasks: OpsTask[]; pulls: OpsPull[]; findings: OpsFinding[];
  /** The last failed reconciliation of the repository, a fixed code. */
  failure: { reason: string; at: string } | null;
  /** workers.coding.maxCostUsd, the cost limit of a conflict run. */
  maxCostUsd: number | null;
}
export interface OpsIssue { number: number; title: string; body: string; url: string }
export interface OpsIssuePort {
  /** Open issues with the label sf:ops (the agent's own). */
  open(): Promise<OpsIssue[]>;
  create(title: string, body: string, labels: string[]): Promise<OpsIssue>;
  /** Replaces the text of the issue. */
  update(number: number, body: string): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  close(number: number): Promise<void>;
}
export interface ConflictRunRequest { repository: string; pullRequest: number; task: number | null; headBranch: string; head: string; baseBranch: string; base: string; instruction: string; maxCostUsd: number | null }
export interface ConflictRunUsage { provider: 'claude' | 'openai'; model: string; effort?: string | null; tokens: LlmTokens | null }
export type ConflictRunResult =
  | { status: 'pushed'; head: string; files: string[]; usage?: ConflictRunUsage[] }
  | { status: 'failed'; reason: string; files?: string[]; usage?: ConflictRunUsage[] };
/** Starts a conflict run through the coding executor on the branch of the pull request and waits for its end. */
export interface ConflictRunner { run(request: ConflictRunRequest): Promise<ConflictRunResult> }
export interface OpsRepository {
  repository: string; repositoryId: number;
  observe(): Promise<OpsObservation>;
  issues: OpsIssuePort;
  /** Absent where the broker cannot start coding runs: conflicts then become issues. */
  conflictRun?: ConflictRunner;
}

// ---------------- Detection ----------------

export interface Stuck {
  /** Stable identity: the same stuck item has the same key in every pass. */
  key: string; repository: string; scope: 'task' | 'pull-request' | 'repository';
  task: number | null; pullRequest: number | null; kinds: StuckKind[]; since: string;
  /** The Factory's own status or error reasons (fixed codes and its own texts). */
  reasons: string[]; title: string; pull?: OpsPull; maxCostUsd: number | null;
}
/** What the agent remembers between passes (in memory: a restart only delays a stall finding by up to 2 hours). */
export class StateTracker {
  private seen = new Map<string, { fingerprint: string; since: string }>();
  private active = new Set<string>();
  /** Since when `fingerprint` is unchanged under `key`. */
  since(key: string, fingerprint: string, now: Date): string {
    this.active.add(key);
    const known = this.seen.get(key);
    if (known && known.fingerprint === fingerprint) return known.since;
    this.seen.set(key, { fingerprint, since: now.toISOString() });
    return now.toISOString();
  }
  /** Forgets what the pass did not touch. */
  endPass() { for (const key of [...this.seen.keys()]) if (!this.active.has(key)) this.seen.delete(key); this.active.clear(); }
}

const waitsForPerson: ReadonlySet<QueueStage> = new Set(['awaiting-grant', 'awaiting-approval', 'awaiting-subscription-approval', 'closed']);
/** Stages in which a task is expected to change; a task that stays in one for 2 hours is stuck. awaiting-pr is judged through its pull request. */
const movingStages: ReadonlySet<QueueStage> = new Set(['starting', 'running', 'queued', 'retry', 'refused']);
const lineOf = (text: string, max = 200) => [...text].map(c => c < ' ' || c === String.fromCharCode(127) ? ' ' : c).join('').replace(/\s+/g, ' ').trim().slice(0, max);
const age = (since: string, now: Date) => now.getTime() - Date.parse(since);

/** The stuck items of one repository. Deterministic: data only, no model. */
export function detectStuck(obs: OpsObservation, tracker: StateTracker, now: Date, conflictsOwned = false): Stuck[] {
  const stuck = new Map<string, Stuck>();
  const add = (s: Omit<Stuck, 'key' | 'repository' | 'maxCostUsd'> & { key?: string }) => {
    const key = s.key ?? (s.scope === 'pull-request' ? `${obs.repository}#pr${s.pullRequest}` : s.scope === 'task' ? `${obs.repository}#${s.task}` : `${obs.repository}:${s.kinds[0]}`);
    const existing = stuck.get(key);
    if (!existing) { stuck.set(key, { ...s, key, repository: obs.repository, maxCostUsd: obs.maxCostUsd }); return; }
    existing.kinds = [...new Set([...existing.kinds, ...s.kinds])]; existing.reasons = [...new Set([...existing.reasons, ...s.reasons])];
    if (s.since < existing.since) existing.since = s.since;
    existing.task ??= s.task;
  };
  const tasks = new Map(obs.tasks.map(t => [t.number, t]));
  const taskOfPull = (n: number) => obs.tasks.find(t => t.pullRequests.includes(n));
  // A pull request that waits for a merge approval above autoMergeUpTo waits for a person on purpose, with it its task.
  const approvalPulls = new Set(obs.pulls.filter(p => p.mergeStep === 'approval-required').map(p => p.number));

  for (const p of obs.pulls) {
    const factory = factoryPullRequest({ headRefName: p.headBranch, foreignHead: !p.sameRepository });
    // Only the Factory's own pull requests and the ones taken over with the adopt label are the agent's business.
    if (p.draft || !(factory || p.adopted)) continue;
    const task = taskOfPull(p.number);
    const waitsForApproval = p.mergeStep === 'approval-required';
    const base = { scope: 'pull-request' as const, task: task?.number ?? null, pullRequest: p.number, title: lineOf(p.title), pull: p, reasons: p.mergeDetail ? [lineOf(p.mergeDetail, 300)] : [] };
    const seenAt = (kind: string, fingerprint: string) => tracker.since(`${obs.repository}#pr${p.number}:${kind}`, fingerprint, now);
    // Without the approved action the merge pass reworks a conflict of a Factory pull request itself while attempts are left: a
    // conflict is then stuck only once it was handed over (sf:needs-human) or did not change for 2 hours. With the action
    // (conflictsOwned) every conflict is the agent's at once.
    if (p.mergeState === 'DIRTY') {
      const since = seenAt('conflict', `${p.head}:${p.base}`);
      if (conflictsOwned || p.labels.includes(needsHumanLabel) || age(since, now) >= stuckAfterMs) add({ ...base, kinds: ['conflict'], since, reasons: ['Konflikt mit der Basis', ...base.reasons] });
    }
    for (const label of p.labels) {
      const kind: StuckKind | null = label === needsHumanLabel ? (waitsForApproval ? null : 'needs-human') : label === 'harness:failed' ? 'failed' : label === 'harness:blocked' ? 'blocked' : null;
      if (kind) add({ ...base, kinds: [kind], since: seenAt(label, p.head) });
    }
    if (!waitsForApproval) {
      const fingerprint = JSON.stringify([p.head, p.base, p.mergeState, [...p.labels].sort(), p.checks.map(c => `${c.name}=${c.state}`).sort(), p.mergeStep]);
      const since = tracker.since(`${obs.repository}#pr${p.number}:state`, fingerprint, now);
      if (age(since, now) >= stuckAfterMs) add({ ...base, kinds: ['stalled'], since });
    }
  }

  for (const t of obs.tasks) {
    if (waitsForPerson.has(t.stage)) continue;
    const kinds: StuckKind[] = [];
    if (t.labels.includes(needsHumanLabel) && !t.pullRequests.some(n => approvalPulls.has(n))) kinds.push('needs-human');
    if (t.labels.includes('harness:failed')) kinds.push('failed');
    if (t.labels.includes('harness:blocked')) kinds.push('blocked');
    if (movingStages.has(t.stage) && age(t.since, now) >= stuckAfterMs) kinds.push('stalled');
    // A task whose pull request is stuck is part of that stuck item: one issue for both.
    const pull = t.pullRequests.map(n => stuck.get(`${obs.repository}#pr${n}`)).find(Boolean);
    if (!kinds.length) continue;
    if (pull && !kinds.includes('stalled')) { pull.task ??= t.number; if (t.reason) pull.reasons = [...new Set([...pull.reasons, t.reason])]; continue; }
    add({ scope: 'task', task: t.number, pullRequest: null, kinds, since: t.since, reasons: t.reason ? [t.reason] : [], title: lineOf(t.title) });
  }

  // Sanity findings (the broker's own checks) name more about a task; a waiting-for-approval finding is no stuck item.
  for (const f of obs.findings) {
    if (f.kind === 'approval_waiting') continue;
    if (f.kind === 'reconcile_failing') { add({ scope: 'repository', task: null, pullRequest: null, kinds: ['reconcile-failing'], since: f.firstSeen, reasons: [lineOf(f.detail, 300)], title: obs.repository }); continue; }
    const task = f.issueNumber === null ? undefined : tasks.get(f.issueNumber);
    if (f.issueNumber === null || (task && waitsForPerson.has(task.stage))) continue;
    const pull = task?.pullRequests.map(n => stuck.get(`${obs.repository}#pr${n}`)).find(Boolean);
    if (pull) { pull.reasons = [...new Set([...pull.reasons, lineOf(`${f.kind}: ${f.detail}`, 300)])]; if (!pull.kinds.includes('sanity')) pull.kinds.push('sanity'); continue; }
    add({ scope: 'task', task: f.issueNumber, pullRequest: null, kinds: ['sanity'], since: f.firstSeen, reasons: [lineOf(`${f.kind}: ${f.detail}`, 300)], title: lineOf(task?.title ?? `#${f.issueNumber}`) });
  }

  // Repository-wide: every start refused, or the reconciliation fails. These belong to no task; their issue goes to the factory repository.
  const refused = obs.tasks.filter(t => t.stage === 'refused');
  if (refused.length && !obs.tasks.some(t => t.stage === 'starting' || t.stage === 'running')) {
    const since = refused.map(t => t.since).sort()[0]!;
    if (age(since, now) >= stuckAfterMs) add({ scope: 'repository', task: null, pullRequest: null, kinds: ['starts-refused'], since, title: obs.repository,
      reasons: [...new Set(refused.map(t => t.reason).filter((r): r is string => !!r))] });
  }
  if (obs.failure && age(obs.failure.at, now) >= stuckAfterMs) add({ scope: 'repository', task: null, pullRequest: null, kinds: ['reconcile-failing'], since: obs.failure.at, title: obs.repository, reasons: [obs.failure.reason] });

  return [...stuck.values()].map(s => ({ ...s, kinds: [...s.kinds].sort((a, b) => kindOrder.indexOf(a) - kindOrder.indexOf(b)) }));
}

// ---------------- Cause of a conflict ----------------

const lockfile = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/;
const generated = /(^|\/)(bundle|dist|build|generated|__generated__|__snapshots__)\/|\.generated\.|\.min\.(js|css)$|\.snap$|\.cjs\.map$/;
/** What the conflict is about, from the files the run found in conflict. */
export function conflictCause(files: string[] | undefined): string {
  if (!files?.length) return 'unklar';
  if (files.every(f => lockfile.test(f))) return 'Konflikt nur in Lockfiles';
  if (files.every(f => lockfile.test(f) || generated.test(f))) return 'Konflikt nur in generierten Dateien und Lockfiles';
  return 'Konflikt im Quellcode';
}

// ---------------- Persistence ----------------

export type OpsActionKind = 'conflict-run' | 'conflict-after' | 'issue';
export interface OpsStore extends IncidentStore {
  /** Records an action once per (repository, kind, key); false when it was already recorded. */
  opsClaim(a: { repository: string; kind: OpsActionKind; key: string; pullRequest: number | null; at: string }): Promise<boolean>;
  opsResult(repository: string, kind: OpsActionKind, key: string, result: string): Promise<void>;
  opsFind(repository: string, kind: OpsActionKind, key: string): Promise<{ at: string; result: string | null } | null>;
  /** Number of actions of this kind since `since`, in one repository, one pull request or all repositories. */
  opsCount(kind: OpsActionKind, since: Date, filter?: { repository?: string; pullRequest?: number }): Promise<number>;
}

// ---------------- Issue text ----------------

const link = (repository: string, kind: 'issues' | 'pull', n: number) => `https://github.com/${repository}/${kind}/${n}`;
const quote = (text: string) => `> ${lineOf(text)}`;
export interface Attempt { text: string }
/** The issue text, built from facts only. Titles and reasons that came from issues, pull requests or logs appear as quotes. */
export function issueBody(s: Stuck, attempts: string[], now: Date): string {
  const lines = [`## Hänger: ${s.kinds.map(k => kindText[k]).join('; ')}`, ''];
  if (s.task) lines.push(`- Aufgabe: ${link(s.repository, 'issues', s.task)}`);
  if (s.pullRequest) lines.push(`- Pull Request: ${link(s.repository, 'pull', s.pullRequest)}`);
  if (s.scope === 'repository') lines.push(`- Repository: ${s.repository}`);
  lines.push(`- Art des Hängers: ${s.kinds.map(k => kindText[k]).join('; ')}`, `- Seit: ${s.since} (erkannt ${now.toISOString()})`);
  if (s.title) lines.push('', 'Titel (Zitat):', quote(s.title));
  lines.push('', '### Letzter Status- oder Fehlergrund der Factory', ...(s.reasons.length ? s.reasons.map(quote) : ['_Die Factory nennt keinen Grund._']));
  lines.push('', '### Was der Ops-Agent versucht hat', ...(attempts.length ? attempts.map(a => `- ${a}`) : ['- Nichts: für diese Art von Hänger gibt es keine freigegebene Aktion.']));
  lines.push('', '### Vorschlag für den nächsten Schritt', ...[...new Set(s.kinds.map(k => nextStep[k]))].map(t => `- ${t}`));
  return lines.join('\n');
}
const pushedText = 'Konfliktlauf hat den Head';
const ranText = (pull: OpsPull, result: string | null) =>
  `Konfliktlauf für diesen Stand (Head ${pull.head.slice(0, 7)}, Basis ${pull.base.slice(0, 7)}): ${result ?? 'ohne Ergebnis'}. Ein zweiter Lauf für denselben Stand startet nicht.`;
const issueTitle = (s: Stuck) => s.scope === 'repository' ? `Hänger: ${kindText[s.kinds[0]!]} (${s.repository})`
  : `Hänger: ${kindText[s.kinds[0]!]} (${s.repository}#${s.pullRequest ?? s.task})`;
const stateOf = (s: Stuck, attempts: string[]) => createHash('sha256').update(JSON.stringify([s.kinds, s.reasons, attempts, s.task, s.pullRequest])).digest('hex').slice(0, 16);

// ---------------- The agent ----------------

export interface PassReport { repositories: number; stuck: number; modelCalls: number; actions: number; issuesCreated: number; issuesClosed: number; skipped: boolean }
export interface OpsAgentOptions {
  store: OpsStore; repositories: () => OpsRepository[];
  /** Where issues of repository-wide stuck items go: the factory repository. */
  home: string; now?: () => Date; intervalMs?: number; log?: (line: Record<string, unknown>) => void;
  /** The approved actions; tests only. The broker always uses `approvedActions`. */
  actions?: readonly OpsActionName[];
}
export class OpsAgent {
  private tracker = new StateTracker();
  private lastPass = -Infinity;
  private running = false;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private now: () => Date;
  private intervalMs: number;
  private log: (line: Record<string, unknown>) => void;
  constructor(private options: OpsAgentOptions) {
    this.now = options.now ?? (() => new Date()); this.intervalMs = Math.max(options.intervalMs ?? opsIntervalMs, opsIntervalMs);
    this.log = options.log ?? (line => console.log(JSON.stringify(line)));
  }
  /** Runs a pass now and then one every 15 minutes (an interval below that is raised to 15 minutes). */
  start(initialDelayMs = this.intervalMs) {
    const plan = (delay: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => { void this.pass().catch(() => undefined).finally(() => plan(this.intervalMs)); }, delay);
      this.timer.unref();
    };
    plan(initialDelayMs);
  }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); }

  /** One pass over all repositories. Never earlier than 15 minutes after the previous one, never two at once. */
  async pass(): Promise<PassReport> {
    const now = this.now();
    const report: PassReport = { repositories: 0, stuck: 0, modelCalls: 0, actions: 0, issuesCreated: 0, issuesClosed: 0, skipped: false };
    if (this.running || now.getTime() - this.lastPass < this.intervalMs) return { ...report, skipped: true };
    this.running = true; this.lastPass = now.getTime();
    const actions = this.options.actions ?? approvedActions;
    try {
      const repositories = this.options.repositories();
      const observed: { port: OpsRepository; stuck: Stuck[] }[] = [];
      const failed = new Set<string>();
      for (const port of repositories) {
        report.repositories++;
        try { observed.push({ port, stuck: detectStuck(await port.observe(), this.tracker, now, actions.includes('resolve-conflict')) }); }
        catch { failed.add(port.repository); this.log({ event: 'factory-ops-agent-failed', repository: port.repository, code: 'OBSERVE_FAILED' }); }
      }
      this.tracker.endPass();
      const open = new Map<string, { port: OpsRepository; issues: OpsIssue[] }>();
      const issuesOf = async (port: OpsRepository) => {
        let entry = open.get(port.repository);
        if (!entry) { entry = { port, issues: await port.issues.open() }; open.set(port.repository, entry); }
        return entry;
      };
      const byRepository = new Map(repositories.map(r => [r.repository.toLowerCase(), r]));
      const home = byRepository.get(this.options.home.toLowerCase());
      const wanted = new Set<string>(); // keys of issues that must stay open
      const overflow: { stuck: Stuck; attempts: string[]; port: OpsRepository }[] = [];
      const all = observed.flatMap(o => o.stuck.map(s => ({ stuck: s, port: o.port })));
      report.stuck = all.length;
      for (const { stuck, port } of all) {
        try {
          let attempts: string[] = [];
          let item = stuck;
          if (stuck.kinds.includes('conflict') && stuck.pull && actions.includes('resolve-conflict')) {
            const outcome = await this.resolveConflict(port, stuck, stuck.pull, now, report);
            if (outcome.handled) {
              // The action ran; whatever else holds the item up still gets its issue.
              item = { ...stuck, kinds: stuck.kinds.filter(k => k !== 'conflict') };
              if (!item.kinds.length) continue;
            } else attempts = outcome.attempts;
          }
          // A repository-wide item belongs to the factory repository only, never to the repository it was found in.
          const target = item.scope === 'repository' ? home : port;
          if (!target) { this.log({ event: 'factory-ops-agent-failed', repository: port.repository, code: 'HOME_NOT_REGISTERED' }); continue; }
          wanted.add(`${target.repository}\n${item.key}`);
          await this.ensureIssue(target, item, attempts, now, report, await issuesOf(target), overflow);
        } catch { this.log({ event: 'factory-ops-agent-failed', repository: port.repository, code: 'STUCK_FAILED', key: keyHash(stuck.key) }); }
      }
      // The collective issue (daily limit reached) lists the stuck items without an issue of their own.
      const collectiveTarget = home;
      if (!collectiveTarget && overflow.length) this.log({ event: 'factory-ops-agent-failed', repository: this.options.home, code: 'HOME_NOT_REGISTERED' });
      if (collectiveTarget && !failed.has(collectiveTarget.repository)) {
        try {
          const entry = await issuesOf(collectiveTarget);
          if (overflow.length) {
            wanted.add(`${collectiveTarget.repository}\n${collectiveKey}`);
            await this.ensureCollective(collectiveTarget, overflow, now, entry);
          }
        } catch { this.log({ event: 'factory-ops-agent-failed', repository: collectiveTarget.repository, code: 'COLLECTIVE_FAILED' }); }
      }
      // An issue whose stuck item is gone: comment and close (only where the repository could be read this pass). Every repository
      // read this pass is looked at, also one without a stuck item now: its last issue must close too.
      for (const { port } of observed) {
        try { await issuesOf(port); } catch { failed.add(port.repository); this.log({ event: 'factory-ops-agent-failed', repository: port.repository, code: 'ISSUES_FAILED' }); }
      }
      for (const [repository, entry] of open) {
        if (failed.has(repository)) continue;
        for (const issue of entry.issues) {
          const m = markerPattern.exec(issue.body);
          if (!m) continue;
          if ([...wanted].some(w => w.startsWith(`${repository}\n`) && keyHash(w.slice(repository.length + 1)) === m[1])) continue;
          // The stuck item of a repository that could not be read this pass may still exist: the agent cannot tell that it is gone.
          if (failed.has(m[3]!)) continue;
          try { await entry.port.issues.comment(issue.number, 'Der Hänger besteht nicht mehr: Der Ops-Agent findet ihn bei der aktuellen Suche nicht. Dieses Issue wird geschlossen.'); await entry.port.issues.close(issue.number); report.issuesClosed++; }
          catch { this.log({ event: 'factory-ops-agent-failed', repository, code: 'CLOSE_FAILED' }); }
        }
      }
    } finally { this.running = false; }
    this.log({ event: 'factory-ops-agent', repositories: report.repositories, stuck: report.stuck, modelCalls: report.modelCalls, actions: report.actions,
      issuesCreated: report.issuesCreated, issuesClosed: report.issuesClosed });
    return report;
  }

  /** The approved action for a merge conflict. `handled`: the action ran and the pull request goes the normal way; else the attempts that led to an issue. */
  private async resolveConflict(port: OpsRepository, stuck: Stuck, pull: OpsPull, now: Date, report: PassReport): Promise<{ handled: true } | { handled: false; attempts: string[] }> {
    const { store } = this.options;
    const pair = `${pull.number}:${pull.head}:${pull.base}`;
    const ran = await store.opsFind(port.repository, 'conflict-run', pair);
    // A run for this very head and base that pushed (or is still running) is not repeated and not a stuck item yet: GitHub may not have
    // recomputed the pull request. A run that failed, or one that left no result for 2 hours, is.
    if (ran && (ran.result?.startsWith(pushedText) || ran.result === null && now.getTime() - Date.parse(ran.at) < stuckAfterMs)) return { handled: true };
    const before = ran ?? await store.opsFind(port.repository, 'conflict-after', pair);
    if (before) return { handled: false, attempts: [ranText(pull, before.result)] };
    if (!pull.sameRepository) return { handled: false, attempts: ['Kein Konfliktlauf: der PR kommt aus einem Fork.'] };
    if (!port.conflictRun) return { handled: false, attempts: ['Kein Konfliktlauf: der Broker kann hier keinen Coding-Lauf starten.'] };
    const day = new Date(now.getTime() - dayMs);
    if (await store.opsCount('conflict-run', day, { repository: port.repository, pullRequest: pull.number }) >= conflictRunLimits.perPullRequestAndDay)
      return { handled: false, attempts: [`Kein weiterer Konfliktlauf: Grenze von ${conflictRunLimits.perPullRequestAndDay} Läufen je PR und Tag erreicht.`] };
    if (await store.opsCount('conflict-run', day, { repository: port.repository }) >= conflictRunLimits.perRepositoryAndDay)
      return { handled: false, attempts: [`Kein weiterer Konfliktlauf: Grenze von ${conflictRunLimits.perRepositoryAndDay} Läufen je Repository und Tag erreicht.`] };
    // The claim comes before the run: a crash or a second pass can never start the same pair twice.
    if (!await store.opsClaim({ repository: port.repository, kind: 'conflict-run', key: pair, pullRequest: pull.number, at: now.toISOString() }))
      return { handled: false, attempts: ['Für diesen Stand läuft oder lief schon ein Konfliktlauf.'] };
    report.actions++; report.modelCalls++;
    const issueNumber = stuck.task ?? pull.number;
    const request: ConflictRunRequest = { repository: port.repository, pullRequest: pull.number, task: stuck.task, headBranch: pull.headBranch, head: pull.head,
      baseBranch: pull.baseBranch, base: pull.base, instruction: conflictInstruction, maxCostUsd: stuck.maxCostUsd };
    const started = Date.now();
    let result: ConflictRunResult;
    try {
      result = await withLlmContext({ repository: port.repository, prNumber: pull.number, issueNumber, step: 'ops-agent', selection: 'configured' }, async () => {
        const r = await port.conflictRun!.run(request);
        for (const u of r.usage ?? []) recordLlmCall(u.provider, u.model, u.effort, u.tokens, r.status === 'pushed' ? 'success' : 'failed');
        return r;
      });
    } catch (error) { result = { status: 'failed', reason: error instanceof Error && /^[A-Z_]{3,60}$/.test(error.message) ? error.message : 'RUN_FAILED' }; }
    const cause = conflictCause(result.files);
    const minutes = Math.max(1, Math.round((Date.now() - started) / 60000));
    if (result.status === 'pushed') {
      await store.opsResult(port.repository, 'conflict-run', pair, `${pushedText} ${result.head.slice(0, 7)} gepusht`);
      // The new head with the same base must not get a second run: if it still conflicts, that is an issue.
      await store.opsClaim({ repository: port.repository, kind: 'conflict-after', key: `${pull.number}:${result.head}:${pull.base}`, pullRequest: pull.number, at: now.toISOString() });
      await store.opsResult(port.repository, 'conflict-after', `${pull.number}:${result.head}:${pull.base}`, 'Der Konflikt besteht nach einem Konfliktlauf weiter');
      await this.incident({ port, key: `ops-run:${port.repository}:${pair}`, issueNumber, pullRequest: pull.number, at: now, symptom: 'Merge-Konflikt mit der Basis', cause,
        measure: `Konfliktlauf auf dem PR-Branch (Basis ${pull.base.slice(0, 7)} hineingemergt)`, result: 'offen', escalation: false, module: 'merge-conflict', actions: 1, minutes });
      return { handled: true };
    }
    await store.opsResult(port.repository, 'conflict-run', pair, `Konfliktlauf gescheitert (${result.reason})`);
    await this.incident({ port, key: `ops-run:${port.repository}:${pair}`, issueNumber, pullRequest: pull.number, at: now, symptom: 'Merge-Konflikt mit der Basis', cause,
      measure: 'Konfliktlauf auf dem PR-Branch', result: 'fehlgeschlagen', escalation: false, module: 'merge-conflict', actions: 1, minutes });
    return { handled: false, attempts: [ranText(pull, `Konfliktlauf gescheitert (${result.reason})`)] };
  }

  private async incident(i: { port: OpsRepository; key: string; issueNumber: number; pullRequest: number | null; at: Date; symptom: string; cause: string; measure: string;
    result: IncidentResult; escalation: boolean; module: IncidentModule; actions: number; minutes: number }) {
    const { store } = this.options;
    try {
      if ((await store.incidentsOfIssue(i.port.repository, i.issueNumber)).some(x => x.keys.includes(i.key))) return;
      const incident: Incident = { id: null, repository: i.port.repository, issueNumber: i.issueNumber, prNumber: i.pullRequest, trigger: i.escalation ? 'escalation' : 'ops-action',
        symptom: i.symptom, cause: i.cause, measure: `${i.measure} (Aufwand: ${i.actions} Aktion, ca. ${i.minutes} min)`, actor: 'ops-agent', result: i.escalation ? 'eskaliert' : i.result, actions: i.actions,
        module: i.module, escalation: i.escalation, occurredAt: i.at.toISOString(), lastActionAt: i.at.toISOString(), resolvedAt: null, keys: [i.key] };
      await store.saveIncident(incident);
    } catch { this.log({ event: 'factory-ops-agent-failed', repository: i.port.repository, code: 'INCIDENT_NOT_WRITTEN' }); }
  }

  private async ensureIssue(port: OpsRepository, stuck: Stuck, attempts: string[], now: Date, report: PassReport, entry: { issues: OpsIssue[] },
    overflow: { stuck: Stuck; attempts: string[]; port: OpsRepository }[]) {
    const hash = keyHash(stuck.key), state = stateOf(stuck, attempts), source = stuck.repository;
    const existing = entry.issues.find(i => markerPattern.exec(i.body)?.[1] === hash);
    if (existing) {
      // The same state adds nothing; a changed state is added to the issue as a comment and in its text.
      if (markerPattern.exec(existing.body)?.[2] !== state) {
        const body = `${marker(stuck.key, state, source)}\n${issueBody(stuck, attempts, now)}`;
        await port.issues.comment(existing.number, `Aktualisierter Stand (${now.toISOString()}):\n\n${issueBody(stuck, attempts, now)}`);
        await port.issues.update(existing.number, body);
        existing.body = body;
      }
      return;
    }
    if (await this.options.store.opsCount('issue', new Date(now.getTime() - dayMs)) >= maxIssuesPerDay) { overflow.push({ stuck, attempts, port }); return; }
    const labels = [opsLabel];
    if (labels.some(l => (forbiddenIssueLabels as readonly string[]).includes(l))) throw new Error('FORBIDDEN_LABEL');
    if (!await this.options.store.opsClaim({ repository: port.repository, kind: 'issue', key: `${stuck.key}@${now.toISOString()}`, pullRequest: stuck.pullRequest, at: now.toISOString() })) return;
    const body = `${marker(stuck.key, state, source)}\n${issueBody(stuck, attempts, now)}`;
    const created = await port.issues.create(issueTitle(stuck), body, labels);
    entry.issues.push({ ...created, body });
    report.issuesCreated++;
    await this.incident({ port, key: `ops-issue:${port.repository}:${created.number}`, issueNumber: stuck.task ?? stuck.pullRequest ?? created.number, pullRequest: stuck.pullRequest, at: now,
      symptom: kindText[stuck.kinds[0]!], cause: stuck.kinds.includes('conflict') ? conflictCause(undefined) : stuck.reasons[0] ?? 'unklar',
      measure: `Issue ${link(port.repository, 'issues', created.number)} angelegt`, result: 'eskaliert', escalation: true, module: stuck.kinds.includes('conflict') ? 'merge-conflict' : 'other', actions: 1, minutes: 1 });
  }

  private async ensureCollective(port: OpsRepository, overflow: { stuck: Stuck; port: OpsRepository }[], now: Date, entry: { issues: OpsIssue[] }) {
    const lines = overflow.map(o => `- ${o.stuck.kinds.map(k => kindText[k]).join('; ')}: ${o.stuck.pullRequest ? link(o.stuck.repository, 'pull', o.stuck.pullRequest) : o.stuck.task ? link(o.stuck.repository, 'issues', o.stuck.task) : o.stuck.repository}`);
    const state = createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
    const body = ['## Weitere Hänger', '', `Das Tageslimit von ${maxIssuesPerDay} neuen Issues ist erreicht. Diese Hänger bekommen erst wieder ein eigenes Issue, wenn das Limit es zulässt:`, '', ...lines].join('\n');
    const hash = keyHash(collectiveKey), existing = entry.issues.find(i => markerPattern.exec(i.body)?.[1] === hash);
    const full = `${marker(collectiveKey, state, port.repository)}\n${body}`;
    if (existing) {
      if (markerPattern.exec(existing.body)?.[2] !== state) { await port.issues.comment(existing.number, `Aktualisierter Stand (${now.toISOString()}):\n\n${body}`); await port.issues.update(existing.number, full); existing.body = full; }
      return;
    }
    const created = await port.issues.create('Hänger: Tageslimit für neue Issues erreicht', full, [opsLabel]);
    entry.issues.push({ ...created, body: full });
  }
}
