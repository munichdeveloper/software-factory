import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { acceptanceResult, acceptanceLimits } from '../acceptance/contract.js';

/**
 * Acceptance runs (software-factory#602): one directory per run on the evidence volume with the service's files (screenshots,
 * video, trace), and the broker's `run.json` in a directory of its own (`recordsDir`) that the service cannot write: the broker
 * trusts these records and publishes them to GitHub. Without a separate `recordsDir` both live in the run directory. Retained for 30 days.
 */
export const runIdPattern = /^[a-z0-9-]{8,80}$/;
const fileEntry = z.strictObject({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/), path: z.string().min(1).max(300) });
export const runRecordSchema = z.strictObject({
  id: z.string().regex(runIdPattern),
  repository: z.string(), repositoryId: z.number().int(),
  issue: z.number().int().positive(), issueTitle: z.string(), pullRequest: z.number().int().positive(),
  /** completed: a valid answer; deferred: a limit or an unreachable service, chosen again tomorrow; invalid: the answer did not fit; escalated: three invalid days, an sf:ops issue was opened. */
  status: z.enum(['running', 'completed', 'deferred', 'invalid', 'escalated']),
  reason: z.string().optional(),
  outcome: acceptanceResult.nullable(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startedAt: z.string(), finishedAt: z.string().nullable(),
  costUsd: z.number().min(0),
  criteria: z.array(z.strictObject({ criterion: z.string(), result: acceptanceResult, observed: z.string(), screenshots: z.array(z.string()) })),
  summary: z.string(),
  followUp: z.strictObject({ title: z.string(), observed: z.string(), expected: z.string(), acceptanceCriteria: z.array(z.string()) }).nullable(),
  files: z.array(fileEntry),
  followUpIssue: z.number().int().positive().nullable(),
  /** The GitHub steps already done, so a crash between them never repeats one. */
  published: z.strictObject({ followUp: z.boolean(), comment: z.boolean(), label: z.boolean() })
});
export type RunRecord = z.infer<typeof runRecordSchema>;

export class AcceptanceStore {
  readonly recordsDir: string;
  constructor(readonly dir: string, recordsDir?: string) { this.recordsDir = recordsDir ?? dir; }
  runDir(id: string) { if (!runIdPattern.test(id)) throw new Error('INVALID_RUN_ID'); return join(this.dir, id); }
  private recordDir(id: string) { if (!runIdPattern.test(id)) throw new Error('INVALID_RUN_ID'); return join(this.recordsDir, id); }
  async create(id: string) { await mkdir(this.runDir(id), { recursive: true, mode: 0o775 }); await mkdir(this.recordDir(id), { recursive: true }); }
  async write(record: RunRecord) {
    const file = join(this.recordDir(record.id), 'run.json');
    await mkdir(this.recordDir(record.id), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(runRecordSchema.parse(record), null, 2));
    await rename(`${file}.tmp`, file);
  }
  async get(id: string): Promise<RunRecord | null> {
    if (!runIdPattern.test(id)) return null;
    try { return runRecordSchema.parse(JSON.parse(await readFile(join(this.recordDir(id), 'run.json'), 'utf8'))); } catch { return null; }
  }
  /** Records of the last `days` days (by start), newest first; unreadable directories are skipped. */
  async list(days: number, now: Date, repository?: string): Promise<RunRecord[]> {
    const names = await readdir(this.recordsDir).catch(() => null);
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
    // Both directories: evidence without a record (a crash, or a record directory already gone) is removed by the age of its directory.
    const names = [...new Set([...(await readdir(this.recordsDir).catch(() => [])), ...(this.recordsDir === this.dir ? [] : await readdir(this.dir).catch(() => []))])];
    if (!names.length) return [];
    const limit = now.getTime() - acceptanceLimits.retentionDays * 86400000, removed: string[] = [];
    for (const name of names) {
      if (!runIdPattern.test(name)) continue;
      const record = await this.get(name);
      const at = record ? Date.parse(record.startedAt) : (await stat(join(this.dir, name)).catch(() => stat(join(this.recordsDir, name)).catch(() => null)))?.mtimeMs;
      if (at !== undefined && at < limit) {
        await rm(join(this.dir, name), { recursive: true, force: true });
        if (this.recordsDir !== this.dir) await rm(join(this.recordsDir, name), { recursive: true, force: true });
        removed.push(name);
      }
    }
    return removed;
  }
}
