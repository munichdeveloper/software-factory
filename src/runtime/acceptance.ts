import { randomBytes } from 'node:crypto';
import type { AcceptanceConfig } from '../config/index.js';
import { acceptanceLabels, acceptanceLimits, acceptanceApiBound, acceptanceDatabaseBound, acceptanceDatabaseUrlName, acceptanceApiTokenName, acceptanceLoginBound, acceptanceLoginNames, followUpLabel, maxFollowUpChain, repeatLabel, serviceResponseSchema, type AcceptanceResult, type ServiceRequest, type ServiceResponse } from '../acceptance/contract.js';
import type { AcceptanceStore, RunRecord } from './acceptance-store.js';
import { opsLabel } from './ops-agent.js';

/**
 * The acceptance run (software-factory#602): once a day the broker picks the recently merged and deployed tasks of each repository
 * with an `acceptance` section (deterministic), lets the acceptance service check them in a browser against the running app, and writes
 * the result to GitHub. The service has no GitHub token; every write here.
 */
export interface AcceptanceIssue { number: number; title: string; body: string; labels: string[] }
/**
 * `pullRequest`: the task's own merged factory pull request; for a follow-up issue closed without one, the pull request of its predecessor or origin, with
 * `mergedAt` set to the closing of the issue (the 7-day window). `chain` only exists for an `sf:abnahme` issue the Factory bot created: its origin and
 * all issues before it (nearest first, origin last). A chain reference written by anybody else is never read.
 */
export interface AcceptanceCandidate { issue: AcceptanceIssue; pullRequest: { number: number; title: string; body: string; mergedAt: string; mergeSha: string }; chain?: { origin: AcceptanceIssue; issues: number[] } }
/** The repository as the acceptance run sees it. */
export interface AcceptancePort {
  repository: string; repositoryId: number;
  config(): Promise<{ acceptance?: AcceptanceConfig | undefined }>;
  /** Closed `harness:done` tasks whose factory pull request was merged, and closed `sf:abnahme` follow-up issues (with or without pull request); selection filters age, labels and deploy. */
  candidates(now: Date): Promise<AcceptanceCandidate[]>;
  /** A successful deployment of this commit or of a later one on the default branch. */
  deployed(mergeSha: string): Promise<boolean>;
  files(pullRequest: number): Promise<string[]>;
  comment(issue: number, body: string): Promise<void>;
  addLabel(issue: number, label: string): Promise<void>;
  /** A label that the issue does not carry is no error. */
  removeLabel(issue: number, label: string): Promise<void>;
  createIssue(title: string, body: string, labels: string[]): Promise<number>;
}
export type AcceptanceService = (request: ServiceRequest) => Promise<unknown>;

const abnahmeLabels: string[] = Object.values(acceptanceLabels);
/** The deterministic selection: closed harness:done tasks or sf:abnahme follow-up issues, merged (without own pull request: closed) within 7 days (or labeled sf:abnahme-wiederholen by a person), deployed on or after the merge, without an acceptance label; oldest merge first, at most `limit`. */
export async function selectAcceptanceTasks(port: Pick<AcceptancePort, 'candidates' | 'deployed'>, limit: number, now: Date): Promise<AcceptanceCandidate[]> {
  const since = now.getTime() - acceptanceLimits.mergedWithinDays * 86400000;
  const eligible = (await port.candidates(now))
    .filter(c => (c.issue.labels.includes('harness:done') || c.issue.labels.includes(followUpLabel)) && !c.issue.labels.some(l => abnahmeLabels.includes(l)))
    .filter(c => { const merged = Date.parse(c.pullRequest.mergedAt); return Number.isFinite(merged) && (merged >= since || c.issue.labels.includes(repeatLabel)) && merged <= now.getTime(); })
    .sort((a, b) => Date.parse(a.pullRequest.mergedAt) - Date.parse(b.pullRequest.mergedAt) || a.issue.number - b.issue.number);
  const out: AcceptanceCandidate[] = [];
  for (const c of eligible) {
    if (out.length >= limit) break;
    if (await port.deployed(c.pullRequest.mergeSha)) out.push(c);
  }
  return out;
}

/** The calendar day in Europe/Berlin (YYYY-MM-DD) and the time of day (HH:MM). */
export function berlinTime(now: Date): { day: string; time: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(now).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

const cell = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const line = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);
const verdict: Record<AcceptanceResult, string> = { passed: 'bestanden', failed: 'fehlgeschlagen', not_testable: 'nicht prüfbar' };
const headline: Record<AcceptanceResult, string> = { passed: 'Abnahme bestanden', failed: 'Abnahme fehlgeschlagen', not_testable: 'Abnahme nicht prüfbar' };

export interface AcceptanceDeps {
  ports(): AcceptancePort[];
  store: AcceptanceStore;
  service: AcceptanceService;
  /** Base of the monitor's acceptance pages; the run's id is appended. */
  monitorUrl?: string;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
  /** Time the service gets per run, default 15 minutes. */
  timeoutMs?: number;
}
const defaultMonitorUrl = 'https://sf-monitor.srv2127002.hstgr.cloud/abnahmen';

export class AcceptanceRunner {
  private busy = false;
  constructor(private readonly deps: AcceptanceDeps) {}
  private now() { return (this.deps.now ?? (() => new Date()))(); }
  private log(event: Record<string, unknown>) { (this.deps.log ?? (e => console.log(JSON.stringify({ event: 'factory-acceptance', ...e }))))(event); }
  link(id: string) { return `${(this.deps.monitorUrl ?? defaultMonitorUrl).replace(/\/$/, '')}/${id}`; }

  /** One daily pass over all repositories with an acceptance section. Never throws; one run at a time. */
  async runDaily(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.deps.store.prune(this.now()).catch(() => []);
      for (const port of this.deps.ports()) {
        try { if (await this.runRepository(port) === 'stop') break; }
        catch (error) { this.log({ repository: port.repository, outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
    } finally { this.busy = false; }
  }

  private async spentToday(day: string) {
    return (await this.deps.store.list(3, this.now())).filter(r => r.day === day).reduce((sum, r) => sum + r.costUsd, 0);
  }

  async runRepository(port: AcceptancePort): Promise<'done' | 'stop'> {
    const acceptance = (await port.config()).acceptance;
    if (!acceptance) return 'done';
    // The login names must be this repository's own (acceptanceLoginNames); otherwise no run starts and nothing is spent.
    if (!acceptanceLoginBound(port.repositoryId, acceptance.login.usernameEnv, acceptance.login.passwordEnv)) {
      this.log({ repository: port.repository, outcome: 'login-not-bound', expected: acceptanceLoginNames(port.repositoryId) });
      return 'done';
    }
    if (!acceptanceApiBound(port.repositoryId, acceptance.api?.tokenEnv)) {
      this.log({ repository: port.repository, outcome: 'api-token-not-bound', expected: acceptanceApiTokenName(port.repositoryId) });
      return 'done';
    }
    if (!acceptanceDatabaseBound(port.repositoryId, acceptance.database?.urlEnv)) {
      this.log({ repository: port.repository, outcome: 'database-url-not-bound', expected: acceptanceDatabaseUrlName(port.repositoryId) });
      return 'done';
    }
    const now = this.now(), { day } = berlinTime(now);
    // Runs that a crash left half published are finished first, without a new browser run.
    const records = (await this.deps.store.list(acceptanceLimits.maxInvalidDays + 8, now, port.repository));
    for (const r of records) {
      if (r.status === 'completed' && !(r.published.comment && r.published.label && (r.outcome !== 'passed' || !r.chain?.length || r.published.chain))) await this.publish(port, r).catch(() => undefined);
      // An escalation whose label failed after the ops issue was opened: only the label is retried, never a second issue.
      if (r.status === 'escalated' && !r.published.label) {
        await port.addLabel(r.issue, acceptanceLabels.not_testable).then(() => this.deps.store.write({ ...r, published: { ...r.published, label: true } })).catch(() => undefined);
      }
    }
    // maxTasksPerDay counts every attempt of the Berlin day, so a restart of the broker after the daily time never gives a second batch.
    const attemptsToday = records.filter(r => r.day === day).length, quota = acceptance.maxTasksPerDay - attemptsToday;
    if (quota <= 0) { this.log({ repository: port.repository, outcome: 'daily-task-limit', attemptsToday }); return 'done'; }
    const selected = await selectAcceptanceTasks(port, acceptance.maxTasksPerDay + attemptsToday, now);
    let taken = 0;
    for (const task of selected) {
      if (taken >= quota) break;
      // One attempt per task and day; a task with a completed run that was not published yet is not run again.
      // A person's sf:abnahme-wiederholen lifts the earlier result (its label was removed); the attempt of today still counts.
      const repeat = task.issue.labels.includes(repeatLabel);
      if (records.some(r => r.issue === task.issue.number && (r.day === day || !repeat && (r.status === 'completed' || r.status === 'escalated')))) continue;
      const spent = await this.spentToday(day), remaining = acceptanceLimits.dayUsd - spent;
      if (remaining <= 0.01) { this.log({ repository: port.repository, outcome: 'daily-cost-limit', spentUsd: spent }); return 'stop'; }
      taken++;
      const state = await this.runTask(port, acceptance, task, Math.min(acceptanceLimits.runUsd, remaining), records);
      if (state === 'stop') return 'stop';
    }
    this.log({ repository: port.repository, outcome: 'pass-done', selected: selected.length, run: taken });
    return 'done';
  }

  private async runTask(port: AcceptancePort, acceptance: AcceptanceConfig, task: AcceptanceCandidate, budget: number, earlier: RunRecord[]): Promise<'ok' | 'stop'> {
    const now = this.now();
    const id = `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${port.repositoryId}-${task.issue.number}-${randomBytes(4).toString('hex')}`;
    const record: RunRecord = { id, repository: port.repository, repositoryId: port.repositoryId, issue: task.issue.number, issueTitle: task.issue.title.slice(0, 300),
      pullRequest: task.pullRequest.number, status: 'running', outcome: null, day: berlinTime(now).day, startedAt: now.toISOString(), finishedAt: null, costUsd: 0,
      criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, ...(task.chain ? { chain: task.chain.issues } : {}), published: { followUp: false, comment: false, label: false } };
    await this.deps.store.create(id);
    await this.deps.store.write(record);
    let response: ServiceResponse | null = null, unavailable = false;
    try {
      const request: ServiceRequest = { runId: id, repositoryId: port.repositoryId, url: acceptance.url, usernameEnv: acceptance.login.usernameEnv, passwordEnv: acceptance.login.passwordEnv,
        ...(acceptance.notes ? { notes: acceptance.notes } : {}), ...(acceptance.api ? { api: acceptance.api } : {}), ...(acceptance.database ? { database: acceptance.database } : {}),
        ...(task.chain ? { origin: { number: task.chain.origin.number, title: task.chain.origin.title.slice(0, 300), body: task.chain.origin.body.slice(0, 20000) } } : {}), maxCostUsd: Math.round(budget * 100) / 100, timeoutMs: this.deps.timeoutMs ?? acceptanceLimits.runMs,
        task: { issue: { number: task.issue.number, title: task.issue.title.slice(0, 300), body: task.issue.body.slice(0, 20000) },
          pullRequest: { number: task.pullRequest.number, title: task.pullRequest.title.slice(0, 300), body: task.pullRequest.body.slice(0, 10000),
            files: (await port.files(task.pullRequest.number).catch(() => [])).slice(0, 200).map(f => f.slice(0, 300)) } } };
      const parsed = serviceResponseSchema.safeParse(await this.deps.service(request));
      response = parsed.success ? parsed.data : null;
    } catch { unavailable = true; }
    const finished = { ...record, finishedAt: this.now().toISOString() };
    // The service may have used its budget before the connection broke, so the run's budget counts against the day.
    if (unavailable) { await this.deps.store.write({ ...finished, status: 'deferred', reason: 'service-unavailable', costUsd: budget }); return 'stop'; }
    // A cost that is not credible still counts against the day at the run's budget.
    const cost = response ? Math.min(response.costUsd, budget * 1.5) : budget;
    if (!response || response.status === 'invalid') {
      const invalidDays = new Set(earlier.filter(r => r.issue === task.issue.number && (r.status === 'invalid' || r.status === 'escalated')).map(r => r.day)).size + 1;
      if (invalidDays >= acceptanceLimits.maxInvalidDays) {
        const number = await port.createIssue(`Abnahme nicht auswertbar: ${task.issue.title}`.slice(0, 250),
          `Die automatische Abnahme von #${task.issue.number} (PR #${task.pullRequest.number}) lieferte an ${invalidDays} Tagen keine gültige Antwort des Agenten. Die Aufgabe wird nicht mehr automatisch abgenommen und trägt \`${acceptanceLabels.not_testable}\`; bitte von Hand prüfen oder die Abnahme prüfen.`, [opsLabel]);
        // The issue number is stored before the label is set, so a failing label never leads to a second ops issue.
        const escalated: RunRecord = { ...finished, status: 'escalated', reason: 'invalid-answer', costUsd: cost, followUpIssue: number };
        await this.deps.store.write(escalated);
        await port.addLabel(task.issue.number, acceptanceLabels.not_testable);
        if (task.issue.labels.includes(repeatLabel)) await port.removeLabel(task.issue.number, repeatLabel);
        await this.deps.store.write({ ...escalated, published: { ...escalated.published, label: true } });
      } else await this.deps.store.write({ ...finished, status: 'invalid', reason: 'invalid-answer', costUsd: cost });
      this.log({ repository: port.repository, issue: task.issue.number, outcome: 'invalid', invalidDays });
      return 'ok';
    }
    if (response.status === 'limit') {
      await this.deps.store.write({ ...finished, status: 'deferred', reason: response.reason, costUsd: cost });
      this.log({ repository: port.repository, issue: task.issue.number, outcome: 'limit', reason: response.reason });
      // The account is used up: every further run would fail the same way.
      return response.reason === 'usage' ? 'stop' : 'ok';
    }
    const { answer } = response;
    const known = new Map(response.files.map(path => [path.replace(/\//g, '__'), path] as const));
    const files = [...known].filter(([name]) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/.test(name)).map(([name, path]) => ({ name, path }));
    const byBase = (shot: string) => files.find(f => f.name === shot || f.path.split('/').pop() === shot)?.name;
    const completed: RunRecord = { ...finished, status: 'completed', outcome: answer.outcome, costUsd: cost, summary: answer.summary, files,
      criteria: answer.criteria.map(({ evidenceFiles, ...c }) => ({ ...c, screenshots: [...c.screenshots, ...evidenceFiles].flatMap(s => byBase(s) ?? []) })), followUp: answer.followUp ?? null };
    await this.deps.store.write(completed);
    // A GitHub error while publishing never stops the other tasks of the day; the next pass publishes what is missing.
    await this.publish(port, completed, task).catch(error => this.log({ repository: port.repository, issue: task.issue.number, outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
    this.log({ repository: port.repository, issue: task.issue.number, outcome: answer.outcome, costUsd: cost });
    return 'ok';
  }

  /** The GitHub side of a completed run: the follow-up (at most one per run), the comment, the label. Each step once. */
  async publish(port: AcceptancePort, record: RunRecord, task?: AcceptanceCandidate): Promise<void> {
    if (record.status !== 'completed' || !record.outcome) return;
    let current = record;
    const save = async (patch: Partial<RunRecord>) => { current = { ...current, ...patch }; await this.deps.store.write(current); };
    const outcome = record.outcome;
    if ((outcome === 'failed' || outcome === 'not_testable') && record.followUp && !current.published.followUp) {
      // At most one follow-up per run. The chain (original task, then follow-ups) is limited; after that a person gets an sf:ops issue.
      const followUp = record.followUp;
      let number = current.followUpIssue;
      if (!number) {
        const issue = task?.issue ?? (await port.candidates(this.now())).find(c => c.issue.number === record.issue)?.issue;
        const chain = task?.chain ?? (await port.candidates(this.now()).catch(() => [])).find(c => c.issue.number === record.issue)?.chain;
        const isFollowUp = issue?.labels.includes(followUpLabel) ?? false;
        const all = await this.deps.store.list(365, this.now(), record.repository);
        // Depth of this task in the chain: 0 for the original task, n for the n-th follow-up (found through the follow-up issue numbers of earlier runs).
        let depth = 0, cursor = record.issue;
        const seen = new Set<number>();
        for (;;) {
          const parent = all.find(r => r.followUpIssue === cursor && r.issue !== cursor && !seen.has(r.issue));
          if (!parent) break;
          seen.add(parent.issue); depth++; cursor = parent.issue;
        }
        if (isFollowUp && depth === 0) depth = 1;
        const origin = chain ? String(chain.origin.number) : String(cursor);
        const evidence = this.link(record.id);
        const notOk = record.criteria.filter(c => c.result !== 'passed').map(c => `- ${line(c.criterion, 400)} (${verdict[c.result]}): ${line(c.observed, 500)}`).join('\n');
        const failedRun = outcome === 'failed';
        const body = `Die Abnahme von #${record.issue} (Pull Request #${record.pullRequest}) gegen die laufende App ${failedRun ? 'ist fehlgeschlagen' : 'war nicht möglich'}.\n\n` +
          `Abnahme-Ursprung: #${origin}\nAbnahme-Vorgänger: #${record.issue}\n\n` +
          `## Beobachtung und Erwartung\n\nBeobachtet: ${line(followUp.observed, 2000)}\n\nErwartet: ${line(followUp.expected, 2000)}\n\n${notOk ? `Monierte Kriterien:\n${notOk}\n\n` : ''}` +
          `Nachweise (Screenshots, Video, Trace): ${evidence}\n\n## Acceptance criteria\n\n${followUp.acceptanceCriteria.map(c => `- ${line(c, 500)}`).join('\n')}\n`;
        const prefix = failedRun ? 'Abnahme fehlgeschlagen' : 'Abnahme nicht möglich';
        number = depth >= maxFollowUpChain
          ? await port.createIssue(`${prefix}: Kette erreicht Höchstlänge: ${record.issueTitle}`.slice(0, 250), `${body}\n\nDie Kette der Folge-Issues dieser Abnahme (Ursprung #${origin}) hat die Höchstlänge von ${maxFollowUpChain} erreicht; es wird kein weiteres Folge-Issue eröffnet, ein Mensch soll den Befund prüfen.`, [opsLabel])
          : await port.createIssue(`${prefix}: ${record.issueTitle}`.slice(0, 250), body, [followUp.kind === 'fix' ? 'harness:managed' : 'sf:needs-human', followUpLabel]);
      }
      await save({ followUpIssue: number, published: { ...current.published, followUp: true } });
    }
    if (!current.published.comment) {
      const rows = record.criteria.map(c => `| ${cell(c.criterion).slice(0, 400)} | ${verdict[c.result]} | ${cell(c.observed).slice(0, 500)} |`).join('\n');
      const body = `### ${headline[outcome]}\n\nAbnahme von #${record.issue} (Pull Request #${record.pullRequest}) gegen die laufende App.\n\n| Kriterium | Ergebnis | Beobachtung |\n| --- | --- | --- |\n${rows}\n\n${line(record.summary, 3000)}\n\n` +
        `${current.followUpIssue ? `Folge-Issue: #${current.followUpIssue}\n\n` : ''}Nachweise: ${this.link(record.id)}\n`;
      await port.comment(record.issue, body);
      await save({ published: { ...current.published, comment: true } });
    }
    if (!current.published.label) {
      await port.addLabel(record.issue, acceptanceLabels[outcome]);
      // The person's request is spent once the new result label is set, so no further run starts until the label is set again.
      const requested = task ? task.issue.labels.includes(repeatLabel) : (await port.candidates(this.now()).catch(() => [])).find(c => c.issue.number === record.issue)?.issue.labels.includes(repeatLabel);
      if (requested) await port.removeLabel(record.issue, repeatLabel);
      await save({ published: { ...current.published, label: true } });
    }
    // A passed acceptance of a follow-up issue closes the whole chain: result label on every issue before it, the old results removed.
    if (outcome === 'passed' && record.chain?.length && !current.published.chain) {
      const body = `### Abnahme bestanden\n\nDie Kette der Folge-Issues ist abgenommen: Die Abnahme von #${record.issue} bestand, zusammen mit den Kriterien des Ursprungs. Abschließender Lauf: ${this.link(record.id)}\n`;
      for (const issue of record.chain) {
        await port.addLabel(issue, acceptanceLabels.passed);
        for (const old of [acceptanceLabels.failed, acceptanceLabels.not_testable]) await port.removeLabel(issue, old);
        await port.comment(issue, body);
      }
      await save({ published: { ...current.published, chain: true } });
    }
  }

  /** The list the monitor reads (GET /v1/acceptance). */
  async list(days: number, repository?: string) {
    return (await this.deps.store.list(days, this.now(), repository)).map(r => ({ id: r.id, repository: r.repository, issue: r.issue, pullRequest: r.pullRequest, status: r.status,
      outcome: r.outcome, startedAt: r.startedAt, finishedAt: r.finishedAt, costUsd: r.costUsd, summary: r.summary,
      criteria: r.criteria.map(c => ({ criterion: c.criterion, result: c.result, observed: c.observed, files: c.screenshots })), files: r.files.map(f => f.name), followUpIssue: r.followUpIssue }));
  }
}

/** Starts the daily timer: every minute, from `at` (HH:MM, Berlin) on, once per Berlin day. */
export function startAcceptanceSchedule(runner: AcceptanceRunner, at: string, now: () => Date = () => new Date()): () => void {
  let last = '';
  const tick = () => {
    const t = berlinTime(now());
    if (t.time >= at && last !== t.day) { last = t.day; void runner.runDaily(); }
  };
  const timer = setInterval(tick, 60000);
  timer.unref();
  tick();
  return () => clearInterval(timer);
}
