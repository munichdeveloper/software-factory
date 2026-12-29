import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptanceSchema, loadConfig } from '../src/config/index.js';
import { AcceptanceRunner, chooseInstance, selectAcceptanceTasks, type AcceptanceCandidate, type AcceptancePort } from '../src/runtime/acceptance.js';
import { AcceptanceStore } from '../src/runtime/acceptance-store.js';
import { acceptanceApiBound, acceptanceLoginBound, serviceRequestSchema, type ServiceRequest, type ServiceResponse } from '../src/acceptance/contract.js';
import { createApiTool } from '../src/acceptance/api-tool.js';
import { acceptanceRun, type ServiceSettings } from '../src/acceptance/service.js';

const base = { url: 'https://ce.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PASSWORD' }, maxTasksPerDay: 5, notes: 'CE' };
const premium = { id: 'PREMIUM', url: 'https://premium.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_PREMIUM_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_PREMIUM_PASSWORD' },
  match: { labels: ['premium'], paths: ['src/premium/**'] }, notes: 'Premium' };
const withInstances = { ...base, instances: [premium] };
const now = new Date('2026-12-09T05:00:00Z');
const candidate = (n: number, labels: string[] = ['harness:done']): AcceptanceCandidate => ({
  issue: { number: n, title: `Task ${n}`, body: '## Acceptance criteria\n- x', labels },
  pullRequest: { number: n + 100, title: 'PR', body: 'b', mergedAt: new Date(now.getTime() - 86400000).toISOString(), mergeSha: `sha${n}` } });
const ok: ServiceResponse = { status: 'ok', costUsd: 0.5, files: [], answer: { outcome: 'passed', summary: 's', criteria: [{ criterion: 'x', result: 'passed', observed: 'o', screenshots: [] }] } };

describe('acceptance.instances: configuration', () => {
  it('is optional and leaves a configuration without it unchanged', () => {
    expect(acceptanceSchema.parse(base)).toEqual(base);
    expect(acceptanceSchema.safeParse(withInstances).success).toBe(true);
  });
  it('validates ids, count, uniqueness, match and role instances', () => {
    const bad = (i: unknown[]) => acceptanceSchema.safeParse({ ...base, instances: i }).success;
    expect(bad([])).toBe(false);
    expect(bad([premium, { ...premium, id: 'B' }, { ...premium, id: 'C' }, { ...premium, id: 'D' }])).toBe(false);
    expect(bad([premium, premium])).toBe(false);
    expect(bad([{ ...premium, id: 'lower' }])).toBe(false);
    expect(bad([{ ...premium, id: 'A'.repeat(21) }])).toBe(false);
    expect(bad([{ ...premium, match: {} }])).toBe(false);
    const role = { kind: 'bug-hunt', weekday: 'monday', maxMinutes: 10, maxCostUsd: 1 };
    expect(acceptanceSchema.safeParse({ ...withInstances, roles: [{ ...role, instance: 'PREMIUM' }] }).success).toBe(true);
    expect(acceptanceSchema.safeParse({ ...withInstances, roles: [{ ...role, instance: 'OTHER' }] }).success).toBe(false);
    expect(acceptanceSchema.safeParse({ ...base, roles: [{ ...role, instance: 'PREMIUM' }] }).success).toBe(false);
  });
  it('loads from YAML', () => {
    const yaml = 'version: 1\nfactory:\n  scope: test\nacceptance:\n  url: https://ce.example.test\n  login: { usernameEnv: SF_ACCEPTANCE_1_USERNAME, passwordEnv: SF_ACCEPTANCE_1_PASSWORD }\n  maxTasksPerDay: 3\n  instances:\n    - id: PREMIUM\n      url: https://premium.example.test\n      login: { usernameEnv: SF_ACCEPTANCE_1_PREMIUM_USERNAME, passwordEnv: SF_ACCEPTANCE_1_PREMIUM_PASSWORD }\n      match: { labels: [premium] }\n';
    expect(loadConfig(yaml).acceptance?.instances?.[0]?.id).toBe('PREMIUM');
  });
  it('binds login and token names to repository and instance', () => {
    expect(acceptanceLoginBound(1, 'SF_ACCEPTANCE_1_PREMIUM_USERNAME', 'SF_ACCEPTANCE_1_PREMIUM_PASSWORD', 'PREMIUM')).toBe(true);
    expect(acceptanceLoginBound(1, 'SF_ACCEPTANCE_1_USERNAME', 'SF_ACCEPTANCE_1_PASSWORD', 'PREMIUM')).toBe(false);
    expect(acceptanceLoginBound(1, 'SF_ACCEPTANCE_1_PREMIUM_USERNAME', 'SF_ACCEPTANCE_1_PREMIUM_PASSWORD')).toBe(false);
    expect(acceptanceApiBound(1, 'SF_ACCEPTANCE_1_PREMIUM_API_TOKEN', 'PREMIUM')).toBe(true);
    expect(acceptanceApiBound(1, 'SF_ACCEPTANCE_1_API_TOKEN', 'PREMIUM')).toBe(false);
  });
});

describe('acceptance.instances: choice', () => {
  const files = (list: string[]) => async () => list;
  it('picks by label, by path, lets the target label win and falls back to the default', async () => {
    const a = { ...base, instances: [premium, { ...premium, id: 'OTHER', url: 'https://other.example.test', login: { usernameEnv: 'SF_ACCEPTANCE_1_OTHER_USERNAME', passwordEnv: 'SF_ACCEPTANCE_1_OTHER_PASSWORD' }, match: { labels: ['other'] } }] };
    expect((await chooseInstance(a, ['premium'], files([]))).id).toBe('PREMIUM');
    expect((await chooseInstance(a, [], files(['src/premium/a.ts']))).id).toBe('PREMIUM');
    expect((await chooseInstance(a, ['premium', 'sf:abnahme-ziel-OTHER'], files(['src/premium/a.ts']))).id).toBe('OTHER');
    expect((await chooseInstance(a, ['sf:abnahme-ziel-OTHER'], files([]))).acceptance.url).toBe('https://other.example.test');
    const d = await chooseInstance(a, ['x'], files(['src/a.ts']));
    expect(d.id).toBeUndefined(); expect(d.acceptance).toBe(a);
  });
  it('uses the instance fields only, not the default ones', async () => {
    const c = await chooseInstance({ ...withInstances, testData: 'may-change', api: { baseUrl: 'https://api.example.test' } }, ['premium'], files([]));
    expect(c.acceptance).toMatchObject({ url: premium.url, login: premium.login, notes: 'Premium' });
    expect(c.acceptance.testData).toBeUndefined(); expect(c.acceptance.api).toBeUndefined();
  });
  it('checks deployment with the environment of the instance, or the default rule without one', async () => {
    const asked: (string | undefined)[] = [];
    const port = { candidates: async () => [candidate(1, ['harness:done', 'premium']), candidate(2)], deployed: async (_sha: string, env?: string) => { asked.push(env); return true; } };
    await selectAcceptanceTasks(port, 10, now, undefined, { ...withInstances, instances: [{ ...premium, deploymentEnvironment: 'premium-test' }] });
    expect(asked).toEqual(['premium-test', undefined]);
    asked.length = 0;
    await selectAcceptanceTasks(port, 10, now, undefined, withInstances);
    expect(asked).toEqual([undefined, undefined]);
  });
});

describe('acceptance.instances: runs', () => {
  const setup = async (cfg: unknown, list: AcceptanceCandidate[], extra: Partial<AcceptancePort> = {}) => {
    const requests: Record<string, unknown>[] = [], logs: Record<string, unknown>[] = [];
    const port: AcceptancePort = { repository: 'o/app', repositoryId: 1, config: async () => ({ acceptance: cfg as never }), candidates: async () => list, deployed: async () => true, files: async () => ['src/a.ts'],
      comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 900, ...extra };
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-inst-')));
    const runner = new AcceptanceRunner({ ports: () => [port], store, service: async r => { requests.push(r as Record<string, unknown>); return ok; }, now: () => now, log: e => logs.push(e as Record<string, unknown>) });
    return { runner, store, requests, logs };
  };
  it('runs against the chosen instance, stores it and reports it in the list', async () => {
    const { runner, store, requests, logs } = await setup(withInstances, [candidate(1, ['harness:done', 'sf:abnahme-ziel-PREMIUM']), candidate(2)]);
    await runner.runDaily();
    expect(requests).toHaveLength(2);
    const byIssue = (n: number) => requests.find(r => (r.task as { issue: { number: number } }).issue.number === n)!;
    expect(byIssue(1)).toMatchObject({ url: premium.url, usernameEnv: premium.login.usernameEnv, instance: 'PREMIUM', notes: 'Premium' });
    expect(byIssue(2)).toMatchObject({ url: base.url, usernameEnv: base.login.usernameEnv, notes: 'CE' });
    expect(byIssue(2).instance).toBeUndefined();
    expect(serviceRequestSchema.safeParse(byIssue(1)).success).toBe(true);
    const listed = await runner.list(3);
    expect(listed.map(r => [r.issue.number, r.instance]).sort()).toEqual([[1, 'PREMIUM'], [2, 'default']]);
    expect((await store.list(3, now)).length).toBe(2);
    expect(logs).toContainEqual(expect.objectContaining({ outcome: 'instance-chosen', instance: 'PREMIUM' }));
  });
  it('rejects a wrongly bound login or token name of an instance with its own outcome', async () => {
    const wrong = { ...withInstances, instances: [{ ...premium, login: base.login }] };
    const a = await setup(wrong, [candidate(1)]);
    await a.runner.runDaily();
    expect(a.requests).toEqual([]);
    expect(a.logs).toContainEqual(expect.objectContaining({ outcome: 'instance-login-not-bound', instance: 'PREMIUM' }));
    const token = { ...withInstances, instances: [{ ...premium, api: { baseUrl: 'https://api.example.test', tokenEnv: 'SF_ACCEPTANCE_1_API_TOKEN' } }] };
    const b = await setup(token, [candidate(1)]);
    await b.runner.runDaily();
    expect(b.requests).toEqual([]);
    expect(b.logs).toContainEqual(expect.objectContaining({ outcome: 'instance-api-token-not-bound' }));
  });
  it('passes the instance environment to the deploy context', async () => {
    const seen: (string | undefined)[] = [];
    const { runner } = await setup({ ...withInstances, instances: [{ ...premium, deploymentEnvironment: 'premium-test' }] }, [candidate(1, ['harness:done', 'premium'])],
      { deployContext: async (_sha, env) => { seen.push(env); return { deployedSha: null, deployments: [] }; } });
    await runner.runDaily();
    expect(seen).toEqual(['premium-test']);
  });
});

describe('acceptance.instances: pentest lock', () => {
  const sunday = new Date('2026-12-13T05:00:00Z');
  const cfg = { ...withInstances, roles: [{ kind: 'pentest', weekday: 'sunday', maxMinutes: 60, maxCostUsd: 10, target: 'test', instance: 'PREMIUM' }] };
  const run = async (production: string) => {
    let calls = 0;
    const port = { repository: 'o/app', repositoryId: 1, config: async () => ({ acceptance: cfg as never }), candidates: async () => [], deployed: async () => true, files: async () => [],
      comment: async () => {}, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 900,
      bugHunt: { isPublic: async () => false, deployedCommit: async () => null, openIssueTitles: async () => [], openAdvisoryTitles: async () => [], createAdvisory: async () => 'x' },
      pentest: { productionUrl: async () => production } } as unknown as AcceptancePort;
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-pen-')));
    const requests: Record<string, unknown>[] = [];
    const runner = new AcceptanceRunner({ ports: () => [port], store, service: async r => { calls++; requests.push(r as Record<string, unknown>); return { status: 'limit', reason: 'cost', costUsd: 0 }; }, now: () => sunday, log: () => {} });
    await runner.runDaily();
    return { calls, requests };
  };
  it('checks the URL of the instance the pentest runs against', async () => {
    expect((await run(premium.url)).calls).toBe(0); // production is the premium instance
    const r = await run(base.url); // production is the default instance: the premium target is fine
    expect(r.calls).toBe(1);
    expect(r.requests[0]).toMatchObject({ url: premium.url, instance: 'PREMIUM' });
  });
});

const api = (host: string) => ({ baseUrl: `https://${host}.example.test/api`, login: { path: '/login', tokenField: 'token' } });
const both = { ...base, api: api('ce-api'), instances: [{ ...premium, api: api('premium-api'), testData: 'may-change' as const }] };
const task = { issue: { number: 1, title: 't', body: 'b' }, pullRequest: { number: 2, title: 'p', body: 'b', files: [] } };
const defaultEntry = { instance: 'default', url: base.url, usernameEnv: base.login.usernameEnv, passwordEnv: base.login.passwordEnv, notes: 'CE', api: api('ce-api') };
const premiumEntry = { instance: 'PREMIUM', url: premium.url, usernameEnv: premium.login.usernameEnv, passwordEnv: premium.login.passwordEnv, notes: 'Premium', testData: 'may-change' as const, api: api('premium-api') };

describe('acceptance.instances: request of a run (software-factory#1146)', () => {
  const requestFor = async (cfg: unknown, labels: string[], answer: ServiceResponse = ok) => {
    const requests: ServiceRequest[] = [], logs: Record<string, unknown>[] = [], comments: string[] = [];
    const port: AcceptancePort = { repository: 'o/app', repositoryId: 1, config: async () => ({ acceptance: cfg as never }), candidates: async () => [candidate(1, labels)], deployed: async () => true, files: async () => [],
      comment: async (_n, body) => { comments.push(body); }, addLabel: async () => {}, removeLabel: async () => {}, createIssue: async () => 900 };
    const store = new AcceptanceStore(await mkdtemp(join(tmpdir(), 'acc-multi-')));
    const runner = new AcceptanceRunner({ ports: () => [port], store, service: async r => { requests.push(r); return answer; }, now: () => now, log: e => logs.push(e) });
    await runner.runDaily();
    return { request: requests[0]!, logs, comments, listed: (await runner.list(3))[0]! };
  };
  const answered = (instance?: string): ServiceResponse => ({ status: 'ok', costUsd: 0.5, files: [], answer: { outcome: 'passed', summary: 's', criteria: [
    { criterion: 'x', kind: 'app', result: 'passed', observed: 'o', screenshots: [], evidenceFiles: [] },
    { criterion: 'y', kind: 'app', result: 'passed', observed: 'o', screenshots: [], evidenceFiles: [], ...(instance ? { instance } : {}) }] } });

  it('names the default instance for a named main instance and the other way round', async () => {
    const a = (await requestFor(both, ['harness:done', 'premium'])).request;
    expect(a).toMatchObject({ instance: 'PREMIUM', url: premium.url });
    expect(a.otherInstances).toEqual([defaultEntry]);
    const b = (await requestFor(both, ['harness:done'])).request;
    expect(b.instance).toBeUndefined();
    expect(b.otherInstances).toEqual([premiumEntry]);
    expect(serviceRequestSchema.safeParse(a).success && serviceRequestSchema.safeParse(b).success).toBe(true);
  });
  it('leaves the request without instances unchanged', async () => {
    expect((await requestFor(base, ['harness:done'])).request).not.toHaveProperty('otherInstances');
  });
  it('names the instance per criterion in the comment only when another instance was used', async () => {
    const used = await requestFor(both, ['harness:done'], answered('PREMIUM'));
    expect(used.comments[0]).toContain('| Kriterium | Instanz | Ergebnis | Beobachtung |');
    expect(used.comments[0]).toContain('| x | default | bestanden |');
    expect(used.comments[0]).toContain('| y | PREMIUM | bestanden |');
    expect(used.listed.instance).toBe('default');
    expect(used.listed.criteria.map(c => c.instance)).toEqual(['default', 'PREMIUM']);
    const none = await requestFor(both, ['harness:done'], answered());
    expect(none.comments[0]).toContain('| Kriterium | Ergebnis | Beobachtung |');
  });
  it('drops and logs an unknown instance', async () => {
    const r = await requestFor(both, ['harness:done'], answered('NOPE'));
    expect(r.comments[0]).toContain('| Kriterium | Ergebnis | Beobachtung |');
    expect(r.listed.criteria.map(c => c.instance)).toEqual(['default', 'default']);
    expect(r.logs).toContainEqual(expect.objectContaining({ outcome: 'unknown-instance-dropped', instances: ['NOPE'] }));
  });
  it('refuses the instance id DEFAULT', () => {
    expect(acceptanceSchema.safeParse({ ...base, instances: [{ ...premium, id: 'DEFAULT' }] }).success).toBe(false);
  });
});

describe('acceptance.instances: service run', () => {
  const env = { [base.login.usernameEnv]: 'ce-user', [base.login.passwordEnv]: 'ce-placeholder-pw', [premium.login.usernameEnv]: 'premium-user', [premium.login.passwordEnv]: 'premium-placeholder-pw' };
  const request = (over: Record<string, unknown> = {}): ServiceRequest => serviceRequestSchema.parse({ runId: 'run-00000001', repositoryId: 1, url: premium.url, usernameEnv: premium.login.usernameEnv, passwordEnv: premium.login.passwordEnv,
    instance: 'PREMIUM', api: api('premium-api'), testData: 'may-change', otherInstances: [defaultEntry], maxCostUsd: 1, timeoutMs: 60000, task, ...over });
  const serve = async (r: ServiceRequest, environment: Record<string, string> = env, instance?: string) => {
    const seen: { args: string[]; prompt: string; system: string; secrets: string; mcp: Record<string, { args: string[] }>; schema: string }[] = [];
    const settings: ServiceSettings = { dataDir: await mkdtemp(join(tmpdir(), 'acc-svc-')), claudeBin: '/claude', mcpCommand: ['node', '/mcp.js'], credentials: [{ ANTHROPIC_API_KEY: 'test-key' }], env: environment,
      run: async (_bin, args, options) => {
        const after = (flag: string) => args[args.indexOf(flag) + 1]!;
        const mcp = (JSON.parse(await readFile(after('--mcp-config'), 'utf8')) as { mcpServers: Record<string, { args: string[] }> }).mcpServers;
        const browser = mcp.playwright!.args;
        seen.push({ args, mcp, schema: after('--json-schema'), prompt: options!.stdin!, system: await readFile(after('--system-prompt-file'), 'utf8'), secrets: await readFile(browser[browser.indexOf('--secrets') + 1]!, 'utf8') });
        return { code: 0, stdout: JSON.stringify({ is_error: false, total_cost_usd: 0.1, structured_output: { outcome: 'passed', summary: 's', criteria: [{ criterion: 'x', result: 'passed', observed: 'o', screenshots: [], ...(instance ? { instance } : {}) }] } }) };
      } };
    const response = await acceptanceRun(settings, r);
    return { response, seen: seen[0]!, settings };
  };
  const origins = (args: string[]) => args[args.indexOf('--allowed-origins') + 1]!.split(';');

  it('gives the browser, the prompt and the tools every instance of the run', async () => {
    const { seen } = await serve(request());
    expect(origins(seen.mcp.playwright!.args)).toEqual([premium.url, 'https://premium-api.example.test', base.url, 'https://ce-api.example.test']);
    expect(seen.secrets).toContain("\nPASSWORD='premium-placeholder-pw'");
    expect(seen.secrets).toContain("DEFAULT_USERNAME='ce-user'");
    expect(seen.prompt).toContain('DEFAULT_USERNAME / DEFAULT_PASSWORD');
    expect(seen.prompt).toContain('Instance PREMIUM (main instance)');
    expect(seen.prompt).not.toContain('placeholder-pw');
    expect(seen.system).not.toContain('placeholder-pw');
    expect(seen.system).toContain('Start on the main instance');
    expect(seen.system).toContain('apply only on these instances: PREMIUM.');
    expect(seen.args).toContain('mcp__api-PREMIUM');
    expect(seen.args).toContain('mcp__api-default');
    expect(seen.mcp['api-default']!.args.at(-1)).toBe('api-default');
    // The main instance keeps the plain api-<n>.json files: no prefix argument.
    expect(seen.mcp['api-PREMIUM']!.args.at(-2)).toBe(api('premium-api').baseUrl);
    expect(seen.schema).toContain('"instance"');
  });
  it('names a version page only for an instance with versionUrl', async () => {
    const none = (await serve(request())).seen.prompt;
    expect(none).toContain('Version page: none configured');
    expect(none).not.toContain('/undefined');
    expect(none).not.toContain('Version page: https:');
    const one = (await serve(request({ otherInstances: [{ ...defaultEntry, versionUrl: '/version' }] }))).seen.prompt;
    expect(one).toContain(`Version page: ${base.url}/version`);
    expect(one.match(/Version page: https:/g)).toHaveLength(1);
  });
  it('labels the notes of the main instance with its name only when there are several instances', async () => {
    expect((await serve(request({ notes: 'main notes' }))).seen.prompt).toContain('notes of the repository owner about instance PREMIUM');
    expect((await serve(request({ notes: 'main notes', otherInstances: undefined }))).seen.prompt).toContain('notes of the repository owner about the test environment');
  });
  it('uses <ID>_ placeholders for a further named instance', async () => {
    const { seen } = await serve(request({ url: base.url, usernameEnv: base.login.usernameEnv, passwordEnv: base.login.passwordEnv, instance: undefined, testData: undefined, otherInstances: [premiumEntry] }));
    expect(seen.secrets).toContain("PREMIUM_PASSWORD='premium-placeholder-pw'");
    expect(seen.prompt).toContain('PREMIUM_USERNAME / PREMIUM_PASSWORD');
    expect(seen.system).toContain('apply only on these instances: PREMIUM.');
  });
  it('runs without an instance whose login is missing and does not name it', async () => {
    const { response, seen } = await serve(request(), { [premium.login.usernameEnv]: 'premium-user', [premium.login.passwordEnv]: 'premium-placeholder-pw' }, 'default');
    expect(origins(seen.mcp.playwright!.args)).toEqual([premium.url, 'https://premium-api.example.test']);
    expect(seen.prompt).not.toContain(base.url);
    expect(seen.args).toContain('mcp__api');
    expect(seen.schema).not.toContain('"instance"');
    expect(response.status === 'ok' && response.answer.criteria[0]).not.toHaveProperty('instance');
  });
  it('rejects a wrongly bound login or token of a further instance', async () => {
    for (const other of [{ ...defaultEntry, usernameEnv: premium.login.usernameEnv }, { ...defaultEntry, api: { baseUrl: 'https://ce-api.example.test', tokenEnv: 'SF_ACCEPTANCE_1_PREMIUM_API_TOKEN' } }]) {
      const { response, seen } = await serve(request({ otherInstances: [other] }));
      expect(response).toMatchObject({ status: 'invalid', reason: 'invalid-request' });
      expect(seen).toBeUndefined();
    }
  });
  it('keeps the evidence files of the instances apart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'acc-api-'));
    const fake = (async () => new Response('{}')) as typeof fetch;
    for (const filePrefix of [undefined, 'api-default']) await createApiTool({ baseUrl: 'https://api.example.test', outputDir: dir, filePrefix, fetch: fake })({ path: '/a' });
    expect((await readdir(dir)).sort()).toEqual(['api-1.json', 'api-default-1.json']);
  });
});
