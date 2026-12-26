import type { Octokit } from '@octokit/rest';
import type { AcceptanceCandidate, AcceptanceIssue, AcceptancePort } from './acceptance.js';
import { unpackArchive } from '../acceptance/source.js';
import { decodeEvent } from '../state/events.js';
import type { RiskRecord } from '../merge/risk.js';
import { pentestHintLimits, type PentestHints, docLabel, followUpLabel, maxFollowUpChain, uiDefectLabel, uiSuggestionLabel } from '../acceptance/contract.js';
import type { Config } from '../config/index.js';

/** The security-relevant reasons of a stored risk assessment (factors security, auth, permissions; the hard rule auth); empty when there are none. */
export function securityReasons(record: Pick<RiskRecord, 'factors' | 'ruleHits'>): string[] {
  const reasons = new Set<string>();
  for (const f of record.factors) if (f.factor === 'security' || f.factor === 'auth' || f.factor === 'permissions') reasons.add(f.factor);
  for (const h of record.ruleHits ?? []) if (h.rule === 'auth') reasons.add('auth');
  return [...reasons];
}

/** The registered repository (with an installation) that serves `repository`, compared without case; none for the code repository itself. */
export function findDocInstallation<T extends { repository: string; githubInstallationId?: number | undefined }>(repositories: readonly T[], current: string, repository: string): T | undefined {
  const name = repository.toLowerCase();
  return name === current.toLowerCase() ? undefined : repositories.find(r => r.repository.toLowerCase() === name && r.githubInstallationId);
}

/** The repositories bound so far, static registry and SF Manager registrations alike: the documentation repository is looked up here at run time, so a later registration counts. */
export class BoundRepositories<T extends { repositoryId: number; repository: string; githubInstallationId?: number | undefined }> {
  private readonly items = new Map<number, T>();
  /** Adds a bound repository; a repeated registration of the same repository id replaces the earlier entry. */
  add(item: T): void { this.items.set(item.repositoryId, item); }
  docInstallation(current: string, repository: string): T | undefined { return findDocInstallation([...this.items.values()], current, repository); }
  clientKind(current: string, repository: string): 'doc-installation' | 'fallback' { return this.docInstallation(current, repository) ? 'doc-installation' : 'fallback'; }
}

function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 200); }

/** The acceptance run's GitHub access for one repository (software-factory#602). Only the broker holds these credentials. */
export function githubAcceptancePort(a: { repositoryId: number; repository: string; api: Octokit; config(): Promise<Config>;
  /** Login of the Factory's GitHub App bot; only issues it created count as chain members. Without it, no chain is read. */
  factoryLogin?: () => Promise<string>;
  /** Posts a neutral notice to the repository's attention channel (Slack); absent where no channel is configured. */
  notice?: (text: string) => Promise<void>;
  /** The GitHub client for another repository (the documentation repository of a `docs` asset); without it the client of this repository is used. */
  apiFor?: (repository: string) => Octokit;
  /** Whether `apiFor` found an own client for the repository (`doc-installation`) or fell back to the client of this repository. */
  clientKind?: (repository: string) => 'doc-installation' | 'fallback';
  /** The own client of the private companion repository (`owner/name`), looked up at run time; may throw an error with `reason`. Without it the client of this repository is used. */
  privateApi?: (slug: string) => Promise<Octokit> }): AcceptancePort {
  const [owner, repo] = a.repository.split('/') as [string, string];
  return {
    repository: a.repository, repositoryId: a.repositoryId, config: a.config,
    ...(a.notice ? { notify: a.notice } : {}),
    docs: {
      ...(a.clientKind ? { clientKind: a.clientKind } : {}),
      async head(repository) {
        const [o, r] = repository.split('/') as [string, string], client = (a.apiFor ?? (() => a.api))(repository);
        const { data: info } = await client.repos.get({ owner: o, repo: r });
        return (await client.repos.getBranch({ owner: o, repo: r, branch: info.default_branch })).data.commit.sha;
      },
      async archive(repository, sha, dest) {
        // GET /repos/{owner}/{repo}/tarball/{ref} with the App's token (also for private repositories); the stream is unpacked with the limits of the source text.
        const [o, r] = repository.split('/') as [string, string], client = (a.apiFor ?? (() => a.api))(repository);
        try {
          const response = await client.request('GET /repos/{owner}/{repo}/tarball/{ref}', { owner: o, repo: r, ref: sha, request: { parseSuccessResponseBody: false } });
          const body = response.data as unknown;
          if (!body || typeof (body as ReadableStream).getReader !== 'function') return { status: 'failed', reason: 'no-stream' };
          return await unpackArchive(body as ReadableStream<Uint8Array>, dest);
        } catch (error) {
          const status = (error as { status?: number }).status;
          return { status: 'failed', reason: status ? `http-${status}` : 'download-failed', ...(status ? { httpStatus: status } : {}), message: errorText(error) };
        }
      },
      async openIssues(repository) {
        const [o, r] = repository.split('/') as [string, string], client = (a.apiFor ?? (() => a.api))(repository);
        const botLogin = await a.factoryLogin?.().catch(() => undefined);
        // Only issues the Factory's App created count as work in progress: a person's issue with the label never hides a deviation.
        if (!botLogin) return [];
        const issues = await client.paginate(client.issues.listForRepo, { owner: o, repo: r, state: 'open', labels: docLabel, per_page: 100 }, (res, done) => { if (res.data.length < 100) done(); return res.data; });
        return issues.filter(i => !i.pull_request && i.user?.login === botLogin).map(i => ({ number: i.number, title: i.title, body: i.body ?? '' }));
      },
      async openPullRequests(repository) {
        const [o, r] = repository.split('/') as [string, string], client = (a.apiFor ?? (() => a.api))(repository);
        const issues = await client.paginate(client.issues.listForRepo, { owner: o, repo: r, state: 'open', labels: docLabel, per_page: 100 }, (res, done) => { if (res.data.length < 100) done(); return res.data; });
        const out: { number: number; title: string; body: string; diff: string }[] = [];
        for (const i of issues.filter(x => x.pull_request).slice(0, 20)) {
          const diff = await client.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner: o, repo: r, pull_number: i.number, mediaType: { format: 'diff' } }).then(res => String(res.data), () => '');
          out.push({ number: i.number, title: i.title, body: i.body ?? '', diff });
        }
        return out;
      },
      async mergedPullRequests(since) {
        const { data: info } = await a.api.repos.get({ owner, repo });
        const out: { number: number; title: string; body: string; labels: string[]; mergedAt: string; files: string[] }[] = [];
        for (let page = 1; page <= 3; page++) {
          const { data } = await a.api.pulls.list({ owner, repo, state: 'closed', base: info.default_branch, sort: 'updated', direction: 'desc', per_page: 50, page });
          for (const p of data) if (p.merged_at && Date.parse(p.merged_at) > since.getTime()) out.push({ number: p.number, title: p.title, body: p.body ?? '', labels: p.labels.map(l => l.name), mergedAt: p.merged_at, files: [] });
          if (data.length < 50 || Date.parse(data[data.length - 1]!.updated_at) <= since.getTime()) break;
        }
        const newest = out.sort((x, y) => y.mergedAt.localeCompare(x.mergedAt)).slice(0, 50);
        // The files of pull requests with the label sf:doku are never needed: they trigger nothing.
        for (const pr of newest.filter(p => !p.labels.includes(docLabel)))
          pr.files = (await a.api.paginate(a.api.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 }, (res, done) => { if (res.data.length < 100) done(); return res.data; })).slice(0, 300).map(f => f.filename);
        return newest;
      },
      async createIssue(repository, title, body, labels) {
        const [o, r] = repository.split('/') as [string, string], client = (a.apiFor ?? (() => a.api))(repository);
        return (await client.issues.create({ owner: o, repo: r, title, body, labels })).data.number;
      }
    },
    uiReview: {
      async openIssueTitles() {
        const titles: string[] = [];
        for (const labels of [uiDefectLabel, uiSuggestionLabel]) {
          const issues = await a.api.paginate(a.api.issues.listForRepo, { owner, repo, state: 'open', labels, per_page: 100 }, (r, done) => { if (r.data.length < 100) done(); return r.data; });
          titles.push(...issues.filter(i => !i.pull_request).map(i => i.title));
        }
        return titles;
      }
    },
    pentest: {
      async dependabotAlerts() {
        const { data } = await a.api.dependabot.listAlertsForRepo({ owner, repo, state: 'open', per_page: pentestHintLimits.alerts });
        return data.slice(0, pentestHintLimits.alerts).map(x => ({ package: x.dependency?.package?.name ?? 'unknown', version: x.security_vulnerability?.vulnerable_version_range ?? 'unknown',
          advisory: x.security_advisory?.ghsa_id ?? x.security_advisory?.cve_id ?? 'unknown', severity: x.security_vulnerability?.severity ?? x.security_advisory?.severity ?? 'unknown', summary: (x.security_advisory?.summary ?? '').slice(0, 500) }));
      },
      async codeScanningAlerts() {
        const { data } = await a.api.codeScanning.listAlertsForRepo({ owner, repo, state: 'open', per_page: pentestHintLimits.alerts });
        return data.slice(0, pentestHintLimits.alerts).map(x => ({ rule: (x.rule?.id ?? x.rule?.name ?? 'unknown').slice(0, 200), file: (x.most_recent_instance?.location?.path ?? 'unknown').slice(0, 500),
          line: x.most_recent_instance?.location?.start_line ?? null, severity: x.rule?.security_severity_level ?? x.rule?.severity ?? 'unknown' }));
      },
      async securityPullRequests(since) {
        const config = await a.config(), trusted = config.manager.trustedActors;
        const { data: info } = await a.api.repos.get({ owner, repo });
        const merged: { number: number; title: string; mergedAt: string }[] = [];
        for (let page = 1; page <= 5; page++) {
          const { data } = await a.api.pulls.list({ owner, repo, state: 'closed', base: info.default_branch, sort: 'updated', direction: 'desc', per_page: 50, page });
          for (const p of data) if (p.merged_at && Date.parse(p.merged_at) > since.getTime()) merged.push({ number: p.number, title: p.title, mergedAt: p.merged_at });
          if (data.length < 50 || Date.parse(data[data.length - 1]!.updated_at) <= since.getTime()) break;
        }
        const out: PentestHints['pullRequests'] = [];
        for (const pr of merged.sort((x, y) => y.mergedAt.localeCompare(x.mergedAt)).slice(0, 50)) {
          if (out.length >= pentestHintLimits.pullRequests) break;
          const comments = await a.api.paginate(a.api.issues.listComments, { owner, repo, issue_number: pr.number, per_page: 100 }, (res, done) => { if (res.data.length < 100) done(); return res.data; });
          const record = comments.flatMap(c => { const e = decodeEvent({ id: c.id, body: c.body ?? '', author: c.user?.login ?? '', createdAt: c.created_at }, trusted); return e?.data.type === 'merge_risk' ? [e.data.risk] : []; }).at(-1);
          const reasons = record ? securityReasons(record) : [];
          if (!reasons.length) continue;
          const files = (await a.api.paginate(a.api.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 }, (res, done) => { if (res.data.length < 100) done(); return res.data; })).slice(0, 50).map(f => f.filename.slice(0, 500));
          out.push({ number: pr.number, title: pr.title.slice(0, 300), files, reasons });
        }
        return out;
      },
      async productionUrl() {
        // The latest successful deployment of the environment `production` (not `acceptance.deploymentEnvironment`: the lock is about the real production) that names a URL.
        const deployments = await a.api.repos.listDeployments({ owner, repo, environment: 'production', per_page: 30 });
        let checked = 0;
        for (const d of deployments.data) {
          if (checked >= 10) break;
          const { data: statuses } = await a.api.repos.listDeploymentStatuses({ owner, repo, deployment_id: d.id, per_page: 1 });
          if (statuses[0]?.state !== 'success') continue;
          checked++;
          const url = statuses[0].environment_url || statuses[0].target_url;
          if (url) return url;
        }
        return null;
      }
    },
    bugHunt: {
      privateRepository(slug) {
        const [pOwner, pRepo] = slug.split('/') as [string, string];
        const target = { owner: pOwner, repo: pRepo };
        // Only a success is remembered: a failed lookup is made again on the next access, so a later App approval works without a restart.
        let client: Octokit | undefined;
        const api = async () => client ??= a.privateApi ? await a.privateApi(slug) : a.api;
        const findings = async (state: 'open' | 'closed', since?: string, labels = 'sf:fehlersuche') => { const c = await api(); return c.paginate(c.issues.listForRepo, { ...target, state, labels, ...(since ? { since } : {}), per_page: 100 }, (r, done) => { if (r.data.length < 100) done(); return r.data; }); };
        return {
          async isPrivate() { return (await (await api()).repos.get(target)).data.private === true; },
          async openIssueTitles(label) { return (await findings('open', undefined, label)).filter(i => !i.pull_request).map(i => i.title); },
          async closedFindings(since, label) {
            // `since` filters by update time: a closing after the last run is an update, so the issue is listed; the closing time decides.
            return (await findings('closed', since.toISOString(), label)).filter(i => !i.pull_request && i.closed_at && Date.parse(i.closed_at) >= since.getTime()).map(i => ({ number: i.number, title: i.title, body: i.body ?? '' }));
          },
          async findIssue(title, body, labels, since) {
            const c = await api(), plain = (text: string) => text.replace(/\r\n/g, '\n').trim();
            const issues = await c.paginate(c.issues.listForRepo, { ...target, state: 'all', labels: labels.join(','), since: since.toISOString(), per_page: 100 }, (r, done) => { if (r.data.length < 100) done(); return r.data; });
            return issues.find(i => !i.pull_request && plain(i.title) === plain(title) && plain(i.body ?? '') === plain(body))?.number ?? null;
          },
          async createIssue(title, body, labels) { return (await (await api()).issues.create({ ...target, title, body, labels })).data.number; },
          async comment(issue, body) { await (await api()).issues.createComment({ ...target, issue_number: issue, body }); },
          async reopen(issue) { await (await api()).issues.update({ ...target, issue_number: issue, state: 'open' }); },
          async addLabel(issue, label) { await (await api()).issues.addLabels({ ...target, issue_number: issue, labels: [label] }); },
          async removeLabel(issue, label) {
            try { await (await api()).issues.removeLabel({ ...target, issue_number: issue, name: label }); }
            catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
          }
        };
      },
      async isPublic() { return (await a.api.repos.get({ owner, repo })).data.private === false; },
      async deployedCommit(override) {
        // The same rule as `deployed`: the newest successful production deployment whose commit is on the default branch.
        const environment = override ?? (await a.config()).acceptance?.deploymentEnvironment ?? 'production';
        const { data: info } = await a.api.repos.get({ owner, repo });
        const deployments = await a.api.repos.listDeployments({ owner, repo, environment, per_page: 30 });
        let checked = 0;
        for (const d of deployments.data) {
          if (checked >= 10) break;
          const { data: statuses } = await a.api.repos.listDeploymentStatuses({ owner, repo, deployment_id: d.id, per_page: 1 });
          if (statuses[0]?.state !== 'success') continue;
          checked++;
          try {
            const { data } = await a.api.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${d.sha}...${info.default_branch}` });
            if (data.status === 'ahead' || data.status === 'identical') return d.sha;
          } catch { /* a deployed commit that cannot be compared is not used */ }
        }
        return null;
      },
      async openIssueTitles() {
        const issues = await a.api.paginate(a.api.issues.listForRepo, { owner, repo, state: 'open', labels: 'sf:fehlersuche', per_page: 100 }, (r, done) => { if (r.data.length < 100) done(); return r.data; });
        return issues.filter(i => !i.pull_request).map(i => i.title);
      },
      async openAdvisoryTitles() {
        try { return (await a.api.securityAdvisories.listRepositoryAdvisories({ owner, repo, state: 'draft', per_page: 100 })).data.map(x => x.summary); }
        catch { return []; }
      },
      async createAdvisory(draft) {
        // Created as a draft: visible to the repository's maintainers only. Without the App's permission GitHub answers 403 or 404 (the caller falls back).
        const { data } = await a.api.securityAdvisories.createRepositoryAdvisory({ owner, repo, summary: draft.summary, description: draft.description, severity: draft.severity,
          vulnerabilities: [{ package: { ecosystem: 'other', name: repo }, vulnerable_version_range: null, patched_versions: null }] });
        return data.ghsa_id;
      }
    },
    async candidates(now, companion) {
      const since = new Date(now.getTime() - 30 * 86400000).toISOString();
      const closed = (labels: string) => a.api.paginate(a.api.issues.listForRepo, { owner, repo, state: 'closed', labels, sort: 'updated', direction: 'desc',
        since, per_page: 100 }, (r, done) => { if (r.data.length < 100) done(); return r.data; });
      const issues = [...await closed('harness:done'), ...await closed(followUpLabel)].filter(i => !i.pull_request);
      const byNumber = new Map(issues.map(i => [i.number, i] as const));
      const out: AcceptanceCandidate[] = [];
      // Factory pull requests are named sf/issue-<n>/…; the newest merged one of a task is its acceptance subject.
      const seen = new Set<number>();
      const prs = new Map<number, AcceptanceCandidate['pullRequest']>();
      for (let page = 1; page <= 5; page++) {
        const { data } = await a.api.pulls.list({ owner, repo, state: 'closed', sort: 'updated', direction: 'desc', per_page: 100, page });
        for (const p of data) {
          const n = Number(/^sf\/issue-(\d+)\//.exec(p.head.ref)?.[1]);
          if (!n || !p.merged_at || !p.merge_commit_sha || seen.has(n)) continue;
          seen.add(n);
          prs.set(n, { number: p.number, title: p.title, body: p.body ?? '', mergedAt: p.merged_at, mergeSha: p.merge_commit_sha });
        }
        if (data.length < 100 || data.every(p => Date.parse(p.updated_at) < now.getTime() - 14 * 86400000)) break;
      }
      const label = (i: { labels: (string | { name?: string | undefined })[] }) => i.labels.map(l => typeof l === 'string' ? l : l.name ?? '');
      const toIssue = (i: { number: number; title: string; body?: string | null | undefined; labels: (string | { name?: string | undefined })[] }): AcceptanceIssue => ({ number: i.number, title: i.title, body: i.body ?? '', labels: label(i) });
      const botLogin = await a.factoryLogin?.().catch(() => undefined);
      type Issue = Awaited<ReturnType<typeof a.api.issues.get>>['data'];
      /** An issue and whether it lies in the private repository (software-factory#1089). */
      type Node = { issue: Issue; hidden: boolean };
      const byFactory = (i: { user?: { login: string } | null }) => !!botLogin && i.user?.login === botLogin;

      // The private repository of follow-up issues; its failure never affects the checked repository.
      let other: { client: Octokit; target: { owner: string; repo: string }; slug: string } | undefined;
      let hiddenIssues: Issue[] = [];
      if (companion) {
        try {
          const [o, r] = companion.repository.split('/') as [string, string];
          const client = a.privateApi ? await a.privateApi(companion.repository) : a.api, target = { owner: o, repo: r };
          // Also open and older ones: they are predecessors in chains. Only closed, recently updated ones are candidates.
          const list = await client.paginate(client.issues.listForRepo, { ...target, state: 'all', labels: followUpLabel, sort: 'updated', direction: 'desc', per_page: 100 }, (res, done) => { if (res.data.length < 100) done(); return res.data; });
          hiddenIssues = list.filter(i => !i.pull_request) as Issue[];
          other = { client, target, slug: companion.repository };
        } catch (error) { companion.failed(error); }
      }

      const fetched = new Map<string, Issue | null>();
      const issueOf = async (n: number, hidden: boolean): Promise<Node | null> => {
        const key = `${hidden}#${n}`;
        if (!fetched.has(key)) {
          const known = hidden ? hiddenIssues.find(i => i.number === n) : byNumber.get(n) as Issue | undefined;
          const from = hidden ? other && { client: other.client, target: other.target } : { client: a.api, target: { owner, repo } };
          fetched.set(key, known ?? (from ? await from.client.issues.get({ ...from.target, issue_number: n }).then(r => r.data, () => null) : null));
        }
        const issue = fetched.get(key);
        return issue ? { issue, hidden } : null;
      };
      const commentsOf = new Map<number, string[]>();
      /** The private predecessor of a public follow-up: the issue whose result comment (by the Factory) names it. The public issue itself names nothing. */
      const hiddenPredecessor = async (successor: number): Promise<Node | null> => {
        if (!other) return null;
        const wanted = `Folge-Issue: ${a.repository}#${successor}`.toLowerCase();
        for (const i of hiddenIssues) {
          if (!byFactory(i)) continue;
          let bodies = commentsOf.get(i.number);
          if (!bodies) {
            try {
              const comments = await other.client.paginate(other.client.issues.listComments, { ...other.target, issue_number: i.number, per_page: 100 });
              bodies = comments.filter(byFactory).map(c => c.body ?? '');
            } catch (error) { companion!.failed(error); return null; }
            commentsOf.set(i.number, bodies);
          }
          if (bodies.some(b => b.split('\n').some(l => l.trim().toLowerCase() === wanted))) return { issue: i, hidden: true };
        }
        return null;
      };
      /** `Abnahme-Ursprung:` / `Abnahme-Vorgänger:` of a Factory issue. In the private repository, references to the checked one carry its name. */
      const reference = async (node: Node, name: 'Ursprung' | 'Vorgänger'): Promise<Node | null> => {
        const match = new RegExp(`^Abnahme-${name}: (?:([\\w.-]+/[\\w.-]+)?#(\\d+)|(privat))\\s*$`, 'm').exec(node.issue.body ?? '');
        if (!match) return null;
        const [, prefix, number, secret] = match;
        if (secret) return !node.hidden && name === 'Vorgänger' ? hiddenPredecessor(node.issue.number) : null;
        if (!node.hidden) return prefix ? null : issueOf(Number(number), false);
        if (prefix?.toLowerCase() === a.repository.toLowerCase()) return issueOf(Number(number), false);
        return !prefix || prefix.toLowerCase() === other?.slug.toLowerCase() ? issueOf(Number(number), true) : null;
      };
      const same = (x: Node, y: Node) => x.hidden === y.hidden && x.issue.number === y.issue.number;
      /** The chain of an issue the Factory bot created; references in any other issue are ignored. */
      const chainOf = async (start: Node) => {
        if (!byFactory(start.issue)) return undefined;
        const before: Node[] = [];
        let cursor = start;
        for (let step = 0; step < maxFollowUpChain + 2 && byFactory(cursor.issue); step++) {
          const previous = await reference(cursor, 'Vorgänger');
          if (!previous || previous.issue.pull_request || same(previous, start) || before.some(x => same(x, previous))) break;
          before.push(previous); cursor = previous;
        }
        const origin = await reference(start, 'Ursprung');
        // The origin is a task of the checked repository.
        if (!origin || origin.hidden || origin.issue.pull_request || same(origin, start)) return undefined;
        if (!before.some(x => same(x, origin))) before.push(origin);
        return { origin: toIssue(origin.issue), issues: before.map(x => x.hidden ? { repository: other!.slug, number: x.issue.number } : x.issue.number) };
      };
      for (const [n, pullRequest] of prs) {
        const issue = byNumber.get(n);
        if (!issue) continue;
        const chain = label(issue).includes(followUpLabel) ? await chainOf({ issue: issue as Issue, hidden: false }) : undefined;
        out.push({ issue: toIssue(issue), pullRequest, ...(chain ? { chain } : {}) });
      }
      // A follow-up issue closed without a pull request (e.g. a precondition a person fulfilled): the pull request of its predecessor or origin is the reference, the closing counts as the merge.
      const followUp = async (issue: Issue, hidden: boolean) => {
        if (!label(issue).includes(followUpLabel) || !issue.closed_at) return;
        const chain = await chainOf({ issue, hidden });
        const pullRequest = chain?.issues.map(x => typeof x === 'number' ? prs.get(x) : undefined).find(p => p);
        if (chain && pullRequest) out.push({ issue: { ...toIssue(issue), ...(hidden ? { repository: other!.slug } : {}) }, pullRequest: { ...pullRequest, mergedAt: issue.closed_at }, chain });
      };
      for (const issue of issues) if (!prs.has(issue.number)) await followUp(issue as Issue, false);
      for (const issue of hiddenIssues) if (issue.state === 'closed' && Date.parse(issue.updated_at) >= Date.parse(since)) await followUp(issue, true);
      return out;
    },
    async deployed(mergeSha, override) {
      // Only deployments of the configured environment (default production) count (not the previews of pull request branches), and only commits on the default branch.
      const environment = override ?? (await a.config()).acceptance?.deploymentEnvironment ?? 'production';
      const { data: info } = await a.api.repos.get({ owner, repo });
      const deployments = await a.api.repos.listDeployments({ owner, repo, environment, per_page: 30 });
      const onMain = async (sha: string) => {
        try {
          const { data } = await a.api.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${sha}...${info.default_branch}` });
          return data.status === 'ahead' || data.status === 'identical';
        } catch { return false; }
      };
      let checked = 0;
      for (const d of deployments.data) {
        if (checked >= 10) break;
        const { data: statuses } = await a.api.repos.listDeploymentStatuses({ owner, repo, deployment_id: d.id, per_page: 1 });
        if (statuses[0]?.state !== 'success') continue;
        checked++;
        if (d.sha !== mergeSha) {
          try {
            const { data } = await a.api.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${mergeSha}...${d.sha}` });
            if (data.status !== 'ahead') continue;
          } catch { continue; /* a deployed commit that cannot be compared is not after the merge */ }
        }
        if (await onMain(d.sha)) return true;
      }
      return false;
    },
    async deployContext(mergeSha, override) {
      // GitHub's view (software-factory#778): the newest deployments of the environment with their latest status, also failed and hanging ones.
      const environment = override ?? (await a.config()).acceptance?.deploymentEnvironment ?? 'production';
      const { data } = await a.api.repos.listDeployments({ owner, repo, environment, per_page: 10 });
      const deployments: { sha: string; createdAt: string; state: string }[] = [];
      for (const d of data.slice(0, 10)) {
        const { data: statuses } = await a.api.repos.listDeploymentStatuses({ owner, repo, deployment_id: d.id, per_page: 1 });
        deployments.push({ sha: d.sha, createdAt: d.created_at, state: statuses[0]?.state ?? 'pending' });
      }
      return { deployedSha: deployments.find(d => d.state === 'success')?.sha ?? null, ...(mergeSha ? { mergeSha } : {}), deployments };
    },
    async files(pullRequest) { return (await a.api.paginate(a.api.pulls.listFiles, { owner, repo, pull_number: pullRequest, per_page: 100 })).map(f => f.filename); },
    async comment(issue, body) { await a.api.issues.createComment({ owner, repo, issue_number: issue, body }); },
    async addLabel(issue, label) { await a.api.issues.addLabels({ owner, repo, issue_number: issue, labels: [label] }); },
    async removeLabel(issue, label) {
      try { await a.api.issues.removeLabel({ owner, repo, issue_number: issue, name: label }); }
      catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    },
    async createIssue(title, body, labels) { return (await a.api.issues.create({ owner, repo, title, body, labels })).data.number; }
  };
}
