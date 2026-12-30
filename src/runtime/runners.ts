import { readFileSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { quota } from './quota.js';

/**
 * Self-hosted runner fallback (software-factory#110). GitHub-hosted runners stay the default; once the account's
 * Actions budget is used up, GitHub refuses every job of a private repository before it starts. The broker then sets
 * the repository variable SF_RUNNER of every private bound repository to the label of its own runner pool, re-runs
 * the refused jobs once, and removes the variable again when the next billing month (UTC) starts.
 */
export const runnerVariable = 'SF_RUNNER';
export const runnerLabel = 'sf-self-hosted';
/** Names of runner slots, local (directory) and remote (claim API). */
export const runnerSlotPattern = /^[a-z0-9-]{1,40}$/;

export interface RunnerJob {
  id: number; runId: number; status: string; conclusion: string | null; labels: string[];
  runnerId: number | null; steps: number; startedAt: string | null; completedAt: string | null;
  /** When GitHub created (queued) the job; the wait of a job counts from here. */
  createdAt?: string | null;
}
/** coding: the run is a coding run of the executor (its branch is `sf-temporal-executor/<id>`); such runs get pool slots first. */
export interface RunnerRun { id: number; status: string; conclusion: string | null; createdAt: string; coding?: boolean }
export type RunnerRunStatus = 'completed' | 'queued' | 'in_progress' | 'waiting' | 'pending';
/** What one dispense pass found for one repository; ok is false when it could not be read, so nothing is known. */
export interface RunnerDemand {
  repo: RunnerRepositoryPort; ok: boolean; jobs: number; queued: { runId: number; jobId: number; coding?: boolean }[];
  /** Runs with pool jobs that have not ended (empty when not read). */
  runs?: number[];
}
/**
 * The run status each dispense pass lists, in turn: one run list per repository and pass. Queued runs every other
 * pass; in_progress runs (a matrix or follow-up job waiting while others run), waiting runs (environment approval) and
 * pending runs (held back by their concurrency group, with a job that may be queued by now) in between. Runs found with pool jobs are watched until they end, independent of this order.
 */
const demandOrder: RunnerRunStatus[] = ['queued', 'in_progress', 'queued', 'waiting', 'queued', 'pending'];
/** Runs per page of a run list. A full page means more runs wait behind it: the next list of that status reads the next page. */
export const runPageSize = 50;
/** What the fallback needs of one repository. Every call uses a token limited to that repository. */
export interface RunnerRepositoryPort {
  repositoryId: number; repository: string;
  isPrivate(): Promise<boolean>;
  /** The variable's value and when it last changed, or null when it is not set. */
  variable(): Promise<{ value: string; updatedAt: string } | null>;
  setVariable(value: string | null): Promise<void>;
  /** Runs created at or after the time (any creation time when null), newest first, one page of runPageSize (page 1 by default). */
  runs(since: Date | null, status?: RunnerRunStatus, page?: number): Promise<RunnerRun[]>;
  jobs(runId: number): Promise<RunnerJob[]>;
  /** One run, or null when it no longer exists. */
  run(runId: number): Promise<RunnerRun | null>;
  rerunFailedJobs(runId: number): Promise<void>;
  /** A just-in-time configuration of one ephemeral runner with the pool's label, registered to this repository. */
  jitConfig(name: string): Promise<string>;
}
export interface RunnerAlerts { post(text: string): Promise<void> }

/**
 * A job GitHub refused for billing: failed without a runner and without a single step, within seconds. A failure
 * of the job itself always has a runner and steps; a job waiting for a runner stays queued and never fails this way.
 */
export function refusedForBilling(job: RunnerJob): boolean {
  if (job.status !== 'completed' || job.conclusion !== 'failure' || job.runnerId || job.steps > 0) return false;
  if (job.labels.includes(runnerLabel)) return false;
  const started = Date.parse(job.startedAt ?? ''), completed = Date.parse(job.completedAt ?? '');
  return Number.isFinite(started) && Number.isFinite(completed) && completed - started <= 30000;
}
const month = (date: Date) => date.toISOString().slice(0, 7);
const reason = (error: unknown) => error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message
  : error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? `HTTP_${error.status}` : 'OPERATION_FAILED';

export interface RunnerFallbackOptions {
  now?: () => Date; alerts?: RunnerAlerts;
  /** How far back a pass looks for refused jobs. */
  lookbackMs?: number;
  /** How long a repository's visibility is trusted before GitHub is asked again (default one hour). */
  visibilityMaxAgeMs?: number;
  log?: (line: Record<string, unknown>) => void;
  /** True while the installation's GitHub limit is under its reserve; default: the broker's quota (software-factory#530). */
  deferred?: () => boolean;
  /** Identifies the current limit window, so a failure is logged once per window; default: the broker's quota. */
  window?: () => number;
}

export class RunnerFallback {
  private checkedRuns = new Set<number>(); private rerun = new Set<number>();
  private privateRepos = new Map<number, { private: boolean; at: number }>(); private madePublic: RunnerRepositoryPort[] = []; private lastScan = new Map<number, Date>();
  /** The switched repositories as the last pass saw them: the dispenser reads them without asking GitHub again. */
  private onPool: { at: number; repos: RunnerRepositoryPort[]; unread: RunnerRepositoryPort[] } | undefined;
  /** Per repository, the runs with pool jobs that have not ended: read every dispense pass, whatever the run list shows. */
  private watched = new Map<number, Set<number>>(); private demandPass = 0;
  /** Runs known to be coding runs, kept while the run is watched (a watched run is not always in the run list). */
  private codingRuns = new Set<number>();
  /** Pool jobs seen waiting, by job id: the wait is logged when a runner took the job (`runner-job-served`). */
  private waits = new Map<number, { repositoryId: number; repository: string; runId: number; since: number; coding: boolean }>();
  /** Per repository and run status, the page the next run list of that status reads. */
  private runPages = new Map<string, number>();
  private now: () => Date; private log: (line: Record<string, unknown>) => void;
  constructor(private repositories: RunnerRepositoryPort[], private options: RunnerFallbackOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (line => console.log(JSON.stringify(line)));
  }
  private deferred() { return (this.options.deferred ?? (() => quota.deferred()))(); }
  private failureWindow = -1; private failureSeen = new Set<string>();
  /**
   * One `runner-fallback-failed` line per repository, stage and reason in a limit window when GitHub answered 403 or 429
   * (an exhausted limit fails every repository again every minute); other failures are logged each time.
   */
  private failed(line: { repositoryId: number; stage: string; reason: string; [key: string]: unknown }) {
    if (line.reason === 'HTTP_403' || line.reason === 'HTTP_429') {
      const window = (this.options.window ?? (() => quota.windowId()))();
      if (window !== this.failureWindow) { this.failureWindow = window; this.failureSeen.clear(); }
      const key = `${line.repositoryId}|${line.stage}|${line.reason}`;
      if (this.failureSeen.has(key)) return;
      this.failureSeen.add(key);
    }
    this.log({ event: 'runner-fallback-failed', ...line });
  }
  private async privateOnly(unread: RunnerRepositoryPort[] = []): Promise<RunnerRepositoryPort[]> {
    const result: RunnerRepositoryPort[] = [], now = this.now().getTime(), maxAge = this.options.visibilityMaxAgeMs ?? 3600000;
    for (const repo of this.repositories) {
      // Public repositories have free standard runners and must never run their (fork) jobs on the pool. Visibility can
      // change, so it is asked again after maxAge; until GitHub answers, a repository counts as public.
      const known = this.privateRepos.get(repo.repositoryId);
      if (!known || now - known.at > maxAge) {
        try {
          const isPrivate = await repo.isPrivate();
          if (known?.private && !isPrivate) this.madePublic.push(repo);
          this.privateRepos.set(repo.repositoryId, { private: isPrivate, at: now });
        } catch (error) {
          this.privateRepos.delete(repo.repositoryId); unread.push(repo);
          this.failed({ repositoryId: repo.repositoryId, stage: 'visibility', reason: reason(error) });
          continue;
        }
      }
      if (this.privateRepos.get(repo.repositoryId)?.private) result.push(repo);
    }
    return result;
  }
  /** Removes SF_RUNNER from repositories that became public while switched, so their jobs go back to GitHub's runners. */
  private async unswitchPublic() {
    const repos = this.madePublic.splice(0);
    for (const repo of repos) {
      try {
        if ((await repo.variable())?.value !== runnerLabel) continue;
        await repo.setVariable(null);
        this.log({ event: 'runner-fallback-public', repositoryId: repo.repositoryId });
      } catch (error) {
        this.madePublic.push(repo);
        this.failed({ repositoryId: repo.repositoryId, stage: 'public', reason: reason(error) });
      }
    }
  }
  /**
   * The repositories currently switched to the pool. With maxAgeMs, the last pass's answer is reused while it is that
   * young: the broker, the planner and the pool share one App installation's 5000 requests per hour.
   */
  async switched(maxAgeMs = 0): Promise<RunnerRepositoryPort[]> {
    if (maxAgeMs && this.onPool && this.now().getTime() - this.onPool.at <= maxAgeMs) return this.onPool.repos;
    // Under the reserve the last answer stands until the window resets; without one, nothing is switched as far as we know.
    if (this.deferred()) return this.onPool?.repos ?? [];
    const result: RunnerRepositoryPort[] = [], unread: RunnerRepositoryPort[] = [];
    for (const repo of await this.privateOnly(unread)) {
      try { if ((await repo.variable())?.value === runnerLabel) result.push(repo); }
      catch (error) { unread.push(repo); this.failed({ repositoryId: repo.repositoryId, stage: 'variable', reason: reason(error) }); }
    }
    this.onPool = { at: this.now().getTime(), repos: result, unread };
    return result;
  }
  /** Refused runs of one repository since its last scan; each run is inspected once. */
  private async refusedRuns(repo: RunnerRepositoryPort, now: Date): Promise<number[]> {
    const since = this.lastScan.get(repo.repositoryId) ?? new Date(now.getTime() - (this.options.lookbackMs ?? 2 * 3600000));
    const refused: number[] = [];
    for (const run of await repo.runs(new Date(since.getTime() - 120000), 'completed')) {
      if (run.conclusion !== 'failure' || this.checkedRuns.has(run.id)) continue;
      this.checkedRuns.add(run.id);
      if ((await repo.jobs(run.id)).some(refusedForBilling)) refused.push(run.id);
    }
    this.lastScan.set(repo.repositoryId, now);
    return refused;
  }
  /**
   * One pass: switches back at the start of a new billing month, otherwise looks for refused jobs. The budget is the
   * account's, so a refusal in one private repository switches all of them.
   */
  async pass(): Promise<'switched' | 'restored' | 'unchanged'> {
    if (this.deferred()) return 'unchanged';
    const unread: RunnerRepositoryPort[] = [], now = this.now(), repos = await this.privateOnly(unread);
    await this.unswitchPublic();
    const state = new Map<number, { value: string; updatedAt: string } | null>();
    for (const repo of repos) {
      try { state.set(repo.repositoryId, await repo.variable()); }
      catch (error) { unread.push(repo); this.failed({ repositoryId: repo.repositoryId, stage: 'variable', reason: reason(error) }); }
    }
    const onPool = repos.filter(r => state.get(r.repositoryId)?.value === runnerLabel);
    this.onPool = { at: now.getTime(), repos: onPool, unread };
    // A new month brings new included minutes and a new budget period: back to GitHub-hosted runners.
    const stale = onPool.filter(r => month(new Date(state.get(r.repositoryId)!.updatedAt)) !== month(now));
    if (stale.length) {
      for (const repo of stale) {
        try { await repo.setVariable(null); if (this.onPool) this.onPool.repos = this.onPool.repos.filter(r => r !== repo); }
        catch (error) { this.failed({ repositoryId: repo.repositoryId, stage: 'restore', reason: reason(error) }); }
      }
      this.log({ event: 'runner-fallback-restored', repositories: stale.map(r => r.repositoryId) });
      await this.alert(`SF Runner: Neuer Abrechnungsmonat, Jobs laufen wieder auf GitHub-hosted Runnern (${stale.map(r => r.repository).join(', ')}).`);
      return 'restored';
    }
    const refused = new Map<RunnerRepositoryPort, number[]>();
    for (const repo of repos) {
      if (!state.has(repo.repositoryId)) continue;
      try { const runs = await this.refusedRuns(repo, now); if (runs.length) refused.set(repo, runs); }
      catch (error) { this.failed({ repositoryId: repo.repositoryId, stage: 'scan', reason: reason(error) }); }
    }
    if (!refused.size) return 'unchanged';
    // Already on the pool: a refusal there comes from a workflow that ignores SF_RUNNER; re-running would not help.
    const hosted = repos.filter(r => state.has(r.repositoryId) && state.get(r.repositoryId)?.value !== runnerLabel);
    if (!hosted.length) {
      this.log({ event: 'runner-fallback-refused-on-pool', repositories: [...refused.keys()].map(r => r.repositoryId) });
      return 'unchanged';
    }
    const moved: RunnerRepositoryPort[] = [];
    for (const repo of hosted) {
      try { await repo.setVariable(runnerLabel); moved.push(repo); this.onPool?.repos.push(repo); }
      catch (error) { this.failed({ repositoryId: repo.repositoryId, stage: 'switch', reason: reason(error) }); }
    }
    let rerun = 0;
    for (const [repo, runs] of refused) {
      if (!moved.includes(repo)) continue;
      for (const runId of runs) {
        if (this.rerun.has(runId)) continue;
        this.rerun.add(runId);
        try { await repo.rerunFailedJobs(runId); rerun++; }
        catch (error) { this.failed({ repositoryId: repo.repositoryId, stage: 'rerun', runId, reason: reason(error) }); }
      }
    }
    this.log({ event: 'runner-fallback-switched', repositories: moved.map(r => r.repositoryId), rerunRuns: rerun });
    if (moved.length) await this.alert(`SF Runner: Das Actions-Budget ist erschöpft, GitHub startet keine Jobs privater Repos mehr. `
      + `Umgeschaltet auf die eigenen Runner: ${moved.map(r => r.repository).join(', ')}. ${rerun} abgelehnte Läufe neu gestartet. `
      + `Zurück auf GitHub-hosted zum Monatsanfang.`);
    return moved.length ? 'switched' : 'unchanged';
  }
  /**
   * Queued jobs waiting for the pool, per switched repository, plus an entry with ok false for every repository whose
   * switch or runs could not be read. One run list per repository and pass, by status and not by creation time: a
   * re-run keeps the creation time of the original run, which may be days old. Jobs are read for the listed runs that
   * have not ended and for the watched runs; a watched run whose jobs all ended stays watched until the run itself has
   * ended. A full page moves the next list of the same status to the next page, so
   * every waiting run is seen within a few passes however many newer runs wait in front of it.
   */
  async demand(switchedMaxAgeMs = 0): Promise<RunnerDemand[]> {
    const switched = await this.switched(switchedMaxAgeMs), unread = this.onPool?.unread ?? [];
    const status = demandOrder[this.demandPass++ % demandOrder.length]!, result: RunnerDemand[] = [];
    const kept = new Set(switched.concat(unread).map(r => r.repositoryId));
    for (const id of [...this.watched.keys()]) if (!kept.has(id)) this.watched.delete(id);
    for (const key of [...this.runPages.keys()]) if (!kept.has(Number(key.split(':')[0]))) this.runPages.delete(key);
    for (const repo of switched) {
      const queued: { runId: number; jobId: number; coding?: boolean }[] = [], watched = new Set<number>(), taken = new Set<number>();
      const nowMs = this.now().getTime();
      try {
        const runs = new Set(this.watched.get(repo.repositoryId));
        const pageKey = `${repo.repositoryId}:${status}`, page = this.runPages.get(pageKey) ?? 1, listed = await repo.runs(null, status, page);
        if (listed.length >= runPageSize) this.runPages.set(pageKey, page + 1); else this.runPages.delete(pageKey);
        for (const run of listed) if (run.status !== 'completed') { runs.add(run.id); if (run.coding) this.codingRuns.add(run.id); }
        for (const runId of runs) {
          let jobs: RunnerJob[];
          try { jobs = await repo.jobs(runId); }
          catch (error) { if (reason(error) === 'HTTP_404') continue; throw error; } // a deleted run waits for nothing
          const pool = jobs.filter(j => j.labels.includes(runnerLabel));
          for (const job of pool) {
            if (job.status === 'queued') {
              queued.push({ runId, jobId: job.id, coding: this.codingRuns.has(runId) });
              if (!this.waits.has(job.id)) {
                const created = job.createdAt ? Date.parse(job.createdAt) : NaN;
                this.waits.set(job.id, { repositoryId: repo.repositoryId, repository: repo.repository, runId, since: Number.isFinite(created) && created <= nowMs ? created : nowMs, coding: this.codingRuns.has(runId) });
              }
            } else if (job.runnerId !== null || job.status === 'in_progress') taken.add(job.id);
          }
          if (!pool.length) continue;
          if (jobs.some(j => j.status !== 'completed')) { watched.add(runId); continue; }
          // All jobs seen have ended, but a run can still go on (a dynamic matrix or follow-up job not created yet):
          // only the run's own status ends watching it, and with it the run's alert state.
          const own = await repo.run(runId);
          if (own && own.status !== 'completed') watched.add(runId);
        }
      } catch (error) {
        this.failed({ repositoryId: repo.repositoryId, stage: 'demand', reason: reason(error) });
        result.push({ repo, ok: false, jobs: 0, queued: [] });
        continue;
      }
      this.watched.set(repo.repositoryId, watched);
      this.served(repo.repositoryId, new Set(queued.map(q => q.jobId)), taken, nowMs);
      queued.sort((a, b) => Number(!!b.coding) - Number(!!a.coding));
      result.push({ repo, ok: true, jobs: queued.length, queued, runs: [...watched] });
    }
    for (const repo of unread) result.push({ repo, ok: false, jobs: 0, queued: [] });
    for (const [id, wait] of this.waits) if (!kept.has(wait.repositoryId)) this.waits.delete(id); // no longer on the pool: nothing to wait for
    // Repositories with a waiting coding job get the next free slot first (stable: the order is otherwise kept).
    const codingFirst = (d: RunnerDemand) => d.queued.some(q => q.coding) ? 0 : 1;
    result.sort((a, b) => codingFirst(a) - codingFirst(b));
    const open = new Set([...this.watched.values()].flatMap(w => [...w]));
    for (const id of this.codingRuns) if (!open.has(id)) this.codingRuns.delete(id);
    return result;
  }
  /**
   * A waiting job that is no longer queued and has a runner (or runs) was served: one log line with its wait. A job that
   * vanished (cancelled, run deleted) is dropped without a line, so the waits stay those of real hand-overs.
   */
  private served(repositoryId: number, queued: Set<number>, taken: Set<number>, nowMs: number) {
    for (const [id, wait] of this.waits) {
      if (wait.repositoryId !== repositoryId || queued.has(id)) continue;
      this.waits.delete(id);
      if (!taken.has(id)) continue;
      this.log({ event: 'runner-job-served', jobId: id, runId: wait.runId, repositoryId, repository: wait.repository, coding: wait.coding,
        waitMinutes: Math.round((nowMs - wait.since) / 600) / 100 });
    }
  }
  /** Posts an alert; true once it is delivered (or no alert channel is configured), false when the delivery failed. */
  async notify(text: string): Promise<boolean> {
    if (!this.options.alerts) return true;
    try { await this.options.alerts.post(text); return true; }
    catch (error) { this.log({ event: 'runner-alert-failed', reason: reason(error) }); return false; }
  }
  private async alert(text: string) {
    try { await this.options.alerts?.post(text); } catch { /* an alert never stops the switch */ }
  }
}

/**
 * Hands just-in-time runner configurations to the pool through one directory per runner slot (a volume shared with
 * exactly one runner container). The runner reads and deletes the file and runs one job. The runners hold no broker
 * token and have no network path to the broker, so a job cannot ask for registrations itself.
 */
const reasonEveryMs = 600000, waitAlertMs = 1800000, alertRetryMaxMs = 1800000;
/** A pool job seen waiting, and since when. */
interface WaitingJob { repositoryId: number; repository: string; runId: number; since: number }
/** The alert of one run: delivered, or when the next delivery attempt is due. Kept until the run ends. */
interface RunAlert { repositoryId: number; alerted: boolean; attempts: number; retryAt: number }
export class RunnerDispenser {
  private assigned = new Map<string, number>();
  /** A remote pool that takes new work while it is live; the local slots then only finish what they hold (drain). */
  private remote: RemoteRunnerPool | undefined;
  private mode: RunnerPoolMode | undefined;
  constructor(private fallback: RunnerFallback, private slotsDir: string, private log: (line: Record<string, unknown>) => void = line => console.log(JSON.stringify(line)),
    /** How long the switched repositories of the fallback's last pass are trusted. */
    private switchedMaxAgeMs = 600000, private now: () => Date = () => new Date()) {}
  attach(remote: RemoteRunnerPool) { this.remote = remote; }
  /** Waiting pool jobs by job id, the last reason per repository and when each repository and reason was last logged. */
  private waiting = new Map<number, WaitingJob>();
  /** Alert state per run id: one alert per run, also when its pool jobs wait one after another. */
  private runAlerts = new Map<number, RunAlert>();
  /** True while pool jobs are tracked as waiting: their passes must go on after the last repository left the pool. */
  tracking(): boolean { return this.waiting.size > 0; }
  private lastReason = new Map<number, string>(); private reasonLogged = new Map<string, number>();
  private noteReason(repositoryId: number, repository: string, why: string, runIds: number[]) {
    this.lastReason.set(repositoryId, why);
    const key = `${repositoryId}:${why}`, at = this.now().getTime(), last = this.reasonLogged.get(key);
    if (last !== undefined && at - last < reasonEveryMs) return;
    this.reasonLogged.set(key, at);
    this.log({ event: 'runner-not-served', repositoryId, repository, runIds, reason: why });
  }
  /** Configurations written but not yet picked up, per repository: each covers one waiting job. */
  async pendingByRepository(): Promise<Map<number, number>> {
    const pending = new Map<number, number>();
    for (const slot of await this.slots()) {
      const repositoryId = this.assigned.get(slot);
      if (!repositoryId) continue;
      try { await stat(join(this.slotsDir, slot, 'jitconfig')); pending.set(repositoryId, (pending.get(repositoryId) ?? 0) + 1); } catch { /* picked up */ }
    }
    return pending;
  }
  /** Local slots that hold a configuration or run a job. */
  async busySlots(): Promise<number> {
    let busy = 0;
    for (const slot of await this.slots()) if (!await this.idle(slot)) busy++;
    return busy;
  }
  private report(mode: RunnerPoolMode, busy: number) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.log({ event: 'runner-pool-mode', mode, localBusySlots: busy });
  }
  async slots(): Promise<string[]> {
    try { return (await readdir(this.slotsDir, { withFileTypes: true })).filter(d => d.isDirectory() && runnerSlotPattern.test(d.name)).map(d => d.name).sort(); }
    catch { return []; }
  }
  private async idle(slot: string): Promise<boolean> {
    const file = join(this.slotsDir, slot, 'jitconfig');
    try { await stat(file); return false; } catch { /* no pending configuration */ }
    // The runner leaves 'busy' while a job runs and removes it when the job ended.
    try { await stat(join(this.slotsDir, slot, 'busy')); return false; } catch { return true; }
  }
  /**
   * Fills idle slots with configurations for queued jobs and returns the number handed out. While the remote pool is
   * live it hands out nothing locally (the local slots drain), but still follows every waiting job: reasons, the wait
   * and the 30-minute alert do not depend on which pool serves.
   */
  async pass(): Promise<number> {
    const remote = this.remote?.live() ? this.remote : undefined;
    const slots = await this.slots(), idle: string[] = [], pending = new Map<number, number>();
    for (const slot of slots) {
      if (await this.idle(slot)) { if (!remote) idle.push(slot); continue; }
      // A configuration not yet picked up already covers one waiting job of its repository.
      const repositoryId = this.assigned.get(slot);
      try { await stat(join(this.slotsDir, slot, 'jitconfig')); if (repositoryId) pending.set(repositoryId, (pending.get(repositoryId) ?? 0) + 1); } catch { /* running */ }
    }
    if (remote) {
      // Rolling transition: the remote pool takes every new job, the local slots finish what they already hold.
      const busy = await this.busySlots();
      this.report(busy ? 'draining' : 'remote', busy);
    } else this.report('local', slots.length - idle.length);
    // Configurations the remote pool received moments ago cover waiting jobs too (pool went quiet mid-hand-out).
    for (const [repositoryId, count] of this.remote?.pending() ?? []) pending.set(repositoryId, (pending.get(repositoryId) ?? 0) + count);
    // Looked at even without an idle slot (one run list per switched repository), so a waiting job never goes unnoticed.
    // With a live remote pool its demand answer is reused, so GitHub is not asked twice.
    const demand = remote ? await remote.currentDemand() : await this.fallback.demand(this.switchedMaxAgeMs), nowMs = this.now().getTime();
    let handed = 0;
    for (const { repo, ok, jobs, queued, runs } of demand) {
      // Not read this pass: what is known about its waiting jobs stays, the wait keeps counting.
      if (!ok) continue;
      // One line per pass and repository with waiting jobs, so a job the pass overlooked is visible in the log (#780).
      if (jobs > 0) this.log({ event: 'runner-pass-waiting', repositoryId: repo.repositoryId, repository: repo.repository, jobs, runs: runs?.length ?? 0 });
      let left = jobs - (pending.get(repo.repositoryId) ?? 0), given = 0, why = '';
      if (left <= 0) why = 'configuration-pending-pickup';
      else if (remote) why = remote.failure(repo.repositoryId) ?? 'no-remote-claim';
      else if (!slots.length) why = 'no-runner-slots';
      while (left > 0 && idle.length) {
        const slot = idle.shift()!, name = `sf-${slot}-${Date.now().toString(36)}`;
        try {
          const config = await repo.jitConfig(name);
          const dir = join(this.slotsDir, slot), tmp = join(dir, '.jitconfig.tmp');
          await mkdir(dir, { recursive: true });
          await writeFile(tmp, config, { mode: 0o666 });
          await rename(tmp, join(dir, 'jitconfig'));
          this.assigned.set(slot, repo.repositoryId);
          this.log({ event: 'runner-dispensed', slot, repositoryId: repo.repositoryId });
          handed++; given++; left--;
        } catch (error) {
          why = `jit-configuration-refused (${reason(error)})`;
          this.log({ event: 'runner-fallback-failed', repositoryId: repo.repositoryId, stage: 'jit', reason: reason(error) });
          break;
        }
      }
      if (left > 0 && !why) why = 'no-idle-slot';
      if (queued.length && !given && why) this.noteReason(repo.repositoryId, repo.repository, why, [...new Set(queued.map(q => q.runId))]);
      else if (left > 0 && why) this.lastReason.set(repo.repositoryId, why);
      else this.lastReason.delete(repo.repositoryId);
      const seen = new Set(queued.map(q => q.jobId));
      for (const [id, job] of this.waiting) if (job.repositoryId === repo.repositoryId && !seen.has(id)) this.waiting.delete(id);
      for (const q of queued) if (!this.waiting.has(q.jobId)) {
        this.waiting.set(q.jobId, { repositoryId: repo.repositoryId, repository: repo.repository, runId: q.runId, since: nowMs });
      }
      // A run's alert state goes once the run has ended (no pool job left that has not completed) and nothing of it waits.
      const open = new Set(runs ?? []), waitingRuns = new Set(queued.map(q => q.runId));
      for (const [runId, alert] of this.runAlerts) if (alert.repositoryId === repo.repositoryId && !open.has(runId) && !waitingRuns.has(runId)) this.runAlerts.delete(runId);
    }
    // A repository no longer switched (and not merely unreadable) gets no runner from the pool any more.
    const listed = new Set(demand.map(d => d.repo.repositoryId)), gone = new Map<number, WaitingJob[]>();
    for (const [id, job] of this.waiting) if (!listed.has(job.repositoryId)) { gone.set(job.repositoryId, [...gone.get(job.repositoryId) ?? [], job]); this.waiting.delete(id); }
    for (const [runId, alert] of this.runAlerts) if (!listed.has(alert.repositoryId)) this.runAlerts.delete(runId);
    for (const [repositoryId, jobs] of gone) this.noteReason(repositoryId, jobs[0]!.repository, 'repository-not-switched', [...new Set(jobs.map(j => j.runId))]);
    await this.alertLongWaits(new Set(demand.filter(d => d.ok).map(d => d.repo.repositoryId)), nowMs);
    return handed;
  }
  /**
   * One Slack alert per run whose pool jobs wait longer than 30 minutes, kept per run until the run ends: a matrix or
   * follow-up job of an alerted run that waits later alerts no second time. A failed delivery is retried with a capped
   * backoff.
   */
  private async alertLongWaits(read: Set<number>, nowMs: number) {
    const due = new Map<number, WaitingJob[]>();
    for (const job of this.waiting.values()) {
      const alert = this.runAlerts.get(job.runId);
      if (alert?.alerted || !read.has(job.repositoryId) || nowMs - job.since <= waitAlertMs || nowMs < (alert?.retryAt ?? 0)) continue;
      due.set(job.runId, [...due.get(job.runId) ?? [], job]);
    }
    for (const [runId, jobs] of due) {
      const first = jobs[0]!, minutes = Math.floor((nowMs - Math.min(...jobs.map(j => j.since))) / 60000);
      const why = this.lastReason.get(first.repositoryId) ?? 'unbekannt (kein Grund protokolliert)';
      this.log({ event: 'runner-wait-alert', repositoryId: first.repositoryId, repository: first.repository, runId, jobs: jobs.length, reason: why });
      const delivered = await this.fallback.notify(`SF Runner: ${jobs.length === 1 ? 'Ein Job wartet' : `${jobs.length} Jobs warten`} seit ${minutes} Minuten `
        + `auf den Runner-Pool und ${jobs.length === 1 ? 'wird' : 'werden'} nicht bedient. Repository ${first.repository}, Run ${runId}, letzter Grund: ${why}.`);
      const alert = this.runAlerts.get(runId) ?? { repositoryId: first.repositoryId, alerted: false, attempts: 0, retryAt: 0 };
      this.runAlerts.set(runId, alert);
      if (delivered) { alert.alerted = true; continue; }
      alert.attempts++;
      alert.retryAt = nowMs + Math.min(60000 * 2 ** (alert.attempts - 1), alertRetryMaxMs);
    }
  }
}

/** A runner version as a slot reports it and as a release tag names it: digits and dots, short. */
export const runnerVersionPattern = /^(?=.{3,20}$)[0-9]+(\.[0-9]+){1,3}$/;
export interface RunnerRelease { version: string; publishedAt: string }

/** The latest release of the public repository actions/runner; unauthenticated, so no token leaves the broker for it. */
export async function latestRunnerRelease(call: typeof fetch = fetch): Promise<RunnerRelease> {
  const response = await call('https://api.github.com/repos/actions/runner/releases/latest', {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'software-factory', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Object.assign(new Error('RELEASE_LOOKUP_FAILED'), { status: response.status });
  const body = await response.json() as { tag_name?: unknown; published_at?: unknown };
  const version = typeof body.tag_name === 'string' ? body.tag_name.replace(/^v/, '') : '';
  if (!runnerVersionPattern.test(version) || typeof body.published_at !== 'string' || !Number.isFinite(Date.parse(body.published_at))) throw new Error('INVALID_RELEASE');
  return { version, publishedAt: body.published_at };
}
const olderVersion = (a: string, b: string) => {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) < (right[i] ?? 0);
  return false;
};
const dayMs = 86400000, releaseMaxAgeMs = dayMs / 2, outdatedAfterMs = 10 * dayMs, repeatAfterMs = 7 * dayMs, jobsStopAfterMs = 30 * dayMs;
const silentAfterMs = dayMs, contactSaveMs = 60000;
const germanDate = (ms: number) => new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' }).format(ms);

interface SlotContact { seenAt: number; version?: string; silentReported?: boolean }
interface PoolState {
  slots: Record<string, SlotContact>;
  /** When each finding (`slot|latest version`) was last delivered. */
  reported: Record<string, number>;
  release?: RunnerRelease & { readAt: number };
}
export interface RunnerPoolWatchOptions {
  now?: () => number; log?: (line: Record<string, unknown>) => void;
  /** Where contacts and delivered warnings survive a broker restart; without it they are kept in memory only. */
  stateFile?: string;
  latestRelease?: () => Promise<RunnerRelease>;
}
/**
 * Watches the remote pool from outside (software-factory#1151): GitHub stops giving jobs to a runner that did not install
 * a release within 30 days, so a slot that stays behind, or a pool that no longer answers, is reported in Slack.
 */
export class RunnerPoolWatch {
  private state: PoolState = { slots: {}, reported: {} };
  private saved = new Map<string, number>(); private chain: Promise<void> = Promise.resolve();
  private now: () => number; private log: (line: Record<string, unknown>) => void;
  constructor(private notify: (text: string) => Promise<boolean>, private options: RunnerPoolWatchOptions = {}) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (line => console.log(JSON.stringify(line)));
    if (!options.stateFile) return;
    try {
      const stored = JSON.parse(readFileSync(options.stateFile, 'utf8')) as Partial<PoolState>;
      this.state = { slots: stored.slots ?? {}, reported: stored.reported ?? {}, ...(stored.release ? { release: stored.release } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log({ event: 'runner-state-file-failed', stage: 'read' });
    }
  }
  private save() {
    const file = this.options.stateFile;
    if (!file) return;
    this.chain = this.chain.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(this.state));
      await rename(`${file}.tmp`, file);
    }).catch(() => { this.log({ event: 'runner-state-file-failed', stage: 'write' }); });
  }
  /** Resolves once every pending write of the state file has finished. */
  flush(): Promise<void> { return this.chain; }
  /** A slot contacted the broker. A claim states the slot's version (or none); a release says nothing about it. */
  contact(slot: string, claim?: { version: string | undefined }) {
    const known = this.state.slots[slot], at = this.now(), version = claim ? claim.version : known?.version;
    this.state.slots[slot] = { seenAt: at, ...(version ? { version } : {}) };
    if (known && !known.silentReported && known.version === version && at - (this.saved.get(slot) ?? 0) < contactSaveMs) return;
    this.saved.set(slot, at);
    this.save();
  }
  private async release(): Promise<RunnerRelease | undefined> {
    const known = this.state.release;
    if (known && this.now() - known.readAt < releaseMaxAgeMs) return known;
    try {
      const latest = await (this.options.latestRelease ?? latestRunnerRelease)();
      this.state.release = { ...latest, readAt: this.now() };
      this.save();
      return this.state.release;
    } catch (error) {
      this.log({ event: 'runner-release-lookup-failed', reason: reason(error) });
      return undefined;
    }
  }
  /** One check: slots that went silent, then slots behind the latest release. A failed delivery is tried again. */
  async check(): Promise<void> {
    for (const [slot, contact] of Object.entries(this.state.slots)) {
      if (contact.silentReported || this.now() - contact.seenAt <= silentAfterMs) continue;
      const delivered = await this.notify(`SF Runner: Der Runner-Pool antwortet nicht. Slot ${slot} hat sich seit mehr als 24 Stunden nicht beim Broker gemeldet.`);
      // A contact during the delivery replaced the entry: the slot is back and may be reported again later.
      if (delivered && this.state.slots[slot] === contact) { contact.silentReported = true; this.save(); }
    }
    const latest = await this.release();
    if (!latest) return;
    const published = Date.parse(latest.publishedAt);
    if (this.now() - published <= outdatedAfterMs) return;
    for (const [key, at] of Object.entries(this.state.reported)) if (this.now() - at >= repeatAfterMs) delete this.state.reported[key];
    for (const [slot, { seenAt, version }] of Object.entries(this.state.slots)) {
      // A silent slot's version is old news (the slot may be gone for good); the silence warning covers it.
      if (!version || this.now() - seenAt > silentAfterMs || !olderVersion(version, latest.version)) continue;
      const key = `${slot}|${latest.version}`;
      if (this.state.reported[key] !== undefined) continue;
      this.log({ event: 'runner-version-outdated', slot, version, latest: latest.version });
      const delivered = await this.notify(`SF Runner: Slot ${slot} läuft mit actions-runner ${version}, aktuell ist ${latest.version}. `
        + `Ab dem ${germanDate(published + jobsStopAfterMs)} gibt GitHub diesem Slot keine Jobs mehr, wenn er bis dahin nicht aktualisiert ist.`);
      if (delivered) { this.state.reported[key] = this.now(); this.save(); }
    }
  }
  /** Checks shortly after the start (live slots have claimed by then) and then hourly; returns the stop function. */
  start(intervalMs = 3600000, firstMs = 600000): () => void {
    let stopped = false, timer: NodeJS.Timeout;
    const run = async () => {
      try { await this.check(); } catch (error) { this.log({ event: 'runner-pool-watch-failed', reason: reason(error) }); }
      if (!stopped) timer = setTimeout(() => void run(), intervalMs);
    };
    timer = setTimeout(() => void run(), firstMs);
    return () => { stopped = true; clearTimeout(timer); };
  }
}

export type RunnerPoolMode = 'local' | 'remote' | 'draining';
export interface RemoteRunnerPoolOptions {
  now?: () => number; log?: (line: Record<string, unknown>) => void;
  /** A pool that claimed within this window is live and takes all new work (default 5 minutes). */
  liveWindowMs?: number;
  /** How long a handed-out configuration counts against waiting jobs before GitHub has assigned it (default 2 minutes). */
  pickupWindowMs?: number;
  /** How long one demand answer serves further claims: every slot polls, GitHub is asked once (default 30 s). */
  demandMaxAgeMs?: number;
  switchedMaxAgeMs?: number;
  stateFile?: string;
  latestRelease?: () => Promise<RunnerRelease>;
}
/**
 * Runner pool on another machine (software-factory#359). It cannot share a volume with the broker, so each of its
 * slots asks over HTTPS for work ("claim") with the pool token and gets at most one just-in-time configuration for a
 * job waiting in a switched private repository. The pool holds no GitHub credential; the configuration registers
 * exactly one ephemeral runner. While the pool claims, the local dispenser drains (see RunnerDispenser.pass).
 */
export class RemoteRunnerPool {
  private lastSeen = 0;
  private issued = new Map<string, { repositoryId: number; at: number }>();
  private demandCache: { at: number; value: RunnerDemand[] } | undefined;
  /** The last refused configuration per repository, until a configuration for it is handed out again. */
  private failures = new Map<number, string>();
  private now: () => number; private log: (line: Record<string, unknown>) => void;
  /** Version and last contact per slot, and the warnings about them. */
  readonly watch: RunnerPoolWatch;
  constructor(private fallback: RunnerFallback, private local: RunnerDispenser | null, private options: RemoteRunnerPoolOptions = {}) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (line => console.log(JSON.stringify(line)));
    this.watch = new RunnerPoolWatch(text => fallback.notify(text), { now: this.now, log: this.log,
      ...(options.stateFile ? { stateFile: options.stateFile } : {}), ...(options.latestRelease ? { latestRelease: options.latestRelease } : {}) });
  }
  live(): boolean { return this.lastSeen > 0 && this.now() - this.lastSeen <= (this.options.liveWindowMs ?? 300000); }
  /** Configurations handed out within the pickup window, per repository. */
  pending(): Map<number, number> {
    const result = new Map<number, number>(), window = this.options.pickupWindowMs ?? 120000;
    for (const [slot, issued] of this.issued) {
      if (this.now() - issued.at > window) { this.issued.delete(slot); continue; }
      result.set(issued.repositoryId, (result.get(issued.repositoryId) ?? 0) + 1);
    }
    return result;
  }
  /** Why the last configuration for the repository was refused, while no later one was handed out. */
  failure(repositoryId: number): string | undefined { return this.failures.get(repositoryId); }
  /** The demand answer of the last claim, or a new one when it is older than the demand window. */
  async currentDemand(): Promise<RunnerDemand[]> {
    const maxAge = this.options.demandMaxAgeMs ?? 30000;
    if (this.demandCache && this.now() - this.demandCache.at < maxAge) return this.demandCache.value;
    const value = await this.fallback.demand(this.options.switchedMaxAgeMs ?? 600000);
    this.demandCache = { at: this.now(), value };
    return value;
  }
  /** One idle slot asks for work: a configuration, or null when no job waits for the pool. */
  async claim(slot: string, runnerVersion?: string): Promise<string | null> {
    if (!runnerSlotPattern.test(slot)) throw new Error('INVALID_RUNNER_SLOT');
    this.lastSeen = this.now();
    this.watch.contact(slot, { version: runnerVersion });
    // A slot that asks again is idle: whatever it received before was used or discarded.
    this.issued.delete(slot);
    const demand = await this.currentDemand();
    if (!demand.length) return null;
    const pending = this.pending();
    for (const [repositoryId, count] of await this.local?.pendingByRepository() ?? []) pending.set(repositoryId, (pending.get(repositoryId) ?? 0) + count);
    for (const { repo, jobs } of demand) {
      if (jobs - (pending.get(repo.repositoryId) ?? 0) <= 0) continue;
      const name = `sf-remote-${slot}-${this.now().toString(36)}`;
      try {
        const config = await repo.jitConfig(name);
        this.issued.set(slot, { repositoryId: repo.repositoryId, at: this.now() });
        this.failures.delete(repo.repositoryId);
        this.log({ event: 'runner-dispensed', slot, remote: true, repositoryId: repo.repositoryId });
        return config;
      } catch (error) {
        this.log({ event: 'runner-fallback-failed', repositoryId: repo.repositoryId, stage: 'jit', remote: true, reason: reason(error) });
        this.failures.set(repo.repositoryId, `jit-configuration-refused (${reason(error)})`);
        return null;
      }
    }
    return null;
  }
  /** The slot finished its job and wiped itself. */
  release(slot: string) {
    if (!runnerSlotPattern.test(slot)) throw new Error('INVALID_RUNNER_SLOT');
    this.lastSeen = this.now();
    this.watch.contact(slot);
    this.issued.delete(slot);
  }
}

/** Runs the fallback check every interval and the dispenser more often while any repository is switched. */
// Each dispense pass costs one run list per switched repository (plus one job list per run that has not ended and
// waits for or uses the pool): every 60 s keeps the pool's share of the App installation's 5000 requests per hour
// small next to the broker's reconcile passes.
export function startRunnerFallback(fallback: RunnerFallback, dispenser: RunnerDispenser | null, intervalMs: number, dispenseMs = 60000) {
  let stopped = false, checkTimer: NodeJS.Timeout | undefined, dispenseTimer: NodeJS.Timeout | undefined, active = false;
  let firstCheck = true;
  const check = async () => {
    try { const outcome = await fallback.pass(); if (outcome !== 'unchanged') active = outcome === 'switched'; if (!active) active = (await fallback.switched()).length > 0; }
    catch { /* logged inside */ }
    if (!stopped) checkTimer = setTimeout(() => void check(), intervalMs);
    // After a broker restart the switch is known now: waiting jobs get their runners at once, not one dispense interval later.
    if (firstCheck && !stopped) { firstCheck = false; if (dispenseTimer) clearTimeout(dispenseTimer); await dispense(); }
  };
  const dispense = async () => {
    // After the last repository left the pool (month start) one more pass reports its still waiting jobs.
    if (dispenser && !active && !dispenser.tracking()) { try { active = (await fallback.switched(600000)).length > 0; } catch { /* logged inside */ } }
    if (dispenser && (active || dispenser.tracking())) { try { await dispenser.pass(); } catch { /* logged inside */ } }
    if (!stopped) { if (dispenseTimer) clearTimeout(dispenseTimer); dispenseTimer = setTimeout(() => void dispense(), dispenseMs); }
  };
  checkTimer = setTimeout(() => void check(), 5000);
  dispenseTimer = setTimeout(() => void dispense(), dispenseMs);
  return () => { stopped = true; if (checkTimer) clearTimeout(checkTimer); if (dispenseTimer) clearTimeout(dispenseTimer); };
}

/**
 * Pool log lines that survive a broker restart (a deploy replaces the container and its console log): every
 * `runner-*` line goes to a file on a volume as one JSON line with its time, and lines older than the retention
 * (default 48 h, at least the last 24 h are kept) are dropped when the file is opened and then hourly.
 */
export function persistentPoolLog(file: string, options: { retentionMs?: number; now?: () => number; out?: (line: Record<string, unknown>) => void } = {}) {
  const retention = options.retentionMs ?? 48 * 3600000, now = options.now ?? Date.now, out = options.out ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  let pruned = 0, chain: Promise<void> = Promise.resolve(), failed = false;
  const prune = async () => {
    pruned = now();
    let text: string;
    try { text = await readFile(file, 'utf8'); } catch { return; }
    const limit = now() - retention;
    const kept = text.split('\n').filter(l => { if (!l) return false; try { return Date.parse(String(JSON.parse(l).at)) >= limit; } catch { return false; } });
    await writeFile(file, kept.length ? `${kept.join('\n')}\n` : '');
  };
  return (line: Record<string, unknown>) => {
    out(line);
    chain = chain.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      if (now() - pruned > 3600000) await prune();
      await appendFile(file, `${JSON.stringify({ at: new Date(now()).toISOString(), ...line })}\n`);
    }).catch(error => {
      // The log file never stops the pool; a write that fails (a volume without write access) is reported once.
      if (!failed) { failed = true; out({ event: 'runner-log-file-failed', file, reason: (error as NodeJS.ErrnoException)?.code ?? reason(error) }); }
    });
  };
}
