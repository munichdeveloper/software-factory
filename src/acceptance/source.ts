import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

/**
 * The source text of the deployed commit for the bug-hunt role (software-factory#716): the archive of the public codeload address
 * of GitHub, loaded without a token, unpacked into a read-only directory of the run. Only regular files and directories are unpacked
 * (no links, no devices), every path stays below the directory, and size, file count and time are limited.
 */
export const sourceLimits = { archiveBytes: 60 * 1024 * 1024, unpackedBytes: 200 * 1024 * 1024, fileBytes: 2 * 1024 * 1024, files: 20000, timeoutMs: 120000, pathLength: 300 } as const;
export type SourceResult =
  | { status: 'loaded'; files: number; bytes: number }
  /** GitHub does not serve the archive without a token (a private repository, or a commit that is gone). */
  | { status: 'private' }
  | { status: 'failed'; reason: string; httpStatus?: number; message?: string };

const repositoryName = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, commitSha = /^[0-9a-f]{40}$/;
export const codeloadUrl = (repository: string, sha: string) => `https://codeload.github.com/${repository}/tar.gz/${sha}`;

/** The path of an archive entry below the destination, without the archive's first directory; null for anything that could leave it. */
export function entryPath(name: string): string | null {
  if (name.includes('\0') || name.startsWith('/') || name.length > sourceLimits.pathLength) return null;
  const parts = name.split('/').filter(part => part.length > 0);
  if (parts.some(part => part === '..' || part === '.')) return null;
  const rest = parts.slice(1);
  return rest.length ? rest.join('/') : null;
}

const octal = (buffer: Buffer, start: number, end: number): number | null => {
  // A set high bit marks base-256 sizes (above 8 GB): never unpacked.
  if ((buffer[start] ?? 0) & 0x80) return null;
  const text = buffer.subarray(start, end).toString('latin1').replace(/\0.*$/s, '').trim();
  if (!text) return 0;
  return /^[0-7]+$/.test(text) ? parseInt(text, 8) : null;
};
const cString = (buffer: Buffer) => buffer.toString('utf8').replace(/\0.*$/s, '');
/** The `path` record of a pax header. */
function paxPath(data: Buffer): string | undefined {
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) return undefined;
    const length = Number(data.subarray(offset, space).toString('latin1'));
    if (!Number.isInteger(length) || length <= space - offset + 1 || offset + length > data.length) return undefined;
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    if (record.startsWith('path=')) return record.slice(5);
    offset += length;
  }
  return undefined;
}

/** Unpacks a (gunzipped) tar stream into `dest`; throws when a limit is exceeded. */
export async function extractTar(input: AsyncIterable<Buffer>, dest: string, limits: { unpackedBytes: number; fileBytes: number; files: number } = sourceLimits): Promise<{ files: number; bytes: number }> {
  const root = resolve(dest);
  let pending: Buffer = Buffer.alloc(0), files = 0, bytes = 0;
  let name: string | undefined; // long name from a pax or GNU header for the next entry
  let state: { kind: 'file'; stream: ReturnType<typeof createWriteStream>; left: number; pad: number } | { kind: 'skip'; left: number; pad: number } | { kind: 'meta'; type: string; chunks: Buffer[]; left: number; pad: number } | null = null;
  const closeFile = (stream: ReturnType<typeof createWriteStream>) => new Promise<void>((done, fail) => { stream.once('error', fail); stream.end(() => done()); });
  for await (const chunk of input) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      if (state) {
        if (state.left > 0) {
          if (!pending.length) break;
          const take = pending.subarray(0, Math.min(state.left, pending.length));
          pending = pending.subarray(take.length); state.left -= take.length;
          if (state.kind === 'file') { const out = state.stream; if (!out.write(take)) await new Promise<void>(r => out.once('drain', r)); }
          else if (state.kind === 'meta') state.chunks.push(Buffer.from(take));
          if (state.left > 0) break;
        }
        if (state.pad > 0) {
          if (pending.length < state.pad) break;
          pending = pending.subarray(state.pad);
        }
        if (state.kind === 'file') await closeFile(state.stream);
        if (state.kind === 'meta') {
          const data = Buffer.concat(state.chunks);
          if (state.type === 'x') name = paxPath(data) ?? name;
          else if (state.type === 'L') name = cString(data);
        }
        state = null; continue;
      }
      if (pending.length < 512) break;
      const header = pending.subarray(0, 512); pending = pending.subarray(512);
      if (header.every(b => b === 0)) continue;
      const size = octal(header, 124, 136);
      if (size === null) throw new Error('SOURCE_ARCHIVE_INVALID');
      const type = String.fromCharCode(header[156] || 0x30), pad = (512 - size % 512) % 512;
      const entry = name ?? (cString(header.subarray(345, 500)) ? `${cString(header.subarray(345, 500))}/${cString(header.subarray(0, 100))}` : cString(header.subarray(0, 100)));
      if (type === 'x' || type === 'L') { if (size > 65536) throw new Error('SOURCE_ARCHIVE_INVALID'); state = { kind: 'meta', type, chunks: [], left: size, pad }; continue; }
      if (type === 'g') { state = { kind: 'skip', left: size, pad }; continue; }
      name = undefined;
      const relative = entryPath(entry);
      if (type === '5') { if (relative) await mkdir(join(root, relative), { recursive: true, mode: 0o755 }); state = size || pad ? { kind: 'skip', left: size, pad } : null; continue; }
      // Links, devices and anything else are never unpacked.
      if ((type !== '0') || !relative || size > limits.fileBytes) { state = { kind: 'skip', left: size, pad }; continue; }
      if (++files > limits.files) throw new Error('SOURCE_TOO_MANY_FILES');
      bytes += size;
      if (bytes > limits.unpackedBytes) throw new Error('SOURCE_TOO_LARGE');
      const target = resolve(root, relative);
      if (!target.startsWith(root + sep)) { state = { kind: 'skip', left: size, pad }; continue; }
      await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      state = { kind: 'file', stream: createWriteStream(target, { flags: 'wx', mode: 0o644 }), left: size, pad };
      if (size === 0 && pad === 0) { await closeFile(state.stream); state = null; }
    }
  }
  if (state?.kind === 'file') { state.stream.destroy(); throw new Error('SOURCE_ARCHIVE_TRUNCATED'); }
  return { files, bytes };
}

/** Makes every file and directory below `dir` read-only (files 0444, directories 0555). */
export async function lockTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await lockTree(path);
    else if (entry.isFile()) await chmod(path, 0o444);
  }
  await chmod(dir, 0o555);
}
/** Deletes a tree that lockTree made read-only. */
export async function removeTree(dir: string): Promise<void> {
  const unlock = async (path: string): Promise<void> => {
    await chmod(path, 0o755).catch(() => undefined);
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) await unlock(join(path, entry.name));
  };
  await unlock(dir);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Loads the archive of `repository` at `sha` into `dest` (created) and makes it read-only. No token, no header beyond the user agent;
 * only the public address of GitHub. A 404 (private repository) is no error but `private`.
 */
export async function loadSource(a: { repository: string; sha: string; dest: string; fetch?: typeof fetch; limits?: Partial<typeof sourceLimits> }): Promise<SourceResult> {
  if (!repositoryName.test(a.repository) || !commitSha.test(a.sha)) return { status: 'failed', reason: 'invalid-reference' };
  const limits = { ...sourceLimits, ...a.limits }, doFetch = a.fetch ?? fetch;
  try {
    const response = await doFetch(codeloadUrl(a.repository, a.sha), { headers: { 'User-Agent': 'software-factory-acceptance' }, redirect: 'follow', signal: AbortSignal.timeout(limits.timeoutMs) });
    if (response.status === 404 || response.status === 401 || response.status === 403) { void response.body?.cancel().catch(() => undefined); return { status: 'private' }; }
    if (!response.ok || !response.body) return { status: 'failed', reason: `http-${response.status}` };
    if (response.url && new URL(response.url).hostname !== 'codeload.github.com') return { status: 'failed', reason: 'unexpected-host' };
    return await unpackArchive(response.body, a.dest, limits);
  } catch (error) {
    await removeTree(a.dest);
    const message = error instanceof Error ? error.message : '';
    return { status: 'failed', reason: /^SOURCE_[A-Z_]+$/.test(message) ? message.toLowerCase() : 'download-failed' };
  }
}

/** Unpacks a gzipped tar stream into `dest` with the limits of the source text and makes it read-only; on any failure `dest` is removed. */
export async function unpackArchive(body: ReadableStream<Uint8Array>, dest: string, limits: typeof sourceLimits = sourceLimits): Promise<SourceResult> {
  try {
    await mkdir(dest, { recursive: true, mode: 0o755 });
    let received = 0;
    const counted = Readable.fromWeb(body as never).on('data', (chunk: Buffer) => { received += chunk.length; if (received > limits.archiveBytes) counted.destroy(new Error('SOURCE_ARCHIVE_TOO_LARGE')); });
    const gunzip = createGunzip();
    let result: { files: number; bytes: number } | undefined;
    await pipeline(counted, gunzip, async (unpacked: AsyncIterable<Buffer>) => { result = await extractTar(unpacked, dest, limits); });
    if (!result?.files) { await removeTree(dest); return { status: 'failed', reason: 'empty-archive' }; }
    await lockTree(dest);
    return { status: 'loaded', ...result };
  } catch (error) {
    await removeTree(dest);
    const message = error instanceof Error ? error.message : '';
    return { status: 'failed', reason: /^SOURCE_[A-Z_]+$/.test(message) ? message.toLowerCase() : 'download-failed' };
  }
}

/** The files below a directory (relative paths). */
export async function treeFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...await treeFiles(join(dir, entry.name), `${prefix}${entry.name}/`));
    else if (entry.isFile()) out.push(`${prefix}${entry.name}`);
  }
  return out;
}
