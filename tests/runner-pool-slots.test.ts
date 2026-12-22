import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const script = fileURLToPath(new URL('../operations/runner-pool/slots.sh', import.meta.url));
type Slots = { services: Record<string, { extends?: { service: string }; network_mode?: string; volumes?: string[] }>; volumes: Record<string, unknown> };
async function slots(env: string) {
  const dir = await mkdtemp(join(tmpdir(), 'sf-pool-slots-'));
  await writeFile(join(dir, '.env'), env);
  execFileSync('bash', [script, dir], { stdio: 'pipe', env: { ...process.env, SF_POOL_SLOTS_ONLY: '1' } });
  // The !reset tag is Compose syntax; a plain YAML parser reads it as a custom tag.
  return parse(await readFile(join(dir, 'compose.slots.yaml'), 'utf8'), { customTags: [{ tag: '!reset', resolve: () => null }] }) as Slots;
}

describe('remote pool slots (slots.sh)', () => {
  it('writes two slots named 1 and 2 by default', async () => {
    const s = await slots('SF_POOL_BROKER_URL=https://broker.example.test\n');
    expect(Object.keys(s.services).sort()).toEqual(['agent', 'runner-1', 'runner-2', 'runner-docker-1', 'runner-docker-2']);
    expect(s.services.agent.volumes).toEqual(['slot-1:/slots/1', 'slot-2:/slots/2']);
    expect(s.services['runner-2']).toMatchObject({ extends: { service: 'runner' }, network_mode: 'service:runner-docker-2', volumes: ['slot-2:/jit', 'runner-work-2:/home/runner/work'] });
    expect(s.services['runner-docker-2'].extends?.service).toBe('runner-docker');
  });
  it('takes the slot count and the machine name from .env, keeping the volume names per number', async () => {
    const s = await slots('SF_POOL_SLOTS=3\nSF_POOL_NAME=nuc\n');
    expect(s.services.agent.volumes).toEqual(['slot-1:/slots/nuc-1', 'slot-2:/slots/nuc-2', 'slot-3:/slots/nuc-3']);
    expect(Object.keys(s.volumes)).toHaveLength(9);
  });
  it('refuses values that are not a slot count or a slot name', async () => {
    await expect(slots('SF_POOL_SLOTS=0\n')).rejects.toThrow();
    await expect(slots('SF_POOL_NAME=Bad Name\n')).rejects.toThrow();
  });
});
