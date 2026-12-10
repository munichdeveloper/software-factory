import { expect, it } from 'vitest';
import { githubPackagesServers, mavenSettings } from '../src/runtime/maven-settings.js';

const pom = (body: string) => `<project>${body}</project>`;
it('lists a server per GitHub Packages repository and plugin repository', () => {
  const text = pom(`<repositories><repository><id>github</id><url>https://maven.pkg.github.com/acme/lib</url></repository>
    <repository><id>central2</id><url>https://repo.example.com/maven</url></repository></repositories>
    <pluginRepositories><pluginRepository><id>plugins</id><url> https://maven.pkg.github.com/acme/plug </url></pluginRepository></pluginRepositories>
    <!-- <repository><id>old</id><url>https://maven.pkg.github.com/acme/old</url></repository> -->`);
  expect(githubPackagesServers(text)).toEqual(['github', 'plugins']);
});
it('has no servers for other hosts or without repositories', () => {
  expect(githubPackagesServers(pom('<repositories><repository><id>x</id><url>https://maven.pkg.github.com.evil.example/a</url></repository></repositories>'))).toEqual([]);
  expect(githubPackagesServers(pom('<modelVersion>4.0.0</modelVersion>'))).toEqual([]);
});
it('renders escaped servers with user and token', () => {
  const xml = mavenSettings(['github'], 'octo&cat', 'test-token');
  expect(xml).toContain('<id>github</id>');
  expect(xml).toContain('<username>octo&amp;cat</username>');
  expect(xml).toContain('<password>test-token</password>');
});
it('installs the settings from a private file, not from stdin, and removes it afterwards (0.37.0 regression)', async () => {
  const { installMavenSettings } = await import('../src/runtime/maven-settings.js');
  const { existsSync, readFileSync, statSync } = await import('node:fs');
  const calls: string[][] = [];
  let content = '', mode = 0, source = '';
  const count = installMavenSettings(pom('<repositories><repository><id>github</id><url>https://maven.pkg.github.com/acme/lib</url></repository></repositories>'),
    'octocat', 'test-token', '/home/sf-validator/.m2/settings.xml', (file, args) => {
      calls.push([file, ...args]);
      if (args.includes('-d')) return;
      source = args.at(-2)!; content = readFileSync(source, 'utf8'); mode = statSync(source).mode & 0o777;
    });
  expect(count).toBe(1);
  expect(calls[0]).toEqual(['sudo', '-n', 'install', '-d', '-o', 'sf-validator', '-g', 'sf-validator', '-m', '700', '/home/sf-validator/.m2']);
  expect(calls[1]!.slice(0, 9)).toEqual(['sudo', '-n', 'install', '-o', 'sf-validator', '-g', 'sf-validator', '-m', '600']);
  expect(calls[1]!.at(-1)).toBe('/home/sf-validator/.m2/settings.xml');
  expect(source).not.toBe('/dev/stdin');
  expect(content).toContain('<password>test-token</password>');
  expect(mode).toBe(0o600);
  expect(existsSync(source)).toBe(false);
});
it('installs nothing without a GitHub Packages repository', async () => {
  const { installMavenSettings } = await import('../src/runtime/maven-settings.js');
  const calls: string[][] = [];
  expect(installMavenSettings(pom('<modelVersion>4.0.0</modelVersion>'), 'octocat', 'test-token', '/tmp/x/settings.xml', (f, a) => { calls.push([f, ...a]); })).toBe(0);
  expect(calls).toEqual([]);
});
