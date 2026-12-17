import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
/** Error code of a coding run whose runner has no usable JDK or Maven: an infrastructure failure, never a `blocked` task. */
export const mavenToolchainErrorCode = 'MAVEN_TOOLCHAIN_UNAVAILABLE';
/** JDKs the Factory installs (same set as the validation plan's javaVersion). */
export const supportedJavaVersions = [17, 21, 25] as const;
export const defaultJavaVersion = 21;
const properties = ['maven.compiler.release', 'java.version', 'maven.compiler.source', 'maven.compiler.target'];
/**
 * The JDK a Maven repository needs: `maven.compiler.release`, else `java.version` (then source/target) from the pom's
 * properties, rounded up to the next supported JDK ("1.8" and 11 give 17); 21 without a readable version. A property
 * that is a placeholder (`${…}`) is skipped.
 */
export function detectJavaVersion(pom: string): number {
  const text = pom.replace(/<!--[\s\S]*?-->/g, '');
  for (const name of properties) {
    const value = new RegExp(`<${name.replace(/\./g, '\\.')}>\\s*([^<]*?)\\s*</${name.replace(/\./g, '\\.')}>`).exec(text)?.[1];
    const match = value && /^(?:1\.)?(\d{1,2})$/.exec(value);
    if (!match) continue;
    const wanted = Number(match[1]);
    return supportedJavaVersions.find(v => v >= wanted) ?? supportedJavaVersions[supportedJavaVersions.length - 1]!;
  }
  return defaultJavaVersion;
}
export class MavenToolchainError extends Error {
  readonly code = mavenToolchainErrorCode;
  constructor(readonly missing: string[]) { super(`${mavenToolchainErrorCode}: ${missing.join(' and ')} missing on the runner of a Maven repository (infrastructure failure, not a task problem)`); }
}
/** Throws a MavenToolchainError unless `java -version` and `mvn -version` both run. */
export async function verifyMavenToolchain(check: (file: string, args: string[]) => Promise<unknown> = (f, a) => run(f, a, { timeout: 60000 })): Promise<void> {
  const missing: string[] = [];
  for (const [name, file, args] of [['java', 'java', ['-version']], ['mvn', 'mvn', ['-version']]] as const) {
    try { await check(file, [...args]); } catch { missing.push(name); }
  }
  if (missing.length) throw new MavenToolchainError(missing);
}
