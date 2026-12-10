import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const prefix = 'https://maven.pkg.github.com/';
const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unxml = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
/** Repository ids of the root pom's <repository> / <pluginRepository> entries on GitHub Packages, in order, without duplicates. */
export function githubPackagesServers(pom: string): string[] {
  const text = pom.replace(/<!--[\s\S]*?-->/g, '');
  const ids: string[] = [];
  for (const block of text.matchAll(/<(repository|pluginRepository)>([\s\S]*?)<\/\1>/g)) {
    const id = /<id>\s*([^<]*?)\s*<\/id>/.exec(block[2]!)?.[1];
    const url = /<url>\s*([^<]*?)\s*<\/url>/.exec(block[2]!)?.[1];
    if (id && url && unxml(url).startsWith(prefix) && !ids.includes(unxml(id))) ids.push(unxml(id));
  }
  return ids;
}
/** The settings.xml for those servers; the token is read from the environment variable's value passed in, never logged. */
export function mavenSettings(ids: string[], user: string, token: string): string {
  const servers = ids.map(id => `    <server>\n      <id>${xml(id)}</id>\n      <username>${xml(user)}</username>\n      <password>${xml(token)}</password>\n    </server>\n`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<settings>\n  <servers>\n${servers}  </servers>\n</settings>\n`;
}
/**
 * Installs the settings for the validation account (owner sf-validator, mode 600); writes nothing without a GitHub
 * Packages repository. The file goes through a private temporary file: `install /dev/stdin` fails when stdin is the
 * socket Node uses for a child's input ("No such device or address"), which broke every Maven validation in 0.37.0.
 */
export function installMavenSettings(pom: string, user: string, token: string, path: string,
  run: (file: string, args: string[]) => void = (file, args) => { execFileSync(file, args, { stdio: ['ignore', 'ignore', 'inherit'] }); }): number {
  const ids = githubPackagesServers(pom);
  if (!ids.length) return 0;
  if (!token || !user) throw new Error('Maven settings need the job token and actor');
  const dir = path.replace(/\/[^/]*$/, '');
  const temp = mkdtempSync(join(tmpdir(), 'sf-maven-'));
  try {
    const source = join(temp, 'settings.xml');
    writeFileSync(source, mavenSettings(ids, user, token), { mode: 0o600 });
    run('sudo', ['-n', 'install', '-d', '-o', 'sf-validator', '-g', 'sf-validator', '-m', '700', dir]);
    run('sudo', ['-n', 'install', '-o', 'sf-validator', '-g', 'sf-validator', '-m', '600', source, path]);
  } finally { rmSync(temp, { recursive: true, force: true }); }
  return ids.length;
}
