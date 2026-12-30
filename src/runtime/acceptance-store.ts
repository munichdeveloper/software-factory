import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { deployedStateSchema, acceptanceResult, criterionKind, criterionResult, acceptanceLimits, acceptanceRoleName, cvss31Vector, cweId, docKind, findingSeverity, pentestArea, pentestCoverageStatus } from '../acceptance/contract.js';

/**
 * Acceptance runs on the evidence volume (software-factory#602): one directory per run with the service's files
 * (screenshots, video, trace) and the broker's `run.json`. Retained for 30 days.
 */
export const runIdPattern = /^[a-z0-9-]{8,80}$/;
const fileEntry = z.strictObject({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/), path: z.string().min(1).max(300) });
/**
 * A finding of the bug-hunt role. published: pending (nothing written yet), issue (ordinary sf:fehlersuche issue, `reference` = number), advisory (private draft of a
 * repository security advisory, `reference` = its id), monitor (a security finding that could not become an advisory: only in the monitor, Slack got a neutral notice),
 * duplicate (the title is already reported). Security findings never become a public issue.
 */
export const findingRecordSchema = z.strictObject({
  title: z.string(), security: z.boolean(), severity: findingSeverity,
  steps: z.array(z.string()), observed: z.string(), expected: z.string(),
  files: z.array(z.string()), acceptanceCriteria: z.array(z.string()),
  published: z.enum(['pending', 'issue', 'advisory', 'private-issue', 'monitor', 'duplicate']),
  reference: z.string().optional(),
  /** Role ui-review: engine and width (px) of a defect. */
  browser: z.enum(['chromium', 'firefox', 'webkit']).optional(), width: z.number().int().optional(),
  /** Role pentest: weakness class and CVSS 3.1 vector of the finding. */
  cwe: cweId.optional(), cvss: cvss31Vector.optional()
});
/** A design suggestion of the ui-review role: pending, issue (sf:ui-vorschlag issue, `reference` = number) or duplicate. */
export const suggestionRecordSchema = z.strictObject({
  title: z.string(), rationale: z.string(), files: z.array(z.string()),
  published: z.enum(['pending', 'issue', 'duplicate']), reference: z.string().optional()
});
export type SuggestionRecord = z.infer<typeof suggestionRecordSchema>;
export type FindingRecord = z.infer<typeof findingRecordSchema>;
/**
 * A doc-check run (software-factory#804): the document, the checked commits (the next night compares them with the default branches) and what became of each
 * deviation: pending (nothing written yet), issue (`reference` = number in the target repository) or duplicate (already in an open sf:doku issue).
 */
export const docRunRecordSchema = z.strictObject({
  document: z.string(), kind: docKind, path: z.string().optional(),
  /** Repository that holds the document and receives the issue. */
  target: z.string(),
  codeRepository: z.string(), codeSha: z.string().nullable(), docRepository: z.string(), docSha: z.string().nullable(),
  /** The agent's verdict; absent until the answer was valid. */
  verdict: z.enum(['up-to-date', 'drift', 'missing']).optional(),
  deviations: z.array(z.strictObject({ title: z.string(), codeRef: z.string(), docRef: z.string(), observed: z.string(), expected: z.string(), published: z.enum(['pending', 'issue', 'duplicate']), reference: z.string().optional() })).max(10),
  outline: z.array(z.string()).optional(), split: z.string().optional(),
  /** `merge`: started by a merge on the default branch (software-factory#806); absent: the nightly run. */
  trigger: z.literal('merge').optional()
});
export type DocRunRecord = z.infer<typeof docRunRecordSchema>;
export const runRecordSchema = z.strictObject({
  id: z.string().regex(runIdPattern),
  repository: z.string(), repositoryId: z.number().int(),
  /** What started the run: the schedule, a restart of the broker on the same day (catch-up) or a merge; absent in older records. */
  trigger: z.enum(['schedule', 'catch-up', 'merge']).optional(),
  /** Role of the run; absent in records of the acceptance role written before the roles existed. */
  role: acceptanceRoleName.optional(),
  /** The task of an acceptance run; 0 for a bug-hunt run (it has no task). */
  issue: z.number().int().min(0), issueTitle: z.string(),
  /** Repository of `issue` when it is a follow-up issue in `acceptance.followUpRepository` (software-factory#1089); absent means the checked repository. */
  issueRepository: z.string().optional(), pullRequest: z.number().int().min(0),
  /** completed: a valid answer; deferred: a limit or an unreachable service, chosen again tomorrow; invalid: the answer did not fit; escalated: three invalid days, an sf:ops issue was opened. */
  status: z.enum(['running', 'completed', 'deferred', 'invalid', 'escalated']),
  reason: z.string().optional(),
  outcome: acceptanceResult.nullable(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Weekly roles: the day of the invalid run that this run repeats; it counts for that week. */
  retryOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startedAt: z.string(), finishedAt: z.string().nullable(),
  costUsd: z.number().min(0),
  criteria: z.array(z.strictObject({ criterion: z.string(), kind: criterionKind.optional(), result: criterionResult, observed: z.string(), screenshots: z.array(z.string()), /** The test instance of this criterion; absent: the run's instance. */ instance: z.string().max(20).optional() })),
  summary: z.string(),
  followUp: z.strictObject({ kind: z.enum(['fix', 'precondition']).default('fix'), title: z.string(), observed: z.string(), expected: z.string(), acceptanceCriteria: z.array(z.string()) }).nullable(),
  files: z.array(fileEntry),
  followUpIssue: z.number().int().positive().nullable(),
  /** Repository of `followUpIssue` (software-factory#1088); absent means the checked repository. */
  followUpRepository: z.string().optional(),
  /** An issue for a person that does not exist yet in `acceptance.followUpRepository`; a later pass creates it. */
  pendingIssue: z.strictObject({ title: z.string(), body: z.string(), labels: z.array(z.string()) }).optional(),
  /** Issues of the follow-up chain (predecessors and origin) that get the result label when the run passes. */
  /** A plain number is an issue of the checked repository. */
  chain: z.array(z.union([z.number().int().positive(), z.strictObject({ repository: z.string(), number: z.number().int().positive() })])).max(20).optional(),
  /** Bug-hunt run: the findings and what became of each. */
  findings: z.array(findingRecordSchema).max(20).optional(),
  /** Bug-hunt run: the re-check of closed findings of the private repository (software-factory#796); `done` once the comment (and the reopening) is written. */
  rechecks: z.array(z.strictObject({ number: z.number().int().positive(), fixed: z.boolean(), observed: z.string(), done: z.boolean() })).max(20).optional(),
  /** Pentest run: what was checked per area (exactly one entry per area); the next run's rotation reads it. */
  coverage: z.array(z.strictObject({ area: pentestArea, status: pentestCoverageStatus, note: z.string() })).max(20).optional(),
  /** The test instance of the run: `default` or the id of an entry of `acceptance.instances`. Absent in older records (= default). */
  instance: z.string().min(1).max(20).optional(),
  /** Acceptance run (software-factory#778): the state the run was made against. */
  deployedState: deployedStateSchema.optional(),
  /** Acceptance run that a failed or hanging deployment kept from starting (software-factory#1096): the environment and the commit of the newest deployment; `announced`: its ops issue (or the draft) names the task. */
  deployBlock: z.strictObject({ environment: z.string(), sha: z.string(), announced: z.boolean() }).optional(),
  /** Doc-check run: the document, the checked commits and the deviations. */
  docCheck: docRunRecordSchema.optional(),
  /** Ui-review run: the design suggestions and what became of each (the defects are `findings`). */
  suggestions: z.array(suggestionRecordSchema).max(20).optional(),
  /** The GitHub steps already done, so a crash between them never repeats one. */
  published: z.strictObject({ followUp: z.boolean(), comment: z.boolean(), label: z.boolean(), chain: z.boolean().optional(),
    /** Chain issues (`repository#number`) already labeled and commented, when the chain reaches into the private repository. */
    chainDone: z.array(z.string()).optional() })
});
export type RunRecord = z.infer<typeof runRecordSchema>;

export class AcceptanceStore {
  constructor(readonly dir: string) {}
  runDir(id: string) { if (!runIdPattern.test(id)) throw new Error('INVALID_RUN_ID'); return join(this.dir, id); }
  async create(id: string) { await mkdir(this.runDir(id), { recursive: true, mode: 0o775 }); }
  async write(record: RunRecord) {
    const file = join(this.runDir(record.id), 'run.json');
    await mkdir(this.runDir(record.id), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(runRecordSchema.parse(record), null, 2));
    await rename(`${file}.tmp`, file);
  }
  async get(id: string): Promise<RunRecord | null> {
    if (!runIdPattern.test(id)) return null;
    try { return runRecordSchema.parse(JSON.parse(await readFile(join(this.runDir(id), 'run.json'), 'utf8'))); } catch { return null; }
  }
  /** Records of the last `days` days (by start), newest first; unreadable directories are skipped. */
  async list(days: number, now: Date, repository?: string): Promise<RunRecord[]> {
    const names = await readdir(this.dir).catch(() => null);
    if (!names) return [];
    const since = now.getTime() - days * 86400000, out: RunRecord[] = [];
    for (const name of names) {
      const record = await this.get(name);
      if (record && Date.parse(record.startedAt) >= since && (!repository || record.repository.toLowerCase() === repository.toLowerCase())) out.push(record);
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  /**
   * The absolute path of one evidence file, or null. Only names from the record's own list are served, and the resolved
   * path (symbolic links followed) must stay inside the run's directory.
   */
  async file(id: string, name: string): Promise<string | null> {
    const record = await this.get(id);
    const entry = record?.files.find(f => f.name === name);
    if (!entry) return null;
    const base = resolve(this.runDir(id)), path = resolve(base, entry.path);
    if (!path.startsWith(base + sep)) return null;
    try {
      const real = await realpath(path), realBase = await realpath(base);
      if (!real.startsWith(realBase + sep) || !(await stat(real)).isFile()) return null;
      return real;
    } catch { return null; }
  }
  stream(path: string) { return createReadStream(path); }
  /** Deletes runs older than the retention (by their start, or by the directory's age without a readable record). Returns the deleted ids. */
  async prune(now: Date): Promise<string[]> {
    const names = await readdir(this.dir).catch(() => null);
    if (!names) return [];
    const limit = now.getTime() - acceptanceLimits.retentionDays * 86400000, removed: string[] = [];
    for (const name of names) {
      if (!runIdPattern.test(name)) continue;
      const record = await this.get(name);
      const at = record ? Date.parse(record.startedAt) : (await stat(join(this.dir, name)).catch(() => null))?.mtimeMs;
      if (at !== undefined && at < limit) { await rm(join(this.dir, name), { recursive: true, force: true }); removed.push(name); }
    }
    return removed;
  }
}
