import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Held-back GitHub folder changes (software-factory#320). A coding run may change files under `.github/`, but a workflow
 * file runs with the repository secrets as soon as any branch holds it, before a person has looked at it. So the broker
 * publishes the pull request without those files and posts them in one comment: the diffs for people, the exact content
 * for the broker, bound to `heldBackId`. Only after a person approves that id does the broker push exactly that content
 * (MergeManager), and the pull request stays `critical`.
 */
export const heldBackFileSchema = z.strictObject({
  path: z.string().min(1).max(500).refine(p => p.startsWith('.github/'), 'not a GitHub folder path'),
  mode: z.enum(['100644', '100755']),
  /** Base64 content of the head version; null deletes the file. */
  content: z.string().max(200000).nullable()
});
export type HeldBackFile = z.infer<typeof heldBackFileSchema>;
const sha = z.string().regex(/^[a-f0-9]{40}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
export const heldBackDataSchema = z.strictObject({
  version: z.literal(1), id: digest,
  /** The pull request head the files go on top of (the published commit). */
  head: sha,
  files: heldBackFileSchema.array().min(1).max(50)
});
export type HeldBackData = z.infer<typeof heldBackDataSchema>;

/** The id a person approves: a hash over the exact paths, modes and contents (order independent). */
export function heldBackId(files: HeldBackFile[]): string {
  const canonical = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(f => [f.path, f.mode, f.content]);
  return createHash('sha256').update(JSON.stringify(['sf-held-back-v1', canonical])).digest('hex');
}

/** The line in the pull request text that says changes are held back, and the marker of the comment that holds them. */
export const heldBackBodyMarker = (id: string) => `<!-- sf-held-back:${id} -->`;
const bodyMarker = /<!-- sf-held-back:([a-f0-9]{64}) -->/;
export const heldBackIdIn = (body: string) => body.match(bodyMarker)?.[1] ?? null;
const dataPrefix = '<!-- sf-held-back-data:', dataSuffix = ' -->';
/** The commit trailer of the broker's push; a head with it was pushed for that id (a lost journal entry is recovered). */
export const heldBackTrailer = (id: string) => `Held-back: ${id}`;

/** GitHub accepts comments up to 65536 characters; the diffs and the data must fit together with some room. */
export const heldBackCommentLimit = 60000;
export const heldBackTooLarge = 'HELD_BACK_TOO_LARGE';

const decode = (content: string | null) => content === null ? null : Buffer.from(content, 'base64').toString('utf8');
const lines = (text: string | null) => text === null || text === '' ? [] : text.replace(/\n$/, '').split('\n');

/**
 * A unified diff of two texts with three lines of context. Plain LCS: GitHub folder files are small; above 4000 lines on
 * either side the diff shows the whole old and new version instead.
 */
export function unifiedDiff(before: string | null, after: string | null): string {
  const a = lines(before), b = lines(after);
  if (a.length > 4000 || b.length > 4000) return [...a.map(l => `-${l}`), ...b.map(l => `+${l}`)].join('\n');
  const n = a.length, m = b.length, table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const ops: { kind: ' ' | '-' | '+'; text: string; ai: number; bi: number }[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { ops.push({ kind: ' ', text: a[i]!, ai: i, bi: j }); i++; j++; }
    else if (i < n && (j >= m || table[i + 1]![j]! >= table[i]![j + 1]!)) { ops.push({ kind: '-', text: a[i]!, ai: i, bi: j }); i++; }
    else { ops.push({ kind: '+', text: b[j]!, ai: i, bi: j }); j++; }
  }
  const out: string[] = [];
  for (let k = 0; k < ops.length;) {
    if (ops[k]!.kind === ' ') { k++; continue; }
    const start = Math.max(0, k - 3); let end = k;
    // Extend the hunk while the next change is at most six unchanged lines away.
    for (;;) {
      while (end < ops.length && ops[end]!.kind !== ' ') end++;
      let gap = end; while (gap < ops.length && ops[gap]!.kind === ' ') gap++;
      if (gap < ops.length && gap - end <= 6) { end = gap; continue; }
      end = Math.min(ops.length, end + 3); break;
    }
    const hunk = ops.slice(start, end);
    const aStart = hunk[0]!.ai, bStart = hunk[0]!.bi;
    const aLen = hunk.filter(o => o.kind !== '+').length, bLen = hunk.filter(o => o.kind !== '-').length;
    out.push(`@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@`, ...hunk.map(o => `${o.kind}${o.text}`));
    k = end;
  }
  return out.join('\n');
}

const fence = (text: string) => { let f = '```'; while (text.includes(f)) f += '`'; return f; };
/** What the objection check sees of the held-back files (#538): the new text (null: deleted) and its diff against the base version. */
export function heldBackForCheck(data: HeldBackData, base: Map<string, string | null>): { path: string; content: string | null; diff: string }[] {
  return data.files.map(f => ({ path: f.path, content: decode(f.content), diff: unifiedDiff(base.get(f.path) ?? null, decode(f.content)) }));
}
const safePath = (p: string) => p.replaceAll('`', '');

/**
 * The comment that shows the held-back files and carries them. `base` is the base version of each path (base64, null when
 * the file is new). Throws HELD_BACK_TOO_LARGE when it would not fit a GitHub comment: nothing is shown in part.
 */
export function heldBackComment(data: HeldBackData, base: Map<string, string | null>): string {
  if (data.files.reduce((n, f) => n + (f.content?.length ?? 0), 0) > heldBackCommentLimit) throw new Error(heldBackTooLarge);
  heldBackDataSchema.parse(data);
  if (heldBackId(data.files) !== data.id) throw new Error('HELD_BACK_ID_MISMATCH');
  const sections = data.files.map(f => {
    const before = decode(base.get(f.path) ?? null), after = decode(f.content);
    const status = f.content === null ? 'gelöscht' : before === null ? 'neu' : 'geändert';
    const diff = unifiedDiff(before, after), mark = fence(diff);
    return `#### \`${safePath(f.path)}\` (${status})\n\n${mark}diff\n${diff}\n${mark}`;
  });
  const payload = Buffer.from(JSON.stringify(data)).toString('base64');
  const body = `${heldBackBodyMarker(data.id)}\n### Software Factory – Ausstehende Änderungen im GitHub-Ordner\n\n` +
    `Der Lauf hat Dateien unter \`.github/\` geändert. Die Factory hat sie **nicht** auf den Branch gepusht: ein Workflow läuft dort sofort mit den Secrets des Repositorys. ` +
    `Erst nach einer Freigabe pusht sie genau diesen Inhalt; danach laufen Pflichtprüfungen und KI-Review, und der PR wird ohne zweite Freigabe gemergt.\n\n` +
    `${sections.join('\n\n')}\n\nFreigeben mit diesem Kommentar am PR (oder mit dem Button „Freigeben“):\n\n\`/harness approve ${data.id}\`\n\n` +
    `${dataPrefix}${payload}${dataSuffix}`;
  if (body.length > heldBackCommentLimit) throw new Error(heldBackTooLarge);
  return body;
}

/** The held-back data of a comment, or null when it carries none or none that matches its id. */
export function parseHeldBack(body: string): HeldBackData | null {
  // The last one: the data block closes the comment, and a diff may show text that looks like it.
  const start = body.lastIndexOf(dataPrefix);
  if (start < 0) return null;
  const end = body.indexOf(dataSuffix, start + dataPrefix.length);
  if (end < 0) return null;
  try {
    const data = heldBackDataSchema.parse(JSON.parse(Buffer.from(body.slice(start + dataPrefix.length, end), 'base64').toString('utf8')));
    return heldBackId(data.files) === data.id && body.startsWith(heldBackBodyMarker(data.id)) ? data : null;
  } catch { return null; }
}
