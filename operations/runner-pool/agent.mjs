/* global process, console, fetch, setTimeout, AbortSignal, URL, Buffer */
// Pool agent of a remote runner pool (software-factory#360). It is the only process of the pool that holds the pool
// token: it asks the broker for work for each idle slot (POST /v1/runner-pool/claim) and writes the one-job
// just-in-time configuration into that slot's volume, where the slot's runner takes it exactly as on the runtime host
// (operations/runner/entrypoint.sh). When a slot is idle again it reports that (POST /v1/runner-pool/release).
// Jobs run in the runner containers and never see this container, its environment or the token file.
import { constants } from 'node:fs';
import { open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const slotPattern = /^[a-z0-9-]{1,40}$/;
export const tokenPattern = /^[A-Za-z0-9._~+/=-]+$/;
// The broker accepts exactly this (runnerVersionPattern in src/runtime/runners.ts).
const versionPattern = /^(?=.{3,20}$)[0-9]+(\.[0-9]+){1,3}$/;
const exists = path => stat(path).then(() => true, () => false);

/** Slot directories below the slots root; their names are the slot names the broker sees. */
export async function slots(root) {
  try { return (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory() && slotPattern.test(d.name)).map(d => d.name).sort(); }
  catch { return []; }
}

/** A slot is busy while it holds a configuration or its runner runs a job ('busy', written by the runner). */
export async function busy(root, slot) {
  return await exists(join(root, slot, 'jitconfig')) || await exists(join(root, slot, 'busy'));
}

/**
 * The runner version the slot wrote at its start, or undefined. Jobs can write to the slot volume: only the start of a
 * regular file is read (no link is followed, no pipe blocks), and only a version number is taken from it.
 */
export async function version(root, slot) {
  let file;
  try {
    file = await open(join(root, slot, 'version'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) return undefined;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64), 0, 64, 0);
    const text = buffer.toString('utf8', 0, bytesRead).trim();
    return versionPattern.test(text) ? text : undefined;
  } catch { return undefined; } finally { await file?.close(); }
}

/**
 * Why a call failed, without message text: fetch reports every network failure as a bare TypeError and keeps the reason
 * (DNS, connection, certificate, timeout) as an error code on its cause.
 */
export function cause(error) {
  const reason = error instanceof Error ? error.cause : undefined;
  if (reason && typeof reason === 'object') {
    const code = 'code' in reason ? reason.code : undefined;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    if (reason instanceof Error) return reason.name;
  }
  return undefined;
}

export function createAgent({ root, url, token, call = fetch, log = line => console.log(JSON.stringify(line)) }) {
  const known = new Map(), failing = new Set();
  const post = async (path, slot, extra) => call(`${url.replace(/\/$/, '')}/v1/runner-pool/${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ slot, ...extra }),
    signal: AbortSignal.timeout(30000),
  });
  /** One pass over all slots. Returns the number of configurations written. */
  async function pass() {
    let written = 0;
    for (const slot of await slots(root)) {
      if (await busy(root, slot)) { known.set(slot, 'busy'); continue; }
      try {
        if (known.get(slot) === 'busy') {
          const released = await post('release', slot);
          if (!released.ok) { log({ event: 'pool-agent-release-failed', slot, status: released.status }); continue; }
          log({ event: 'pool-agent-released', slot });
        }
        known.set(slot, 'idle');
        const runnerVersion = await version(root, slot);
        let response = await post('claim', slot, runnerVersion && { runnerVersion });
        // A broker older than the field refuses it: claim without.
        if (runnerVersion && response.status === 400) response = await post('claim', slot);
        // Successful claims stay silent; say once that the broker answers again after network failures.
        if (failing.delete(slot)) log({ event: 'pool-agent-recovered', slot, status: response.status });
        if (response.status === 204) continue;
        if (!response.ok) { log({ event: 'pool-agent-claim-failed', slot, status: response.status }); continue; }
        const { jitconfig } = await response.json();
        if (typeof jitconfig !== 'string' || !jitconfig) { log({ event: 'pool-agent-claim-failed', slot, status: 'EMPTY' }); continue; }
        const tmp = join(root, slot, '.jitconfig.tmp');
        await writeFile(tmp, jitconfig, { mode: 0o666 });
        await rename(tmp, join(root, slot, 'jitconfig'));
        known.set(slot, 'busy');
        log({ event: 'pool-agent-dispensed', slot });
        written++;
      } catch (error) {
        failing.add(slot);
        log({ event: 'pool-agent-failed', slot, error: error instanceof Error ? error.name : 'Error', cause: cause(error) });
      }
    }
    return written;
  }
  return { pass };
}

async function main() {
  const root = process.env.SF_POOL_SLOTS_DIR ?? '/slots', url = process.env.SF_POOL_BROKER_URL ?? '';
  const interval = Math.max(10, Number(process.env.SF_POOL_POLL_SECONDS ?? '30')) * 1000;
  if (!/^https:\/\//.test(url)) throw new Error('SF_POOL_BROKER_URL must be an https URL');
  const token = (await readFile(process.env.SF_POOL_TOKEN_FILE ?? '/run/secrets/pool_token', 'utf8')).trim();
  if (token.length < 32) throw new Error('pool token missing or shorter than 32 characters');
  // A pasted token can carry invisible control characters, which fetch refuses in the header with a bare TypeError.
  if (!tokenPattern.test(token)) throw new Error('pool token holds characters a bearer token cannot have (control characters from pasting?)');
  const agent = createAgent({ root, url, token });
  console.log(JSON.stringify({ event: 'pool-agent-started', slots: await slots(root) }));
  for (;;) {
    await agent.pass();
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(error => { console.error(JSON.stringify({ event: 'pool-agent-stopped', error: error instanceof Error ? error.message : 'Error' })); process.exit(1); });
}
