import type { Issue } from '../types.js';
import { untrustedEdit } from './content-trust.js';

/**
 * The metadata block (software-factory#324): the one machine-readable place for facts GitHub has no field for. Links
 * between tasks and pull requests never come from prose; GitHub's own relations (closing references, native "blocked
 * by") are authoritative, and this block is the fallback.
 *
 *     <!-- sf:meta
 *     task: 72
 *     depends-on: [70, 68]
 *     stack: { origin: 60, part: 2, of: 2 }
 *     -->
 *
 * Strictly parsed: one block per text, one `key: value` per line, only the keys below. A block with a malformed line is
 * ignored as a whole; an unknown key is ignored. Both are reported (`problems`), never guessed.
 * - task: the task a pull request belongs to (pull request text only);
 * - depends-on: tasks that must be closed first (task text);
 * - stack: membership and position in a stack (task text); `part` and `of` are given together or not at all.
 */
export interface SfMeta { task?: number; dependsOn?: number[]; stack?: { origin: number; part: number | null; of: number | null } }
export interface ParsedMeta { meta: SfMeta; problems: string[] }

const blockPattern = /<!--[ \t]*sf:meta[ \t]*\r?\n([\s\S]*?)-->/g;
const anyBlock = /<!--[ \t]*sf:meta\b/g;
const number = /^[1-9]\d{0,8}$/;

export function parseMeta(text: string): ParsedMeta {
  const meta: SfMeta = {}, problems: string[] = [];
  const mentions = text.match(anyBlock)?.length ?? 0;
  if (!mentions) return { meta, problems };
  const blocks = [...text.matchAll(blockPattern)];
  if (mentions > 1) return { meta, problems: ['more than one `sf:meta` block; all ignored'] };
  if (!blocks.length) return { meta, problems: ['malformed `sf:meta` block (it must start on its own line and end with `-->`); ignored'] };
  const parsed: SfMeta = {}, seen = new Set<string>(), bad: string[] = [], unknown: string[] = [];
  for (const [index, raw] of blocks[0]![1]!.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([a-z-]+):[ \t]*(.*)$/);
    // Only the line number: the problem is published in a Factory comment, the raw text could carry Markdown or mentions.
    if (!m) { bad.push(`line ${index + 1} of the block`); continue; }
    const [, key, value] = m as unknown as [string, string, string];
    if (!['task', 'depends-on', 'stack'].includes(key)) { unknown.push(key); continue; }
    if (seen.has(key)) { bad.push(`\`${key}\` given twice`); continue; }
    seen.add(key);
    if (key === 'task') {
      if (number.test(value)) parsed.task = Number(value); else bad.push('`task`');
    } else if (key === 'depends-on') {
      const list = value.match(/^\[[ \t]*((?:\d+[ \t]*(?:,[ \t]*\d+[ \t]*)*)?)\]$/);
      const items = list ? (list[1]!.match(/\d+/g) ?? []) : null;
      if (items && items.every(i => number.test(i))) parsed.dependsOn = [...new Set(items.map(Number))]; else bad.push('`depends-on`');
    } else {
      const s = value.match(/^\{[ \t]*origin:[ \t]*(\d+)(?:[ \t]*,[ \t]*part:[ \t]*(\d+)[ \t]*,[ \t]*of:[ \t]*(\d+))?[ \t]*\}$/);
      const origin = s ? Number(s[1]) : 0, part = s?.[2] ? Number(s[2]) : null, of = s?.[3] ? Number(s[3]) : null;
      if (s && origin > 0 && (part === null || of !== null && part >= 1 && of >= 2 && part <= of && of <= 20)) parsed.stack = { origin, part, of };
      else bad.push('`stack`');
    }
  }
  if (unknown.length) problems.push(`unknown key${unknown.length > 1 ? 's' : ''} in the \`sf:meta\` block ignored: ${unknown.map(k => `\`${k.slice(0, 30)}\``).join(', ')}`);
  if (bad.length) { problems.push(`malformed \`sf:meta\` block ignored (${bad.join(', ')})`); return { meta, problems }; }
  return { meta: parsed, problems };
}

type TextOf = Pick<Issue, 'body' | 'contentEdits' | 'managedAt' | 'createdAt'>;
/**
 * The block of a task's text. Honoured only where the text is approved: a text changed after the approval by an
 * account without write access is not (same trust rule as for the rest of the task text).
 */
export function issueMeta(issue: TextOf): ParsedMeta {
  const parsed = parseMeta(issue.body);
  if (!parsed.problems.length && !Object.keys(parsed.meta).length) return parsed;
  return untrustedEdit(issue as Issue) ? { meta: {}, problems: [] } : parsed;
}
