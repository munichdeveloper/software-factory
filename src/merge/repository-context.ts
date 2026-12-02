import type { LocatedReview, ReviewInput } from './contract.js';

/**
 * Repository context for the merge review (software-factory: deferrals on facts that are in the repository but outside the
 * diff, letterflow#100). The review gets the paths of the head commit; when it defers because evidence it needs is in
 * such files, it names them, and the Factory loads them once from the head and asks again.
 */

/** At most this many bytes of paths go into a review (about 2,000 paths); beyond it the list counts as truncated. */
export const maxRepositoryFileBytes = 60000;
/** At most this many files are loaded for one review part. */
export const maxContextFiles = 10;

/** Paths whose content never goes to a model: environment and key files, credentials. */
export function sensitivePath(path: string): boolean {
  const name = path.split('/').at(-1)!.toLowerCase();
  if (/^\.env(\..*)?$/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
  if (/\.(pem|key|p12|pfx|jks|keystore|asc|gpg)$/.test(name)) return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/.test(name)) return true;
  if (['.npmrc', '.pypirc', '.netrc', 'credentials', 'credentials.json', 'secrets.json', 'service-account.json'].includes(name)) return true;
  return path.toLowerCase().split('/').slice(0, -1).some(dir => dir === 'secrets' || dir === '.ssh');
}

/** The head's paths for the review, without sensitive files, within maxRepositoryFileBytes. */
export function repositoryFileList(paths: string[], truncated: boolean): NonNullable<ReviewInput['repositoryFiles']> {
  const kept: string[] = []; let bytes = 0, cut = truncated;
  for (const path of [...paths].sort()) {
    if (sensitivePath(path)) continue;
    bytes += Buffer.byteLength(path) + 3;
    if (bytes > maxRepositoryFileBytes) { cut = true; break; }
    kept.push(path);
  }
  return { paths: kept, truncated: cut };
}

/**
 * The files a review asks for before it can decide: only a deferral because of repository evidence, never a request for
 * changes. Paths of the diff itself are already in the review; duplicates count once.
 */
export function lookupRequest(review: LocatedReview, input: ReviewInput): string[] {
  if (review.decision !== 'defer' || review.deferCause !== 'repository' || input.repositoryContext) return [];
  const inDiff = new Set(input.changes.map(c => c.path));
  return [...new Set((review.missingContext ?? []).map(m => m.path.trim().replace(/^\.?\//, '')))]
    .filter(path => path && !inDiff.has(path)).slice(0, maxContextFiles);
}

/** German labels of the deferral causes, for the journal comment and the monitor. */
export const deferCauseDe = { repository: 'Belege im Repository außerhalb des Diffs', stale_base: 'Belege erst mit neuerer Basis',
  human: 'braucht Fakten oder eine Entscheidung einer Person' } as const;
