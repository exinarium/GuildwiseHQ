import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import { harnessBwrapArgs } from '../src/sandbox/harness-sandbox.ts';

/** Real bubblewrap works here (Linux with unprivileged user namespaces); the real-sandbox checks are skipped elsewhere. */
export const realBwrap =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', '/bin/true']).status === 0;

/**
 * Runs a stub command (instead of the model) in the sandbox an adapter launched a path-limited session with, and checks:
 * a new file in `docs/` and an in-place change of an allowed existing file succeed; a new file and a change outside the
 * scope in the worktree, and a write to `outside` (another folder of this machine, the owner's home) fail.
 */
export function expectScopedWrites(
  sb: HarnessLaunch['sandbox'],
  o: { allowedFile: string; blockedFile: string; outside: string },
): void {
  const cwd = sb.cwd;
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, o.blockedFile), 'orig');
  const proxy = mkdtempSync(join(sb.tmp, 'px-'));
  const args = harnessBwrapArgs({
    ...sb,
    proxySocket: join(proxy, 'p.sock'),
    bridgePort: 1,
    hiddenFromShell: [],
  });
  const script = [
    'echo new > docs/new.md',
    `echo changed > ${o.allowedFile}`,
    'echo x > src/new.ts || true',
    `echo bad > ${o.blockedFile} || true`,
    `echo x > ${o.outside}/x || true`,
  ].join('; ');
  const out = spawnSync('bwrap', [...args, '--chdir', cwd, '--', '/bin/sh', '-c', script], {
    encoding: 'utf8',
  });
  expect(out.status, out.stderr).toBe(0);
  expect(readFileSync(join(cwd, 'docs/new.md'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(cwd, o.allowedFile), 'utf8')).toBe('changed\n');
  expect(existsSync(join(cwd, 'src/new.ts'))).toBe(false);
  expect(readFileSync(join(cwd, o.blockedFile), 'utf8')).toBe('orig');
  expect(existsSync(join(o.outside, 'x'))).toBe(false);
}
