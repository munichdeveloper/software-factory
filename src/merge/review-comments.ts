import type { LocatedReview, ReviewChange, ReviewComment } from './contract.js';

/** First line of every inline comment the Factory posts; with a trusted author it marks a thread as the Factory's own. */
export const findingMarker = '<!-- sf-review-finding v1 -->';
/** First line of the body of every pull request review the Factory posts. */
export const reviewMarker = '<!-- sf-merge-review v1 -->';

const safe = (s: string) => s.replaceAll('@', '@​').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const clip = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** The lines of the head version a unified diff shows (added and context lines), with their text. */
export function rightLines(patch: string): Map<number, string> {
  const lines = new Map<number, string>();
  let next = 0, inHunk = false;
  for (const row of patch.split('\n')) {
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { next = Number(hunk[1]); inHunk = true; continue; }
    if (!inHunk || row.startsWith('\\')) continue;
    if (row.startsWith('-')) continue;
    if (row.startsWith('+') || row.startsWith(' ')) { lines.set(next, row.slice(1)); next++; }
  }
  return lines;
}

const normalize = (s: string) => s.trim().replace(/\s+/g, ' ');
/**
 * The diff line a finding belongs to: the shown line whose text contains the excerpt (the one closest to the stated line
 * when several do), else the stated line if the diff shows it, else none. The excerpt wins because a model copies text
 * more reliably than it counts lines.
 */
export function anchorLine(shown: Map<number, string>, line: number | null | undefined, excerpt: string | null | undefined): number | null {
  const wanted = excerpt ? normalize(excerpt.split('\n').find(l => l.trim()) ?? '') : '';
  if (wanted.length >= 3) {
    const matches = [...shown].filter(([, text]) => normalize(text).includes(wanted)).map(([n]) => n);
    if (matches.length) return line ? matches.reduce((best, n) => Math.abs(n - line) < Math.abs(best - line) ? n : best) : matches[0]!;
  }
  return line && shown.has(line) ? line : null;
}

const severityLabel = (severity: string) => severity === 'blocking' ? 'Blockierend' : 'Warnung';
const consequence = (severity: string) => severity === 'blocking'
  ? 'Blockiert den Merge dieses Heads. Mit `execution.rework` arbeitet die Factory den Befund selbst nach; diese Diskussion selbst löst keine Nacharbeit aus.'
  : 'Hinweis ohne Wirkung auf den Merge; die Factory arbeitet Warnungen nicht nach.';

/**
 * The GitHub pull request review for a fresh AI review: findings whose line the diff shows become inline comments, all
 * others are listed in the body. `fallbackBody` adds the inline findings to the body, for when GitHub refuses a comment.
 */
export function pullRequestReview(review: LocatedReview, changes: ReviewChange[], head: string, note = '') {
  const byPath = new Map(changes.filter(c => c.contentScope !== 'lockfile' && c.contentScope !== 'generated' && c.status !== 'removed').map(c => [c.path, rightLines(c.patch)]));
  const comments: ReviewComment[] = [], unplaced: LocatedReview['findings'] = [], placed: LocatedReview['findings'] = [];
  for (const finding of review.findings) {
    const shown = byPath.get(finding.path);
    const line = shown ? anchorLine(shown, finding.line, finding.excerpt) : null;
    if (line === null) { unplaced.push(finding); continue; }
    placed.push(finding);
    comments.push({ path: finding.path, line, body: `${findingMarker}\n**${severityLabel(finding.severity)}:** ${safe(finding.explanation)}\n\n_${consequence(finding.severity)}_` });
  }
  const item = (x: LocatedReview['findings'][number]) => `- **${severityLabel(x.severity)}:** \`${clip(x.path.replaceAll('`', "'"), 200)}\`${x.line ? ` (Zeile ${x.line})` : ''} – ${safe(x.explanation)}`;
  const head7 = head.slice(0, 7);
  const top = [reviewMarker, `### Software Factory – KI-Review: ${review.decision}`, '', safe(review.reason)];
  const tail = ['', `${note ? `${note}\n\n` : ''}_Unabhängiges KI-Review der Factory für Head \`${head7}\`. Die Entscheidung über den Merge steht im Kommentar „Software Factory – Mergeprüfung“; dieses Review verlangt oder erteilt selbst keine Freigabe._`];
  const section = (title: string, list: LocatedReview['findings']) => list.length ? ['', `**${title}**`, ...list.map(item)] : [];
  const body = [...top, ...(comments.length ? ['', `${comments.length} Befund(e) als Anmerkung an der Codezeile.`] : []),
    ...section(comments.length ? 'Befunde ohne Zeile im Diff' : 'Befunde', unplaced), ...tail].join('\n');
  const fallbackBody = [...top, ...section('Befunde', [...placed, ...unplaced]), ...tail].join('\n');
  return { body: clip(body, 60000), fallbackBody: clip(fallbackBody, 60000), comments };
}
