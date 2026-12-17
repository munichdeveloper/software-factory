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
