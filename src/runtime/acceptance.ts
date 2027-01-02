import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { globToRegExp } from '../merge/risk.js';
import type { AcceptanceConfig, DocsAsset, DocsConfig } from '../config/index.js';
import { removeTree } from '../acceptance/source.js';
import type { SourceResult } from '../acceptance/source.js';
import { docPathsInRepository, isDocLoop, touchesDocument, type MergedPullRequest } from './docs-prefilter.js';
import type { DocCheckRequest } from '../acceptance/contract.js';
import { docCheckMaxBytes, docLabel, docLimits, acceptanceLabels, acceptanceLimits, acceptanceApiBound, acceptanceDatabaseBound, acceptanceDatabaseUrlName, acceptanceMailboxBound, acceptanceMailboxAuthName, acceptanceApiTokenName, acceptanceLoginBound, acceptanceLoginNames, instanceApiTokenName, instanceLabelPrefix, instanceLoginNames, extraLoginBound, extraLoginNames, followUpLabel, knownInstances, maxFindings, maxFollowUpChain, repeatLabel, serviceResponseSchema, uiDefectLabel, uiSuggestionLabel, maxUiDefects, maxUiSuggestions, pentestAreas, pentestHintLimits, pentestLabel, weekdays, type AcceptanceResult, type CriterionResult, type DeployContext, type DeployedState, deployMismatchReason, notDetermined, type PentestArea, type PentestHints, type OtherInstance, type ServiceRequest, type ServiceResponse } from '../acceptance/contract.js';
import type { AcceptanceStore, DocRunRecord, FindingRecord, RunRecord, SuggestionRecord } from './acceptance-store.js';
import { opsLabel } from './ops-agent.js';
import { ServiceBusyError } from './acceptance-client.js';
import { resolveModel } from '../llm/model-catalog.js';

/**
 * The acceptance run (software-factory#602): once a day the broker picks the recently merged and deployed tasks of each repository
 * with an `acceptance` section (deterministic), lets the acceptance service check them in a browser against the running app, and writes
 * the result to GitHub. The service has no GitHub token; every write here.
 */
export interface AcceptanceIssue { number: number; title: string; body: string; labels: string[]; /** Set only for an issue in `acceptance.followUpRepository`; absent means the checked repository. */ repository?: string }
/** An issue of a chain: a plain number is one of the checked repository. */
export type IssueRef = number | { repository: string; number: number };
/** The private repository whose follow-up issues are candidates too; the caller has verified that it is private. */
export interface CompanionSource { repository: string; failed(error: unknown): void }
/**
 * `pullRequest`: the task's own merged factory pull request; for a follow-up issue closed without one, the pull request of its predecessor or origin, with
 * `mergedAt` set to the closing of the issue (the 7-day window). `chain` only exists for an `sf:abnahme` issue the Factory bot created: its origin and
 * all issues before it (nearest first, origin last). A chain reference written by anybody else is never read.
 */
export interface AcceptanceCandidate { issue: AcceptanceIssue; pullRequest: { number: number; title: string; body: string; mergedAt: string; mergeSha: string }; chain?: { origin: AcceptanceIssue; issues: IssueRef[] } }
/** The repository as the acceptance run sees it. */
/** What the bug-hunt role (software-factory#716) needs from GitHub, beyond the acceptance port. */
export interface BugHuntPort {
  /** The repository is public: only then is the source text loaded (without a token). */
  isPublic(): Promise<boolean>;
  /** The commit of the latest successful production deployment that is on the default branch; null without one. */
  deployedCommit(environment?: string): Promise<string | null>;
  /** Titles of the open issues with the label sf:fehlersuche. */
  openIssueTitles(): Promise<string[]>;
  /** Titles of the open drafts of repository security advisories; empty when the App may not read them. */
  openAdvisoryTitles(): Promise<string[]>;
  /** The private companion repository `owner/name` from the configuration; absent where it cannot be reached. */
  privateRepository?(slug: string): PrivateRepositoryPort;
  /** A private draft of a repository security advisory; returns its id. A missing permission (403/404) is an error with `status`. */
  createAdvisory(draft: { summary: string; description: string; severity: 'low' | 'medium' | 'high' | 'critical' }): Promise<string>;
}
/** A private companion repository of a repository (`acceptance.privateRepository`, software-factory#796; `acceptance.followUpRepository`, #1088). */
export interface PrivateRepositoryPort {
  /** True only for a private repository; an unreachable repository is an error. Checked before anything is read or written. */
  isPrivate(): Promise<boolean>;
  /** Titles of the open issues with the label (default sf:fehlersuche; the pentest asks for sf:pentest). */
  openIssueTitles(label?: string): Promise<string[]>;
  /** Issues with the label (default sf:fehlersuche) closed since the given time. */
  closedFindings(since: Date, label?: string): Promise<{ number: number; title: string; body: string }[]>;
  createIssue(title: string, body: string, labels: string[]): Promise<number>;
  /** The issue (open or closed, updated since `since`) with exactly this title, body and labels: an earlier attempt that was not recorded. */
  findIssue(title: string, body: string, labels: string[], since: Date): Promise<number | null>;
  comment(issue: number, body: string): Promise<void>;
  reopen(issue: number): Promise<void>;
  addLabel(issue: number, label: string): Promise<void>;
  /** A label that the issue does not carry is no error. */
  removeLabel(issue: number, label: string): Promise<void>;
}
/** What the pentest role (software-factory#822) needs from GitHub beyond the bug-hunt port (source text, advisory, private repository). */
export interface PentestPort {
  /** The URL of the latest successful deployment of the environment `production`; null when there is none. An error means: not known (the pentest then does not start). */
  productionUrl(): Promise<string | null>;
  /** Open Dependabot alerts (at most 30). A missing permission (403/404) is an error with `status`. */
  dependabotAlerts?(): Promise<PentestHints['dependabot']>;
  /** Open code scanning alerts (at most 30). A missing permission (403/404) is an error with `status`. */
  codeScanningAlerts?(): Promise<PentestHints['codeScanning']>;
  /** Pull requests merged since `since` whose stored risk assessment names security-relevant reasons (at most 20). */
  securityPullRequests?(since: Date): Promise<PentestHints['pullRequests']>;
}
/** What the ui-review role (software-factory#717) needs from GitHub. */
export interface UiReviewPort {
  /** Titles of the open issues with the labels sf:ui-pruefung or sf:ui-vorschlag. */
  openIssueTitles(): Promise<string[]>;
}
/** What the doc-check role (software-factory#804) needs from GitHub; the broker holds the token, the service only gets directories. */
/** Event mode of the documentation check: one check per document and hour; the window in which merges are looked at. */
const docMergeIntervalMs = 3600000, docMergeWindowMs = 7 * 86400000;
export interface DocsPort {
  /** The head commit of the default branch of `owner/name`. */
  head(repository: string): Promise<string>;
  /** Whether the client for `repository` is its own installation's or the fallback client of the code repository (diagnostics only). */
  clientKind?(repository: string): 'doc-installation' | 'fallback';
  /** Loads the archive of the commit (GET /repos/{owner}/{repo}/tarball/{ref} with the App's token) into `dest`, with the limits of the source text. */
  archive(repository: string, sha: string, dest: string): Promise<SourceResult>;
  /** Open issues with the label sf:doku that the Factory's App created. */
  openIssues(repository: string): Promise<{ number: number; title: string; body: string }[]>;
  /** Open pull requests with the label sf:doku, with their diff. */
  openPullRequests(repository: string): Promise<{ number: number; title: string; body: string; diff: string }[]>;
  createIssue(repository: string, title: string, body: string, labels: string[]): Promise<number>;
  /** Pull requests merged into the default branch of the code repository since `since`, newest first, with labels and changed files (software-factory#806). */
  mergedPullRequests?(since: Date): Promise<MergedPullRequest[]>;
}
export interface AcceptancePort {
  repository: string; repositoryId: number;
  /** Role doc-check; without it that role does not run. */
  docs?: DocsPort;
  /** Role ui-review; without it that role does not run. */
  uiReview?: UiReviewPort;
  /** Role bug-hunt; without it that role does not run. */
  bugHunt?: BugHuntPort;
  /** Role pentest (it also needs `bugHunt`); without it that role does not run. */
  pentest?: PentestPort;
  /** A neutral notice to the channel of the attention_required messages (Slack); never with details of a finding. */
  notify?(text: string): Promise<void>;
  config(): Promise<{ acceptance?: AcceptanceConfig | undefined; docs?: DocsConfig | undefined }>;
  /** Closed `harness:done` tasks whose factory pull request was merged, and closed `sf:abnahme` follow-up issues (with or without pull request); selection filters age, labels and deploy. */
  candidates(now: Date, companion?: CompanionSource): Promise<AcceptanceCandidate[]>;
  /** A successful deployment of this commit or of a later one on the default branch. */
  deployed(mergeSha: string, environment?: string): Promise<boolean>;
  /** The deployments of the environment according to GitHub (newest first, at most 10, with failed and hanging ones) and the commit of the latest successful one; the broker adds the problem. Without it runs get no deploy context. */
  deployContext?(mergeSha?: string, environment?: string): Promise<Omit<DeployContext, 'problem'>>;
  files(pullRequest: number): Promise<string[]>;
  comment(issue: number, body: string): Promise<void>;
  addLabel(issue: number, label: string): Promise<void>;
  /** A label that the issue does not carry is no error. */
  removeLabel(issue: number, label: string): Promise<void>;
  createIssue(title: string, body: string, labels: string[]): Promise<number>;
}
export type AcceptanceService = (request: ServiceRequest) => Promise<unknown>;

/** A deployment that is neither done nor failed for this long hangs. */
const deployHangingMs = 30 * 60000;
/** The newest deployment failed or hangs (software-factory#778); the list is newest first. */
export function deployProblem(deployments: DeployContext['deployments'], now: Date): DeployContext['problem'] {
  const latest = deployments[0];
  if (!latest) return undefined;
  if (latest.state === 'failure' || latest.state === 'error') return 'failed';
  if (['pending', 'queued', 'in_progress'].includes(latest.state) && now.getTime() - Date.parse(latest.createdAt) > deployHangingMs) return 'hanging';
  return undefined;
}
/** The one line of the result comment and the monitor: the state the acceptance was made against. */
export function deployLine(r: { deployedState?: DeployedState | undefined }): string | null {
  const s = r.deployedState;
  if (!s) return null;
  const known = s.deployment !== notDetermined;
  return `Abgenommen gegen ${known ? line(s.deployment, 40).slice(0, 7) : 'unbekannten Stand'} (App: ${line(s.app, 100)}, Deployment: ${line(s.deployment, 100)}${s.matches === false ? '; passt nicht zusammen' : ''}${s.containsMerge ? '' : '; enthält den Merge nicht'})`;
}
const abnahmeLabels: string[] = Object.values(acceptanceLabels);
/** Files whose change alone shows nothing in the running app: workflow and CI configuration, documentation, tests. */
const noEffectFile = (f: string) => /^\.github\//.test(f) || /^\.gitlab-ci\.ya?ml$/.test(f) || /^\.circleci\//.test(f) || /^docs\//.test(f) || /\.mdx?$/i.test(f)
  || /(^|\/)(tests?|__tests__|e2e|spec)\//.test(f) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
/** True when the changed files are known and all of them are workflow/CI configuration, documentation or tests. */
export function hasNoAppEffect(files: string[]): boolean { return files.length > 0 && files.every(noEffectFile); }
/** The test instance a run goes to: the default one (`id` undefined) or an additional one of `acceptance.instances`, as an effective configuration with its own url, login, notes, testData, api and versionUrl. */
export interface ChosenInstance { id?: string; acceptance: AcceptanceConfig; /** Own deployment environment of an additional instance; without it the default instance's rule applies. */ environment?: string }
/** The effective configuration of one additional instance; the database stays with the default instance. */
export function instanceConfig(acceptance: AcceptanceConfig, id: string | undefined): ChosenInstance {
  const i = id === undefined ? undefined : acceptance.instances?.find(x => x.id === id);
  if (!i) return { acceptance };
  const rest: AcceptanceConfig = { ...acceptance };
  for (const key of ['database', 'deploymentEnvironment', 'notes', 'testData', 'api', 'versionUrl'] as const) delete rest[key];
  return { id: i.id, acceptance: { ...rest, url: i.url, login: i.login, ...(i.notes ? { notes: i.notes } : {}), ...(i.testData ? { testData: i.testData } : {}), ...(i.api ? { api: i.api } : {}), ...(i.versionUrl ? { versionUrl: i.versionUrl } : {}),
    ...(i.deploymentEnvironment ? { deploymentEnvironment: i.deploymentEnvironment } : {}) }, ...(i.deploymentEnvironment ? { environment: i.deploymentEnvironment } : {}) };
}
/** Every instance of the repository except the chosen main one, the default instance included (software-factory#1146); empty without `acceptance.instances`. */
export function otherInstances(acceptance: AcceptanceConfig, main: string | undefined): OtherInstance[] {
  if (!acceptance.instances?.length) return [];
  return [undefined, ...acceptance.instances.map(i => i.id)].filter(id => id !== main).map(id => {
    const a = instanceConfig(acceptance, id).acceptance;
    return { instance: id ?? 'default', url: a.url, usernameEnv: a.login.usernameEnv, passwordEnv: a.login.passwordEnv,
      ...(a.notes ? { notes: a.notes } : {}), ...(a.testData ? { testData: a.testData } : {}), ...(a.api ? { api: a.api } : {}), ...(a.versionUrl ? { versionUrl: a.versionUrl } : {}) };
  });
}
/** Deterministic choice (no model): the label `sf:abnahme-ziel-<id>` wins, then the first instance whose `match` fits labels or changed files, else the default instance. */
export async function chooseInstance(acceptance: AcceptanceConfig, labels: string[], files: () => Promise<string[]>): Promise<ChosenInstance> {
  const list = acceptance.instances ?? [];
  if (!list.length) return { acceptance };
  const byLabel = list.find(i => labels.includes(instanceLabelPrefix + i.id.toLowerCase()) || labels.includes(instanceLabelPrefix + i.id));
  if (byLabel) return instanceConfig(acceptance, byLabel.id);
  let changed: string[] | undefined;
  for (const i of list) {
    if (i.match.labels?.some(l => labels.includes(l))) return instanceConfig(acceptance, i.id);
    if (i.match.paths) {
      changed ??= await files().catch(() => []);
      const patterns = i.match.paths.map(globToRegExp);
      if (changed.some(f => patterns.some(p => p.test(f)))) return instanceConfig(acceptance, i.id);
    }
  }
  return { acceptance };
}

/** The deterministic selection: closed harness:done tasks or sf:abnahme follow-up issues, merged (without own pull request: closed) within 7 days (or labeled sf:abnahme-wiederholen by a person), deployed on or after the merge, without an acceptance label; oldest merge first, at most `limit`. */
export async function selectAcceptanceTasks(port: Pick<AcceptancePort, 'candidates' | 'deployed'> & Partial<Pick<AcceptancePort, 'files'>>, limit: number, now: Date, onSkip?: (c: AcceptanceCandidate, reason: 'no-app-effect' | 'doc-task') => void, acceptance?: AcceptanceConfig): Promise<AcceptanceCandidate[]> {
  const since = now.getTime() - acceptanceLimits.mergedWithinDays * 86400000;
  const eligible = (await port.candidates(now))
    .filter(c => (c.issue.labels.includes('harness:done') || c.issue.labels.includes(followUpLabel)) && !c.issue.labels.some(l => abnahmeLabels.includes(l)))
    .filter(c => { const merged = Date.parse(c.pullRequest.mergedAt); return Number.isFinite(merged) && (merged >= since || c.issue.labels.includes(repeatLabel)) && merged <= now.getTime(); })
    .sort((a, b) => Date.parse(a.pullRequest.mergedAt) - Date.parse(b.pullRequest.mergedAt) || a.issue.number - b.issue.number || (a.issue.repository ?? '').localeCompare(b.issue.repository ?? ''));
  const out: AcceptanceCandidate[] = [];
  for (const c of eligible) {
    if (out.length >= limit) break;
    // Documentation tasks (sf:doku) are never checked in the browser, whatever files they change.
    if (c.issue.labels.includes(docLabel)) { onSkip?.(c, 'doc-task'); continue; }
    // With additional instances the task's instance decides which deployment environment counts.
    const environment = acceptance?.instances?.length ? (await chooseInstance(acceptance, c.issue.labels, async () => port.files ? port.files(c.pullRequest.number) : [])).environment : undefined;
    if (!(environment ? await port.deployed(c.pullRequest.mergeSha, environment) : await port.deployed(c.pullRequest.mergeSha))) continue;
    // A PR that only changes workflow/CI configuration, docs or tests cannot show anything in the app; an unknown file list never excludes.
    if (port.files && hasNoAppEffect(await port.files(c.pullRequest.number).catch(() => []))) { onSkip?.(c, 'no-app-effect'); continue; }
    out.push(c);
  }
  return out;
}

/** Why a call of the service gave no answer. */
type CallFailure = 'service-unavailable' | 'service-busy';
const callFailure = (error: unknown): CallFailure => error instanceof ServiceBusyError ? 'service-busy' : 'service-unavailable';
/** A service that stayed busy never accepted the run, so it cost nothing; else the service may have used the budget before the connection broke. */
const failureCost = (failure: CallFailure, budget: number) => failure === 'service-busy' ? 0 : budget;

/** Why the run record is `invalid`: the service's reason, else (no readable or an unexpected response) `invalid-answer`. */
function invalidReason(response: ServiceResponse | null): string { return response?.status === 'invalid' && response.reason || 'invalid-answer'; }

/** Repository and number together identify an issue; without a repository it is one of the checked repository. */
const issueKey = (own: string, repository: string | undefined, number: number) => `${(repository ?? own).toLowerCase()}#${number}`;
/** The prefix before `#n` of the run's pull request in a text on the run's issue: needed only outside the checked repository. */
const ownPrefix = (r: RunRecord) => r.issueRepository ? r.repository : '';

/** The short result comment of an escalation (no valid answer on several days); the ops issue is named when there is one. */
function escalationComment(r: RunRecord): string {
  return `### Abnahme nicht prüfbar\n\nDie automatische Abnahme von #${r.issue} (Pull Request ${ownPrefix(r)}#${r.pullRequest}) lieferte an mehreren Tagen keine gültige Antwort des Agenten. Grund: keine gültige Antwort. Die Aufgabe wird nicht mehr automatisch abgenommen.${followUpNote(r, 'Ops-Issue')}\n`;
}

/** What the result comment says about the follow-up issue. In the checked repository, one in the private repository gets neither name, number nor link. */
function followUpNote(r: RunRecord, label: string): string {
  if (r.pendingIssue) return `\n\n${label}: für das private Repo vorgemerkt, noch nicht angelegt.`;
  if (!r.followUpIssue) return '';
  const target = (r.issueRepository ?? r.repository).toLowerCase(), followUp = r.followUpRepository ?? r.repository;
  if (followUp.toLowerCase() === target) return `\n\n${label}: #${r.followUpIssue}`;
  // For a predecessor in the private repository this line is also how the chain is found again (acceptance-github.ts).
  return target === r.repository.toLowerCase() ? `\n\n${label}: liegt im privaten Repo.` : `\n\n${label}: ${followUp}#${r.followUpIssue}`;
}

/** Removes references to the private repository and to the issue there from a text that goes into the checked repository. */
function withoutPrivate(text: string, repository: string, issue: number): string {
  const slug = repository.replace(/\./g, '\\.');
  return text.replace(new RegExp(`(?:https?://github\\.com/)?${slug}(?:/(?:issues|pull)/\\d+|#\\d+)?`, 'gi'), 'privates Repo').replace(new RegExp(`(?<![\\w/])#${issue}\\b`, 'g'), 'das Folge-Issue');
}

/** The calendar day in Europe/Berlin (YYYY-MM-DD) and the time of day (HH:MM). */
export function berlinTime(now: Date): { day: string; time: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(now).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** The weekday name of a Berlin calendar day (YYYY-MM-DD). */
export function weekdayOf(day: string): (typeof weekdays)[number] { return weekdays[new Date(`${day}T12:00:00Z`).getUTCDay()]!; }
/** The Monday (YYYY-MM-DD) of the week a calendar day belongs to. */
export function weekStart(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}
/** Words that mark a finding as security-relevant whatever the agent said: such a finding never becomes a public issue. */
const securityHint = /\b(?:xss|csrf|ssrf|idor|injection|privilege|authori[sz]ation|bypass|credential|secret|password|passwort|token|vulnerab|sicherheit|schwachstelle|berechtigung|mandant|tenant|fremde[nrms]? (?:daten|konto|nutzer|benutzer)|leak)/i;
/** The key of a UI report: the title without the prefix the broker puts before it. */
const uiTitleKey = (title: string) => titleKey(title.replace(/^UI-(?:Prüfung|Vorschlag):\s*/i, ''));
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
/**
 * Whether a weekly role runs today: on its weekday once per Berlin week, and after an invalid run again on a later day until
 * `maxInvalidDays` runs of that attempt were invalid. A retry carries the day of the run it repeats (`retryOf`) and counts for that week.
 */
function weeklyRun(records: RunRecord[], day: string, weekday: (typeof weekdays)[number]): { due: false; done: boolean } | { due: true; retryOf?: string } {
  const attempt = (r: RunRecord) => r.retryOf ?? r.day;
  const newest = [...records].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (newest?.status === 'invalid' && newest.day < day && daysBetween(attempt(newest), day) < 7
    && new Set(records.filter(r => r.status === 'invalid' && attempt(r) === attempt(newest)).map(r => r.day)).size < acceptanceLimits.maxInvalidDays) return { due: true, retryOf: attempt(newest) };
  if (weekdayOf(day) !== weekday) return { due: false, done: false };
  return records.some(r => weekStart(attempt(r)) === weekStart(day)) ? { due: false, done: true } : { due: true };
}
const titleKey = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const cell = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const line = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);
const verdict: Record<CriterionResult, string> = { passed: 'bestanden', failed: 'fehlgeschlagen', not_testable: 'nicht prüfbar', covered_by_ci: 'durch CI abgedeckt' };
const headline: Record<AcceptanceResult, string> = { passed: 'Abnahme bestanden', partial: 'Abnahme teilweise bestanden', failed: 'Abnahme fehlgeschlagen', not_testable: 'Abnahme nicht prüfbar' };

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
/** How many areas the broker names as the focus of a pentest run when no `focus` is configured. */
const pentestFocusCount = 4;
/** Why the private companion repository could not be used, in plain words for the neutral Slack notice (no details of a finding). */
const privateReasonText: Record<string, string> = {
  'app-not-installed': 'die GitHub-App ist dort nicht installiert',
  'installation-not-allowed': 'die Installation ist nicht freigegeben',
  'not-private': 'das Repo ist nicht privat',
  'issue-not-permitted': 'die App darf dort keine Issues anlegen',
  'unreachable': 'es ist aus einem anderen Grund nicht erreichbar',
  'not-supported': 'es ist nicht erreichbar'
};
const defaultMonitorUrl = 'https://sf-monitor.srv2127002.hstgr.cloud/abnahmen';

export class AcceptanceRunner {
  private busy = false;
  private docsBusy = false;
  /** What started the running daily pass; stored in each run it creates. */
  private dailyTrigger: 'schedule' | 'catch-up' = 'schedule';
  constructor(private readonly deps: AcceptanceDeps) {}
  private now() { return (this.deps.now ?? (() => new Date()))(); }
  /** The fields that make a failed documentation access diagnosable: repository, client, HTTP status and a shortened message. */
  private docFailure(docsPort: DocsPort, docRepository: string, error?: unknown, failed?: { reason?: string; httpStatus?: number; message?: string }) {
    const e = error as { status?: unknown; message?: unknown } | undefined;
    const status = typeof e?.status === 'number' ? e.status : failed?.httpStatus;
    const message = (typeof e?.message === 'string' ? e.message : failed?.message ?? (error === undefined ? failed?.reason : String(error)));
    return { docRepository, ...(status !== undefined ? { httpStatus: status } : {}), ...(message ? { error: message.slice(0, 200) } : {}),
      ...(docsPort.clientKind ? { client: docsPort.clientKind(docRepository) } : {}) };
  }
  /** Once per run: a documentation repository without an own client of the App would be read with the client of the code repository and fail. */
  private warnFallback(port: AcceptancePort, docsPort: DocsPort, docRepository: string, warned: Set<string>) {
    if (docRepository.toLowerCase() === port.repository.toLowerCase() || warned.has(docRepository.toLowerCase())) return;
    if (docsPort.clientKind?.(docRepository) !== 'fallback') return;
    warned.add(docRepository.toLowerCase());
    this.log({ repository: port.repository, role: 'doc-check', outcome: 'doc-repository-not-registered', docRepository, client: 'fallback' });
  }
  private log(event: Record<string, unknown>) { (this.deps.log ?? (e => console.log(JSON.stringify({ event: 'factory-acceptance', ...e }))))(event); }
  link(id: string) { return `${(this.deps.monitorUrl ?? defaultMonitorUrl).replace(/\/$/, '')}/${id}`; }

  /** One daily pass over all repositories with an acceptance section. Never throws; one run at a time. */
  async runDaily(trigger: 'schedule' | 'catch-up' = 'schedule'): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.dailyTrigger = trigger;
    try {
      await this.deps.store.prune(this.now()).catch(() => []);
      let stopped = false, rolesStopped = false;
      // Issues for a person that could not be created in the private repository; before the runs, so a failed one waits for the next pass.
      for (const port of this.deps.ports()) await this.catchUpFollowUps(port).catch(error => this.log({ repository: port.repository, outcome: 'catch-up-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
      for (const port of this.deps.ports()) {
        try { if (await this.runRepository(port) === 'stop') { stopped = true; break; } }
        catch (error) { this.log({ repository: port.repository, outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
      // Security findings that only reached the monitor are passed on to the private companion repository, also when no role is due today.
      for (const port of this.deps.ports()) await this.catchUpFindings(port).catch(error => this.log({ repository: port.repository, outcome: 'catch-up-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
      // The bug hunt comes after the acceptance and not when the acceptance stopped for a limit (account, cost, service): it shares the day's budget and the account.
      if (!stopped) for (const port of this.deps.ports()) {
        try { if (await this.runBugHunt(port) === 'stop') { rolesStopped = true; break; } }
        catch (error) { this.log({ repository: port.repository, role: 'bug-hunt', outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
      // The UI review comes next, for the same reasons.
      if (!stopped) for (const port of this.deps.ports()) {
        try { if (await this.runUiReview(port) === 'stop') { rolesStopped = true; break; } }
        catch (error) { this.log({ repository: port.repository, role: 'ui-review', outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
      // The pentest comes last (software-factory#822): after the acceptance and all other roles, and not when one of them stopped for a limit.
      if (!stopped && !rolesStopped) for (const port of this.deps.ports()) {
        try { if (await this.runPentest(port) === 'stop') break; }
        catch (error) { this.log({ repository: port.repository, role: 'pentest', outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
    } finally { this.busy = false; }
  }

  /** The candidates of the repository, with the follow-up issues of `acceptance.followUpRepository` when that is usable (software-factory#1089). */
  private async candidatesOf(port: AcceptancePort, now: Date): Promise<AcceptanceCandidate[]> {
    const slug = (await port.config()).acceptance?.followUpRepository;
    if (!slug || slug.toLowerCase() === port.repository.toLowerCase() || !await this.privateRepository(port, slug, 'acceptance')) return port.candidates(now);
    return port.candidates(now, { repository: slug, failed: error => this.log({ repository: port.repository, role: 'acceptance', outcome: 'private-repository-unavailable',
      reason: 'unreachable', error: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }) });
  }

  /** Where comments and labels of an issue go; the private repository is checked before anything is written there. */
  private async issueTarget(port: AcceptancePort, repository: string | undefined): Promise<Pick<AcceptancePort, 'comment' | 'addLabel' | 'removeLabel'>> {
    if (!repository) return port;
    const repo = await this.privateRepository(port, repository, 'acceptance');
    if (!repo) throw new Error('PRIVATE_REPOSITORY_UNAVAILABLE');
    return repo;
  }

  private async catchUpFollowUps(port: AcceptancePort): Promise<void> {
    const acceptance = (await port.config()).acceptance;
    if (!acceptance) return;
    const records = await this.deps.store.list(acceptanceLimits.retentionDays, this.now(), port.repository);
    if (acceptance.followUpRepository) for (const r of records) if (r.pendingIssue) await this.deliverFollowUp(port, r);
    // Tasks that a deploy problem's ops issue does not name yet (the issue did not exist, or the comment failed).
    const open = new Map(records.flatMap(r => r.deployBlock && !r.deployBlock.announced ? [[`${r.deployBlock.environment}\n${r.deployBlock.sha}`, r.deployBlock] as const] : []));
    for (const block of open.values()) await this.announceDeployTasks(port, block);
  }

  /**
   * Comments on the ops issue of a deploy problem (software-factory#1096) once for every task that it does not name yet. Without an issue (still a
   * `pendingIssue`) or after a failed comment the task stays open and a later pass tries again.
   */
  private async announceDeployTasks(port: AcceptancePort, problem: { environment: string; sha: string }): Promise<void> {
    const records = (await this.deps.store.list(acceptanceLimits.retentionDays, this.now(), port.repository))
      .filter(r => r.deployBlock?.environment === problem.environment && r.deployBlock.sha === problem.sha);
    const known = records.find(r => r.followUpIssue);
    if (!known?.followUpIssue) return;
    const { followUpIssue, followUpRepository } = known;
    const key = (r: RunRecord) => issueKey(port.repository, r.issueRepository, r.issue);
    const named = new Set(records.filter(r => r.deployBlock!.announced).map(key));
    for (const r of records) {
      if (named.has(key(r))) continue;
      named.add(key(r));
      // An issue in the checked repository never names anything of the private one.
      const task = followUpRepository ? `${r.issueRepository ?? r.repository}#${r.issue} (PR ${r.repository}#${r.pullRequest})`
        : r.issueRepository ? 'einer Aufgabe im privaten Repo' : `#${r.issue} (PR #${r.pullRequest})`;
      try {
        const target = await this.issueTarget(port, followUpRepository);
        await target.comment(followUpIssue, `Auch die Abnahme von ${task} wurde wegen dieses Deploys nicht gestartet.`);
        await this.deps.store.write({ ...r, followUpIssue, ...(followUpRepository ? { followUpRepository } : {}), deployBlock: { ...r.deployBlock!, announced: true } });
      } catch (error) {
        this.log({ repository: port.repository, issue: r.issue, outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' });
      }
    }
  }

  /**
   * The newest deployment failed or hangs (software-factory#1096): the service is not called. The run costs nothing, leaves the task untouched and
   * opens at most one ops issue per environment and commit of that deployment.
   */
  private async deferForDeploy(port: AcceptancePort, base: AcceptanceConfig, task: AcceptanceCandidate, record: RunRecord, context: DeployContext, environment: string): Promise<void> {
    const problem = { environment, sha: context.deployments[0]!.sha };
    const detail = context.problem === 'failed' ? 'das letzte Deployment ist fehlgeschlagen' : 'das letzte Deployment hängt';
    const history = await this.deps.store.list(acceptanceLimits.retentionDays, this.now(), port.repository);
    const same = history.filter(r => r.deployBlock?.environment === problem.environment && r.deployBlock.sha === problem.sha);
    const known = same.find(r => r.followUpIssue);
    const key = issueKey(port.repository, record.issueRepository, record.issue);
    let announced = same.some(r => r.deployBlock!.announced && issueKey(port.repository, r.issueRepository, r.issue) === key);
    let ops = known?.followUpIssue ?? null;
    let pendingIssue: RunRecord['pendingIssue'];
    if (!ops && !same.some(r => r.pendingIssue)) {
      const slug = base.followUpRepository, from = slug ? port.repository : '';
      const list = context.deployments.map(d => `- ${d.sha} ${d.createdAt} ${d.state}`).join('\n');
      const title = `Deploy-Stand passt nicht: Deployment ${problem.sha.slice(0, 7)} (${environment})`.slice(0, 250);
      const text = `Die Abnahme von ${record.issueRepository ?? from}#${record.issue} (PR ${from}#${record.pullRequest}) wurde nicht gestartet: ${detail}.\n\nUmgebung: ${environment}\nMerge-Commit: ${task.pullRequest.mergeSha}\nLetztes erfolgreiches Deployment: ${context.deployedSha ?? 'keines'}\n\nLetzte Deployments (neueste zuerst):\n${list}\n\nWeitere betroffene Aufgaben folgen als Kommentar. Die Abnahme wird an einem späteren Tag erneut versucht. Bitte den Deploy prüfen.`;
      if (slug) pendingIssue = { title, body: text, labels: [opsLabel] };
      else ops = await port.createIssue(title, text, [opsLabel]).catch(() => null);
      announced = !!(pendingIssue || ops);
    }
    const deferred: RunRecord = { ...record, finishedAt: this.now().toISOString(), status: 'deferred', reason: deployMismatchReason, outcome: 'not_testable',
      summary: `${deployMismatchReason}: ${detail}. Der Lauf wurde nicht gestartet.`, followUpIssue: ops, ...(known?.followUpRepository ? { followUpRepository: known.followUpRepository } : {}),
      ...(pendingIssue ? { pendingIssue } : {}), deployBlock: { ...problem, announced }, published: { followUp: true, comment: true, label: true } };
    await this.deps.store.create(deferred.id);
    if (pendingIssue) await this.deliverFollowUp(port, deferred);
    else await this.deps.store.write(deferred);
    await this.announceDeployTasks(port, problem);
    this.log({ repository: port.repository, issue: record.issue, outcome: 'deploy-state-mismatch', detail });
  }

  /**
   * An issue for a person in `acceptance.followUpRepository` (software-factory#1088). The draft (`pendingIssue`) is stored before the first attempt and stays until
   * the issue exists, so it is created at most once. An unusable repository is logged and never leads to an issue in the checked repository.
   */
  private async deliverFollowUp(port: AcceptancePort, record: RunRecord): Promise<RunRecord> {
    await this.deps.store.write(record);
    const { pendingIssue: draft, ...rest } = record;
    const slug = (await port.config()).acceptance?.followUpRepository;
    if (!draft || !slug) return record;
    const repo = await this.privateRepository(port, slug, 'acceptance');
    if (!repo) return record;
    let number: number;
    try { number = await repo.findIssue(draft.title, draft.body, draft.labels, new Date(record.startedAt)) ?? await repo.createIssue(draft.title, draft.body, draft.labels); }
    catch (error) {
      const status = (error as { status?: number }).status;
      this.log({ repository: port.repository, role: 'acceptance', outcome: 'private-repository-unavailable', reason: status === 403 || status === 404 ? 'issue-not-permitted' : 'unreachable' });
      return record;
    }
    const delivered: RunRecord = { ...rest, followUpIssue: number, followUpRepository: slug };
    await this.deps.store.write(delivered);
    return delivered;
  }

  /** The stored completed runs of bug hunt and pentest whose findings wait in the monitor: each is offered to the private companion repository again. Sends no Slack message. */
  private async catchUpFindings(port: AcceptancePort): Promise<void> {
    if (!(await port.config()).acceptance?.privateRepository) return;
    const records = (await this.deps.store.list(acceptanceLimits.retentionDays, this.now(), port.repository))
      .filter(r => (r.role === 'bug-hunt' || r.role === 'pentest') && r.status === 'completed' && r.findings?.some(f => f.published === 'monitor' && (f.security || r.role === 'pentest')));
    for (const r of records) await this.publishFindings(port, r, true).catch(error => this.log({ repository: port.repository, role: r.role, outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
  }

  /** The names of logins, API token, database URL and mailbox credentials must be this repository's own (the Factory's names); otherwise no run starts and nothing is spent. */
  private bound(port: AcceptancePort, acceptance: AcceptanceConfig): boolean {
    if (!acceptanceLoginBound(port.repositoryId, acceptance.login.usernameEnv, acceptance.login.passwordEnv)) {
      this.log({ repository: port.repository, outcome: 'login-not-bound', expected: acceptanceLoginNames(port.repositoryId) });
      return false;
    }
    const unbound = (acceptance.logins ?? []).find(l => !extraLoginBound(port.repositoryId, l));
    if (unbound) {
      this.log({ repository: port.repository, outcome: 'login-not-bound', login: unbound.name, expected: extraLoginNames(port.repositoryId, unbound.name) });
      return false;
    }
    for (const i of acceptance.instances ?? []) {
      if (!acceptanceLoginBound(port.repositoryId, i.login.usernameEnv, i.login.passwordEnv, i.id)) {
        this.log({ repository: port.repository, outcome: 'instance-login-not-bound', instance: i.id, expected: instanceLoginNames(port.repositoryId, i.id) });
        return false;
      }
      if (!acceptanceApiBound(port.repositoryId, i.api?.tokenEnv, i.id)) {
        this.log({ repository: port.repository, outcome: 'instance-api-token-not-bound', instance: i.id, expected: instanceApiTokenName(port.repositoryId, i.id) });
        return false;
      }
    }
    if (!acceptanceApiBound(port.repositoryId, acceptance.api?.tokenEnv)) {
      this.log({ repository: port.repository, outcome: 'api-token-not-bound', expected: acceptanceApiTokenName(port.repositoryId) });
      return false;
    }
    if (!acceptanceDatabaseBound(port.repositoryId, acceptance.database?.urlEnv)) {
      this.log({ repository: port.repository, outcome: 'database-url-not-bound', expected: acceptanceDatabaseUrlName(port.repositoryId) });
      return false;
    }
    if (!acceptanceMailboxBound(port.repositoryId, acceptance.mailbox?.authEnv)) {
      this.log({ repository: port.repository, outcome: 'mailbox-auth-not-bound', expected: acceptanceMailboxAuthName(port.repositoryId) });
      return false;
    }
    return true;
  }

  private async spentToday(day: string) {
    // The doc-check role has its own daily cap (docLimits.dayUsd).
    return (await this.deps.store.list(3, this.now())).filter(r => r.day === day && r.role !== 'doc-check').reduce((sum, r) => sum + r.costUsd, 0);
  }

  async runRepository(port: AcceptancePort): Promise<'done' | 'stop'> {
    const acceptance = (await port.config()).acceptance;
    if (!acceptance) return 'done';
    if (!this.bound(port, acceptance)) return 'done';
    const now = this.now(), { day } = berlinTime(now);
    // Runs that a crash left half published are finished first, without a new browser run.
    const records = (await this.deps.store.list(acceptanceLimits.maxInvalidDays + 8, now, port.repository)).filter(r => (r.role ?? 'acceptance') === 'acceptance');
    for (let r of records) {
      if (r.status === 'completed' && !(r.published.comment && r.published.label && (r.outcome !== 'passed' || !r.chain?.length || r.published.chain))) await this.publish(port, r).catch(() => undefined);
      // An escalation whose label failed after the ops issue was opened: only the label is retried, never a second issue.
      if (r.status === 'escalated' && !r.published.label) {
        // Never a label without a result comment.
        const target = await this.issueTarget(port, r.issueRepository).catch(() => null);
        if (!target) continue;
        if (!r.published.comment) await target.comment(r.issue, escalationComment(r)).then(() => { r = { ...r, published: { ...r.published, comment: true } }; }).catch(() => undefined);
        if (!r.published.comment) continue;
        await target.addLabel(r.issue, acceptanceLabels.not_testable).then(() => this.deps.store.write({ ...r, published: { ...r.published, label: true } })).catch(() => undefined);
      }
    }
    // maxTasksPerDay counts every attempt of the Berlin day, so a restart of the broker after the daily time never gives a second batch.
    // A run that a deploy problem kept from starting (software-factory#1096) is no attempt for that limit.
    const today = records.filter(r => r.day === day), attemptsToday = today.filter(r => !r.deployBlock).length, quota = acceptance.maxTasksPerDay - attemptsToday;
    if (quota <= 0) { this.log({ repository: port.repository, outcome: 'daily-task-limit', attemptsToday }); return 'done'; }
    const source: Parameters<typeof selectAcceptanceTasks>[0] = { candidates: at => this.candidatesOf(port, at), deployed: (...args) => port.deployed(...args), files: n => port.files(n) };
    const tried = new Set<string>();
    let taken = 0, limit = acceptance.maxTasksPerDay + today.length;
    for (;;) {
      const selected = await selectAcceptanceTasks(source, limit, now,
        (c, reason) => this.log({ repository: port.repository, issue: c.issue.number, outcome: 'skipped', reason }), acceptance);
      let blocked = 0;
      for (const task of selected) {
        if (taken >= quota) break;
        // One attempt per task and day; a task with a completed run that was not published yet is not run again.
        // A person's sf:abnahme-wiederholen lifts the earlier result (its label was removed); the attempt of today still counts.
        const repeat = task.issue.labels.includes(repeatLabel);
        const key = issueKey(port.repository, task.issue.repository, task.issue.number);
        if (tried.has(key) || records.some(r => issueKey(port.repository, r.issueRepository, r.issue) === key && (r.day === day || !repeat && (r.status === 'completed' || r.status === 'escalated')))) continue;
        const spent = await this.spentToday(day), remaining = acceptanceLimits.dayUsd - spent;
        if (remaining <= 0.01) { this.log({ repository: port.repository, outcome: 'daily-cost-limit', spentUsd: spent }); return 'stop'; }
        tried.add(key);
        const state = await this.runTask(port, acceptance, task, Math.min(acceptanceLimits.runUsd, remaining), records);
        if (state === 'stop') return 'stop';
        if (state === 'blocked') blocked++;
        else taken++;
      }
      // Blocked tasks must not crowd out others (another instance's environment): look further.
      if (!blocked || taken >= quota || selected.length < limit) {
        this.log({ repository: port.repository, outcome: 'pass-done', selected: selected.length, run: taken });
        return 'done';
      }
      limit += blocked;
    }
  }

  /** The deploy context of a run (software-factory#778); absent when the port or GitHub cannot give it. */
  private async deployContextOf(port: AcceptancePort, mergeSha?: string, environment?: string): Promise<DeployContext | undefined> {
    if (!port.deployContext) return undefined;
    try {
      const context = await (environment ? port.deployContext(mergeSha, environment) : port.deployContext(mergeSha));
      const deployments = context.deployments.slice(0, 10);
      const problem = deployProblem(deployments, this.now());
      return { ...context, deployments, ...(problem ? { problem } : {}) };
    } catch { return undefined; }
  }

  private async runTask(port: AcceptancePort, base: AcceptanceConfig, task: AcceptanceCandidate, budget: number, earlier: RunRecord[]): Promise<'ok' | 'stop' | 'blocked'> {
    const now = this.now();
    const chosen = await chooseInstance(base, task.issue.labels, () => port.files(task.pullRequest.number)), acceptance = chosen.acceptance;
    this.log({ repository: port.repository, issue: task.issue.number, outcome: 'instance-chosen', instance: chosen.id ?? 'default' });
    const issueRepository = task.issue.repository, key = issueKey(port.repository, issueRepository, task.issue.number);
    const sameTask = (r: RunRecord) => issueKey(port.repository, r.issueRepository, r.issue) === key;
    // The run id appears in links in the checked repository: it never carries a number of the private repository.
    const id = `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${port.repositoryId}-${issueRepository ? 'privat' : task.issue.number}-${randomBytes(4).toString('hex')}`;
    const record: RunRecord = { id, repository: port.repository, repositoryId: port.repositoryId, issue: task.issue.number, issueTitle: task.issue.title.slice(0, 300), ...(issueRepository ? { issueRepository } : {}),
      pullRequest: task.pullRequest.number, status: 'running', outcome: null, trigger: this.dailyTrigger, day: berlinTime(now).day, startedAt: now.toISOString(), finishedAt: null, costUsd: 0,
      criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, instance: chosen.id ?? 'default', ...(task.chain ? { chain: task.chain.issues } : {}), published: { followUp: false, comment: false, label: false } };
    const deployCtx = await this.deployContextOf(port, task.pullRequest.mergeSha, chosen.environment);
    if (deployCtx?.problem) {
      await this.deferForDeploy(port, base, task, record, deployCtx, chosen.environment ?? base.deploymentEnvironment ?? 'production');
      return 'blocked';
    }
    await this.deps.store.create(id);
    await this.deps.store.write(record);
    let response: ServiceResponse | null = null, failure: CallFailure | null = null;
    const others = otherInstances(base, chosen.id);
    try {
      const request: ServiceRequest = { runId: id, repositoryId: port.repositoryId, url: acceptance.url, usernameEnv: acceptance.login.usernameEnv, passwordEnv: acceptance.login.passwordEnv, ...(chosen.id ? { instance: chosen.id } : {}), ...(others.length ? { otherInstances: others } : {}),
        ...(acceptance.versionUrl ? { versionUrl: acceptance.versionUrl } : {}), ...(deployCtx ? { deployContext: deployCtx } : {}),
        ...(acceptance.notes ? { notes: acceptance.notes } : {}), ...(acceptance.testData ? { testData: acceptance.testData } : {}), ...(acceptance.api ? { api: acceptance.api } : {}), ...(acceptance.database ? { database: acceptance.database } : {}), ...(acceptance.mailbox ? { mailbox: acceptance.mailbox } : {}),
        ...(task.chain ? { origin: { number: task.chain.origin.number, title: task.chain.origin.title.slice(0, 300), body: task.chain.origin.body.slice(0, 20000) } } : {}), maxCostUsd: Math.round(budget * 100) / 100, timeoutMs: this.deps.timeoutMs ?? acceptanceLimits.runMs,
        task: { issue: { number: task.issue.number, title: task.issue.title.slice(0, 300), body: task.issue.body.slice(0, 20000) },
          pullRequest: { number: task.pullRequest.number, title: task.pullRequest.title.slice(0, 300), body: task.pullRequest.body.slice(0, 10000),
            files: (await port.files(task.pullRequest.number).catch(() => [])).slice(0, 200).map(f => f.slice(0, 300)) } } };
      const parsed = serviceResponseSchema.safeParse(await this.deps.service(request));
      response = parsed.success ? parsed.data : null;
    } catch (error) { failure = callFailure(error); }
    const finished = { ...record, finishedAt: this.now().toISOString() };
    if (failure) { await this.deps.store.write({ ...finished, status: 'deferred', reason: failure, costUsd: failureCost(failure, budget) }); return 'stop'; }
    // A cost that is not credible still counts against the day at the run's budget.
    const cost = response ? Math.min(response.costUsd, budget * 1.5) : budget;
    if (!response || response.status === 'invalid' || response.status === 'findings' || response.status === 'pentest' || response.status === 'ui-review' || response.status === 'doc-check') {
      const invalidDays = new Set(earlier.filter(r => sameTask(r) && (r.status === 'invalid' || r.status === 'escalated')).map(r => r.day)).size + 1;
      if (invalidDays >= acceptanceLimits.maxInvalidDays) {
        const privately = !!base.followUpRepository, from = privately ? port.repository : '';
        const title = `Abnahme nicht auswertbar: ${task.issue.title}`.slice(0, 250);
        const text = `Die automatische Abnahme von ${issueRepository ?? from}#${task.issue.number} (PR ${from}#${task.pullRequest.number}) lieferte an ${invalidDays} Tagen keine gültige Antwort des Agenten. Die Aufgabe wird nicht mehr automatisch abgenommen und trägt \`${acceptanceLabels.not_testable}\`; bitte von Hand prüfen oder die Abnahme prüfen.`;
        const number = privately ? null : await port.createIssue(title, text, [opsLabel]);
        // The issue number (or the draft) is stored before the label is set, so a failing label never leads to a second ops issue.
        let escalated: RunRecord = { ...finished, status: 'escalated', reason: invalidReason(response), costUsd: cost, followUpIssue: number, ...(privately ? { pendingIssue: { title, body: text, labels: [opsLabel] } } : {}) };
        if (privately) escalated = await this.deliverFollowUp(port, escalated);
        else await this.deps.store.write(escalated);
        const announce = async () => {
          const target = await this.issueTarget(port, issueRepository);
          // The result comment comes first: the label is never set without it.
          await target.comment(task.issue.number, escalationComment(escalated));
          await this.deps.store.write({ ...escalated, published: { ...escalated.published, comment: true } });
          await target.addLabel(task.issue.number, acceptanceLabels.not_testable);
          if (task.issue.labels.includes(repeatLabel)) await target.removeLabel(task.issue.number, repeatLabel);
          await this.deps.store.write({ ...escalated, published: { ...escalated.published, comment: true, label: true } });
        };
        // A failing private repository never stops the tasks of the checked one; the next pass finishes the escalation.
        if (issueRepository) await announce().catch(error => this.log({ repository: port.repository, issue: task.issue.number, outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
        else await announce();
      } else await this.deps.store.write({ ...finished, status: 'invalid', reason: invalidReason(response), costUsd: cost });
      this.log({ repository: port.repository, issue: task.issue.number, outcome: 'invalid', reason: invalidReason(response), invalidDays });
      return 'ok';
    }
    if (response.status === 'limit') {
      await this.deps.store.write({ ...finished, status: 'deferred', reason: response.reason, costUsd: cost });
      this.log({ repository: port.repository, issue: task.issue.number, outcome: 'limit', reason: response.reason });
      // The account is used up: every further run would fail the same way.
      return response.reason === 'usage' ? 'stop' : 'ok';
    }
    const { answer, unknown } = knownInstances(response.answer, [chosen.id ?? 'default', ...others.map(o => o.instance)]);
    if (unknown.length) this.log({ repository: port.repository, issue: task.issue.number, outcome: 'unknown-instance-dropped', instances: unknown });
    const known = new Map(response.files.map(path => [path.replace(/\//g, '__'), path] as const));
    const files = [...known].filter(([name]) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/.test(name)).map(([name, path]) => ({ name, path }));
    const byBase = (shot: string) => files.find(f => f.name === shot || f.path.split('/').pop() === shot)?.name;
    // The state the run was made against: GitHub's commit is the broker's own data; the agent's reading of the app is compared with it.
    const reported = answer.deployedState;
    const deployedState: DeployedState | undefined = deployCtx || reported ? { app: reported?.app ?? notDetermined, deployment: deployCtx?.deployedSha ?? reported?.deployment ?? notDetermined,
      matches: reported?.matches ?? null, containsMerge: deployCtx ? deployCtx.deployedSha !== null && reported?.containsMerge !== false : reported?.containsMerge ?? true } : undefined;
    if (answer.outcome !== 'passed' && deployedState && (deployedState.matches === false || !deployedState.containsMerge)) {
      // A deploy problem is a possible cause: no fix follow-up. The ops issue is opened once per task; the task is chosen again the next day.
      const reason = deployMismatchReason;
      const detail = deployedState.matches === false ? 'die laufende App passt nicht zum Deployment' : 'das Deployment enthält den Merge nicht';
      const slug = base.followUpRepository;
      // With the private repository the number may be on an older record than `earlier` holds (created by the catch-up).
      const history = slug ? await this.deps.store.list(acceptanceLimits.retentionDays, now, port.repository) : earlier;
      const same = history.filter(r => sameTask(r) && r.reason === reason && !r.deployBlock);
      const known = same.find(r => r.followUpIssue);
      const opsRepository = known?.followUpRepository;
      let ops = known?.followUpIssue ?? null;
      let pendingIssue: RunRecord['pendingIssue'];
      if (!ops && !(slug && same.some(r => r.pendingIssue))) {
        const list = (deployCtx?.deployments ?? []).map(d => `- ${d.sha} ${d.createdAt} ${d.state}`).join('\n') || '- (keine)';
        const from = slug ? port.repository : '';
        const title = `Deploy-Stand passt nicht: ${task.issue.title}`.slice(0, 250);
        const text = `Die Abnahme von ${issueRepository ?? from}#${task.issue.number} (PR ${from}#${task.pullRequest.number}) wurde nicht durchgeführt: ${detail}.\n\nMerge-Commit: ${task.pullRequest.mergeSha}\nLetztes erfolgreiches Deployment: ${deployCtx?.deployedSha ?? 'keines'}\nApp laut Versionsangabe: ${line(deployedState?.app ?? notDetermined, 200)}\n\nLetzte Deployments (neueste zuerst):\n${list}\n\nDie Aufgabe wird morgen erneut abgenommen. Bitte den Deploy prüfen.`;
        if (slug) pendingIssue = { title, body: text, labels: [opsLabel] };
        else ops = await port.createIssue(title, text, [opsLabel]).catch(() => null);
      }
      const deferred: RunRecord = { ...finished, status: 'deferred', reason, outcome: 'not_testable', costUsd: cost, files, followUp: null, followUpIssue: ops, ...(opsRepository ? { followUpRepository: opsRepository } : {}), ...(pendingIssue ? { pendingIssue } : {}), ...(deployedState ? { deployedState } : {}),
        summary: `${reason}: ${detail}. ${answer.summary}`.slice(0, 3000), published: { followUp: true, comment: true, label: true },
        criteria: answer.criteria.map(({ evidenceFiles, ...c }) => ({ ...c, result: c.kind === 'development' ? c.result : 'not_testable' as const, screenshots: [...c.screenshots, ...evidenceFiles].flatMap(s => byBase(s) ?? []) })) };
      if (pendingIssue) await this.deliverFollowUp(port, deferred);
      else await this.deps.store.write(deferred);
      this.log({ repository: port.repository, issue: task.issue.number, outcome: 'deploy-state-mismatch', detail });
      return 'ok';
    }
    const completed: RunRecord = { ...finished, status: 'completed', outcome: answer.outcome, costUsd: cost, summary: answer.summary, files,
      criteria: answer.criteria.map(({ evidenceFiles, ...c }) => ({ ...c, screenshots: [...c.screenshots, ...evidenceFiles].flatMap(s => byBase(s) ?? []) })), followUp: answer.followUp ?? null, ...(deployedState ? { deployedState } : {}) };
    await this.deps.store.write(completed);
    // A GitHub error while publishing never stops the other tasks of the day; the next pass publishes what is missing.
    await this.publish(port, completed, task).catch(error => this.log({ repository: port.repository, issue: task.issue.number, outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
    this.log({ repository: port.repository, issue: task.issue.number, outcome: answer.outcome, costUsd: cost });
    return 'ok';
  }

  /**
   * The weekly bug hunt (software-factory#716) of one repository: on the configured weekday, once per Berlin week, after the acceptance. The attempt is
   * recorded on the evidence volume before the service is called, so neither a restart of the broker nor a limit gives a second run in the same week.
   */
  async runBugHunt(port: AcceptancePort): Promise<'done' | 'stop'> { return this.runHunt(port, 'bug-hunt'); }

  /**
   * The weekly pentest (software-factory#822) of one repository: the same trigger and the same private finding path as the bug hunt (every finding is a security finding),
   * after the acceptance and all other roles, and never against the production deployment's URL.
   */
  async runPentest(port: AcceptancePort): Promise<'done' | 'stop'> { return this.runHunt(port, 'pentest'); }

  /** The areas a pentest run starts with: the configured `focus`, else those that were `tested` longest ago (never tested first), the fixed order breaks ties. */
  private pentestFocus(role: { focus?: PentestArea[] | undefined }, records: RunRecord[]): PentestArea[] {
    if (role.focus?.length) return [...role.focus];
    const last = new Map<PentestArea, string>();
    // Newest first: the first record in which an area was tested is its latest test.
    for (const r of records) for (const c of r.coverage ?? []) if (c.status === 'tested' && !last.has(c.area)) last.set(c.area, r.startedAt);
    return pentestAreas.map((area, order) => ({ area, order, at: last.get(area) ?? '' })).sort((x, y) => x.at.localeCompare(y.at) || x.order - y.order).slice(0, pentestFocusCount).map(x => x.area);
  }

  private async runHunt(port: AcceptancePort, kind: 'bug-hunt' | 'pentest'): Promise<'done' | 'stop'> {
    const pentest = kind === 'pentest', title = pentest ? 'Pentest' : 'Fehlersuche';
    const full = (await port.config()).acceptance;
    const role = full?.roles?.find(r => r.kind === kind);
    if (!full || !role) return 'done';
    if (!this.bound(port, full)) return 'done';
    const chosen = instanceConfig(full, role.instance), acceptance = chosen.acceptance;
    const hunt = port.bugHunt;
    if (!hunt || pentest && !port.pentest) { this.log({ repository: port.repository, role: kind, outcome: 'not-supported' }); return 'done'; }
    const now = this.now(), { day } = berlinTime(now);
    const records = (await this.deps.store.list(pentest ? 30 : 8, now, port.repository)).filter(r => r.role === kind);
    // Findings that a crash left unpublished are finished first, without a new run.
    for (const r of records) if (r.status === 'completed') await this.publishFindings(port, r).catch(() => undefined);
    const weekly = weeklyRun(records, day, role.weekday);
    if (!weekly.due) { if (weekly.done) this.log({ repository: port.repository, role: kind, outcome: 'weekly-done' }); return 'done'; }
    if (pentest && !(await this.pentestAllowed(port, acceptance.url))) return 'done';
    this.log({ repository: port.repository, role: kind, outcome: 'instance-chosen', instance: chosen.id ?? 'default' });
    const spent = await this.spentToday(day), remaining = acceptanceLimits.dayUsd - spent;
    if (remaining <= 0.01) { this.log({ repository: port.repository, role: kind, outcome: 'daily-cost-limit', spentUsd: spent }); return 'stop'; }
    const budget = Math.min(role.maxCostUsd, remaining);
    const id = `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${port.repositoryId}-${pentest ? 'pentest' : 'fehlersuche'}-${randomBytes(4).toString('hex')}`;
    const record: RunRecord = { id, repository: port.repository, repositoryId: port.repositoryId, role: kind, issue: 0, issueTitle: title, pullRequest: 0, status: 'running', outcome: null, trigger: this.dailyTrigger,
      day, startedAt: now.toISOString(), finishedAt: null, costUsd: 0, criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, findings: [], instance: chosen.id ?? 'default', ...(weekly.retryOf ? { retryOf: weekly.retryOf } : {}), published: { followUp: true, comment: true, label: true } };
    await this.deps.store.create(id);
    await this.deps.store.write(record);
    let response: ServiceResponse | null = null, failure: CallFailure | null = null, recheck: { number: number; title: string; body: string }[] = [], priv: PrivateRepositoryPort | null = null;
    try {
      // The source text only of a public repository, and only of the commit that is deployed on the test instance.
      const isPublic = await hunt.isPublic().catch(() => false), sha = isPublic ? await hunt.deployedCommit(...(chosen.environment ? [chosen.environment] : [])).catch(() => null) : null;
      if (!sha) this.log({ repository: port.repository, role: kind, outcome: 'no-source', reason: isPublic ? 'no-deployed-commit' : 'private-repository' });
      priv = await this.privateRepository(port, acceptance.privateRepository, kind);
      // The pentest's findings only exist in the private repository, as advisory drafts or in the monitor: its known findings come from there, never from public issues.
      const known = (pentest ? [...await priv?.openIssueTitles(pentestLabel).catch(() => []) ?? [], ...await hunt.openAdvisoryTitles().catch(() => [])]
        : [...await hunt.openIssueTitles().catch(() => []), ...await hunt.openAdvisoryTitles().catch(() => []), ...await priv?.openIssueTitles().catch(() => []) ?? []]).map(t => t.slice(0, 300)).slice(0, 200);
      // Closed findings of the private repository since the last run are checked again.
      // An invalid run checked nothing, so its retry looks back to the run before it.
      const lastRun = records.filter(r => r.status !== 'invalid').map(r => Date.parse(r.startedAt)).filter(Number.isFinite).sort((a, b) => b - a)[0];
      const closed = priv ? (await (pentest ? priv.closedFindings(new Date(lastRun ?? now.getTime() - 8 * 86400000), pentestLabel) : priv.closedFindings(new Date(lastRun ?? now.getTime() - 8 * 86400000))).catch(() => [])).slice(0, 10) : [];
      recheck = closed.map(c => ({ number: c.number, title: c.title.slice(0, 300), body: c.body.slice(0, 6000) }));
      const deployCtx = await this.deployContextOf(port, undefined, chosen.environment);
      const hints = pentest ? await this.pentestHints(port, new Date(lastRun ?? now.getTime() - 8 * 86400000)) : null;
      const notes = [acceptance.notes, role.notes].filter((n): n is string => !!n).join('\n\n').slice(0, 2000);
      const request: ServiceRequest = { runId: id, repositoryId: port.repositoryId, url: acceptance.url, usernameEnv: acceptance.login.usernameEnv, passwordEnv: acceptance.login.passwordEnv, ...(chosen.id ? { instance: chosen.id } : {}), role: kind,
        ...(acceptance.versionUrl ? { versionUrl: acceptance.versionUrl } : {}), ...(deployCtx ? { deployContext: deployCtx } : {}),
        ...(acceptance.logins?.length ? { logins: acceptance.logins } : {}), ...(notes ? { notes } : {}), ...(acceptance.api ? { api: acceptance.api } : {}),
        ...(role.model ? { model: resolveModel(role.model) } : {}), ...(role.reasoningEffort ? { reasoningEffort: role.reasoningEffort } : {}),
        ...(pentest ? { focus: this.pentestFocus(role as { focus?: PentestArea[] }, records) } : {}),
        ...(hints ? { hints } : {}),
        ...(sha ? { source: { repository: port.repository, sha } } : {}), known, ...(recheck.length ? { recheck } : {}),
        maxCostUsd: Math.round(budget * 100) / 100, timeoutMs: role.maxMinutes * 60000 };
      const parsed = serviceResponseSchema.safeParse(await this.deps.service(request));
      response = parsed.success ? parsed.data : null;
    } catch (error) { failure = callFailure(error); }
    const finished = { ...record, finishedAt: this.now().toISOString() };
    if (failure) { await this.deps.store.write({ ...finished, status: 'deferred', reason: failure, costUsd: failureCost(failure, budget) }); this.log({ repository: port.repository, role: kind, outcome: failure }); return 'stop'; }
    const cost = response ? Math.min(response.costUsd, budget * 1.5) : budget;
    const result = response?.status === 'findings' && !pentest ? response : response?.status === 'pentest' && pentest ? response : null;
    if (!response || !result) {
      if (response?.status === 'limit') {
        await this.deps.store.write({ ...finished, status: 'deferred', reason: response.reason, costUsd: cost });
        this.log({ repository: port.repository, role: kind, outcome: 'limit', reason: response.reason });
        return response.reason === 'usage' ? 'stop' : 'done';
      }
      await this.deps.store.write({ ...finished, status: 'invalid', reason: invalidReason(response), costUsd: cost });
      this.log({ repository: port.repository, role: kind, outcome: 'invalid', reason: invalidReason(response) });
      return 'done';
    }
    const answer = result.answer;
    const keyOf = (t: string) => titleKey(pentest ? t.replace(/^Pentest:\s*/i, '') : t);
    const knownNow = pentest ? [await priv?.openIssueTitles(pentestLabel).catch(() => [] as string[]) ?? [], await hunt.openAdvisoryTitles().catch(() => [] as string[])]
      : await Promise.all([hunt.openIssueTitles(), hunt.openAdvisoryTitles()].map(p => p.catch(() => [] as string[])));
    const known = new Set(knownNow.flat().map(keyOf));
    const files = new Map(result.files.map(path => [path.replace(/\//g, '__'), path] as const));
    const byBase = (name: string) => [...files].find(([key, path]) => key === name || path.split('/').pop() === name)?.[0];
    const evidence = [...files].filter(([name]) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/.test(name)).map(([name, path]) => ({ name, path }));
    const findings: FindingRecord[] = [];
    for (const f of answer.findings.slice(0, maxFindings)) {
      const { cwe, cvss } = f as { cwe?: string; cvss?: string };
      const key = keyOf(f.title), duplicate = known.has(key);
      known.add(key);
      // Every pentest finding is a security finding, whatever the agent said: it only ever takes the private way.
      findings.push({ title: f.title, security: pentest || f.security || securityHint.test(`${f.title} ${f.observed} ${f.expected}`), severity: f.severity, steps: f.steps, observed: f.observed, expected: f.expected,
        files: f.evidenceFiles.flatMap(n => byBase(n) ?? []), acceptanceCriteria: f.acceptanceCriteria, published: duplicate ? 'duplicate' : 'pending', ...(cwe ? { cwe } : {}), ...(cvss ? { cvss } : {}) });
    }
    const asked = new Set(recheck.map(r => r.number));
    const rechecks = [...new Map(answer.rechecks.filter(r => asked.has(r.number)).map(r => [r.number, { number: r.number, fixed: r.fixed, observed: r.observed, done: false }] as const)).values()];
    const completed: RunRecord = { ...finished, status: 'completed', costUsd: cost, summary: answer.summary, files: evidence, findings, ...(rechecks.length ? { rechecks } : {}), ...('coverage' in answer ? { coverage: answer.coverage } : {}) };
    await this.deps.store.write(completed);
    await this.publishFindings(port, completed).catch(error => this.log({ repository: port.repository, role: kind, outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
    this.log({ repository: port.repository, role: kind, outcome: 'findings', findings: findings.length, costUsd: cost });
    return 'done';
  }

  /**
   * The GitHub hints of a pentest run (software-factory#824): open Dependabot and code scanning alerts and merged security-relevant pull requests, all untrusted data.
   * What cannot be read (403/404 or any error) is left out and the log names the reason once per run; the pentest runs anyway.
   */
  private async pentestHints(port: AcceptancePort, since: Date): Promise<PentestHints | null> {
    const p = port.pentest!, reasons: string[] = [];
    const read = async <T>(name: string, fn: (() => Promise<T[]>) | undefined): Promise<T[]> => {
      if (!fn) return [];
      try { return await fn(); }
      catch (error) { const status = (error as { status?: unknown }).status; reasons.push(`${name}: ${typeof status === 'number' ? status : error instanceof Error ? error.message.slice(0, 100) : 'error'}`); return []; }
    };
    const dependabot = await read('dependabot', p.dependabotAlerts?.bind(p)), codeScanning = await read('code-scanning', p.codeScanningAlerts?.bind(p)),
      pullRequests = await read('pull-requests', p.securityPullRequests ? () => p.securityPullRequests!(since) : undefined);
    if (reasons.length) this.log({ repository: port.repository, role: 'pentest', outcome: 'hints-unavailable', reason: reasons.join('; ') });
    if (!dependabot.length && !codeScanning.length && !pullRequests.length) return null;
    return { dependabot: dependabot.slice(0, pentestHintLimits.alerts), codeScanning: codeScanning.slice(0, pentestHintLimits.alerts), pullRequests: pullRequests.slice(0, pentestHintLimits.pullRequests) };
  }

  /**
   * The production lock of the pentest (software-factory#822): no run when the origin of `acceptance.url` is the origin of the URL of the latest successful deployment of the
   * environment `production`. When that cannot be read, nothing is started either: a pentest never runs on a guess.
   */
  private async pentestAllowed(port: AcceptancePort, url: string): Promise<boolean> {
    let production: string | null;
    try { production = await port.pentest!.productionUrl(); }
    catch { this.log({ repository: port.repository, role: 'pentest', outcome: 'not-started', reason: 'production-unknown' }); return false; }
    if (production) {
      let same = false;
      try { same = new URL(production).origin === new URL(url).origin; } catch { /* a deployment URL that is no URL cannot name the target */ }
      if (same) { this.log({ repository: port.repository, role: 'pentest', outcome: 'not-started', reason: 'production-target' }); return false; }
    }
    return true;
  }

  /**
   * The weekly UI review (software-factory#717) of one repository: like the bug hunt on the configured weekday, once per Berlin week, after the acceptance and the bug hunt.
   * Defects become `harness:managed` issues (sf:ui-pruefung), suggestions issues without it (sf:ui-vorschlag): a person decides about those.
   */
  async runUiReview(port: AcceptancePort): Promise<'done' | 'stop'> {
    const full = (await port.config()).acceptance;
    const role = full?.roles?.find(r => r.kind === 'ui-review');
    if (!full || !role || role.kind !== 'ui-review') return 'done';
    if (!this.bound(port, full)) return 'done';
    const chosen = instanceConfig(full, role.instance), acceptance = chosen.acceptance;
    const review = port.uiReview;
    if (!review) { this.log({ repository: port.repository, role: 'ui-review', outcome: 'not-supported' }); return 'done'; }
    const now = this.now(), { day } = berlinTime(now);
    const records = (await this.deps.store.list(8, now, port.repository)).filter(r => r.role === 'ui-review');
    for (const r of records) if (r.status === 'completed') await this.publishUiReview(port, r).catch(() => undefined);
    const weekly = weeklyRun(records, day, role.weekday);
    if (!weekly.due) { if (weekly.done) this.log({ repository: port.repository, role: 'ui-review', outcome: 'weekly-done' }); return 'done'; }
    const spent = await this.spentToday(day), remaining = acceptanceLimits.dayUsd - spent;
    if (remaining <= 0.01) { this.log({ repository: port.repository, role: 'ui-review', outcome: 'daily-cost-limit', spentUsd: spent }); return 'stop'; }
    const budget = Math.min(role.maxCostUsd, remaining);
    const id = `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${port.repositoryId}-ui-pruefung-${randomBytes(4).toString('hex')}`;
    const record: RunRecord = { id, repository: port.repository, repositoryId: port.repositoryId, role: 'ui-review', issue: 0, issueTitle: 'UI-Prüfung', pullRequest: 0, status: 'running', outcome: null, trigger: this.dailyTrigger,
      day, startedAt: now.toISOString(), finishedAt: null, costUsd: 0, criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, findings: [], suggestions: [], instance: chosen.id ?? 'default', ...(weekly.retryOf ? { retryOf: weekly.retryOf } : {}), published: { followUp: true, comment: true, label: true } };
    await this.deps.store.create(id);
    await this.deps.store.write(record);
    let response: ServiceResponse | null = null, failure: CallFailure | null = null;
    try {
      const deployCtx = await this.deployContextOf(port, undefined, chosen.environment);
      const known = (await review.openIssueTitles().catch(() => [])).map(t => t.slice(0, 300)).slice(0, 200);
      const notes = [acceptance.notes, role.notes].filter((n): n is string => !!n).join('\n\n').slice(0, 2000);
      const request: ServiceRequest = { runId: id, repositoryId: port.repositoryId, url: acceptance.url, usernameEnv: acceptance.login.usernameEnv, passwordEnv: acceptance.login.passwordEnv, ...(chosen.id ? { instance: chosen.id } : {}), role: 'ui-review',
        ...(acceptance.versionUrl ? { versionUrl: acceptance.versionUrl } : {}), ...(deployCtx ? { deployContext: deployCtx } : {}),
        ...(notes ? { notes } : {}), ...(acceptance.api ? { api: acceptance.api } : {}),
        ...(role.model ? { model: resolveModel(role.model) } : {}), ...(role.reasoningEffort ? { reasoningEffort: role.reasoningEffort } : {}),
        ...(role.browsers ? { browsers: role.browsers } : {}), ...(role.viewports ? { viewports: role.viewports } : {}), known,
        maxCostUsd: Math.round(budget * 100) / 100, timeoutMs: role.maxMinutes * 60000 };
      const parsed = serviceResponseSchema.safeParse(await this.deps.service(request));
      response = parsed.success ? parsed.data : null;
    } catch (error) { failure = callFailure(error); }
    const finished = { ...record, finishedAt: this.now().toISOString() };
    if (failure) { await this.deps.store.write({ ...finished, status: 'deferred', reason: failure, costUsd: failureCost(failure, budget) }); this.log({ repository: port.repository, role: 'ui-review', outcome: failure }); return 'stop'; }
    const cost = response ? Math.min(response.costUsd, budget * 1.5) : budget;
    if (!response || response.status !== 'ui-review') {
      if (response?.status === 'limit') {
        await this.deps.store.write({ ...finished, status: 'deferred', reason: response.reason, costUsd: cost });
        this.log({ repository: port.repository, role: 'ui-review', outcome: 'limit', reason: response.reason });
        return response.reason === 'usage' ? 'stop' : 'done';
      }
      await this.deps.store.write({ ...finished, status: 'invalid', reason: invalidReason(response), costUsd: cost });
      this.log({ repository: port.repository, role: 'ui-review', outcome: 'invalid', reason: invalidReason(response) });
      return 'done';
    }
    const known = new Set((await review.openIssueTitles().catch(() => [] as string[])).map(uiTitleKey));
    const files = new Map(response.files.map(path => [path.replace(/\//g, '__'), path] as const));
    const byBase = (name: string) => [...files].find(([key, path]) => key === name || path.split('/').pop() === name)?.[0];
    const evidence = [...files].filter(([name]) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/.test(name)).map(([name, path]) => ({ name, path }));
    const findings: FindingRecord[] = [], suggestions: SuggestionRecord[] = [];
    for (const d of response.answer.defects.slice(0, maxUiDefects)) {
      const key = uiTitleKey(d.title), duplicate = known.has(key);
      known.add(key);
      findings.push({ title: d.title, security: false, severity: 'medium', steps: d.steps, observed: d.observed, expected: d.expected, files: d.evidenceFiles.flatMap(n => byBase(n) ?? []),
        acceptanceCriteria: d.acceptanceCriteria, browser: d.browser, width: d.width, published: duplicate ? 'duplicate' : 'pending' });
    }
    for (const s of response.answer.suggestions.slice(0, maxUiSuggestions)) {
      const key = uiTitleKey(s.title), duplicate = known.has(key);
      known.add(key);
      suggestions.push({ title: s.title, rationale: s.rationale, files: s.evidenceFiles.flatMap(n => byBase(n) ?? []), published: duplicate ? 'duplicate' : 'pending' });
    }
    const completed: RunRecord = { ...finished, status: 'completed', costUsd: cost, summary: response.answer.summary, files: evidence, findings, suggestions };
    await this.deps.store.write(completed);
    await this.publishUiReview(port, completed).catch(error => this.log({ repository: port.repository, role: 'ui-review', outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
    this.log({ repository: port.repository, role: 'ui-review', outcome: 'findings', defects: findings.length, suggestions: suggestions.length, costUsd: cost });
    return 'done';
  }

  /** The GitHub side of a UI review run, one issue per defect and per suggestion, each once. Defects carry harness:managed (the Factory implements them), suggestions do not. */
  async publishUiReview(port: AcceptancePort, record: RunRecord): Promise<void> {
    if (record.role !== 'ui-review' || record.status !== 'completed') return;
    let current = record, failure: unknown;
    const monitor = this.link(record.id);
    const saveFinding = async (index: number, patch: Partial<FindingRecord>) => {
      current = { ...current, findings: (current.findings ?? []).map((f, i) => i === index ? { ...f, ...patch } : f) };
      await this.deps.store.write(current);
    };
    const saveSuggestion = async (index: number, patch: Partial<SuggestionRecord>) => {
      current = { ...current, suggestions: (current.suggestions ?? []).map((s, i) => i === index ? { ...s, ...patch } : s) };
      await this.deps.store.write(current);
    };
    for (const [index, f] of (record.findings ?? []).entries()) {
      if (f.published !== 'pending') continue;
      try {
        const body = `Die UI-Prüfung hat auf der Testinstanz einen Darstellungsfehler gefunden.\n\nGefunden von: UI-Prüfung ${record.id}\n\nBrowser: ${f.browser ?? 'unbekannt'}\n\nBreite: ${f.width ?? 'unbekannt'} px\n\n## Schritte\n\n${f.steps.map((s, i) => `${i + 1}. ${line(s, 500)}`).join('\n')}\n\n` +
          `## Beobachtung und Erwartung\n\nBeobachtet: ${line(f.observed, 2000)}\n\nErwartet: ${line(f.expected, 2000)}\n\nNachweise (Screenshots, Video, Trace): ${monitor}\n\n## Acceptance criteria\n\n${f.acceptanceCriteria.map(c => `- ${line(c, 500)}`).join('\n')}\n`;
        const number = await port.createIssue(`UI-Prüfung: ${line(f.title, 200)}`.slice(0, 250), body, ['harness:managed', uiDefectLabel]);
        await saveFinding(index, { published: 'issue', reference: String(number) });
      } catch (error) { failure ??= error; }
    }
    for (const [index, s] of (record.suggestions ?? []).entries()) {
      if (s.published !== 'pending') continue;
      try {
        const body = `Die UI-Prüfung schlägt eine Design-Verbesserung der Testinstanz vor. Ob sie umgesetzt wird, entscheidet ein Mensch; die Factory startet sie nicht automatisch.\n\nGefunden von: UI-Prüfung ${record.id}\n\n## Begründung\n\n${line(s.rationale, 2000)}\n\nNachweise (Screenshots, Video, Trace): ${monitor}\n`;
        const number = await port.createIssue(`UI-Vorschlag: ${line(s.title, 200)}`.slice(0, 250), body, [uiSuggestionLabel]);
        await saveSuggestion(index, { published: 'issue', reference: String(number) });
      } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }

  /**
   * The GitHub side of a bug-hunt run, one step per finding and each once: an ordinary finding becomes an issue (labels harness:managed and sf:fehlersuche); a security
   * finding becomes a private draft of a repository security advisory. Without the App's permission (403/404) nothing public is written: the finding stays in the monitor
   * and Slack gets a neutral notice with the monitor link only. No public text names details of a security finding.
   */
  async publishFindings(port: AcceptancePort, record: RunRecord, catchUp = false): Promise<void> {
    if (record.role !== 'bug-hunt' && record.role !== 'pentest' || record.status !== 'completed' || !record.findings) return;
    // A pentest finding is always a security finding and only takes the private way (software-factory#822): private repository (label sf:pentest), advisory draft, monitor.
    const pentest = record.role === 'pentest', title = pentest ? 'Pentest' : 'Fehlersuche', privateLabel = pentest ? pentestLabel : 'sf:fehlersuche';
    let current = record;
    const save = async (index: number, patch: Partial<FindingRecord>) => {
      current = { ...current, findings: current.findings!.map((f, i) => i === index ? { ...f, ...patch } : f) };
      await this.deps.store.write(current);
    };
    const monitor = this.link(record.id);
    let failure: unknown, withheld = false, unavailable: string | undefined;
    // The private companion repository (software-factory#796) is checked once, and only when a security finding or a re-check needs it.
    let priv: PrivateRepositoryPort | null | undefined;
    const privateRepo = async () => priv !== undefined ? priv : priv = await this.privateRepository(port, (await port.config()).acceptance?.privateRepository, pentest ? 'pentest' : 'bug-hunt', reason => { unavailable = reason; });
    for (const [index, f] of record.findings.entries()) {
      // The catch-up (software-factory#995): a security finding that only reached the monitor is tried again for the private repository, and for nothing else.
      const retry = catchUp && f.published === 'monitor' && (f.security || pentest);
      if (f.published !== 'pending' && !retry) continue;
      try {
        if (!f.security && !pentest) {
          const body = `Die Fehlersuche hat auf der Testinstanz einen Fehler gefunden.\n\nGefunden von: Fehlersuche ${record.id}\n\nSchwere: ${f.severity}\n\n## Schritte\n\n${f.steps.map((s, i) => `${i + 1}. ${line(s, 500)}`).join('\n')}\n\n` +
            `## Beobachtung und Erwartung\n\nBeobachtet: ${line(f.observed, 2000)}\n\nErwartet: ${line(f.expected, 2000)}\n\nNachweise (Screenshots, Video, Trace, Antworten): ${monitor}\n\n## Acceptance criteria\n\n${f.acceptanceCriteria.map(c => `- ${line(c, 500)}`).join('\n')}\n`;
          const number = await port.createIssue(`Fehlersuche: ${line(f.title, 200)}`.slice(0, 250), body, ['harness:managed', 'sf:fehlersuche']);
          await save(index, { published: 'issue', reference: String(number) });
          continue;
        }
        const hunt = port.bugHunt;
        const description = `Gefunden von: ${title} ${record.id}\n\nSchwere: ${f.severity}\n\n${f.cwe ? `${f.cwe}\n\n` : ''}${f.cvss ? `${f.cvss}\n\n` : ''}## Schritte\n\n${f.steps.map((s, i) => `${i + 1}. ${line(s, 500)}`).join('\n')}\n\n## Beobachtung und Erwartung\n\nBeobachtet: ${line(f.observed, 2000)}\n\nErwartet: ${line(f.expected, 2000)}\n\n` +
          `Nachweise im Monitor: ${monitor}\n\n## Acceptance criteria\n\n${f.acceptanceCriteria.map(c => `- ${line(c, 500)}`).join('\n')}\n`;
        const companion = await privateRepo();
        if (companion) {
          try {
            // Each finding once: an open issue with the same title and label is the finding's issue already (a run that crashed after creating it).
            const wanted = `${title}: ${line(f.title, 200)}`.slice(0, 250);
            if ((await companion.openIssueTitles(privateLabel)).includes(wanted)) {
              this.log({ repository: port.repository, role: record.role, outcome: 'private-issue-exists' });
              await save(index, { published: 'private-issue', reference: String((await port.config()).acceptance?.privateRepository) });
              continue;
            }
            const number = await companion.createIssue(wanted, description, [privateLabel]);
            await save(index, { published: 'private-issue', reference: `${(await port.config()).acceptance?.privateRepository}#${number}` });
            continue;
          } catch (error) {
            const status = (error as { status?: number }).status;
            if (status !== 403 && status !== 404) throw error;
            unavailable = 'issue-not-permitted';
            this.log({ repository: port.repository, role: record.role, outcome: 'private-repository-unavailable', reason: unavailable });
          }
        }
        if (retry) continue;
        try {
          if (!hunt) throw Object.assign(new Error('no advisory port'), { status: 404 });
          const id = await hunt.createAdvisory({ summary: line(f.title, 1024), description, severity: f.severity });
          await save(index, { published: 'advisory', reference: id });
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (status !== 403 && status !== 404) throw error;
          // The App may not write advisories: no public issue. The finding stays in the monitor.
          await save(index, { published: 'monitor' });
          withheld = true;
        }
      } catch (error) { failure ??= error; }
    }
    // The re-check of closed findings: the result as a comment at the private issue; a finding that is still present reopens it.
    const pending = (current.rechecks ?? []).filter(r => !r.done);
    if (pending.length) {
      const companion = await privateRepo().catch(() => null);
      for (const r of pending) {
        if (!companion) break;
        try {
          if (!r.fixed) await companion.reopen(r.number);
          await companion.comment(r.number, `${r.fixed ? 'Erneute Prüfung: behoben.' : 'Erneute Prüfung: weiterhin vorhanden. Das Issue wird wieder geöffnet.'}\n\nBeobachtet: ${line(r.observed, 1000)}\n\nGeprüft von: ${title} ${record.id}\nNachweise im Monitor: ${monitor}\n`);
          current = { ...current, rechecks: current.rechecks!.map(x => x.number === r.number ? { ...x, done: true } : x) };
          await this.deps.store.write(current);
        } catch (error) { failure ??= error; }
      }
    }
    const why = unavailable ? privateReasonText[unavailable] : undefined;
    if (withheld && !catchUp) await port.notify?.(`${title} ${record.repository}: Ein Befund liegt nur im Monitor vor (keine private Security Advisory möglich${why ? `; das private Begleit-Repo ist nicht nutzbar: ${why}` : ''}). Bitte dort prüfen: ${monitor}`).catch(() => undefined);
    if (failure) throw failure;
  }

  /** The verified private companion repository `slug`, else null with the reason in the log (the earlier behavior then applies). */
  private async privateRepository(port: AcceptancePort, slug: string | undefined, role: 'acceptance' | 'bug-hunt' | 'pentest' = 'bug-hunt', failed?: (reason: string) => void): Promise<PrivateRepositoryPort | null> {
    if (!slug) return null;
    const log = (reason: string) => { failed?.(reason); this.log({ repository: port.repository, role, outcome: 'private-repository-unavailable', reason }); };
    const repo = port.bugHunt?.privateRepository?.(slug);
    if (!repo) { log('not-supported'); return null; }
    try {
      if (await repo.isPrivate()) return repo;
      log('not-private');
    } catch (error) { const reason = (error as { reason?: unknown }).reason; log(typeof reason === 'string' && reason in privateReasonText ? reason : 'unreachable'); }
    return null;
  }

  /**
   * The nightly documentation check (software-factory#804): for each repository with `docs.nightly` and each document at most one attempt per Berlin day, and only
   * when the default branch of the code or of the documentation changed since the last valid check of that document. The attempt is on the volume before the
   * service is called, so a restart never starts a second run. Never throws; one pass at a time.
   */
  async runDocsNightly(): Promise<void> {
    if (this.docsBusy) return;
    this.docsBusy = true;
    try {
      for (const port of this.deps.ports()) {
        try { if (await this.runDocs(port) === 'stop') break; }
        catch (error) { this.log({ repository: port.repository, role: 'doc-check', outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
      await removeTree(join(this.deps.store.dir, '.archive')).catch(() => undefined);
    } finally { this.docsBusy = false; }
  }

  private async docSpentToday(day: string) {
    return (await this.deps.store.list(3, this.now())).filter(r => r.day === day && r.role === 'doc-check').reduce((sum, r) => sum + r.costUsd, 0);
  }

  async runDocs(port: AcceptancePort): Promise<'done' | 'stop'> {
    const docs = (await port.config()).docs;
    if (!docs?.nightly) return 'done';
    const docsPort = port.docs;
    if (!docsPort) { this.log({ repository: port.repository, role: 'doc-check', outcome: 'not-supported' }); return 'done'; }
    const now = this.now(), { day } = berlinTime(now);
    const records = (await this.deps.store.list(acceptanceLimits.retentionDays, now, port.repository)).filter(r => r.role === 'doc-check' && r.docCheck);
    // Issues that a crash left unwritten are finished first, without a new run.
    for (const r of records) if (r.status === 'completed' && !r.published.followUp) await this.publishDoc(port, r).catch(() => undefined);
    const warned = new Set<string>();
    for (const asset of docs.assets) {
      const of = (r: RunRecord) => r.docCheck?.document === asset.id;
      // One attempt per document and Berlin day, whatever became of it.
      if (records.some(r => of(r) && r.day === day && r.docCheck?.trigger !== 'merge')) continue;
      const docRepository = asset.repository ?? port.repository;
      let codeSha: string, docSha: string;
      this.warnFallback(port, docsPort, docRepository, warned);
      try { codeSha = await docsPort.head(port.repository); docSha = docRepository === port.repository ? codeSha : await docsPort.head(docRepository); }
      catch (error) { this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: 'head-unavailable', ...this.docFailure(docsPort, docRepository, error) }); continue; }
      const lastValid = records.filter(r => of(r) && r.status === 'completed').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.docCheck;
      if (lastValid && lastValid.codeSha === codeSha && lastValid.docSha === docSha && lastValid.docRepository === docRepository && lastValid.codeRepository === port.repository) {
        this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: 'unchanged' }); continue;
      }
      const spent = await this.docSpentToday(day), remaining = docLimits.dayUsd - spent;
      if (remaining <= 0.01) { this.log({ repository: port.repository, role: 'doc-check', outcome: 'daily-cost-limit', spentUsd: spent }); return 'stop'; }
      const budget = Math.round(Math.min(docs.maxCostUsd, remaining) * 100) / 100;
      const state = await this.runDocCheck(port, docsPort, docs, asset, { docRepository, codeSha, docSha, budget, earlier: records.filter(of) });
      if (state === 'stop') return 'stop';
    }
    return 'done';
  }

  /**
   * The event mode of the documentation check (software-factory#806): after merges on the default branch of a repository with `docs.onMerge`, each document
   * whose pre-filter matches (changed files against `covers`; loop protection for `sf:doku` pull requests and pure document changes) is checked, at most once
   * per hour; merges in between ride along as `recentChanges` at the next run. It shares evaluation, duplicate detection and the daily cap with the nightly
   * run. An event run that a limit stopped is not made up: it counts as the attempt, the nightly run covers it. Polled; never throws; one pass at a time.
   */
  async runDocsOnMerge(): Promise<void> {
    if (this.docsBusy) return;
    this.docsBusy = true;
    try {
      for (const port of this.deps.ports()) {
        try { if (await this.runDocsMerge(port) === 'stop') break; }
        catch (error) { this.log({ repository: port.repository, role: 'doc-check', trigger: 'merge', outcome: 'error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }); }
      }
      await removeTree(join(this.deps.store.dir, '.archive')).catch(() => undefined);
    } finally { this.docsBusy = false; }
  }

  async runDocsMerge(port: AcceptancePort): Promise<'done' | 'stop'> {
    const docs = (await port.config()).docs;
    if (!docs?.onMerge) return 'done';
    const docsPort = port.docs;
    if (!docsPort?.mergedPullRequests) { this.log({ repository: port.repository, role: 'doc-check', trigger: 'merge', outcome: 'not-supported' }); return 'done'; }
    const now = this.now(), { day } = berlinTime(now);
    const records = (await this.deps.store.list(acceptanceLimits.retentionDays, now, port.repository)).filter(r => r.role === 'doc-check' && r.docCheck);
    for (const r of records) if (r.status === 'completed' && !r.published.followUp) await this.publishDoc(port, r).catch(() => undefined);
    const docPaths = docPathsInRepository(docs.assets, port.repository);
    const windowStart = now.getTime() - docMergeWindowMs;
    const latest = (list: RunRecord[]) => list.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    const plans: { asset: DocsAsset; recent: MergedPullRequest[]; fresh: MergedPullRequest[] }[] = [];
    let merged: MergedPullRequest[] | undefined;
    for (const asset of docs.assets) {
      const mine = records.filter(r => r.docCheck?.document === asset.id);
      const lastAttempt = latest(mine.slice()), lastValid = latest(mine.filter(r => r.status === 'completed'));
      // One check per document and hour, whatever became of the last one.
      if (lastAttempt && now.getTime() - Date.parse(lastAttempt.startedAt) < docMergeIntervalMs) { this.log({ repository: port.repository, role: 'doc-check', trigger: 'merge', document: asset.id, outcome: 'throttled' }); continue; }
      const sinceValid = Math.max(windowStart, lastValid ? Date.parse(lastValid.startedAt) : 0), sinceAttempt = Math.max(windowStart, lastAttempt ? Date.parse(lastAttempt.startedAt) : 0);
      merged ??= await docsPort.mergedPullRequests(new Date(windowStart));
      const relevant = merged.filter(pr => !isDocLoop(pr, docPaths) && Date.parse(pr.mergedAt) > sinceValid);
      // Only merges after the last attempt trigger; the earlier ones since the last valid check are handed along.
      const fresh = relevant.filter(pr => Date.parse(pr.mergedAt) > sinceAttempt && touchesDocument(asset, pr.files, port.repository));
      if (fresh.length === 0) continue;
      plans.push({ asset, recent: relevant, fresh });
    }
    const warned = new Set<string>();
    for (const { asset, recent } of plans) {
      const docRepository = asset.repository ?? port.repository;
      let codeSha: string, docSha: string;
      this.warnFallback(port, docsPort, docRepository, warned);
      try { codeSha = await docsPort.head(port.repository); docSha = docRepository === port.repository ? codeSha : await docsPort.head(docRepository); }
      catch (error) { this.log({ repository: port.repository, role: 'doc-check', trigger: 'merge', document: asset.id, outcome: 'head-unavailable', ...this.docFailure(docsPort, docRepository, error) }); continue; }
      const mine = records.filter(r => r.docCheck?.document === asset.id);
      const lastValid = latest(mine.filter(r => r.status === 'completed'))?.docCheck;
      if (lastValid && lastValid.codeSha === codeSha && lastValid.docSha === docSha && lastValid.docRepository === docRepository && lastValid.codeRepository === port.repository) {
        this.log({ repository: port.repository, role: 'doc-check', trigger: 'merge', document: asset.id, outcome: 'unchanged' }); continue;
      }
      const spent = await this.docSpentToday(day), remaining = docLimits.dayUsd - spent;
      if (remaining <= 0.01) { this.log({ repository: port.repository, role: 'doc-check', trigger: 'merge', outcome: 'daily-cost-limit', spentUsd: spent }); return 'stop'; }
      const budget = Math.round(Math.min(docs.maxCostUsd, remaining) * 100) / 100;
      const recentChanges = recent.slice(0, 50).map(pr => ({ number: pr.number, title: pr.title.slice(0, 300), body: pr.body.slice(0, 4000), files: pr.files.slice(0, 100).map(f => f.slice(0, 300)) }));
      const state = await this.runDocCheck(port, docsPort, docs, asset, { docRepository, codeSha, docSha, budget, earlier: mine, trigger: 'merge', recentChanges });
      if (state === 'stop') return 'stop';
    }
    return 'done';
  }

  private async runDocCheck(port: AcceptancePort, docsPort: DocsPort, docs: DocsConfig, asset: DocsAsset, a: { docRepository: string; codeSha: string; docSha: string; budget: number; earlier: RunRecord[]; trigger?: 'merge'; recentChanges?: NonNullable<DocCheckRequest['recentChanges']> }): Promise<'ok' | 'stop'> {
    const now = this.now(), { day } = berlinTime(now);
    const id = `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${port.repositoryId}-doku-${randomBytes(4).toString('hex')}`;
    const docCheck: DocRunRecord = { document: asset.id, kind: asset.kind, ...(asset.path ? { path: asset.path } : {}), target: a.docRepository, codeRepository: port.repository, codeSha: a.codeSha, docRepository: a.docRepository, docSha: a.docSha, deviations: [], ...(a.trigger ? { trigger: a.trigger } : {}) };
    const record: RunRecord = { id, repository: port.repository, repositoryId: port.repositoryId, role: 'doc-check', issue: 0, issueTitle: `Doku-Prüfung: ${asset.id}`, pullRequest: 0, status: 'running', outcome: null, trigger: a.trigger ?? 'schedule',
      day, startedAt: now.toISOString(), finishedAt: null, costUsd: 0, criteria: [], summary: '', followUp: null, files: [], followUpIssue: null, docCheck, published: { followUp: true, comment: true, label: true } };
    // The attempt is on the volume before anything is loaded or called.
    await this.deps.store.create(id);
    await this.deps.store.write(record);
    const finish = (patch: Partial<RunRecord>): RunRecord => ({ ...record, finishedAt: this.now().toISOString(), ...patch });
    const base = join(this.deps.store.dir, '.archive', id), codeDir = join(base, 'code'), docDir = a.docRepository === port.repository && a.docSha === a.codeSha ? codeDir : join(base, 'doc');
    let response: ServiceResponse | null = null, failure: CallFailure | null = null, inProgress: NonNullable<DocCheckRequest['inProgress']> = { issues: [], pullRequests: [] };
    try {
      const loaded = await docsPort.archive(port.repository, a.codeSha, codeDir);
      const loadedDoc = loaded.status === 'loaded' && docDir !== codeDir ? await docsPort.archive(a.docRepository, a.docSha, docDir) : loaded;
      if (loaded.status !== 'loaded' || loadedDoc.status !== 'loaded') {
        // No archive, no check: nothing is spent and tomorrow is another attempt.
        await this.deps.store.write(finish({ status: 'deferred', reason: 'archive-failed' }));
        this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: 'archive-failed', reason: loaded.status === 'loaded' ? (loadedDoc.status === 'failed' ? loadedDoc.reason : loadedDoc.status) : loaded.status === 'failed' ? loaded.reason : loaded.status,
          ...this.docFailure(docsPort, a.docRepository, undefined, loaded.status === 'loaded' ? (loadedDoc.status === 'failed' ? loadedDoc : undefined) : loaded.status === 'failed' ? loaded : undefined) });
        return 'ok';
      }
      inProgress = await this.docsInProgress(docsPort, a.docRepository, asset);
      let request: ServiceRequest = { runId: id, repositoryId: port.repositoryId, role: 'doc-check', maxCostUsd: a.budget, timeoutMs: docLimits.runMs,
        docCheck: { document: { id: asset.id, kind: asset.kind, path: asset.path ?? '.', audience: asset.audience.trim().slice(0, 500) }, codeDir, docDir, inProgress, ...(a.recentChanges?.length ? { recentChanges: a.recentChanges } : {}) } };
      // The service takes bodies up to docCheckMaxBytes: shorten the pull request diffs, then drop them.
      for (const limit of [6000, 1500, 0]) {
        if (JSON.stringify(request.docCheck).length <= docCheckMaxBytes) break;
        inProgress = { ...inProgress, pullRequests: inProgress.pullRequests.map(p => ({ ...p, diff: p.diff.slice(0, limit) })) };
        const recentChanges = request.docCheck!.recentChanges?.map(c => ({ ...c, body: c.body.slice(0, limit) }));
        request = { ...request, docCheck: { ...request.docCheck!, inProgress, ...(recentChanges ? { recentChanges } : {}) } };
      }
      const parsed = serviceResponseSchema.safeParse(await this.deps.service(request));
      response = parsed.success ? parsed.data : null;
    } catch (error) { failure = callFailure(error); }
    finally { await removeTree(base); }
    if (failure) { await this.deps.store.write(finish({ status: 'deferred', reason: failure, costUsd: failureCost(failure, a.budget) })); this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: failure }); return 'stop'; }
    const cost = response ? Math.min(response.costUsd, a.budget * 1.5) : a.budget;
    if (response?.status === 'limit') {
      // A limit is no result: the next night checks again.
      await this.deps.store.write(finish({ status: 'deferred', reason: response.reason, costUsd: cost }));
      this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: 'limit', reason: response.reason });
      return response.reason === 'usage' ? 'stop' : 'ok';
    }
    if (!response || response.status !== 'doc-check') {
      // Count the days without a valid answer since the last valid or escalated one.
      const streak: string[] = [];
      for (const r of [...a.earlier].sort((x, y) => y.startedAt.localeCompare(x.startedAt))) { if (r.status === 'completed' || r.status === 'escalated') break; if (r.status === 'invalid') streak.push(r.day); }
      const invalidDays = new Set([...streak, day]).size;
      if (invalidDays >= docLimits.maxInvalidDays) {
        const number = await port.createIssue(`Doku-Prüfung nicht auswertbar: ${asset.id}`.slice(0, 250),
          `Die automatische Doku-Prüfung des Dokuments \`${asset.id}\` (Repository ${a.docRepository}) lieferte an ${invalidDays} Tagen keine gültige Antwort des Agenten. Bitte die Doku-Prüfung prüfen.`, [opsLabel]);
        await this.deps.store.write(finish({ status: 'escalated', reason: invalidReason(response), costUsd: cost, followUpIssue: number }));
      } else await this.deps.store.write(finish({ status: 'invalid', reason: invalidReason(response), costUsd: cost }));
      this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: 'invalid', reason: invalidReason(response), invalidDays });
      return 'ok';
    }
    const answer = response.answer;
    // Deviations that an open sf:doku issue of the Factory already names are dropped (duplicate), as are repeats within the answer.
    const known = new Set(inProgress.issues.flatMap(i => [...i.deviations, i.title]).map(titleKey));
    const openForDocument = inProgress.issues.length > 0;
    const deviations = answer.deviations.map(d => {
      const key = titleKey(d.title), duplicate = known.has(key);
      known.add(key);
      return { ...d, published: duplicate ? 'duplicate' as const : 'pending' as const };
    });
    // A missing document has no deviations to compare: it is a duplicate when an issue for the document is open.
    const nothing = answer.status === 'up-to-date' || (answer.status === 'missing' ? openForDocument : deviations.every(d => d.published === 'duplicate'));
    const completed: RunRecord = finish({ status: 'completed', costUsd: cost, summary: answer.summary,
      docCheck: { ...docCheck, verdict: answer.status, deviations, ...(answer.outline ? { outline: answer.outline } : {}), ...(answer.split ? { split: answer.split } : {}) },
      published: { followUp: nothing, comment: true, label: true } });
    await this.deps.store.write(completed);
    await this.publishDoc(port, completed).catch(error => this.log({ repository: port.repository, role: 'doc-check', outcome: 'publish-error', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }));
    this.log({ repository: port.repository, role: 'doc-check', document: asset.id, outcome: answer.status, deviations: deviations.length, costUsd: cost });
    return 'ok';
  }

  /** The open sf:doku issues of the Factory and the open sf:doku pull requests that concern the document. */
  private async docsInProgress(docsPort: DocsPort, repository: string, asset: DocsAsset): Promise<NonNullable<DocCheckRequest['inProgress']>> {
    const prefix = `Doku-Abgleich: ${asset.id}:`.toLowerCase();
    const issues = (await docsPort.openIssues(repository).catch(() => []))
      .filter(i => i.title.toLowerCase().startsWith(prefix))
      .map(i => ({ number: i.number, title: i.title.slice(0, 300), deviations: [...i.body.matchAll(/^### (.+)$/gm)].map(m => m[1]!.trim().slice(0, 300)).slice(0, 50) })).slice(0, 50);
    const concerns = (text: string) => text.includes(asset.id) || (!!asset.path && asset.path !== '.' && text.includes(asset.path));
    const pullRequests = (await docsPort.openPullRequests(repository).catch(() => []))
      .filter(p => concerns(`${p.title}\n${p.body}\n${p.diff}`))
      .map(p => ({ number: p.number, title: p.title.slice(0, 300), diff: p.diff.slice(0, 20000) })).slice(0, 20);
    return { issues, pullRequests };
  }

  /** The issue of a completed doc-check run in the target repository: once per run, `drift` and `missing` only. */
  async publishDoc(port: AcceptancePort, record: RunRecord): Promise<void> {
    const check = record.docCheck;
    if (record.status !== 'completed' || !check || record.published.followUp) return;
    const docsPort = port.docs;
    if (!docsPort || (check.verdict !== 'drift' && check.verdict !== 'missing')) { await this.deps.store.write({ ...record, published: { ...record.published, followUp: true } }); return; }
    const open = check.deviations.filter(d => d.published !== 'duplicate');
    const text = (s: string, max: number) => line(s, max);
    const where = check.path ? `\`${check.path}\`` : 'das Doku-Repository';
    const criteria = [
      ...(check.verdict === 'missing' ? [`Das Dokument wird unter ${where} angelegt.`, 'Das Dokument ist nach der oben genannten Gliederung befüllt.'] : []),
      ...open.map(d => `${text(d.title, 200)}: ${text(d.expected, 280)}`)
    ];
    const sections = open.map(d => `### ${text(d.title, 300)}\n\n- Fundstelle Code: ${text(d.codeRef, 500)}\n- Fundstelle Dokument: ${text(d.docRef, 500)}\n- Beobachtet: ${text(d.observed, 2000)}\n- Erwartet: ${text(d.expected, 2000)}\n`);
    const body = `Die Doku-Prüfung des Dokuments \`${check.document}\` (${check.kind}, Repository ${check.docRepository}) ${check.verdict === 'missing' ? 'fand kein Dokument' : 'fand Abweichungen vom Code'}.\n\n${text(record.summary, 3000)}\n\n` +
      (check.verdict === 'missing' ? `## Gliederung\n\n${(check.outline ?? []).map(o => `- ${text(o, 300)}`).join('\n')}\n\n` : '') +
      (open.length ? `## Abweichungen\n\n${sections.join('\n')}\n` : '') +
      (check.split ? `Vorschlag zur Aufteilung: ${text(check.split, 2000)}\n\n` : '') +
      `Nachweise: ${this.link(record.id)}\n\n## Acceptance criteria\n\n${criteria.map(c => `- ${c}`).join('\n')}\n\nDoku-Prüfung: ${record.id}\nCode-Stand: ${check.codeRepository}@${check.codeSha}\n`;
    const summary = line(record.summary, 100);
    const number = record.followUpIssue ?? await docsPort.createIssue(check.target, `Doku-Abgleich: ${check.document}: ${summary}`.slice(0, 250), body, [docLabel, 'harness:managed']);
    await this.deps.store.write({ ...record, followUpIssue: number, docCheck: { ...check, deviations: check.deviations.map(d => d.published === 'pending' ? { ...d, published: 'issue' as const, reference: String(number) } : d) }, published: { ...record.published, followUp: true } });
  }

  /** The GitHub side of a completed run: the follow-up (at most one per run), the comment, the label. Each step once. */
  async publish(port: AcceptancePort, record: RunRecord, task?: AcceptanceCandidate): Promise<void> {
    if (record.status !== 'completed' || !record.outcome) return;
    let current = record;
    const save = async (patch: Partial<RunRecord>) => { current = { ...current, ...patch }; await this.deps.store.write(current); };
    const outcome = record.outcome;
    if ((outcome === 'failed' || outcome === 'partial' || outcome === 'not_testable') && record.followUp && !current.published.followUp) {
      // At most one follow-up per run. The chain (original task, then follow-ups) is limited; after that a person gets an sf:ops issue.
      const followUp = record.followUp;
      let number = current.followUpIssue, pendingIssue = current.pendingIssue;
      const own = record.repository, hidden = record.issueRepository;
      const key = issueKey(own, hidden, record.issue);
      const sameIssue = (c: AcceptanceCandidate) => issueKey(own, c.issue.repository, c.issue.number) === key;
      if (!number && !pendingIssue) {
        const issue = task?.issue ?? (await this.candidatesOf(port, this.now())).find(sameIssue)?.issue;
        const chain = task?.chain ?? (await this.candidatesOf(port, this.now()).catch(() => [])).find(sameIssue)?.chain;
        const isFollowUp = !!hidden || (issue?.labels.includes(followUpLabel) ?? false);
        const all = await this.deps.store.list(365, this.now(), record.repository);
        // Depth of this task in the chain: 0 for the original task, n for the n-th follow-up (found through the follow-up issue numbers of earlier runs).
        let depth = 0, cursor = { key, number: record.issue };
        const seen = new Set<string>();
        for (;;) {
          const parent = all.find(r => r.followUpIssue && issueKey(own, r.followUpRepository, r.followUpIssue) === cursor.key
            && issueKey(own, r.issueRepository, r.issue) !== cursor.key && !seen.has(issueKey(own, r.issueRepository, r.issue)));
          if (!parent) break;
          cursor = { key: issueKey(own, parent.issueRepository, parent.issue), number: parent.issue };
          seen.add(cursor.key); depth++;
        }
        if (isFollowUp && depth === 0) depth = 1;
        // The origin is a task of the checked repository; without a readable chain the stored one still names it.
        const origin = String(chain?.origin.number ?? (hidden ? [...(record.chain ?? [])].reverse().find(x => typeof x === 'number') : cursor.number));
        const evidence = this.link(record.id);
        const failedRun = outcome === 'failed';
        // An issue for a person goes to the private repository where one is configured (software-factory#1088); a `fix` stays, the Factory implements it here.
        const full = depth >= maxFollowUpChain;
        const privately = !!(await port.config()).acceptance?.followUpRepository && (full || followUp.kind === 'precondition');
        const from = privately ? record.repository : '';
        // A public follow-up of an issue in the private repository says nothing about where that one is.
        const masked = !privately && !!hidden;
        const text = (s: string, max: number) => line(masked ? withoutPrivate(s, hidden!, record.issue) : s, max);
        const predecessor = privately ? `${hidden ?? from}#${record.issue}` : hidden ? 'privat' : `#${record.issue}`;
        const subject = masked ? `eines Folge-Issues im privaten Repo (Pull Request #${record.pullRequest})` : `von ${hidden ?? from}#${record.issue} (Pull Request ${from}#${record.pullRequest})`;
        const notOk = record.criteria.filter(c => c.result !== 'passed' && c.result !== 'covered_by_ci').map(c => `- ${text(c.criterion, 400)} (${verdict[c.result]}): ${text(c.observed, 500)}`).join('\n');
        const body = `Die Abnahme ${subject} gegen die laufende App ${failedRun ? 'ist fehlgeschlagen' : 'war nicht möglich'}.\n\n` +
          `Abnahme-Ursprung: ${from}#${origin}\nAbnahme-Vorgänger: ${predecessor}\n\n` +
          `## Beobachtung und Erwartung\n\nBeobachtet: ${text(followUp.observed, 2000)}\n\nErwartet: ${text(followUp.expected, 2000)}\n\n${notOk ? `Monierte Kriterien:\n${notOk}\n\n` : ''}` +
          `Nachweise (Screenshots, Video, Trace): ${evidence}\n\n## Acceptance criteria\n\n${followUp.acceptanceCriteria.map(c => `- ${text(c, 500)}`).join('\n')}\n`;
        const prefix = failedRun ? 'Abnahme fehlgeschlagen' : 'Abnahme nicht möglich';
        const subjectTitle = masked ? chain?.origin.title ?? `Pull Request #${record.pullRequest}` : record.issueTitle;
        const draft = full
          ? { title: `${prefix}: Kette erreicht Höchstlänge: ${subjectTitle}`.slice(0, 250), body: `${body}\n\nDie Kette der Folge-Issues dieser Abnahme (Ursprung ${from}#${origin}) hat die Höchstlänge von ${maxFollowUpChain} erreicht; es wird kein weiteres Folge-Issue eröffnet, ein Mensch soll den Befund prüfen.`, labels: [opsLabel] }
          : { title: `${prefix}: ${subjectTitle}`.slice(0, 250), body, labels: [followUp.kind === 'fix' ? 'harness:managed' : 'sf:needs-human', followUpLabel] };
        if (privately) pendingIssue = draft;
        else number = await port.createIssue(draft.title, draft.body, draft.labels);
      }
      if (pendingIssue) current = await this.deliverFollowUp(port, { ...current, pendingIssue, published: { ...current.published, followUp: true } });
      else await save({ followUpIssue: number, published: { ...current.published, followUp: true } });
    }
    if (!current.published.comment) {
      // The instance column appears only when at least one criterion was checked on another instance than the main one.
      const main = record.instance ?? 'default', several = record.criteria.some(c => c.instance !== undefined && c.instance !== main);
      const rows = record.criteria.map(c => `| ${cell(c.criterion).slice(0, 400)} |${several ? ` ${c.instance ?? main} |` : ''} ${verdict[c.result]} | ${cell(c.observed).slice(0, 500)} |`).join('\n');
      const body = `### ${headline[outcome]}\n\nAbnahme von #${record.issue} (Pull Request ${ownPrefix(record)}#${record.pullRequest}) gegen die laufende App.\n\n${deployLine(record) ? `${deployLine(record)}\n\n` : ''}| Kriterium |${several ? ' Instanz |' : ''} Ergebnis | Beobachtung |\n| --- |${several ? ' --- |' : ''} --- | --- |\n${rows}\n\n${line(record.summary, 3000)}\n\n` +
        `${followUpNote(current, 'Folge-Issue').trimStart()}${current.followUpIssue || current.pendingIssue ? '\n\n' : ''}Nachweise: ${this.link(record.id)}\n`;
      await (await this.issueTarget(port, record.issueRepository)).comment(record.issue, body);
      await save({ published: { ...current.published, comment: true } });
    }
    if (!current.published.label) {
      const target = await this.issueTarget(port, record.issueRepository);
      await target.addLabel(record.issue, acceptanceLabels[outcome]);
      // The person's request is spent once the new result label is set, so no further run starts until the label is set again.
      const key = issueKey(record.repository, record.issueRepository, record.issue);
      const requested = task ? task.issue.labels.includes(repeatLabel) : (await this.candidatesOf(port, this.now()).catch(() => [])).find(c => issueKey(record.repository, c.issue.repository, c.issue.number) === key)?.issue.labels.includes(repeatLabel);
      if (requested) await target.removeLabel(record.issue, repeatLabel);
      await save({ published: { ...current.published, label: true } });
    }
    // A passed acceptance of a follow-up issue closes the whole chain: result label on every issue before it, the old results removed.
    if (outcome === 'passed' && record.chain?.length && !current.published.chain) {
      const chain = record.chain.map(x => typeof x === 'number' ? { repository: undefined, number: x } : x);
      const mixed = !!record.issueRepository || chain.some(x => x.repository);
      const own = record.repository;
      // The checked repository first: a failing private repository does not hold it back.
      for (const { repository, number } of [...chain].sort((x, y) => Number(!!x.repository) - Number(!!y.repository))) {
        const done = issueKey(own, repository, number);
        if (current.published.chainDone?.includes(done)) continue;
        const at = (repository ?? own).toLowerCase(), from = (record.issueRepository ?? own).toLowerCase();
        const subject = at === from ? `von #${record.issue}` : at === own.toLowerCase() ? 'eines Folge-Issues im privaten Repo' : `von ${record.issueRepository ?? own}#${record.issue}`;
        const body = `### Abnahme bestanden\n\nDie Kette der Folge-Issues ist abgenommen: Die Abnahme ${subject} bestand, zusammen mit den Kriterien des Ursprungs. Abschließender Lauf: ${this.link(record.id)}\n`;
        const target = await this.issueTarget(port, repository);
        await target.addLabel(number, acceptanceLabels.passed);
        for (const old of [acceptanceLabels.failed, acceptanceLabels.partial, acceptanceLabels.not_testable]) await target.removeLabel(number, old);
        await target.comment(number, body);
        if (mixed) await save({ published: { ...current.published, chainDone: [...current.published.chainDone ?? [], done] } });
      }
      await save({ published: { ...current.published, chain: true } });
    }
  }

  private scheduleCache: { at: number; value: Promise<Array<{ port: AcceptancePort; config: Awaited<ReturnType<AcceptancePort['config']>> }>> } | undefined;
  /** The repositories' configs for the schedule, read in parallel and kept for 5 minutes; concurrent callers share one read. */
  private scheduleConfigs(now: Date) {
    const cached = this.scheduleCache;
    if (cached && now.getTime() - cached.at < 5 * 60_000 && now.getTime() >= cached.at) return cached.value;
    const value = Promise.all(this.deps.ports().map(async port => ({ port, config: await port.config().catch(() => ({} as Awaited<ReturnType<AcceptancePort['config']>>)) })));
    const entry = { at: now.getTime(), value };
    this.scheduleCache = entry;
    value.catch(() => { if (this.scheduleCache === entry) this.scheduleCache = undefined; });
    return value;
  }

  /** The schedule the monitor reads (GET /v1/acceptance/schedule): one job per repository and role that would run; the times are those of the broker's timers. */
  async schedule(times: { acceptanceAt?: string | undefined; docsAt?: string | undefined }) {
    const now = this.now(), records = await this.deps.store.list(acceptanceLimits.retentionDays, now), jobs: ScheduleJob[] = [];
    for (const { port, config } of await this.scheduleConfigs(now)) {
      const last = (role: ScheduleJob['role'], merge?: boolean) => records.filter(r => r.repository.toLowerCase() === port.repository.toLowerCase() && (r.role ?? 'acceptance') === role && (!merge || r.trigger === 'merge' || r.docCheck?.trigger === 'merge') && (role !== 'doc-check' || merge || (r.trigger !== 'merge' && r.docCheck?.trigger !== 'merge')))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      const add = (role: ScheduleJob['role'], cadence: ScheduleJob['cadence'], at: string | undefined, weekday: ScheduleJob['weekday']) => {
        const run = last(role, cadence === 'merge');
        if (cadence !== 'merge' && !at) return;
        jobs.push({ role, repository: port.repository, cadence, at: cadence === 'merge' ? null : at!, weekday, lastRunAt: run?.startedAt ?? null, lastRunId: run?.id ?? null,
          nextRunAt: cadence === 'merge' ? null : nextScheduledRun(now, at!, weekday ?? undefined).toISOString() });
      };
      if (config.acceptance) {
        add('acceptance', 'daily', times.acceptanceAt, null);
        for (const role of config.acceptance.roles ?? []) add(role.kind, 'weekly', times.acceptanceAt, role.weekday);
      }
      if (config.docs?.nightly) add('doc-check', 'nightly', times.docsAt, null);
      if (config.docs?.onMerge) add('doc-check', 'merge', undefined, null);
    }
    return { timeZone: 'Europe/Berlin', jobs };
  }

  /** The list the monitor reads (GET /v1/acceptance). */
  async list(days: number, repository?: string) {
    return (await this.deps.store.list(days, this.now(), repository)).map(r => ({ id: r.id, role: r.role ?? 'acceptance', instance: r.instance ?? 'default', repository: r.repository, issue: { number: r.issue, title: r.issueTitle }, pullRequest: r.pullRequest, status: r.status,
      trigger: r.trigger ?? null, outcome: r.outcome, ...(r.reason ? { reason: r.reason } : {}), ...(r.deployedState ? { deployedState: r.deployedState, deployLine: deployLine(r) } : {}), startedAt: r.startedAt, finishedAt: r.finishedAt, costUsd: r.costUsd, summary: r.summary,
      criteria: r.criteria.map(c => ({ criterion: c.criterion, kind: c.kind ?? 'app', result: c.result, observed: c.observed, files: c.screenshots, instance: c.instance ?? r.instance ?? 'default' })), files: r.files.map(f => f.name), followUpIssue: r.followUpIssue,
      ...(r.role === 'ui-review' ? { findings: (r.findings ?? []).map(f => ({ title: f.title, browser: f.browser, width: f.width, steps: f.steps, observed: f.observed, expected: f.expected, files: f.files, acceptanceCriteria: f.acceptanceCriteria, published: f.published, ...(f.reference ? { reference: f.reference } : {}) })),
        suggestions: (r.suggestions ?? []).map(s => ({ title: s.title, rationale: s.rationale, files: s.files, published: s.published, ...(s.reference ? { reference: s.reference } : {}) })) } : {}),
      ...(r.role === 'doc-check' && r.docCheck ? { document: { id: r.docCheck.document, kind: r.docCheck.kind, ...(r.docCheck.path ? { path: r.docCheck.path } : {}), repository: r.docCheck.docRepository }, docStatus: r.docCheck.verdict ?? null,
        codeSha: r.docCheck.codeSha, docSha: r.docCheck.docSha, deviations: r.docCheck.deviations.map(d => ({ title: d.title, codeRef: d.codeRef, docRef: d.docRef, observed: d.observed, expected: d.expected, published: d.published, ...(d.reference ? { reference: d.reference } : {}) })) } : {}),
      ...(r.role === 'bug-hunt' ? { findings: (r.findings ?? []).map(f => ({ title: f.title, security: f.security, severity: f.severity, steps: f.steps, observed: f.observed, expected: f.expected, files: f.files, acceptanceCriteria: f.acceptanceCriteria, published: f.published, ...(f.reference ? { reference: f.reference } : {}) })) } : {}),
      ...(r.role === 'pentest' ? { findings: (r.findings ?? []).map(f => ({ title: f.title, security: f.security, severity: f.severity, ...(f.cwe ? { cwe: f.cwe } : {}), ...(f.cvss ? { cvss: f.cvss } : {}), steps: f.steps, observed: f.observed, expected: f.expected, files: f.files, acceptanceCriteria: f.acceptanceCriteria, published: f.published, ...(f.reference ? { reference: f.reference } : {}) })),
        coverage: r.coverage ?? [] } : {}) }));
  }
}

/** The offset of Europe/Berlin from UTC at an instant, in ms. */
function berlinOffsetMs(instant: number): number {
  const t = berlinTime(new Date(instant)), [y, mo, d] = t.day.split('-').map(Number), [h, mi] = t.time.split(':').map(Number);
  return Date.UTC(y!, mo! - 1, d!, h!, mi!) - Math.floor(instant / 60000) * 60000;
}
/** The instant of a Berlin wall-clock time (`day` YYYY-MM-DD, `at` HH:MM), across the change between summer and winter time. */
export function berlinInstant(day: string, at: string): Date {
  const [y, mo, d] = day.split('-').map(Number), [h, mi] = at.split(':').map(Number), wall = Date.UTC(y!, mo! - 1, d!, h!, mi!);
  return new Date(wall - berlinOffsetMs(wall - berlinOffsetMs(wall)));
}
/** The next start after `now` at `at` (HH:MM, Berlin), on `weekday` if given (a Berlin weekday). */
export function nextScheduledRun(now: Date, at: string, weekday?: (typeof weekdays)[number]): Date {
  let day = berlinTime(now).day;
  for (let i = 0; i < 9; i++) {
    if (!weekday || weekdayOf(day) === weekday) { const run = berlinInstant(day, at); if (run.getTime() > now.getTime()) return run; }
    const next = new Date(`${day}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    day = next.toISOString().slice(0, 10);
  }
  throw new Error('NO_NEXT_RUN');
}
export interface ScheduleJob { role: 'acceptance' | 'bug-hunt' | 'ui-review' | 'pentest' | 'doc-check'; repository: string; cadence: 'daily' | 'weekly' | 'nightly' | 'merge'; at: string | null; weekday: (typeof weekdays)[number] | null; lastRunAt: string | null; lastRunId: string | null; nextRunAt: string | null }

/** Starts the daily timer: every minute, from `at` (HH:MM, Berlin) on, once per Berlin day. */
export function startAcceptanceSchedule(runner: AcceptanceRunner, at: string, now: () => Date = () => new Date(), job: 'acceptance' | 'docs' = 'acceptance'): () => void {
  let last = '', first = true;
  const tick = () => {
    const t = berlinTime(now());
    // The first tick runs right after the broker started: a pass that starts then, later than `at`, is a catch-up.
    const trigger = first ? 'catch-up' : 'schedule';
    first = false;
    if (t.time >= at && last !== t.day) { last = t.day; void (job === 'docs' ? runner.runDocsNightly() : runner.runDaily(trigger)); }
  };
  const timer = setInterval(tick, 60000);
  timer.unref();
  tick();
  return () => clearInterval(timer);
}

/** Polls for merges on the default branch for the event mode `docs.onMerge` (software-factory#806). */
export function startDocsMergeSchedule(runner: AcceptanceRunner, everyMs = 5 * 60000): () => void {
  const timer = setInterval(() => { void runner.runDocsOnMerge(); }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
