import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { loadConfig } from '../src/config/index.js';
import { installFiles, renderTemplate, type InstallOptions } from '../src/install.js';

const options: InstallOptions = { ref: 'f'.repeat(40), harnessRef: 'e'.repeat(40), deploy: true, deployTrigger: 'checks',
  deployAfter: ['Application checks'], deployEnvironment: 'production', deployPath: '/opt/backofficer' };
const template = (name: string) => readFile(new URL(`../templates/${name}`, import.meta.url), 'utf8');

describe('installation templates', () => {
  it.each(['software-factory.yml', 'software-factory-coding.yml'])('%s stays a valid configuration with and without deployment', async name => {
    const disabled = loadConfig(renderTemplate(name, await template(name), { ...options, deploy: false }));
    expect(disabled.deploy.enabled).toBe(false);
    const enabled = loadConfig(renderTemplate(name, await template(name), options));
    expect(enabled.deploy).toMatchObject({ enabled: true, trigger: 'checks', workflows: ['Application checks'], path: '/opt/backofficer', environment: 'production' });
    // Existing behaviour is untouched by the new section.
    expect(enabled.merge.enabled).toBe(false);
    expect(enabled.notifications.slack.enabled).toBe(false);
  });
  it('renders the deploy wrapper for the checks trigger', async () => {
    const workflow = parseDocument(renderTemplate('factory-deploy.yml', await template('factory-deploy.yml'), options)).toJS();
    expect(workflow.on.workflow_run.workflows).toEqual(['Application checks']);
    expect(workflow.on).not.toHaveProperty('push');
    expect(workflow.jobs.deploy.environment).toBe('production');
    expect(workflow.jobs.deploy.steps[0].uses).toBe(`munichdeveloper/software-factory@${options.ref}`);
  });
  it('renders the deploy wrapper for the push trigger', async () => {
    const rendered = renderTemplate('factory-deploy.yml', await template('factory-deploy.yml'), { ...options, deployTrigger: 'push' });
    const workflow = parseDocument(rendered).toJS();
    expect(Object.keys(workflow.on)).toEqual(['push', 'workflow_dispatch']);
    expect(rendered).not.toContain('sf:trigger');
  });
  it.each(['checks', 'push'] as const)('keeps runs that cannot deploy out of the shared concurrency group (%s trigger)', async deployTrigger => {
    const workflow = parseDocument(renderTemplate('factory-deploy.yml', await template('factory-deploy.yml'), { ...options, deployTrigger })).toJS();
    const group: string = workflow.concurrency.group;
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(group).toContain('-software-factory-${{');
    // A PR-branch CI run must not replace the waiting deploy of a merged commit (#762): the group is only shared when
    // the run is allowed to deploy, i.e. the same default-branch condition as the job's `if`.
    expect(group).toContain("github.event.workflow_run.head_branch == github.event.repository.default_branch");
    expect(group).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(group).toContain("github.ref_name == github.event.repository.default_branch");
    expect(group).toContain("&& 'deploy' || format('deploy-skipped-{0}', github.run_id)");
    // '' is falsy in Actions expressions: `cond && '' || x` always yields x, so the shared name must be a non-empty literal.
    expect(group).not.toContain("&& '' ||");
    const condition = (text: string) => text.match(/\(\(github\.event_name == 'workflow_dispatch'\)[\s\S]*?default_branch\)\)/)?.[0].replace(/^\(/, '').replace(/\)$/, '').replace(/\s+/g, ' ');
    expect(condition(group)).toBe(String(workflow.jobs.deploy.if).replace(/\s+/g, ' '));
  });
  it('rejects unsafe installation values', () => {
    expect(() => renderTemplate('x', '', { ...options, ref: 'main' })).toThrow('40 character');
    expect(() => renderTemplate('x', '', { ...options, deployAfter: ['a"b'] })).toThrow('--deploy-after');
    expect(() => renderTemplate('x', '', { ...options, deployAfter: [] })).toThrow('--deploy-after');
    expect(() => renderTemplate('x', '', { ...options, deployEnvironment: 'a\nb' })).toThrow('--deploy-environment');
    expect(() => renderTemplate('x', '', { ...options, deployPath: '/opt/../etc' })).toThrow('--deploy-path');
  });
  it('selects the files to install', () => {
    expect(installFiles(false, true, false)).toEqual([['software-factory.yml', '.github/software-factory.yml'], ['factory-manager.yml', '.github/workflows/factory-manager.yml']]);
    expect(installFiles(true, false, true)).toEqual([['software-factory-coding.yml', '.github/software-factory.yml'], ['factory-deploy.yml', '.github/workflows/factory-deploy.yml']]);
    expect(() => installFiles(true, true, false)).toThrow(/Temporal/);
  });
});

it('publishes the exact CLI renderer as data, preserving existing files', async () => {
  const { installationContract, planInstallation } = await import('../src/install.js');
  const names = ['software-factory.yml', 'software-factory-coding.yml', 'factory-manager.yml', 'factory-deploy.yml'];
  const templates = Object.fromEntries(await Promise.all(names.map(async n => [n, await template(n)])));
  const contract = installationContract(templates, 'test', { repository: 'munichdeveloper/dev-agent-harness', ref: options.harnessRef, contractVersion: '2.0' }, options);
  for (const [variant, selected] of Object.entries(contract.variants)) {
    const plan = planInstallation(contract, variant, options.ref, { '.github/software-factory.yml': 'custom' });
    expect(plan[0]?.disposition).toBe('preserve');
    for (const [source, path] of installFiles(selected.coding, selected.manager, selected.deploy)) {
      expect(plan.find(p => p.path === path)?.content).toBe(renderTemplate(source, templates[source]!, { ...options, deploy: selected.deploy }));
    }
  }
  expect(() => planInstallation(contract, 'manager', 'main')).toThrow();
  expect(() => planInstallation(contract, 'unknown', options.ref)).toThrow();
});


it.each([
  ['manager', []],
  ['coding-config', ['--coding', '--no-manager']],
  ['config-deploy', ['--no-manager', '--deploy']],
  ['coding-config-deploy', ['--coding', '--no-manager', '--deploy']]
] as const)('CLI %s matches the published contract and preserves existing files', async (variant, flags) => {
  const directory = await mkdtemp(join(tmpdir(), 'sf-cli-contract-'));
  try {
    await mkdir(join(directory, '.github/workflows'), { recursive: true });
    const managerPath = join(directory, '.github/workflows/factory-manager.yml');
    await writeFile(managerPath, '# Existing owner customization\n');
    await writeFile(join(directory, 'README.md'), 'Unrelated repository file\n');
    const run = promisify(execFile);
    const args = ['--import', 'tsx', 'scripts/install.ts', '--directory', directory, '--ref', options.ref, ...flags];
    await run(process.execPath, args);
    const published = JSON.parse(await readFile('installation-contract.json', 'utf8')) as { variants: Record<string, {files: Record<string,string>}> };
    for (const [path, content] of Object.entries(published.variants[variant]!.files)) {
      expect(await readFile(join(directory,path),'utf8')).toBe(path.endsWith('/factory-manager.yml') ? '# Existing owner customization\n' : content.replaceAll('__SF_FACTORY_COMMIT__',options.ref));
    }
    await writeFile(join(directory,'.github/software-factory.yml'), '# Keep my existing configuration\n');
    await run(process.execPath, [...args.slice(0,args.indexOf('--ref')+1), 'd'.repeat(40), ...flags]);
    expect(await readFile(join(directory,'.github/software-factory.yml'),'utf8')).toBe('# Keep my existing configuration\n');
    expect(await readFile(managerPath,'utf8')).toBe('# Existing owner customization\n');
    expect(await readFile(join(directory,'README.md'),'utf8')).toBe('Unrelated repository file\n');
  } finally { await rm(directory, {recursive:true,force:true}); }
}, 15000);
