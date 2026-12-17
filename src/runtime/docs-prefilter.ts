import { globToRegExp } from '../merge/risk.js';
import { docLabel } from '../acceptance/contract.js';
import type { DocsAsset } from '../config/index.js';

/** A merged pull request on the default branch, as the event mode of the documentation check sees it (software-factory#806). */
export interface MergedPullRequest { number: number; title: string; body: string; labels: string[]; mergedAt: string; files: string[] }

const normalize = (path: string) => path.replace(/^\.\//, '').replace(/\/+$/, '');

/** True when `file` is the document path or lies below it. Only meaningful for a document in the code repository; `.` means the whole repository. */
export function underDocPath(file: string, path: string | undefined): boolean {
  if (!path) return false;
  const p = normalize(path);
  return p === '' || p === '.' || file === p || file.startsWith(`${p}/`);
}

/** The document paths of the code repository: documents in another repository have none here. */
export function docPathsInRepository(assets: readonly DocsAsset[], codeRepository: string): string[] {
  return assets.filter(a => a.path && (a.repository ?? codeRepository) === codeRepository).map(a => a.path!);
}

/** Loop protection: a pull request with the label `sf:doku`, or one that only changes files under document paths, triggers nothing. */
export function isDocLoop(pr: Pick<MergedPullRequest, 'labels' | 'files'>, docPaths: readonly string[]): boolean {
  if (pr.labels.includes(docLabel)) return true;
  return pr.files.length > 0 && pr.files.every(f => docPaths.some(p => underDocPath(f, p)));
}

/**
 * The deterministic pre-filter of one document: do the changed files touch what it covers? With `covers`, a file matching one of the globs counts;
 * without `covers`, every change outside the document's own path counts (when the document lives in the code repository).
 */
export function touchesDocument(asset: DocsAsset, files: readonly string[], codeRepository: string): boolean {
  const own = (asset.repository ?? codeRepository) === codeRepository ? asset.path : undefined;
  if (asset.covers?.length) {
    const patterns = asset.covers.map(globToRegExp);
    return files.some(f => patterns.some(re => re.test(f)));
  }
  return files.some(f => !underDocPath(f, own));
}
