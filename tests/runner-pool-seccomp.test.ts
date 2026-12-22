import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const script = fileURLToPath(new URL('../operations/runner-pool/seccomp.sh', import.meta.url));
const profile = { defaultAction: 'SCMP_ACT_ERRNO', syscalls: [{ names: ['read'], action: 'SCMP_ACT_ALLOW' }] };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// A local file stands in for the download.
async function pool() {
  const dir = await mkdtemp(join(tmpdir(), 'sf-pool-seccomp-'));
  const source = join(dir, 'default.json');
  await writeFile(source, JSON.stringify(profile));
  const run = (url = pathToFileURL(source).href, sum = sha256(JSON.stringify(profile))) =>
    execFileSync('bash', [script, dir, url, sum], { stdio: 'pipe' });
  const written = () => readFile(join(dir, 'seccomp-runner.json'), 'utf8');
  return { dir, run, written };
}

describe('remote pool seccomp profile (seccomp.sh)', () => {
  it('appends exactly the pivot_root entry to the downloaded profile', async () => {
    const p = await pool();
    p.run();
    expect(JSON.parse(await p.written())).toEqual({
      ...profile,
      syscalls: [...profile.syscalls, { names: ['pivot_root'], action: 'SCMP_ACT_ALLOW', includes: { caps: ['CAP_SYS_ADMIN'] } }]
    });
  });
  it('refuses a wrong checksum or a failed download and keeps the earlier file', async () => {
    const p = await pool();
    await writeFile(join(p.dir, 'seccomp-runner.json'), 'earlier');
    expect(() => p.run(undefined, '0'.repeat(64))).toThrow(/wrong checksum/);
    expect(() => p.run(pathToFileURL(join(p.dir, 'missing.json')).href)).toThrow(/cannot download/);
    expect(await p.written()).toBe('earlier');
    expect((await readdir(p.dir)).sort()).toEqual(['default.json', 'seccomp-runner.json']);
  });
  it('is used by the runner template only', async () => {
    const compose = parse(await readFile(new URL('../operations/runner-pool/compose.yaml', import.meta.url), 'utf8')) as
      { services: Record<string, { security_opt?: string[] }> };
    expect(compose.services.runner.security_opt).toEqual(['apparmor:unconfined', 'seccomp:./seccomp-runner.json']);
    for (const [name, service] of Object.entries(compose.services).filter(([name]) => name !== 'runner')) {
      expect((service.security_opt ?? []).filter((o) => o.startsWith('seccomp')), name).toEqual([]);
    }
  });
});
