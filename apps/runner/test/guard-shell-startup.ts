import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { GUARD_SHELL_REFUSED } from '../src/box/guard-shell.ts';
import { GUARD_REAL_SHELL_IN_BOX, realShellPath } from '../src/sandbox/harness-sandbox.ts';
import { tmp } from './helpers.ts';

/**
 * GWP-623, per runtime: the guard shell a launch wrote (opencode's and the harness DevOps box's, for codex and gemini) is run
 * here with the real bash of this host. The in-box paths become host paths, and the `aom devops-guard` check becomes a stand-in
 * that refuses `ssh` (as in guard-shell.test.ts). Every startup file of the box home then holds a refused line that would leave
 * a `ran-<name>` marker: none may run, and PATH with an `aom` stub still reaches the command.
 */

const FAKE_CHECK = `
import { readFileSync } from 'node:fs';
const cmd = readFileSync(0, 'utf8');
if (/\\bssh\\b/.test(cmd)) {
  process.stderr.write('Refused by the DevOps guard (off_workstation, approval ceiling): needs approval\\n');
  process.exit(2);
}
process.exit(0);
`;

/** The files a bash may read at its start (or exit) in `home`; `bashenv.sh` and `env.sh` are for BASH_ENV and ENV. */
export const STARTUP_FILES = [
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.bashrc',
  '.bash_logout',
  'bashenv.sh',
  'env.sh',
];

/** Writes one startup file into `home`; if it runs it leaves `ran-<name>` in `markerDir` and breaks PATH (GWP-653). */
export function plantStartupFile(home: string, markerDir: string, name: string, before = ''): void {
  writeFileSync(join(home, name), `${before}touch ${join(markerDir, `ran-${name}`)}\nexport PATH=/nowhere\n`);
}

/** Writes every startup file into `home`; each one that runs leaves `ran-<name>` in `markerDir` and breaks PATH. */
export function plantStartupFiles(home: string, markerDir: string, before = ''): void {
  for (const name of STARTUP_FILES) plantStartupFile(home, markerDir, name, before);
}

/** Runs the captured guard shell on this host and asserts no startup file, BASH_ENV/ENV file or imported function ran. */
export function expectNoStartupFilesRun(captured: string): void {
  const dir = tmp('guard-startup-');
  const check = join(dir, 'check.mjs');
  writeFileSync(check, FAKE_CHECK);
  const real = realShellPath();
  // the captured script's words after `AOM_DEVOPS_GUARD='<file>'` are the aom command: node and the classifier script
  const text = captured
    .split(GUARD_REAL_SHELL_IN_BOX)
    .join(real)
    .replace(
      /(AOM_DEVOPS_GUARD='[^']*') (?:'[^']*' )+devops-guard --shell-check/,
      (_, guard: string) => `${guard} '${process.execPath}' '${check}' devops-guard --shell-check`,
    );
  expect(text).toContain(`'${check}' devops-guard --shell-check`);
  const shim = join(dir, 'bash');
  writeFileSync(shim, text, { mode: 0o555 });
  chmodSync(shim, 0o555);

  const home = join(dir, 'home');
  mkdirSync(home);
  plantStartupFiles(home, dir, 'ssh h; ');
  const tc = join(dir, 'tc', 'bin');
  mkdirSync(tc, { recursive: true });
  writeFileSync(join(tc, 'aom'), '#!/bin/sh\necho aom-stub "$@"\n');
  chmodSync(join(tc, 'aom'), 0o755);
  const path = `${tc}:/usr/bin:/bin`;
  const env = {
    PATH: path,
    HOME: home,
    BASH_ENV: join(home, 'bashenv.sh'),
    ENV: join(home, 'env.sh'),
    SSH_CLIENT: '1',
  };
  const run = (args: string[]) => spawnSync(shim, args, { cwd: dir, encoding: 'utf8', env });

  const login = run(['-l', '-c', 'printf "%s\\n" "$PATH"; aom --version; exit 0']);
  expect(login.status, login.stderr).toBe(0);
  expect(login.stdout).toBe(`${path}\naom-stub --version\n`);
  const plain = run(['-c', 'echo allowed; exit 0']);
  expect(plain.stdout).toBe('allowed\n');
  const refused = run(['-l', '-c', 'ssh h']);
  expect(refused.status).toBe(GUARD_SHELL_REFUSED);
  const started = run(['-i', '-c', 'echo allowed']);
  expect(started.status).toBe(GUARD_SHELL_REFUSED);

  expect(readdirSync(dir).filter((f) => f.startsWith('ran-'))).toEqual([]);
}
