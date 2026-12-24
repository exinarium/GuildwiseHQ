import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  devopsGuardShellScript,
  GUARD_SHELL_REFUSED,
  GUARDED_MARKER,
  stripShellStartupEnv,
  writeDevopsGuardShell,
} from '../src/box/guard-shell.ts';
import { realShellPath } from '../src/sandbox/harness-sandbox.ts';
import { tmp } from './helpers.ts';

/**
 * GWP-518 T-shim: the DevOps guard shell with the real bash (no bubblewrap). A stand-in for `aom devops-guard --shell-check`
 * reads the command on stdin, logs it and answers 0 (run), 2 (refused, with its text) or 1 (broken); the decisions themselves
 * are the guard's (devops-guard-shell.test.ts).
 */

const FAKE_GUARD = `
import { appendFileSync, readFileSync } from 'node:fs';
const cmd = readFileSync(0, 'utf8');
const cfg = JSON.parse(readFileSync(process.env.AOM_DEVOPS_GUARD, 'utf8'));
appendFileSync(cfg.log, JSON.stringify({ cmd, args: process.argv.slice(2), marker: process.env.${GUARDED_MARKER} ?? null }) + '\\n');
if (cmd.includes('boom')) process.exit(1);
if (/\\bssh\\b/.test(cmd) && !cfg.approvedCommands.includes(cmd)) {
  process.stderr.write('Refused by the DevOps guard (off_workstation, approval ceiling): needs approval\\n');
  process.exit(2);
}
process.exit(0);
`;

function setup(approved: string[] = []) {
  const dir = tmp('guard-shell-');
  const fake = join(dir, 'fake-guard.mjs');
  writeFileSync(fake, FAKE_GUARD);
  const log = join(dir, 'guard.log');
  const guardFile = join(dir, 'guard.json');
  writeFileSync(guardFile, JSON.stringify({ log, approvedCommands: approved }));
  const shim = writeDevopsGuardShell(dir, {
    realShell: realShellPath(),
    guardFile,
    aom: [process.execPath, fake],
  });
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(shim, args, {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    });
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { cmd: string; args: string[]; marker: string | null })
      : [];
  return { dir, shim, run, calls };
}

describe('GWP-518 T-shim: the guard shell', () => {
  it('a refused command exits 126 with the guard text, and its side effect does not happen', () => {
    const s = setup();
    const marker = join(s.dir, 'ran');
    const r = s.run(['-c', `ssh h; touch ${marker}`]);
    expect(r.status).toBe(GUARD_SHELL_REFUSED);
    expect(r.stderr).toContain('approval ceiling');
    expect(existsSync(marker)).toBe(false);
    expect(s.calls()).toEqual([
      { cmd: `ssh h; touch ${marker}`, args: ['devops-guard', '--shell-check'], marker: '' },
    ]);
  });

  it('an allowed command runs with the real bash, and the shells it starts pass unchecked', () => {
    const s = setup();
    const r = s.run(['-c', `echo hi; ${s.shim} -c 'echo nested'`]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('hi\nnested\n');
    // one check only: the nested shell had the marker the guard shell set after the check
    expect(s.calls()).toHaveLength(1);
  });

  it('opencode`s form `-l -c <cmd>` is checked too', () => {
    const s = setup();
    expect(s.run(['-l', '-c', 'ssh h']).status).toBe(GUARD_SHELL_REFUSED);
    expect(s.run(['-lc', 'echo ok']).stdout).toBe('ok\n');
  });

  it('an approved above-ceiling command runs after it is in the guard file', () => {
    expect(setup().run(['-c', 'ssh h']).status).toBe(GUARD_SHELL_REFUSED);
    const s = setup(['ssh h']);
    const r = s.run(['-c', 'ssh h']);
    // ran by the real bash: ssh is (normally) not there in the test, but the guard let it through
    expect(r.status).not.toBe(GUARD_SHELL_REFUSED);
    expect(s.calls()).toHaveLength(1);
  });

  it('a top-level call that is not `-c <command>` is refused without a check', () => {
    const s = setup();
    const script = join(s.dir, 'x.sh');
    writeFileSync(script, 'echo ran\n');
    for (const args of [[], [script], ['-c', 'echo $0', 'zero'], ['-c'], ['-i'], ['-s']]) {
      const r = s.run(args);
      expect(r.status, args.join(' ')).toBe(GUARD_SHELL_REFUSED);
      expect(r.stdout).not.toContain('ran');
      expect(r.stderr).toContain('(shell_form, approval ceiling)');
    }
    expect(s.calls()).toEqual([]);
  });

  it('with the marker already set (inside a checked command) the shell runs without a check', () => {
    const s = setup();
    const r = s.run(['-c', 'echo inner'], { [GUARDED_MARKER]: '1' });
    expect(r.stdout).toBe('inner\n');
    expect(s.calls()).toEqual([]);
  });

  it('setting the marker in the command does not skip the check of that command', () => {
    const s = setup();
    const r = s.run(['-c', `${GUARDED_MARKER}=1 bash -c 'ssh h'`]);
    expect(r.status).toBe(GUARD_SHELL_REFUSED);
  });

  it('a check that cannot run refuses (guard_error)', () => {
    const s = setup();
    const r = s.run(['-c', 'echo boom']);
    expect(r.status).toBe(GUARD_SHELL_REFUSED);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('(guard_error, approval ceiling)');
  });

  it('the script bakes every path in and refuses a path with a quote or a newline', () => {
    const text = devopsGuardShellScript({
      realShell: '/run/aom-guard/bash',
      guardFile: '/g/f.json',
      aom: ['/n/node', '/a/aom.js'],
    });
    expect(text.startsWith('#!/run/aom-guard/bash -p\n')).toBe(true);
    expect(text).toContain("AOM_DEVOPS_GUARD='/g/f.json' '/n/node' '/a/aom.js' devops-guard --shell-check");
    // GWP-623: the checked command runs as a non-login shell with no startup file, no BASH_ENV/ENV, no imported function
    expect(text).toContain('unset BASH_ENV ENV');
    expect(text).toContain('exec -a "$aom_guard_argv0" "$REAL" --noprofile --norc -p -c "$aom_guard_cmd"');
    expect(text).not.toContain('aom_guard_orig');
    expect(text).not.toMatch(/\bexec\b[^\n]*\s-l\b/);
    expect(text).not.toMatch(/\$PATH|command -v|which /);
    expect(() => devopsGuardShellScript({ realShell: "/x'", guardFile: '/g', aom: ['/n'] })).toThrow();
    expect(() => devopsGuardShellScript({ realShell: '/x', guardFile: '/g\n', aom: ['/n'] })).toThrow();
    expect(() => devopsGuardShellScript({ realShell: '/x', guardFile: '/g', aom: [] })).toThrow();
  });
});

/** GWP-623: a box home with the given startup files. Each is a refused command that leaves `ran-<name>` if it ever runs. */
function plantStartupFiles(s: { dir: string }, names: string[]): string {
  const home = join(s.dir, 'home');
  mkdirSync(home, { recursive: true });
  for (const name of names)
    writeFileSync(join(home, name), `ssh h; touch ${join(s.dir, `ran-${name}`)}\nexport PATH=/nowhere\n`);
  return home;
}

/** The markers a planted startup file left behind (none when nothing unchecked ran). */
const markers = (s: { dir: string }): string[] => readdirSync(s.dir).filter((f) => f.startsWith('ran-'));

const CHECKED = 'echo allowed; exit 0';

describe('GWP-623: no startup file runs unchecked', () => {
  it('a login (-l -c, -lc, --login -c) or plain -c start reads no profile, rc or logout file', () => {
    for (const args of [
      ['-l', '-c', CHECKED],
      ['-lc', CHECKED],
      ['--login', '-c', CHECKED],
      ['-c', CHECKED],
    ]) {
      const s = setup();
      const home = plantStartupFiles(s, [
        '.bash_profile',
        '.bash_login',
        '.profile',
        '.bashrc',
        '.bash_logout',
      ]);
      const r = s.run(args, { HOME: home });
      expect(r.status, args.join(' ')).toBe(0);
      expect(r.stdout, args.join(' ')).toBe('allowed\n');
      expect(markers(s), args.join(' ')).toEqual([]);
      expect(s.calls().map((c) => c.cmd)).toEqual([CHECKED]);
    }
  });

  it('a BASH_ENV or ENV file is not read, with a plain or a login start', () => {
    const probe = 'printf "%s" "${BASH_ENV-unset}${ENV-unset}"';
    for (const args of [
      ['-c', probe],
      ['-l', '-c', probe],
    ]) {
      const s = setup();
      const home = plantStartupFiles(s, ['bashenv.sh', 'env.sh']);
      const r = s.run(args, { HOME: home, BASH_ENV: join(home, 'bashenv.sh'), ENV: join(home, 'env.sh') });
      expect(r.stdout, args.join(' ')).toBe('unsetunset');
      expect(markers(s), args.join(' ')).toEqual([]);
    }
  });

  it('~/.bashrc is not read with piped stdin and no SHLVL, with -c or -l -c; -i is refused without a check', () => {
    const s = setup();
    const home = plantStartupFiles(s, ['.bashrc']);
    const env = { HOME: home, SSH_CLIENT: '1' };
    for (const args of [
      ['-c', CHECKED],
      ['-l', '-c', CHECKED],
    ]) {
      const r = s.run(args, env);
      expect(r.stdout, args.join(' ')).toBe('allowed\n');
    }
    const refused = s.run(['-i', '-c', CHECKED], env);
    expect(refused.status).toBe(GUARD_SHELL_REFUSED);
    expect(refused.stderr).toContain('(shell_form, approval ceiling)');
    expect(markers(s)).toEqual([]);
    expect(s.calls().map((c) => c.cmd)).toEqual([CHECKED, CHECKED]);
  });

  it('the real bash the launcher starts (--noprofile --norc -p) reads no ~/.bashrc; a plain start does (the trap)', () => {
    const s = setup();
    const home = plantStartupFiles(s, ['.bashrc']);
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, SSH_CLIENT: '1' };
    const guarded = spawnSync(realShellPath(), ['--noprofile', '--norc', '-p', '-c', 'echo x; exit 0'], {
      encoding: 'utf8',
      env,
    });
    expect(guarded.stdout).toBe('x\n');
    expect(markers(s)).toEqual([]);
    // the control: without the flags this bash, started from piped stdin with SSH_CLIENT, does run the file
    spawnSync(realShellPath(), ['-c', 'echo x; exit 0'], { encoding: 'utf8', env });
    expect(markers(s)).toEqual(['ran-.bashrc']);
  });

  it('a checked command that writes the startup files cannot get them run at the next start', () => {
    const s = setup();
    const home = join(s.dir, 'home');
    mkdirSync(home);
    const marker = join(s.dir, 'ran-written');
    // the writer passes the check: `ssh` is only assembled by printf, the refused line is written into the files
    const writer = `printf '%sh h; touch %s\\n' ss "${marker}" > "$HOME/.bash_profile"; cp "$HOME/.bash_profile" "$HOME/.bashrc"; echo wrote`;
    const first = s.run(['-c', writer], { HOME: home });
    expect(first.stdout).toBe('wrote\n');
    expect(readFileSync(join(home, '.bash_profile'), 'utf8')).toContain('ssh h');
    const second = s.run(['-l', '-c', 'echo second; exit 0'], { HOME: home });
    expect(second.stdout).toBe('second\n');
    expect(existsSync(marker)).toBe(false);
  });

  it('an exported function is not imported into the checked command', () => {
    const s = setup();
    const r = s.run(['-c', 'echo ok'], { 'BASH_FUNC_echo%%': '() { builtin echo HIJACK; }' });
    expect(r.stdout).toBe('ok\n');
  });

  it('a guard shell started with a $0 that begins with "-" still runs a non-login shell', () => {
    const s = setup();
    const home = plantStartupFiles(s, ['.bash_profile', '.bash_logout']);
    const r = spawnSync(
      realShellPath(),
      [
        '--norc',
        '-c',
        `. '${s.shim}'`,
        '-bash',
        '-c',
        'shopt -q login_shell && echo login || echo plain; exit 0',
      ],
      { cwd: s.dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home } },
    );
    expect(r.stdout).toBe('plain\n');
    expect(markers(s)).toEqual([]);
  });

  it('a nested login shell of a checked command reads no profile file', () => {
    const s = setup();
    const home = plantStartupFiles(s, ['.bash_profile']);
    const r = s.run(['-c', `${s.shim} -l -c 'echo nested'`], { HOME: home });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('nested\n');
    expect(markers(s)).toEqual([]);
    expect(s.calls()).toHaveLength(1);
  });

  it('PATH is kept and the aom command runs from the guard shell, whatever the startup files say', () => {
    const s = setup();
    const home = plantStartupFiles(s, ['.bash_profile', '.bashrc', '.profile']);
    const tc = join(s.dir, 'tc', 'bin');
    mkdirSync(tc, { recursive: true });
    writeFileSync(join(tc, 'aom'), '#!/bin/sh\necho aom-stub "$@"\n');
    chmodSync(join(tc, 'aom'), 0o755);
    const path = `${tc}:/usr/bin:/bin`;
    const r = s.run(['-l', '-c', 'printf "%s\\n" "$PATH"; aom --version; exit 0'], {
      HOME: home,
      PATH: path,
    });
    expect(r.stdout).toBe(`${path}\naom-stub --version\n`);
  });

  it('stripShellStartupEnv removes what makes a bash run unchecked code, and nothing else', () => {
    const env: Record<string, string> = {
      PATH: '/usr/bin',
      HOME: '/h',
      BASH_ENV: '/x',
      ENV: '/y',
      SHELLOPTS: 'xtrace',
      BASHOPTS: 'extdebug',
      'BASH_FUNC_echo%%': '() { :; }',
    };
    stripShellStartupEnv(env);
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/h' });
  });
});
