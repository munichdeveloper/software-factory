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
