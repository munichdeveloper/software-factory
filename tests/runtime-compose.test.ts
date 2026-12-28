import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const compose = parse(readFileSync(new URL('../operations/temporal-runtime/compose.production.yaml', import.meta.url), 'utf8'), { merge: true }) as {
  services: Record<string, { network_mode?: string; networks?: Record<string, { aliases?: string[] } | null>; build?: unknown;
    restart?: string; depends_on?: Record<string, { condition: string }>; environment?: Record<string, string> }>;
};
const { services } = compose;

// software-factory#194: a restart of only the broker (docker restart sfm-runtime-broker-1, or a crash) must not cut the
// workers off. They share a network namespace with the broker (they reach it on loopback); it must belong to a
// container that neither restarts with the broker nor is rebuilt by a deployment.
it('keeps the network namespace of broker and workers in a container of its own', () => {
  const holder = services['runtime-net'];
  expect(holder.build).toBeUndefined();
  expect(holder.restart).toBe('unless-stopped');
  expect(holder.network_mode).toBeUndefined();
  for (const name of ['runtime-broker', 'runtime-worker', 'runtime-worker-previous']) {
    expect(services[name].network_mode).toBe('service:runtime-net');
    expect(services[name].networks).toBeUndefined();
    expect(services[name].depends_on?.['runtime-net']).toBeDefined();
  }
  for (const service of Object.values(services)) expect(service.network_mode).not.toBe('service:runtime-broker');
});

it('keeps the names the broker is listened on and reached by in the runtime API network', () => {
  const aliases = services['runtime-net'].networks?.['runtime-api']?.aliases ?? [];
  // The broker listens on the address of this alias; the SF Manager and the monitor ask http://runtime-broker:8095.
  expect(aliases).toContain(services['runtime-broker'].environment?.FACTORY_RUNTIME_LISTEN_ALIAS);
  expect(aliases).toContain('runtime-broker');
  expect(Object.keys(services['runtime-net'].networks ?? {}).sort()).toEqual(['acceptance', 'private', 'runtime-api', 'temporal']);
});

// software-factory#602: the acceptance service has network access and a browser, but no GitHub credential and its own memory limit.
it('runs the acceptance service apart from the broker, with its own memory limit and no GitHub token', () => {
  const service = services['runtime-acceptance'] as unknown as { mem_limit?: string; network_mode?: string; networks?: string[]; environment?: Record<string, string>; env_file?: ({ path: string; required?: boolean } | string)[] };
  expect(service.network_mode).toBeUndefined();
  expect(service.mem_limit).toBeDefined();
  expect(service.networks).toContain('acceptance');
  expect(Object.keys(service.environment ?? {}).filter(k => /GITHUB|GH_TOKEN/.test(k))).toEqual([]);
  // Only its own filtered, optional file: no broker secrets (broker.env, .sf-deploy.env), and a missing file never stops the stack.
  const files = (service.env_file ?? []).map(f => typeof f === 'string' ? { path: f, required: true } : f);
  expect(files.map(f => f.path)).toEqual(['.sf-acceptance.env']);
  expect(files.every(f => f.required === false)).toBe(true);
  // No other service reads the acceptance file, and the acceptance service reads nothing of the host's config dir.
  for (const [name, other] of Object.entries(services)) {
    if (name === 'runtime-acceptance') continue;
    expect(JSON.stringify((other as { env_file?: unknown }).env_file ?? [])).not.toContain('.sf-acceptance.env');
  }
  expect(readFileSync(new URL('../operations/temporal-runtime/compose.production.yaml', import.meta.url), 'utf8')).not.toContain('/acceptance.env');
  expect(services['runtime-broker'].environment?.FACTORY_ACCEPTANCE_SERVICE_URL).toBe('http://runtime-acceptance:8097');
});

// software-factory#950: Compose recreates a dependent when its dependency is recreated, so a worker that depends on the broker
// was restarted by every deploy of main and lost its running coding activity.
it('does not tie the workers to the broker, which every deploy rebuilds', () => {
  for (const name of ['runtime-worker', 'runtime-worker-previous']) expect(services[name].depends_on?.['runtime-broker']).toBeUndefined();
});

// .sf-deploy.env is no source for ${...} in the Compose file, and `environment` beats env_file: listed there, the token would arrive empty.
it('takes the event bus token only from .sf-deploy.env', () => {
  const broker = services['runtime-broker'] as unknown as { environment: Record<string, string>; env_file: string[] };
  expect(broker.env_file).toContain('.sf-deploy.env');
  expect(broker.environment).not.toHaveProperty('FACTORY_EVENT_BUS_TOKEN');
  expect(broker.environment.FACTORY_EVENT_BUS_URL).toMatch(/^https:\/\/[^$]+$/);
});
