import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  devopsGuardShellScript,
  GUARD_SHELL_REFUSED,
  GUARDED_MARKER,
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
    expect(text.startsWith('#!/run/aom-guard/bash\n')).toBe(true);
    expect(text).toContain("AOM_DEVOPS_GUARD='/g/f.json' '/n/node' '/a/aom.js' devops-guard --shell-check");
    expect(text).not.toMatch(/\$PATH|command -v|which /);
    expect(() => devopsGuardShellScript({ realShell: "/x'", guardFile: '/g', aom: ['/n'] })).toThrow();
    expect(() => devopsGuardShellScript({ realShell: '/x', guardFile: '/g\n', aom: ['/n'] })).toThrow();
    expect(() => devopsGuardShellScript({ realShell: '/x', guardFile: '/g', aom: [] })).toThrow();
  });
});
