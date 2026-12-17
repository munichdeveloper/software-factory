import { expect, it } from 'vitest';
import { detectJavaVersion, mavenToolchainErrorCode, MavenToolchainError, verifyMavenToolchain } from '../src/runtime/maven-toolchain.js';

const pom = (props: string) => `<project><properties>${props}</properties></project>`;
it('follows maven.compiler.release, then java.version, rounded up to a supported JDK', () => {
  expect(detectJavaVersion(pom('<maven.compiler.release>17</maven.compiler.release><java.version>21</java.version>'))).toBe(17);
  expect(detectJavaVersion(pom('<java.version>21</java.version>'))).toBe(21);
  expect(detectJavaVersion(pom('<java.version>1.8</java.version>'))).toBe(17);
  expect(detectJavaVersion(pom('<java.version>19</java.version>'))).toBe(21);
  expect(detectJavaVersion(pom('<maven.compiler.release> 25 </maven.compiler.release>'))).toBe(25);
  expect(detectJavaVersion(pom('<java.version>30</java.version>'))).toBe(25);
});
it('uses 21 without a usable version, ignoring comments and placeholders', () => {
  expect(detectJavaVersion('<project/>')).toBe(21);
  expect(detectJavaVersion(pom('<!-- <java.version>17</java.version> -->'))).toBe(21);
  expect(detectJavaVersion(pom('<maven.compiler.release>${jdk}</maven.compiler.release><java.version>17</java.version>'))).toBe(17);
});
it('fails with the infrastructure error code when java or mvn is missing', async () => {
  await expect(verifyMavenToolchain(async () => undefined)).resolves.toBeUndefined();
  const error = await verifyMavenToolchain(async file => { if (file === 'mvn') throw new Error('ENOENT'); }).catch(e => e);
  expect(error).toBeInstanceOf(MavenToolchainError);
  expect(error.code).toBe('MAVEN_TOOLCHAIN_UNAVAILABLE');
  expect(error.missing).toEqual(['mvn']);
  expect(error.message).toContain(mavenToolchainErrorCode);
  const both = await verifyMavenToolchain(async () => { throw new Error('ENOENT'); }).catch(e => e);
  expect(both.missing).toEqual(['java', 'mvn']);
});
it('is wired into the coding executor before the agent starts', async () => {
  const { readFile } = await import('node:fs/promises');
  const { parse } = await import('yaml');
  const workflow = parse(await readFile('.github/workflows/temporal-coding-executor.yml', 'utf8')) as { jobs: { code: { steps: { id?: string; uses?: string; run?: string }[] } } };
  const steps = workflow.jobs.code.steps;
  const at = (match: (s: { id?: string; uses?: string; run?: string }) => boolean) => steps.findIndex(match);
  const detect = at(s => s.run?.includes('factory.cjs maven-toolchain') ?? false);
  const java = at(s => s.uses?.startsWith('actions/setup-java@') ?? false);
  const verify = at(s => s.run?.includes('factory.cjs verify-maven-toolchain') ?? false);
  const agent = at(s => s.id === 'agent');
  expect(detect).toBeGreaterThan(-1);
  expect(detect).toBeLessThan(java);
  expect(java).toBeLessThan(verify);
  expect(verify).toBeLessThan(agent);
});
