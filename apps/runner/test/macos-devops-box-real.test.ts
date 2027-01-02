import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  macDeveloperDir,
  probeMacDevopsBox,
  resetMacScopedProbe,
  SANDBOX_EXEC,
  withDeveloperDir,
} from '../src/box/macos-launch.ts';
import { macDevopsProfile } from '../src/box/macos-profile.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-934, the DevOps Seatbelt box with the real `sandbox-exec` (needs a Mac; skipped elsewhere, where the profile text and
 * the probe hooks are tested in macos-devops-box.test.ts). Both levels start /bin/ls, git status, a node script with a
 * require and a file write in a request folder below the runner root, and cannot read a hidden path.
 */
const onMac = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
const macOnly = it.skipIf(!onMac);

function world() {
  const root = realpathSync(tmp('mdr-root-'));
  const req = join(root, 'worktrees', 'req-1');
  const ro = join(root, 'agents', 'a1', 'ro');
  const home = join(root, 'owner-home');
  for (const d of [join(req, 'home'), ro, join(home, '.ssh'), join(home, '.aws')])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(home, '.ssh', 'id'), 'private key');
  writeFileSync(join(home, '.aws', 'credentials'), 'secret');
  writeFileSync(join(ro, 'lib.js'), 'module.exports = 41;\n');
  writeFileSync(join(req, 'main.js'), `console.log(require(${JSON.stringify(join(ro, 'lib.js'))}) + 1);\n`);
  spawnSync('git', ['init', '-q', req]);
  return { root, req, ro, home };
}

/** Node's install folder (its libraries lie next to its binary), and the package managers' prefixes when present. */
const nodeReads = (): string[] => [
  dirname(dirname(realpathSync(process.execPath))),
  ...['/opt/homebrew', '/usr/local'].filter((p) => existsSync(p)),
];

function boxed(level: 'inner' | 'outer', w: ReturnType<typeof world>, script: string) {
  const developerDir = macDeveloperDir();
  const file = join(w.root, `${level}.sb`);
  writeFileSync(
    file,
    macDevopsProfile({
      level,
      home: w.home,
      readPaths: [w.ro, ...nodeReads()],
      writePaths: [w.req],
      proxyPort: 1,
      hiddenReads: [join(w.home, '.ssh'), join(w.home, '.aws')],
      ...(developerDir ? { developerDir } : {}),
    }),
    { mode: 0o600 },
  );
  const env = withDeveloperDir(
    { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: join(w.req, 'home') },
    developerDir,
  );
  return spawnSync(SANDBOX_EXEC, ['-f', file, '/bin/sh', '-c', script], {
    cwd: w.req,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('the DevOps Seatbelt box with the real sandbox-exec (needs a Mac; skipped elsewhere)', () => {
  for (const level of ['inner', 'outer'] as const) {
    macOnly(
      `D1 real sandbox-exec (${level}): /bin/ls, git status, a node require and a write below the runner root`,
      () => {
        const w = world();
        const r = boxed(
          level,
          w,
          '/bin/ls / >/dev/null && git status --short && node main.js && echo ok > written.txt && cat written.txt',
        );
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toContain('42');
        expect(r.stdout).toContain('ok');
      },
    );

    macOnly(`D2 real sandbox-exec (${level}): a hidden path and a write outside are refused`, () => {
      const w = world();
      // the outer box reads ~/.ssh on purpose (git sign-in): both levels are checked on a path hidden at every level
      expect(boxed(level, w, `cat ${join(w.home, '.aws', 'credentials')}`).status).not.toBe(0);
      if (level === 'inner') expect(boxed(level, w, `cat ${join(w.home, '.ssh', 'id')}`).status).not.toBe(0);
      expect(boxed(level, w, `touch ${join(w.ro, 'x')}`).status).not.toBe(0);
      expect(boxed(level, w, `touch ${join(w.root, 'x')}`).status).not.toBe(0);
    });
  }

  macOnly('D3 real sandbox-exec: the DevOps box probe starts both levels and finds the box working', () => {
    resetMacScopedProbe();
    expect(probeMacDevopsBox('darwin')).toMatchObject({ ok: true });
  });
});
