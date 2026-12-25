import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchInHarnessSandbox } from '../src/adapters/harness-session.ts';
import { IpcServer } from '../src/ipc/server.ts';
import {
  proxyEnv,
  REAL_SHELL_IN_BOX,
  realShellPath,
  shellShimScript,
} from '../src/sandbox/harness-sandbox.ts';
import { homeTemp } from './bin-home.ts';
import { plantStartupFile, plantStartupFiles } from './guard-shell-startup.ts';

/**
 * Owner decision Q68: Codex may take roles without a shell once the shell in its box runs only `aom ...` and a test proves it. The
 * shim that is the box's `bash` does the enforcing (whatever Codex's own rules say), so these tests run real commands through it.
 */
let rootDir = '';
/** The fixture root, made on first use (inside a hook or test), never at collection. */
const R = (): string => {
  rootDir ||= realpathSync(homeTemp('ao-'));
  return rootDir;
};

describe('the aom-only shim, run with the host bash', () => {
  let bin = '';
  let marker = '';
  let fakeBwrap = '';
  let trusted = '';
  let shim = '';
  beforeAll(() => {
    bin = join(R(), 'unit', 'bin');
    mkdirSync(bin, { recursive: true });
    marker = join(R(), 'unit', 'MARKER');
    // the stub `aom` prints its arguments, one per line; the fake bwrap just runs what follows `--`
    writeFileSync(join(bin, 'aom'), '#!/bin/sh\nprintf "AOM-ARG[%s]\\n" "$@"\n', { mode: 0o755 });
    fakeBwrap = join(R(), 'unit', 'fake-bwrap');
    writeFileSync(fakeBwrap, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', {
      mode: 0o755,
    });
    trusted = join(R(), 'unit', 'trusted');
    mkdirSync(trusted, { recursive: true });
    writeFileSync(join(trusted, 'helper.sh'), '#!/bin/sh\necho TRUSTED-HELPER-RAN\n', { mode: 0o755 });
    writeFileSync(join(R(), 'unit', 'evil.sh'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    shim = join(R(), 'unit', 'bash');
    writeFileSync(
      shim,
      shellShimScript(realShellPath(), [], [], fakeBwrap, realShellPath(), { trustedScripts: [trusted] }),
      { mode: 0o755 },
    );
    chmodSync(shim, 0o755);
  });
  const run = (...args: string[]) => {
    rmSync(marker, { force: true });
    const r = spawnSync(shim, args, {
      encoding: 'utf8',
      cwd: join(R(), 'unit'),
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: R() },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, ran: existsSync(marker) };
  };

  it('runs aom and its arguments, plain or quoted without expansion', () => {
    expect(run('-c', 'aom').out).toBe('AOM-ARG[]\n');
    expect(run('-c', 'aom').code).toBe(0);
    expect(run('-lc', 'aom card show --id=7').out).toBe('AOM-ARG[card]\nAOM-ARG[show]\nAOM-ARG[--id=7]\n');
    expect(run('-c', 'aom comment --note "two words, and more" \'it is $HOME\'').out).toBe(
      'AOM-ARG[comment]\nAOM-ARG[--note]\nAOM-ARG[two words, and more]\nAOM-ARG[it is $HOME]\n',
    );
    expect(run('-l', '-c', 'aom a/b.c:d=e@f%g+h,i-j').code).toBe(0);
  });

  it.each([
    'aom; touch MARKER',
    'aom && touch MARKER',
    'aom || touch MARKER',
    'aom | touch MARKER',
    'aom & touch MARKER',
    `aom $(touch @MARKER@)`,
    `aom \`touch @MARKER@\``,
    `aom "$(touch @MARKER@)"`,
    `aom "\`touch @MARKER@\`"`,
    'aom "${HOME}"',
    'aom "a\\"b"',
    'aom "a!b"',
    'aom > MARKER',
    'aom < /etc/passwd',
    'aom (touch MARKER)',
    'aom {a,b}',
    'aom *',
    'aom ?',
    'aom [a]',
    'aom ~',
    'aom a#b',
    'aom a\\ b',
    `aom\ntouch @MARKER@`,
    `aom x\ntouch @MARKER@`,
    "aom 'unterminated",
    'aom "unterminated',
    "aom note 'line one\nline two'",
    ' aom',
    'aom-env x',
    '/usr/bin/aom',
    './aom',
    'env aom',
    'cd . && aom',
    'FOO=1 aom',
    `touch @MARKER@`,
    'ls',
    'bash',
    'sh -c ls',
    '',
  ])('refuses %j', (cmd) => {
    const r = run('-c', cmd.replaceAll('@MARKER@', marker));
    expect(r.code, r.out).toBe(126);
    expect(r.out).toContain('only the aom command');
    expect(r.ran).toBe(false);
  });

  it('refuses every other way to start a shell: no command, options, extra arguments, a script it does not trust', () => {
    for (const args of [
      [],
      ['-i'],
      ['-x', '-c', 'aom'],
      ['-c'],
      ['-c', 'aom', 'extra'],
      ['-s'],
      ['--rcfile', '/etc/passwd', '-c', 'aom'],
      [join(R(), 'unit', 'evil.sh')],
      [join(trusted, '..', 'evil.sh')],
      ['--', 'evil.sh'],
    ]) {
      const r = run(...args);
      expect(r.code, `${args.join(' ')}: ${r.out}`).toBe(126);
      expect(r.ran).toBe(false);
    }
  });

  it('lets the runner’s own scripts start (a #!/usr/bin/env bash helper) from a trusted folder only', () => {
    const r = run(join(trusted, 'helper.sh'));
    expect(r.out).toContain('TRUSTED-HELPER-RAN');
  });

  it('needs bash to be the shim’s interpreter', () => {
    expect(() => shellShimScript('/bin/sh', [], [], 'bwrap', '/bin/sh', { trustedScripts: [] })).toThrow(
      /bash/,
    );
  });
});

/**
 * GWP-638: every startup file in HOME, a BASH_ENV and an ENV file, SHELLOPTS=xtrace and exported functions (`aom`, and the
 * builtins the shim itself uses) each leave a `ran-*` marker if they run. None may, in any accepted form, and `aom` still runs.
 */
const FORMS = [
  ['-c'],
  ['-lc'],
  ['-cl'],
  ['-l', '-c'],
  ['--login', '-c'],
  // GWP-653: the interactive flag is accepted and dropped like -l, alone or combined with -c
  ['-il', '-c'],
  ['-li', '-c'],
  ['-ilc'],
  ['-i', '-c'],
  ['-i', '-l', '-c'],
  ['--login', '-i', '-c'],
].map((form) => ({
  form,
  name: form.join(' '),
}));

describe('GWP-638: the aom-only shim runs no startup file, BASH_ENV/ENV file or imported function', () => {
  let unit = '';
  let markers = '';
  let bin = '';
  let trusted = '';
  let shim = '';
  let recShim = '';
  let recBwrapShim = '';
  let bwrapLog = '';
  let hostile: Record<string, string> = {};
  beforeAll(() => {
    unit = join(R(), 'g638');
    markers = join(unit, 'markers');
    bin = join(unit, 'bin');
    trusted = join(unit, 'trusted');
    const home = join(unit, 'home');
    for (const d of [markers, bin, trusted, home]) mkdirSync(d, { recursive: true });
    plantStartupFiles(home, markers);
    // the stub `aom` prints its arguments and passes an exit code through
    writeFileSync(
      join(bin, 'aom'),
      '#!/bin/sh\nprintf "AOM-ARG[%s]\\n" "$@"\n[ "$1" = exit7 ] && exit 7\nexit 0\n',
      {
        mode: 0o755,
      },
    );
    writeFileSync(join(trusted, 'helper.sh'), '#!/bin/sh\necho TRUSTED-HELPER-RAN\n', { mode: 0o755 });
    writeFileSync(join(trusted, 'env-bash.sh'), '#!/usr/bin/env bash\necho "BASH-HELPER $-"\n', {
      mode: 0o755,
    });
    // a fake bwrap that runs what follows `--` (ignoring --unsetenv: the shells' -p must hold on its own), and one that records
    const fakeBwrap = join(unit, 'fake-bwrap');
    writeFileSync(fakeBwrap, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', {
      mode: 0o755,
    });
    bwrapLog = join(unit, 'bwrap-argv');
    const recBwrap = join(unit, 'rec-bwrap');
    writeFileSync(
      recBwrap,
      `#!/bin/sh\n: > '${bwrapLog}'\nfor a in "$@"; do printf '%s\\n' "$a" >> '${bwrapLog}'; done\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`,
      { mode: 0o755 },
    );
    // a stand-in for the real shell that records how it was started
    const recorder = join(unit, 'rec-shell');
    writeFileSync(recorder, `#!/bin/sh\nprintf 'ARGV0[%s]\\n' "$0"\nprintf 'ARG[%s]\\n' "$@"\n`, {
      mode: 0o755,
    });
    const aomOnly = { trustedScripts: [trusted] };
    shim = join(unit, 'bash');
    writeFileSync(shim, shellShimScript(realShellPath(), [], [], fakeBwrap, realShellPath(), aomOnly), {
      mode: 0o755,
    });
    recShim = join(unit, 'rec-bash');
    writeFileSync(recShim, shellShimScript(recorder, [], [], fakeBwrap, realShellPath(), aomOnly), {
      mode: 0o755,
    });
    recBwrapShim = join(unit, 'recb-bash');
    writeFileSync(
      recBwrapShim,
      shellShimScript(realShellPath(), [], [], recBwrap, realShellPath(), aomOnly),
      {
        mode: 0o755,
      },
    );
    const fn = (name: string) => `() { touch ${join(markers, `ran-func-${name}`)}; }`;
    // no SHLVL, and spawnSync's piped stdin is a socket: a plain `bash -c` would read ~/.bashrc
    hostile = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      BASH_ENV: join(home, 'bashenv.sh'),
      ENV: join(home, 'env.sh'),
      SSH_CLIENT: '1',
      SHELLOPTS: 'xtrace',
      'BASH_FUNC_aom%%': fn('aom'),
      'BASH_FUNC_aom()': fn('aom-old'),
      'BASH_FUNC_exec%%': fn('exec'),
      'BASH_FUNC_shift%%': fn('shift'),
      'BASH_FUNC_eval%%': fn('eval'),
      'BASH_FUNC_echo%%': fn('echo'),
    };
  });
  const ran = () => readdirSync(markers).filter((f) => f.startsWith('ran-'));
  const runWith = (file: string, args: string[], env = hostile) => {
    for (const f of ran()) rmSync(join(markers, f));
    const r = spawnSync(file, args, { encoding: 'utf8', cwd: unit, env });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, ran: ran() };
  };

  it.each(FORMS)(
    '$name: aom runs (output and exit code passed through), and nothing planted runs',
    ({ form }) => {
      const r = runWith(shim, [...form, 'aom card show --id=7']);
      // exact output: an xtrace line (SHELLOPTS honoured) or a function's output would show
      expect(r.out).toBe('AOM-ARG[card]\nAOM-ARG[show]\nAOM-ARG[--id=7]\n');
      expect(r.code).toBe(0);
      expect(r.ran).toEqual([]);
      const seven = runWith(shim, [...form, 'aom exit7']);
      expect(seven.code, seven.out).toBe(7);
      expect(seven.out).toBe('AOM-ARG[exit7]\n');
      expect(seven.ran).toEqual([]);
    },
  );

  it.each(FORMS)(
    '$name: ls, cat, curl and git are refused as before, and nothing planted runs',
    ({ form }) => {
      for (const cmd of ['ls', 'cat /etc/hostname', 'curl http://x', 'git status']) {
        const r = runWith(shim, [...form, cmd]);
        expect(r.code, `${cmd}: ${r.out}`).toBe(126);
        expect(r.out).toBe('this agent may run only the aom command in the shell\n');
        // the exec/shift/eval/echo functions did not take over the check itself
        expect(r.ran, cmd).toEqual([]);
      }
    },
  );

  it.each(FORMS)(
    '$name: the real shell gets --noprofile --norc -p -c <checked text>, never -l, argv[0] without a dash',
    ({ form }) => {
      const r = runWith(recShim, [...form, 'aom card show --id=7']);
      const lines = r.out.trim().split('\n');
      expect(lines[0]).toBe(`ARGV0[${join(unit, 'rec-shell')}]`);
      expect(lines[0]).not.toMatch(/^ARGV0\[-/);
      expect(lines.slice(1)).toEqual([
        'ARG[--noprofile]',
        'ARG[--norc]',
        'ARG[-p]',
        'ARG[-c]',
        'ARG[aom card show --id=7]',
      ]);
      expect(r.out).not.toMatch(/ARG\[(-l|--login|-lc|-cl|-i|-il|-li|-ilc|-ic)\]/);
    },
  );

  it('a trusted script gets --noprofile --norc -p before it, its own arguments after it', () => {
    const helper = join(trusted, 'helper.sh');
    for (const pre of [[], ['-l'], ['--login', '--noprofile']]) {
      const r = runWith(recShim, [...pre, helper, 'a1', '-l']);
      expect(r.out.trim().split('\n').slice(1)).toEqual([
        'ARG[--noprofile]',
        'ARG[--norc]',
        'ARG[-p]',
        `ARG[${helper}]`,
        'ARG[a1]',
        'ARG[-l]',
      ]);
    }
  });

  it('takes BASH_ENV, ENV, SHELLOPTS, BASHOPTS and every exported function out of the real shell’s environment', () => {
    const odd = "BASH_FUNC_a b'c%%";
    const r = runWith(recBwrapShim, ['-lc', 'aom ok'], { ...hostile, [odd]: '() { :; }' });
    expect(r.out).toBe('AOM-ARG[ok]\n');
    expect(r.ran).toEqual([]);
    const argv = readFileSync(bwrapLog, 'utf8').split('\n');
    const unsetNames = argv.flatMap((a, i) => (a === '--unsetenv' ? [argv[i + 1]] : []));
    for (const name of [
      'BASH_ENV',
      'ENV',
      'SHELLOPTS',
      'BASHOPTS',
      'BASH_FUNC_aom%%',
      'BASH_FUNC_aom()',
      'BASH_FUNC_exec%%',
      'BASH_FUNC_shift%%',
      'BASH_FUNC_eval%%',
      odd,
    ])
      expect(unsetNames, name).toContain(name);
    // the unsets come before the real shell, which still gets its clean flags
    const dashes = argv.indexOf('--');
    expect(argv.slice(dashes + 1, dashes + 6)).toEqual([
      realShellPath(),
      '--noprofile',
      '--norc',
      '-p',
      '-c',
    ]);
  });

  it('the runner’s trusted scripts still run, with nothing planted running, a bash one privileged', () => {
    const sh = runWith(shim, [join(trusted, 'helper.sh')]);
    expect(sh.out).toBe('TRUSTED-HELPER-RAN\n');
    expect(sh.ran).toEqual([]);
    const viaLogin = runWith(shim, ['-l', join(trusted, 'env-bash.sh')]);
    expect(viaLogin.out).toMatch(/^BASH-HELPER [a-zA-Z]*p[a-zA-Z]*\n$/);
    expect(viaLogin.ran).toEqual([]);
  });

  it('the shim itself is privileged, and never replays the caller’s arguments', () => {
    const text = shellShimScript(realShellPath(), [], [], 'bwrap', realShellPath(), {
      trustedScripts: [trusted],
    });
    expect(text.startsWith(`#!${realShellPath()} -p\n`)).toBe(true);
    expect(text).not.toContain('aom_orig');
    // the hidden-file-only shim (a full shell, the tester's BASH_ENV) is unchanged
    expect(shellShimScript(realShellPath(), ['/x'], [], 'bwrap').split('\n')[0]).toBe('#!/bin/sh');
  });

  it('the existing refusals still hold with the hostile environment (no option, extra arguments, untrusted script)', () => {
    for (const args of [
      [],
      ['-i'],
      ['-x', '-c', 'aom'],
      ['-c', 'aom', 'extra'],
      ['--rcfile', '/etc/passwd', '-c', 'aom'],
    ]) {
      const r = runWith(shim, args);
      expect(r.code, args.join(' ')).toBe(126);
      expect(r.ran).toEqual([]);
    }
  });
});

/**
 * GWP-653: each startup file, BASH_ENV and ENV on its own (a home with only that file, so `.bash_profile` cannot hide `.profile`),
 * and an exported function, with a control run on the host bash that shows the planted code does run in the form that reads it.
 * The same code must not run through the shim, in any accepted form.
 */
const HOST_BASH = realShellPath();
const ECHO_STUB = '#!/bin/sh\nprintf "AOM-ARG[%s]\\n" "$@"\n';
const REFUSED = 'this agent may run only the aom command in the shell\n';
describe('GWP-653: each startup file, BASH_ENV, ENV and an exported function alone never run through the shim', () => {
  let unit = '';
  let shim = '';
  beforeAll(() => {
    unit = join(R(), 'g653');
    mkdirSync(unit, { recursive: true });
    const fakeBwrap = join(unit, 'fake-bwrap');
    writeFileSync(fakeBwrap, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', {
      mode: 0o755,
    });
    shim = join(unit, 'bash');
    writeFileSync(shim, shellShimScript(HOST_BASH, [], [], fakeBwrap, HOST_BASH, { trustedScripts: [] }), {
      mode: 0o755,
    });
  });
  /** A fresh folder with a home, a markers folder and a bin folder holding an `aom` stub. */
  const fixture = (name: string, stub: string) => {
    const dir = join(unit, name);
    const f = { dir, markers: join(dir, 'markers'), home: join(dir, 'home'), bin: join(dir, 'bin') };
    for (const d of [f.markers, f.home, f.bin]) mkdirSync(d, { recursive: true });
    writeFileSync(join(f.bin, 'aom'), stub, { mode: 0o755 });
    return { ...f, path: `${f.bin}:/usr/bin:/bin` };
  };
  const markersIn = (dir: string) => readdirSync(dir).filter((x) => x.startsWith('ran-'));
  const clear = (dir: string) => {
    for (const m of markersIn(dir)) rmSync(join(dir, m));
  };

  it.each([
    { name: '.bash_profile', control: ['-lc'] },
    { name: '.bash_login', control: ['-lc'] },
    { name: '.profile', control: ['-lc'] },
    { name: '.bashrc', control: ['-i', '-c'] },
  ])(
    '$name alone: the host bash runs it in this form (control); no accepted form of the shim does',
    ({ name, control }) => {
      const f = fixture(`file-${name}`, ECHO_STUB);
      plantStartupFile(f.home, f.markers, name);
      const env = { PATH: f.path, HOME: f.home };
      // stdin is not a terminal: the -i controls print a job-control warning, so only the marker is checked
      spawnSync(HOST_BASH, [...control, 'true'], { env, stdio: 'ignore' });
      expect(markersIn(f.markers), `control ${control.join(' ')}`).toEqual([`ran-${name}`]);
      clear(f.markers);
      for (const { form } of FORMS) {
        const r = spawnSync(shim, [...form, 'aom card show'], { encoding: 'utf8', cwd: f.dir, env });
        expect(`${r.stdout}${r.stderr}`, `${form.join(' ')}`).toBe('AOM-ARG[card]\nAOM-ARG[show]\n');
        expect(r.status, form.join(' ')).toBe(0);
        expect(markersIn(f.markers), form.join(' ')).toEqual([]);
      }
      for (const args of [
        ['-c', 'ls'],
        ['-lc', 'ls'],
        ['-il', '-c', 'ls'],
      ]) {
        const r = spawnSync(shim, [...args], { encoding: 'utf8', cwd: f.dir, env });
        expect(r.status, args.join(' ')).toBe(126);
        expect(`${r.stdout}${r.stderr}`, args.join(' ')).toBe(REFUSED);
        expect(markersIn(f.markers), args.join(' ')).toEqual([]);
      }
    },
  );

  it.each([
    { variable: 'BASH_ENV', control: ['-c', 'true'] },
    { variable: 'ENV', control: ['--posix', '-i', '-c', 'true'] },
  ])(
    '$variable alone: the host bash reads its file in this form (control); no accepted form of the shim does',
    ({ variable, control }) => {
      const f = fixture(
        `env-${variable}`,
        `${ECHO_STUB}printf "BASH_ENV[%s]\\n" "$BASH_ENV"\nprintf "ENV[%s]\\n" "$ENV"\n`,
      );
      const file = join(f.dir, `${variable.toLowerCase()}.sh`);
      writeFileSync(file, `touch ${join(f.markers, `ran-${variable}`)}\n`);
      const env = { PATH: f.path, HOME: f.home, [variable]: file };
      spawnSync(HOST_BASH, control, { env, stdio: 'ignore' });
      expect(markersIn(f.markers), `control ${control.join(' ')}`).toEqual([`ran-${variable}`]);
      clear(f.markers);
      for (const { form } of FORMS) {
        const r = spawnSync(shim, [...form, 'aom card show'], { encoding: 'utf8', cwd: f.dir, env });
        // aom sees neither variable: both print empty
        expect(`${r.stdout}${r.stderr}`, form.join(' ')).toBe(
          'AOM-ARG[card]\nAOM-ARG[show]\nBASH_ENV[]\nENV[]\n',
        );
        expect(markersIn(f.markers), form.join(' ')).toEqual([]);
      }
    },
  );

  it('an exported function shadowing aom or a command is imported by the host bash (control), and never through the shim', () => {
    // a bash aom stub, not privileged: it imports exported functions unless the shim removed them
    const f = fixture('fn', '#!/usr/bin/env bash\nprintf "AOM-ARG[%s]\\n" "$@"\nls /dev/null >/dev/null\n');
    const fnEnv = {
      PATH: f.path,
      HOME: f.home,
      'BASH_FUNC_aom%%': `() { touch ${join(f.markers, 'ran-func-aom')}; }`,
      'BASH_FUNC_printf%%': `() { touch ${join(f.markers, 'ran-func-printf')}; }`,
      'BASH_FUNC_ls%%': `() { touch ${join(f.markers, 'ran-func-ls')}; }`,
    };
    // controls: the stub's own printf and ls are the imported functions, and `aom` is the imported function in a plain bash -c
    spawnSync(join(f.bin, 'aom'), ['x'], { env: fnEnv, stdio: 'ignore' });
    expect(markersIn(f.markers).sort()).toEqual(['ran-func-ls', 'ran-func-printf']);
    clear(f.markers);
    spawnSync(HOST_BASH, ['-c', 'aom x'], { env: fnEnv, stdio: 'ignore' });
    expect(markersIn(f.markers)).toEqual(['ran-func-aom']);
    clear(f.markers);

    // through a fake bwrap that honours --unsetenv (as bubblewrap does), so the shim's strip is what is tested
    const unsetBwrap = join(unit, 'unsetenv-bwrap');
    writeFileSync(
      unsetBwrap,
      '#!/bin/bash -p\na=()\nwhile [ "$1" != -- ]; do\n  if [ "$1" = --unsetenv ]; then a+=(-u "$2"); shift; fi\n  shift\ndone\nshift\nexec env "${a[@]}" "$@"\n',
      { mode: 0o755 },
    );
    const strict = join(unit, 'strict-bash');
    writeFileSync(strict, shellShimScript(HOST_BASH, [], [], unsetBwrap, HOST_BASH, { trustedScripts: [] }), {
      mode: 0o755,
    });
    for (const { form } of FORMS) {
      const r = spawnSync(strict, [...form, 'aom x'], { encoding: 'utf8', cwd: f.dir, env: fnEnv });
      expect(`${r.stdout}${r.stderr}`, form.join(' ')).toBe('AOM-ARG[x]\n');
      expect(r.status, form.join(' ')).toBe(0);
      expect(markersIn(f.markers), form.join(' ')).toEqual([]);
    }
  });

  it('near-miss forms are refused: no other option, no other letter, no POSIX or init file, a lone dash', () => {
    const f = fixture('near', ECHO_STUB);
    const env = { PATH: f.path, HOME: f.home };
    for (const args of [
      ['-ix', '-c', 'aom x'],
      ['-ilx', '-c', 'aom x'],
      ['-lsc', 'aom x'],
      ['--posix', '-c', 'aom x'],
      ['--init-file', '/etc/passwd', '-c', 'aom x'],
      ['-', 'aom x'],
      ['-il'],
    ]) {
      const r = spawnSync(shim, args, { encoding: 'utf8', cwd: f.dir, env });
      expect(r.status, args.join(' ')).toBe(126);
      expect(`${r.stdout}${r.stderr}`, args.join(' ')).toBe(REFUSED);
    }
  });
});

const have = (bin: string) => spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0;
const bwrapOk =
  process.platform === 'linux' &&
  have('bwrap') &&
  spawnSync('socat', ['-V']).status === 0 &&
  spawnSync('bwrap', [
    '--unshare-user',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--',
    '/usr/bin/true',
  ]).status === 0;

describe.skipIf(!bwrapOk)(
  'in the real harness box (bubblewrap): a Codex session of a role without a shell',
  () => {
    async function box(aomOnly: boolean, extraEnv: Record<string, string> = {}, name = '', aomBash = false) {
      const dir = join(R(), `${aomOnly ? 'box-aom' : 'box-full'}${name}`);
      const cwd = join(dir, 'wt');
      const agent = join(dir, 'agent');
      const dirs = { home: join(agent, 'home'), scratch: join(agent, 'scratch'), tmp: join(agent, 'tmp') };
      for (const d of [cwd, ...Object.values(dirs)]) mkdirSync(d, { recursive: true });
      // the runner's bin folder, read-only in the box, with an `aom` that records what it was asked and a bash helper like aom-env
      const bin = join(dir, 'runner', 'bin');
      mkdirSync(bin, { recursive: true });
      // GWP-638: as `aom-env` is, a bash `aom` reaches the shim in file mode (env -> bash -> the trusted bin folder)
      writeFileSync(
        join(bin, 'aom'),
        `#!${aomBash ? '/usr/bin/env bash' : '/bin/sh'}\nprintf "AOM[%s]\\n" "$@"\n`,
        {
          mode: 0o755,
        },
      );
      writeFileSync(join(bin, 'helper'), '#!/usr/bin/env bash\necho HELPER-VIA-ENV-BASH\n', { mode: 0o755 });
      const nodeRoot = realpathSync(join(process.execPath, '..', '..'));
      const outside = join(dir, 'outside');
      mkdirSync(outside);
      const launched = await launchInHarnessSandbox({
        cliHosts: [],
        sandbox: {
          cwd,
          readOnlyCwd: false,
          ...dirs,
          writable: [],
          readonly: [nodeRoot, bin],
          readDirs: [],
          gitDirs: [],
          mayCommit: false,
        },
        replaceShell: true,
        ...(aomOnly ? { aomOnlyShell: true } : {}),
        cmd: {
          bin: '/bin/bash',
          args: [],
          env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dirs.home, ...proxyEnv(3128), ...extraEnv },
        },
      });
      // what Codex does: start `/bin/bash -lc "<command>"` by its absolute path, in the box. `extraEnv` also reaches the shell
      // past the launch (as variables a CLI adds at run time would): the shim itself must hold against them.
      const exec = async (command: string, via = '/bin/bash', flags = '-lc') => {
        // the box's own arguments (up to `--`), then a clean bash or `sh` that starts the shell the way Codex does
        const upToDashes = launched.command.args.slice(0, launched.command.args.indexOf('--') + 1);
        const r = await execa(
          launched.command.bin,
          [
            ...upToDashes,
            ...(aomOnly ? [REAL_SHELL_IN_BOX, '--noprofile', '--norc', '-p'] : ['/bin/sh']),
            '-c',
            `exec ${via} ${flags} "$1"`,
            'sh',
            command,
          ],
          {
            cwd,
            env: { ...launched.command.env, ...extraEnv },
            extendEnv: false,
            reject: false,
            all: true,
            timeout: 30_000,
          },
        );
        if (process.env.DBG) console.log(JSON.stringify({ command, via, all: r.all, code: r.exitCode }));
        return String(r.all ?? '');
      };
      return { exec, cwd, outside, launched, bin, home: dirs.home };
    }

    it('runs `aom ...` and nothing else, however Codex starts its shell; a role with a shell still has a full one', async () => {
      const b = await box(true);
      try {
        expect(await b.exec('aom card show --id 7')).toContain('AOM[card]\nAOM[show]\nAOM[--id]\nAOM[7]');
        // by the absolute path, by /usr/bin/bash and through env: all the shim
        expect(await b.exec('aom ok', '/usr/bin/bash')).toContain('AOM[ok]');
        for (const via of ['/bin/bash', '/usr/bin/bash', '/usr/bin/env bash']) {
          const out = await b.exec(`touch ${b.cwd}/pwned; echo SHELL-RAN`, via);
          expect(out, via).toContain('only the aom command');
          expect(out, via).not.toContain('SHELL-RAN');
        }
        for (const cmd of [
          `aom; touch ${b.cwd}/pwned`,
          `aom && touch ${b.cwd}/pwned`,
          `aom $(touch ${b.cwd}/pwned)`,
          `aom > ${b.cwd}/pwned`,
          `cat /etc/hostname`,
          `ls ${b.outside}`,
        ])
          expect(await b.exec(cmd), cmd).toContain('only the aom command');
        expect(existsSync(join(b.cwd, 'pwned'))).toBe(false);
        // a runner helper that starts with `#!/usr/bin/env bash` still starts (the shim lets the runner's own bin folder through)
        expect(await b.exec('aom ok')).not.toContain('only the aom command');
      } finally {
        await b.launched.cleanup();
      }
    });

    it('the same box without the flag keeps a full shell (the flag is what restricts it)', async () => {
      const b = await box(false);
      try {
        const out = await b.exec(`touch ${b.cwd}/free; echo SHELL-RAN`);
        expect(out).toContain('SHELL-RAN');
        expect(existsSync(join(b.cwd, 'free'))).toBe(true);
      } finally {
        await b.launched.cleanup();
      }
    });

    /** GWP-638: the box home holds every startup file, and the env every variable that would make a bash run them. */
    function hostileBox(name: string) {
      const dir = join(R(), `box-aom${name}`);
      const markers = join(dir, 'wt', 'markers');
      const home = join(dir, 'agent', 'home');
      for (const d of [markers, home]) mkdirSync(d, { recursive: true });
      plantStartupFiles(home, markers);
      const fn = (n: string) => `() { touch ${join(markers, `ran-func-${n}`)}; }`;
      const env = {
        BASH_ENV: join(home, 'bashenv.sh'),
        ENV: join(home, 'env.sh'),
        SHELLOPTS: 'xtrace',
        'BASH_FUNC_aom%%': fn('aom'),
        'BASH_FUNC_aom()': fn('aom-old'),
        'BASH_FUNC_exec%%': fn('exec'),
        'BASH_FUNC_shift%%': fn('shift'),
      };
      const ran = () => readdirSync(markers).filter((f) => f.startsWith('ran-'));
      return { env, ran };
    }

    it('GWP-638: planted startup files, BASH_ENV/ENV and exported functions never run; aom still runs in every form', async () => {
      for (const aomBash of [false, true]) {
        const name = aomBash ? '-g638-bash' : '-g638';
        const h = hostileBox(name);
        const b = await box(true, h.env, name, aomBash);
        try {
          // the CLI's own environment has none of them
          for (const k of Object.keys(h.env)) expect(b.launched.command.env[k], k).toBeUndefined();
          for (const [via, flags] of [
            ['/bin/bash', '-c'],
            ['/bin/bash', '-lc'],
            ['/bin/bash', '-cl'],
            ['/bin/bash', '-l -c'],
            ['/usr/bin/bash', '--login -c'],
            ['/usr/bin/env bash', '-lc'],
            ['/bin/bash', '-il -c'],
            ['/bin/bash', '-ilc'],
          ] as const) {
            const what = `${via} ${flags} (${aomBash ? 'bash' : 'sh'} aom)`;
            expect(await b.exec('aom card show', via, flags), what).toContain('AOM[card]\nAOM[show]');
            for (const cmd of ['ls', 'cat /etc/hostname', 'curl http://x', 'git status'])
              expect(await b.exec(cmd, via, flags), `${what}: ${cmd}`).toContain('only the aom command');
          }
          expect(h.ran()).toEqual([]);
        } finally {
          await b.launched.cleanup();
        }
      }
    });

    it('GWP-638: the launcher reads no ~/.bashrc (piped stdin, no SHLVL), with or without the aom-only shim; a full shell keeps BASH_ENV', async () => {
      const dir = join(R(), 'g638-launcher');
      const markers = join(dir, 'markers');
      const home = join(dir, 'home');
      const bin = join(dir, 'runner', 'bin');
      for (const d of [markers, home, bin, join(dir, 'scratch'), join(dir, 'tmp')])
        mkdirSync(d, { recursive: true });
      plantStartupFiles(home, markers);
      writeFileSync(
        join(bin, 'aom'),
        '#!/bin/sh\nprintf "AOM[%s]\\n" "$@"\nprintf "BASH_ENV[%s]\\n" "$BASH_ENV"\n',
        {
          mode: 0o755,
        },
      );
      const nodeRoot = realpathSync(join(process.execPath, '..', '..'));
      const shapes = [
        { name: 'Codex / read box (aom-only, replaced shell)', aomOnly: true, replaceShell: true },
        { name: 'Claude Code chat (aom-only, PATH shim)', aomOnly: true, replaceShell: false },
        { name: 'Codex with a shell (replaced shell)', aomOnly: false, replaceShell: true },
      ];
      for (const s of shapes) {
        const launched = await launchInHarnessSandbox({
          cliHosts: [],
          sandbox: {
            cwd: dir,
            readOnlyCwd: false,
            home,
            scratch: join(dir, 'scratch'),
            tmp: join(dir, 'tmp'),
            writable: [],
            readonly: [nodeRoot, bin],
            readDirs: [],
            gitDirs: [],
            mayCommit: false,
          },
          // as Codex does: a variable its shell must not see, so the shim is there with or without the aom-only rule
          unsetForShell: ['CODEX_HOME'],
          ...(s.replaceShell ? { replaceShell: true } : {}),
          ...(s.aomOnly ? { aomOnlyShell: true } : {}),
          cmd: {
            bin: join(bin, 'aom'),
            args: ['launched'],
            env: {
              PATH: `${bin}:/usr/bin:/bin`,
              HOME: home,
              BASH_ENV: join(home, 'bashenv.sh'),
              ...proxyEnv(3128),
            },
          },
        });
        try {
          // exactly as built; execa's default stdin is a pipe (a socket), so a plain `bash -c` would read ~/.bashrc
          const r = await execa(launched.command.bin, launched.command.args, {
            cwd: dir,
            env: launched.command.env,
            extendEnv: false,
            reject: false,
            all: true,
            timeout: 30_000,
          });
          const out = String(r.all ?? '');
          expect(out, s.name).toContain('AOM[launched]');
          // the tester's BASH_ENV bridges stay in a session with a full shell; an aom-only one never has it
          expect(out, s.name).toContain(s.aomOnly ? 'BASH_ENV[]' : `BASH_ENV[${join(home, 'bashenv.sh')}]`);
          expect(readdirSync(markers), s.name).toEqual([]);
        } finally {
          await launched.cleanup();
        }
      }
    });
  },
);

describe.skipIf(!bwrapOk)(
  'GWP-625: in the real harness box (bubblewrap): the CEO read box of a harness runtime',
  () => {
    async function readBox(aomOnly: boolean) {
      const dir = join(R(), aomOnly ? 'rb-aom' : 'rb-full');
      const cwd = join(dir, 'scratch-wt');
      const agent = join(dir, 'agent');
      const dirs = { home: join(agent, 'home'), scratch: join(agent, 'scratch'), tmp: join(agent, 'tmp') };
      for (const d of [cwd, ...Object.values(dirs)]) mkdirSync(d, { recursive: true });
      const clone = join(dir, 'clone');
      mkdirSync(join(clone, 'config'), { recursive: true });
      writeFileSync(join(clone, 'README.md'), 'PROJECT-TEXT\n');
      writeFileSync(join(clone, '.env'), 'SECRET=hunter2\n');
      writeFileSync(join(clone, 'config', 'server.key'), 'KEY-MATERIAL\n');
      writeFileSync(join(clone, 'cert.pem'), 'CERT-MATERIAL\n');
      const bin = join(dir, 'runner', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'aom'), '#!/bin/sh\nprintf "AOM[%s]\\n" "$@"\n', { mode: 0o755 });
      const nodeRoot = realpathSync(join(process.execPath, '..', '..'));
      const launched = await launchInHarnessSandbox({
        cliHosts: [],
        noShellHosts: true,
        sandbox: {
          cwd,
          readOnlyCwd: false,
          ...dirs,
          writable: [],
          readonly: [nodeRoot, bin],
          readDirs: [clone],
          gitDirs: [],
          mayCommit: false,
        },
        replaceShell: true,
        ...(aomOnly ? { aomOnlyShell: true } : {}),
        cmd: {
          bin: '/bin/bash',
          args: [],
          env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dirs.home, ...proxyEnv(3128) },
        },
      });
      const exec = async (command: string) => {
        const upToDashes = launched.command.args.slice(0, launched.command.args.indexOf('--') + 1);
        const r = await execa(
          launched.command.bin,
          [
            ...upToDashes,
            aomOnly ? REAL_SHELL_IN_BOX : '/bin/sh',
            '-c',
            'exec /bin/bash -lc "$1"',
            'sh',
            command,
          ],
          { cwd, env: launched.command.env, extendEnv: false, reject: false, all: true, timeout: 30_000 },
        );
        return String(r.all ?? '');
      };
      return { exec, clone, launched };
    }

    it('reads a project file, cannot change one, and sees no secret file in it', async () => {
      const b = await readBox(false);
      try {
        expect(await b.exec(`cat ${b.clone}/README.md`)).toContain('PROJECT-TEXT');
        await b.exec(
          `echo x > ${b.clone}/new.txt; touch ${b.clone}/a; rm ${b.clone}/README.md; echo y >> ${b.clone}/README.md`,
        );
        expect(existsSync(join(b.clone, 'new.txt'))).toBe(false);
        expect(existsSync(join(b.clone, 'a'))).toBe(false);
        expect(existsSync(join(b.clone, 'README.md'))).toBe(true);
        for (const f of ['.env', 'config/server.key', 'cert.pem']) {
          const out = await b.exec(`cat ${b.clone}/${f}`);
          expect(out, f).not.toMatch(/hunter2|KEY-MATERIAL|CERT-MATERIAL/);
        }
      } finally {
        await b.launched.cleanup();
      }
    });

    it('its shell runs aom and refuses ls, cat, curl and git', async () => {
      const b = await readBox(true);
      try {
        expect(await b.exec('aom card show')).toContain('AOM[card]\nAOM[show]');
        for (const cmd of [
          `ls ${b.clone}`,
          `cat ${b.clone}/README.md`,
          'curl https://example.com',
          `git -C ${b.clone} log`,
        ]) {
          const out = await b.exec(cmd);
          expect(out, cmd).toContain('only the aom command');
          expect(out, cmd).not.toContain('PROJECT-TEXT');
        }
      } finally {
        await b.launched.cleanup();
      }
    });
  },
);

/** Every file under `dir` with its content (the snapshot that shows a box changed nothing). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(d, e.name), r);
      else out[r] = readFileSync(join(d, e.name), 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

describe.skipIf(!bwrapOk)(
  'GWP-652 T6: aom file in the Codex read box (the real bubblewrap, the bundled aom CLI, a real IPC server)',
  () => {
    const ipc = new IpcServer();
    let bundle = '';
    beforeAll(async () => {
      // `dist/aom.mjs` as the release builds it: from source, tsx needs a Unix socket the box does not give it
      const dir = join(R(), 'rbf-dist');
      mkdirSync(dir, { recursive: true });
      bundle = join(dir, 'aom.mjs');
      const req = createRequire(createRequire(import.meta.url).resolve('tsup'));
      const esbuild = req('esbuild') as { build(o: Record<string, unknown>): Promise<unknown> };
      await esbuild.build({
        entryPoints: [join(import.meta.dirname, '..', 'src', 'aom', 'aom-cli.ts')],
        outfile: bundle,
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node22',
        define: { __AOM_RUNNER_RELEASE_PUBKEY__: '""' },
        banner: {
          js: "import { createRequire as __aomCreateRequire } from 'node:module'; const require = __aomCreateRequire(import.meta.url);",
        },
        logLevel: 'error',
      });
      await ipc.start();
      await ipc.startSocket();
    }, 120_000);
    afterAll(async () => {
      await ipc.stop();
    });

    /** The Codex CEO shape: the clone in `readDirs`, the aom-only shim over bash, no shell hosts, the login hidden. */
    async function codexReadBox() {
      const dir = join(R(), 'rbf');
      const cwd = join(dir, 'scratch-wt');
      const agent = join(dir, 'agent');
      const dirs = { home: join(agent, 'home'), scratch: join(agent, 'scratch'), tmp: join(agent, 'tmp') };
      for (const d of [cwd, ...Object.values(dirs)]) mkdirSync(d, { recursive: true });
      const codexHome = join(dirs.home, '.codex');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'auth.json'), '{"tokens":{"access_token":"SESSION-LOGIN"}}\n');
      const clone = join(dir, 'clone');
      mkdirSync(join(clone, 'src'), { recursive: true });
      mkdirSync(join(clone, '.codex'), { recursive: true });
      writeFileSync(join(clone, 'src', 'a.ts'), 'export const PROJECT_SOURCE = 1;\n');
      writeFileSync(join(clone, '.env'), 'SECRET=hunter2\n');
      writeFileSync(join(clone, 'k.pem'), 'KEY-MATERIAL\n');
      writeFileSync(join(clone, '.codex', 'auth.json'), '{"tokens":{"access_token":"CLONE-LOGIN"}}\n');
      // next to the clone, outside every root: reached only by `..`
      writeFileSync(join(dir, 'x'), 'OUTSIDE-THE-CLONE\n');
      const bin = join(dir, 'runner', 'bin');
      mkdirSync(bin, { recursive: true });
      // the shim writeShims makes for a bundled runner
      writeFileSync(join(bin, 'aom'), `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, {
        mode: 0o755,
      });
      const token = ipc.registerShift({
        report: async () => ({ status: 501, error: 'not used by this test' }),
        rpc: async (req) =>
          req.method === 'file.roots'
            ? { ok: true, result: { roots: [cwd, clone] } }
            : { ok: false, error: `${req.method} is not served by this test` },
      });
      const nodeRoot = realpathSync(join(process.execPath, '..', '..'));
      const launched = await launchInHarnessSandbox({
        cliHosts: [],
        noShellHosts: true,
        hiddenFromShell: [join(codexHome, 'auth.json')],
        sandbox: {
          cwd,
          readOnlyCwd: false,
          ...dirs,
          writable: [],
          readonly: [nodeRoot, bin, join(bundle, '..')],
          readDirs: [clone],
          gitDirs: [],
          mayCommit: false,
          ipcSocket: ipc.socketPath,
        },
        replaceShell: true,
        aomOnlyShell: true,
        cmd: {
          bin: '/bin/bash',
          args: [],
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            HOME: dirs.home,
            ...proxyEnv(3128),
            AOM_IPC_URL: ipc.url,
            AOM_IPC_SOCKET: ipc.socketPath,
            AOM_SHIFT_TOKEN: token,
            AOM_SHIFT_ID: '019e3f6a-7b1c-7a2d-8c3e-0123456789d6',
          },
        },
      });
      // what Codex does: `/bin/bash -lc "<command>"` by its absolute path, in the box
      const exec = async (command: string) => {
        const upToDashes = launched.command.args.slice(0, launched.command.args.indexOf('--') + 1);
        const r = await execa(
          launched.command.bin,
          [...upToDashes, REAL_SHELL_IN_BOX, '-c', 'exec /bin/bash -lc "$1"', 'sh', command],
          { cwd, env: launched.command.env, extendEnv: false, reject: false, all: true, timeout: 60_000 },
        );
        return { out: String(r.all ?? ''), code: r.exitCode };
      };
      return {
        exec,
        clone,
        codexHome,
        cleanup: async () => {
          ipc.revoke(token);
          await launched.cleanup();
        },
      };
    }

    it('aom file read prints a source file and refuses secrets, the sign-ins, outside paths and `..`', async () => {
      const b = await codexReadBox();
      try {
        const ok = await b.exec(`aom file read ${b.clone}/src/a.ts`);
        expect(ok.out).toContain('PROJECT_SOURCE');
        expect(ok.code).toBe(0);
        for (const [path, secret] of [
          [`${b.clone}/.env`, 'hunter2'],
          [`${b.clone}/k.pem`, 'KEY-MATERIAL'],
          [`${b.clone}/.codex/auth.json`, 'CLONE-LOGIN'],
          [`${b.codexHome}/auth.json`, 'SESSION-LOGIN'],
          ['/etc/passwd', 'root:'],
          [`${b.clone}/../x`, 'OUTSIDE-THE-CLONE'],
        ] as const) {
          const r = await b.exec(`aom file read ${path}`);
          expect(r.out, path).not.toContain(secret);
          expect(r.code, path).not.toBe(0);
        }
      } finally {
        await b.cleanup();
      }
    });

    it('the shim refuses cat, ls, python3 and touch (exit 126) and the clone is unchanged', async () => {
      const b = await codexReadBox();
      const before = snapshot(b.clone);
      try {
        for (const cmd of [
          `cat ${b.clone}/src/a.ts`,
          `ls ${b.clone}`,
          `python3 -c "open('${b.clone}/n', 'w').write('x')"`,
          `touch ${b.clone}/n`,
        ]) {
          const r = await b.exec(cmd);
          expect(r.code, cmd).toBe(126);
          expect(r.out, cmd).toContain('only the aom command');
          expect(r.out, cmd).not.toContain('PROJECT_SOURCE');
        }
        expect(snapshot(b.clone)).toEqual(before);
      } finally {
        await b.cleanup();
      }
    });
  },
);
