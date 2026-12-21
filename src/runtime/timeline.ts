import type { Octokit } from '@octokit/rest';
import { decodeEvent } from '../state/events.js';

/**
 * Timeline of one task for a Gantt chart (software-factory#744): where the time between the grant and the deployed merge goes.
 * Built on demand for the monitor from what GitHub already records: the task's journal (issue comments), its pull requests'
 * journals, and the Actions runs of its coding executions, pull request heads and merge commit. Nothing is stored and no
 * Factory state changes; a reader is bounded in GitHub requests (see GitHubTimelineReader).
 */
export const barKinds = ['wait', 'prepare', 'queue', 'coding', 'validation', 'collect', 'run', 'pr', 'ci', 'deploy'] as const;
export type BarKind = typeof barKinds[number];
export interface TimelineBar { label: string; kind: BarKind; start: string; end: string;
  /** Still running at `now`: `end` is `now`. */
  open: boolean; outcome: string | null; url: string | null }
export interface TimelineMarker { at: string; label: string }
export interface TimelineLane { id: string; label: string; bars: TimelineBar[]; markers: TimelineMarker[] }
export interface Timeline {
  repository: string; issueNumber: number; title: string; url: string;
  /** Grant (or creation) to the last bar's end. */
  start: string; end: string;
  lanes: TimelineLane[];
  /** Summed bar duration per kind, in ms; bars of a kind may overlap (parallel CI runs). */
  totals: Record<BarKind, number>;
  /** start to end; busyMs is the union of all bars except waiting and the open pull request; idleMs the rest. */
  leadMs: number; busyMs: number; idleMs: number;
  /** Older attempts or runs were left out to bound the GitHub requests. */
  truncated: boolean; requests: number;
}

export interface JournalEntry { at: string; type: string; executionId?: string; status?: string;
  /** Result entries: how the independent validation ended (passed, failed, unsupported, invalid), from the broker's line in the result summary. */
  validation?: string; head?: string; code?: string; decision?: string }
export interface TimelineJob { name: string; createdAt: string | null; startedAt: string | null; completedAt: string | null; conclusion: string | null }
export interface TimelineRun { id: number; url: string; name: string; event: string; headSha: string; createdAt: string; startedAt: string | null;
  completedAt: string | null; conclusion: string | null; executionId: string | null; jobs: TimelineJob[];
  /** Started by hand by a person (workflow_dispatch by a user account), not by the Factory or CI. */
  byPerson?: boolean }
export interface TimelinePull { number: number; url: string; createdAt: string; mergedAt: string | null; closedAt: string | null; mergeSha: string | null;
  heads: string[]; journal: JournalEntry[] }
export interface TimelineInput {
  repository: string;
  issue: { number: number; title: string; url: string; createdAt: string; closedAt: string | null; managedAt: string | null; readyAt: string | null };
  journal: JournalEntry[]; pulls: TimelinePull[]; runs: TimelineRun[]; now: string; truncated: boolean; requests: number;
}

const ms = (iso: string) => Date.parse(iso);
const later = (a: string, b: string) => ms(a) >= ms(b) ? a : b;
const codingJob = (name: string) => /(^|\/ )code$/.test(name.trim());
const validationJob = (name: string) => /independent-validation|verify/.test(name);

/**
 * How the independent validation ended, from a stored result: the broker's own line in the summary (only with a validation
 * reference it created), else passed for a published success. Null where the result does not say.
 */
export function validationVerdict(r: { status: string; summary?: string; artifacts?: string[] }): string | null {
  if (r.artifacts?.some(a => a.startsWith('urn:sf-validation:'))) {
    const m = r.summary?.match(/\nOriginal model status: [a-z_]+\. Independent automated validation: ([a-z]+)\. Manual acceptance is not implied\.$/);
    if (m) return m[1]!;
  }
  return r.status === 'success' ? 'passed' : null;
}

/** Pure: turns what the reader collected into lanes of bars. */
export function buildTimeline(input: TimelineInput): Timeline {
  const { issue, journal, now } = input;
  const lanes: TimelineLane[] = [];
  const bar = (label: string, kind: BarKind, start: string | null, end: string | null, extra: Partial<TimelineBar> = {}): TimelineBar[] => {
    if (!start) return [];
    const finish = end ?? now;
    if (ms(finish) < ms(start)) return [];
    return [{ label, kind, start, end: finish, open: !end, outcome: null, url: null, ...extra }];
  };
  const intents = journal.filter(e => e.type === 'intent' && e.executionId).sort((a, b) => ms(a.at) - ms(b.at));
  const firstStart = intents[0]?.at ?? null;
  const grants = [issue.managedAt, issue.readyAt].filter((g): g is string => !!g && (!firstStart || ms(g) <= ms(firstStart)));
  const grant = grants.length ? grants.reduce(later) : null;
  const origin = grant ?? issue.createdAt;
  const task: TimelineLane = { id: 'task', label: 'Aufgabe', bars: [], markers: [{ at: issue.createdAt, label: 'Issue angelegt' }] };
  if (grant) task.markers.push({ at: grant, label: 'Freigabe' });
  task.bars.push(...bar('Warten auf Start', 'wait', origin, firstStart ?? (issue.closedAt ?? null)));
  for (const e of journal.filter(e => e.type === 'admission_rejected')) task.markers.push({ at: e.at, label: `Start abgelehnt${e.code ? ` (${e.code})` : ''}` });
  if (issue.closedAt) task.markers.push({ at: issue.closedAt, label: 'Issue geschlossen' });
  lanes.push(task);

  intents.forEach((intent, index) => {
    const id = intent.executionId!;
    const result = journal.find(e => e.type === 'result' && e.executionId === id);
    const run = input.runs.find(r => r.executionId === id);
    const lane: TimelineLane = { id: `run-${id}`, label: `Lauf ${index + 1}`, bars: [], markers: [] };
    if (result) lane.markers.push({ at: result.at, label: `Ergebnis: ${result.status ?? 'unbekannt'}` });
    if (run) {
      const jobs = run.jobs.filter(j => j.startedAt);
      const firstJob = jobs.map(j => j.startedAt!).sort()[0] ?? null;
      const lastJob = jobs.every(j => j.completedAt) ? jobs.map(j => j.completedAt!).sort().at(-1) ?? null : null;
      lane.bars.push(...bar('Vorbereitung', 'prepare', intent.at, run.createdAt));
      lane.bars.push(...bar('Runner-Warteschlange', 'queue', run.createdAt, firstJob ?? (run.completedAt ? run.completedAt : null)));
      for (const j of jobs) {
        // Other jobs of the executor (request checks, say) are preparation inside Actions.
        const kind: BarKind = codingJob(j.name) ? 'coding' : validationJob(j.name) ? 'validation' : 'prepare';
        // The validation job ends as success even when the validation failed: its result stands in the execution's journal result (#763).
        const outcome = kind === 'validation' && result?.validation ? (result.validation === 'passed' ? 'success' : 'failure') : j.conclusion;
        lane.bars.push(...bar(kind === 'coding' ? 'Coding' : kind === 'validation' ? 'Validierung' : j.name, kind, j.startedAt, j.completedAt, { outcome, url: run.url }));
      }
      if (lastJob) lane.bars.push(...bar('Ergebnis übernehmen', 'collect', lastJob, result?.at ?? null));
    } else {
      lane.bars.push(...bar('Lauf', 'run', intent.at, result?.at ?? null, { outcome: result?.status ?? null }));
    }
    lanes.push(lane);
  });

  // Skipped runs did no work; a skipped deploy run triggered by a later commit would only stretch the lane (#707).
  const deployed = new Set<string>();
  // A pull request opened after the task was closed only mentions it (a release PR, say): not part of the task (#707 / #723).
  // A pull request opened before the origin is preparation by someone else, not the task's work.
  const ownPulls = input.pulls.filter(p => ms(p.createdAt) >= ms(origin) && (!issue.closedAt || ms(p.createdAt) <= ms(issue.closedAt)));
  for (const pull of ownPulls.sort((a, b) => a.number - b.number)) {
    const lane: TimelineLane = { id: `pr-${pull.number}`, label: `PR #${pull.number}`, bars: [], markers: [] };
    lane.bars.push(...bar(`PR #${pull.number} offen`, 'pr', pull.createdAt, pull.mergedAt ?? pull.closedAt, { url: pull.url }));
    for (const r of input.runs.filter(r => r.event === 'pull_request' && pull.heads.includes(r.headSha) && r.conclusion !== 'skipped'))
      lane.bars.push(...bar(r.name, 'ci', r.startedAt ?? r.createdAt, r.completedAt, { outcome: r.conclusion, url: r.url }));
    const labels: Record<string, string> = { merge_review: 'KI-Review', merge_risk: 'Risiko', merge_handover: 'Übergabe an Person', merge_changes_requested: 'Nacharbeit verlangt',
      merge_approval_granted: 'Freigegeben', merge_completed: 'Gemergt', branch_update: 'Branch aktualisiert' };
    for (const e of pull.journal) if (labels[e.type]) lane.markers.push({ at: e.at, label: labels[e.type]! });
    if (!pull.journal.some(e => e.type === 'merge_completed') && pull.mergedAt) lane.markers.push({ at: pull.mergedAt, label: 'Gemergt' });
    lanes.push(lane);
    if (pull.mergeSha && !deployed.has(pull.mergeSha)) {
      deployed.add(pull.mergeSha);
      const after: TimelineLane = { id: `deploy-${pull.mergeSha}`, label: `Nach Merge #${pull.number}`, bars: [], markers: [] };
      // A workflow a person starts by hand on the merge commit later (a promotion, say) is not the task's work.
      for (const r of input.runs.filter(r => r.event !== 'pull_request' && r.event !== 'dynamic' && r.event !== 'schedule' && r.headSha === pull.mergeSha && !r.executionId && r.conclusion !== 'skipped' && !r.byPerson))
        after.bars.push(...bar(r.name, /deploy/i.test(r.name) ? 'deploy' : 'ci', r.startedAt ?? r.createdAt, r.completedAt, { outcome: r.conclusion, url: r.url }));
      if (after.bars.length) lanes.push(after);
    }
  }

  const ends = [...lanes.flatMap(l => l.bars.map(b => b.end)), ...lanes.flatMap(l => l.markers.map(m => m.at)), origin];
  const end = ends.reduce(later);
  // Every stretch in which nothing runs is waiting too (poll intervals, queue, locks, an open PR nobody works on):
  // show it on the task lane. An open PR alone is a state, not work, so it does not fill a gap.
  for (const [from, to] of gaps(lanes.flatMap(l => l.bars).filter(b => b.kind !== 'pr').map(b => [ms(b.start), ms(b.end)] as [number, number]), ms(origin), ms(end)))
    if (to - from >= gapMinMs) task.bars.push(...bar('Warten', 'wait', new Date(from).toISOString(), new Date(to).toISOString()));
  for (const lane of lanes) { lane.bars.sort((a, b) => ms(a.start) - ms(b.start)); lane.markers.sort((a, b) => ms(a.at) - ms(b.at)); }
  const all = lanes.flatMap(l => l.bars);
  const totals = Object.fromEntries(barKinds.map(k => [k, 0])) as Record<BarKind, number>;
  // Only the part of a bar inside start..end counts.
  const clipped = all.flatMap(b => { const a = Math.max(ms(b.start), ms(origin)), z = Math.min(ms(b.end), ms(end)); return z > a ? [{ kind: b.kind, span: [a, z] as [number, number] }] : []; });
  for (const c of clipped) totals[c.kind] += c.span[1] - c.span[0];
  const busy = union(clipped.filter(c => c.kind !== 'wait' && c.kind !== 'pr').map(c => c.span));
  const leadMs = Math.max(0, ms(end) - ms(origin));
  return { repository: input.repository, issueNumber: issue.number, title: issue.title, url: issue.url, start: origin, end, lanes, totals,
    leadMs, busyMs: busy, idleMs: Math.max(0, leadMs - busy), truncated: input.truncated, requests: input.requests };
}

const gapMinMs = 60000;

/** Stretches between from and to that no interval covers. */
export function gaps(intervals: [number, number][], from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  let cursor = from;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (a > cursor) out.push([cursor, Math.min(a, to)]);
    cursor = Math.max(cursor, b);
    if (cursor >= to) break;
  }
  if (cursor < to) out.push([cursor, to]);
  return out.filter(([a, b]) => b > a);
}

/** Total length of the union of intervals. */
export function union(intervals: [number, number][]): number {
  let total = 0, start = -Infinity, end = -Infinity;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (a > end) { if (end > start) total += end - start; start = a; end = b; }
    else end = Math.max(end, b);
  }
  if (end > start) total += end - start;
  return total;
}

export interface TimelineReader { read(issue: number, trustedActors: string[]): Promise<Timeline> }

type ApiRun = { id: number; html_url: string; name?: string | null; display_title?: string; event: string; head_sha: string; created_at: string;
  run_started_at?: string; updated_at: string; status: string | null; conclusion: string | null; head_branch: string | null;
  triggering_actor?: { type?: string } | null };
const executorBranch = /^sf-temporal-executor\/([a-f0-9]{32})$/;

/**
 * Reads a task's timeline from GitHub: the issue, up to 3 pages of its timeline and 5 of its comments, up to 4 pull requests
 * (2 pages of comments and its commits each), the Actions runs of the last 12 coding executions (with their jobs), of each
 * pull request's last 8 heads and of each merge commit. Usually 15 to 50 requests; the server caches the result.
 */
const maxHeads = 8, parallel = 6;

/** Maps the items with at most `limit` calls in flight; the result keeps the input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export class GitHubTimelineReader implements TimelineReader {
  constructor(private api: Octokit, private owner: string, private repo: string, private now: () => Date = () => new Date()) {}
  async read(number: number, trustedActors: string[]): Promise<Timeline> {
    let requests = 0, truncated = false;
    const target = { owner: this.owner, repo: this.repo };
    const take = async <T>(pages: AsyncIterable<{ data: T[] }>, max: number): Promise<T[]> => {
      const out: T[] = []; let n = 0;
      for await (const page of pages) { requests++; out.push(...page.data); if (++n >= max) { if (page.data.length === 100) truncated = true; break; } }
      return out;
    };
    const journalOf = async (issue: number, pages: number): Promise<JournalEntry[]> => {
      const comments = await take(this.api.paginate.iterator(this.api.issues.listComments, { ...target, issue_number: issue, per_page: 100 }), pages);
      return comments.flatMap(c => {
        const e = decodeEvent({ id: c.id, body: c.body ?? '', author: c.user?.login ?? '', createdAt: c.created_at }, trustedActors);
        if (!e) return [];
        const d = e.data as Record<string, unknown> & { type: string };
        const entry: JournalEntry = { at: e.at, type: d.type };
        if (d.type === 'intent') entry.executionId = (d.input as { executionId: string }).executionId;
        if (d.type === 'result') {
          const r = d.result as { executionId: string; status: string; summary?: string; artifacts?: string[] };
          entry.executionId = r.executionId; entry.status = r.status;
          const verdict = validationVerdict(r);
          if (verdict) entry.validation = verdict;
        }
        if (typeof d.executionId === 'string') entry.executionId = d.executionId;
        if (typeof d.head === 'string') entry.head = d.head;
        if (typeof d.code === 'string') entry.code = d.code;
        if (typeof d.decision === 'string') entry.decision = d.decision;
        return [entry];
      });
    };
    // Independent requests run side by side (at most 6 at a time): one after the other they took about 10 s (#744 feedback).
    const [issueRes, eventsRaw, journal] = await Promise.all([
      this.api.issues.get({ ...target, issue_number: number }).then(r => { requests++; return r; }),
      take(this.api.paginate.iterator(this.api.issues.listEventsForTimeline, { ...target, issue_number: number, per_page: 100 }), 3),
      journalOf(number, 5),
    ]);
    const issue = issueRes.data;
    if (issue.pull_request) throw new Error('NOT_AN_ISSUE');
    const events = eventsRaw as
      { event?: string; created_at?: string; label?: { name?: string }; source?: { issue?: { number: number; pull_request?: unknown; repository?: { full_name?: string } } } }[];
    const labeled = (name: string) => events.filter(e => e.event === 'labeled' && e.label?.name === name).map(e => e.created_at!).sort().at(-1) ?? null;
    const full = `${this.owner}/${this.repo}`.toLowerCase();
    const pullNumbers = [...new Set(events.filter(e => e.event === 'cross-referenced' && e.source?.issue?.pull_request && e.source.issue.repository?.full_name?.toLowerCase() === full
      && (!issue.closed_at || !e.created_at || e.created_at <= issue.closed_at))
      .map(e => e.source!.issue!.number))].sort((a, b) => b - a);
    if (pullNumbers.length > 4) truncated = true;
    const pulls: TimelinePull[] = await mapLimit(pullNumbers.slice(0, 4), parallel, async n => {
      const [prRes, prJournal, commitsRes] = await Promise.all([
        this.api.pulls.get({ ...target, pull_number: n }).then(r => { requests++; return r; }),
        journalOf(n, 2),
        // Every rework pushes a new head, and each head gets its own PR checks: read the PR's commits, not only the reviewed heads.
        this.api.pulls.listCommits({ ...target, pull_number: n, per_page: 100 }).then(r => { requests++; return r; }),
      ]);
      const pr = prRes.data, commits = commitsRes.data.map(c => c.sha);
      const heads = [...new Set([...commits, ...prJournal.flatMap(e => e.head ? [e.head] : []), pr.head.sha])].slice(-maxHeads);
      return { number: n, url: pr.html_url, createdAt: pr.created_at, mergedAt: pr.merged_at, closedAt: pr.closed_at,
        mergeSha: pr.merged_at ? pr.merge_commit_sha : null, heads, journal: prJournal };
    });
    const toRun = (r: ApiRun, jobs: TimelineJob[]): TimelineRun => ({ id: r.id, url: r.html_url, name: r.name ?? r.display_title ?? 'Workflow', event: r.event,
      headSha: r.head_sha, createdAt: r.created_at, startedAt: r.run_started_at ?? null, completedAt: r.status === 'completed' ? r.updated_at : null,
      conclusion: r.conclusion, executionId: executorBranch.exec(r.head_branch ?? '')?.[1] ?? null, jobs,
      byPerson: r.event === 'workflow_dispatch' && r.triggering_actor?.type === 'User' });
    const jobsOf = async (runId: number): Promise<TimelineJob[]> => {
      const data = (await this.api.actions.listJobsForWorkflowRun({ ...target, run_id: runId, filter: 'latest', per_page: 100 })).data; requests++;
      return data.jobs.map(j => ({ name: j.name, createdAt: j.created_at ?? null, startedAt: j.started_at ?? null, completedAt: j.completed_at ?? null, conclusion: j.conclusion ?? null }));
    };
    const executions = [...new Set(journal.filter(e => e.type === 'intent' && e.executionId).map(e => e.executionId!))];
    if (executions.length > 12) truncated = true;
    const shas = [...new Set([...pulls.flatMap(p => p.heads), ...pulls.flatMap(p => p.mergeSha ? [p.mergeSha] : [])])];
    const [executionRuns, shaRuns] = await Promise.all([
      mapLimit(executions.slice(-12), parallel, async id => {
        const listed = (await this.api.actions.listWorkflowRunsForRepo({ ...target, branch: `sf-temporal-executor/${id}`, event: 'workflow_dispatch', per_page: 5 })).data.workflow_runs as ApiRun[]; requests++;
        const latest = listed.sort((a, b) => ms(b.created_at) - ms(a.created_at))[0];
        return latest ? [toRun(latest, await jobsOf(latest.id))] : [];
      }),
      mapLimit(shas, parallel, async sha => {
        const listed = (await this.api.actions.listWorkflowRunsForRepo({ ...target, head_sha: sha, per_page: 30 })).data.workflow_runs as ApiRun[]; requests++;
        return listed.filter(r => r.head_sha === sha && !executorBranch.test(r.head_branch ?? '')).map(r => toRun(r, []));
      }),
    ]);
    const runs: TimelineRun[] = [...executionRuns.flat(), ...shaRuns.flat()];
    return buildTimeline({ repository: `${this.owner}/${this.repo}`,
      issue: { number, title: issue.title, url: issue.html_url, createdAt: issue.created_at, closedAt: issue.closed_at, managedAt: labeled('harness:managed'), readyAt: labeled('harness:ready') },
      journal, pulls, runs, now: this.now().toISOString(), truncated, requests });
  }
}
