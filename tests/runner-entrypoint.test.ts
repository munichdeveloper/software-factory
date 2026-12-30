import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
// How the listener has to be started: as 'runner', so that nothing it writes in /home/runner belongs to root.
const asRunner = 'runuser -u runner -- env HOME=/home/runner /home/runner/bin/Runner.Listener';

describe.skipIf(process.platform !== 'linux')('runner entrypoint: installed version', () => {
  let dir: string, script: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'runner-entrypoint-'));
    script = await readFile('operations/runner/entrypoint.sh', 'utf8');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('starts the listener only as runner', () => {
    const code = script.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
    expect(code).toContain(asRunner);
    // Call by call, not line by line: a second call next to a correct one must not pass.
    expect(code.replaceAll(asRunner, '')).not.toContain('Runner.Listener');
  });

  it('writes only the version number that the call as runner printed', async () => {
    const section = /^rm -f "\$slot\/version"\n[\s\S]*?^if \[\[ -n "\$version" \]\].*$/m.exec(script)?.[0];
    expect(section).toBeDefined();
    // Stands in for runuser: records its arguments and prints what the listener of this image prints.
    await writeFile(join(dir, 'runuser'), `#!/bin/sh
printf '%s\\n' "$*" > "$CALLS"
printf '[INFO Listener] starting\\r\\n2.999.0\\r\\n'
`);
    await chmod(join(dir, 'runuser'), 0o755);
    await run('bash', ['-c', `set -euo pipefail\nslot="$1"\n${section}`, 'bash', dir],
      { env: { PATH: `${dir}:${process.env.PATH}`, CALLS: join(dir, 'calls') } });
    expect(await readFile(join(dir, 'version'), 'utf8')).toBe('2.999.0\n');
    expect(await readFile(join(dir, 'calls'), 'utf8')).toBe(`${asRunner.slice('runuser '.length)} --version\n`);
  });
});
