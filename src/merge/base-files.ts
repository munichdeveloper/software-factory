/**
 * Repository path a review may ask for (`needsFiles`): relative, inside the repository, no `..`, no `.git` folder.
 * Returns the normalized path, or null when it is refused.
 */
export function safeRepoPath(raw: string): string | null {
  if (!raw || raw.length > 500 || /[\0\\]/.test(raw) || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) return null;
  const parts = raw.split('/').filter(p => p !== '.');
  if (!parts.length || parts.some(p => p === '' || p === '..' || p.toLowerCase() === '.git')) return null;
  return parts.join('/');
}
