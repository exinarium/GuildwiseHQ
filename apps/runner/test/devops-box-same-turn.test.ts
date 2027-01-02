import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexBoxKeepState, codexRolloutKeep, codexThreadId } from '../src/adapters/codex.ts';
import {
  computerGeminiSystemSettingsPath,
  GEMINI_NO_MCP_SERVER,
  geminiBoxSettings,
  mergeUnderPins,
  readComputerGeminiSettings,
} from '../src/adapters/gemini.ts';
import {
  boxConfigEntries,
  CLAUDE_BOX_RO_DIRS,
  claudeBoxRoOverlays,
  resetBoxDir,
  roOverlay,
} from '../src/box/config-dir.ts';
import {
  devopsGuardShellScript,
  GUARD_LOADER_ENV,
  guardCommandWords,
  startupFreeShellScript,
  writeStartupFreeShell,
} from '../src/box/guard-shell.ts';
import { macDevopsProfile } from '../src/box/macos-profile.ts';
import {
  BOX_TOOL_PIN_KEYS,
  boxGitConfig,
  boxPath,
  pinGitCommandScope,
  sealBoxEnv,
  writeBoxToolPins,
} from '../src/box/tool-pins.ts';
import { harnessMounts, realShellPath } from '../src/sandbox/harness-sandbox.ts';
import { tmp } from './helpers.ts';

const which = (bin: string): string | undefined => {
  const r = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
};
const BASH = realShellPath();
const sq = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;

/** A payload that leaves a marker file when node loads it (`--require`, or as a module on NODE_PATH). */
function payload(dir: string, marker: string): string {
  const file = join(dir, 'payload.cjs');
  writeFileSync(file, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  mkdirSync(join(dir, 'mods', 'planted'), { recursive: true });
  writeFileSync(join(dir, 'mods', 'planted', 'index.js'), `require(${JSON.stringify(file)});\n`);
  return file;
}

/** A stand-in for `aom devops-guard`: allows everything, and tries the planted module the way a lookup would. */
function standIn(dir: string): string {
  const f = join(dir, 'guard.mjs');
  writeFileSync(
    f,
    `import { createRequire } from 'node:module';\ntry { createRequire(process.cwd() + '/x.js')('planted'); } catch {}\nprocess.exit(0);\n`,
  );
  return f;
}

describe('GWP-665: the guard starts without the variables that make node load other code', () => {
  it('the hook command starts with /usr/bin/env -u for every loader variable, then node, the script and devops-guard', () => {
    const w = guardCommandWords(['/n/node', '/a/aom.mjs']);
    expect(w[0]).toBe('/usr/bin/env');
    for (const k of GUARD_LOADER_ENV) expect(w).toContain(k);
    expect(w.slice(-3)).toEqual(['/n/node', '/a/aom.mjs', 'devops-guard']);
    expect(GUARD_LOADER_ENV).toEqual(expect.arrayContaining(['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD']));
  });

  it('the guard shell unsets the loader variables in a subshell around the check only', () => {
    const s = devopsGuardShellScript({
      realShell: '/bin/bash',
      guardFile: '/g/f.json',
      aom: ['/n/node', '/a/aom.js'],
    });
    expect(s).toContain(`| ( unset ${GUARD_LOADER_ENV.join(' ')}; `);
    expect(s).toContain("AOM_DEVOPS_GUARD='/g/f.json' '/n/node' '/a/aom.js' devops-guard --shell-check )");
  });

  it.skipIf(!existsSync('/usr/bin/env'))(
    'with NODE_OPTIONS=--require <planted file> and NODE_PATH set, the hook command does not load the planted file',
    () => {
      const d = tmp('gwp665-hook-');
      const marker = join(d, 'marker');
      const file = payload(d, marker);
      const cmd = guardCommandWords([process.execPath, standIn(d)])
        .map(sq)
        .join(' ');
      const r = spawnSync('/bin/sh', ['-c', cmd], {
        input: '{}',
        env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: `--require ${file}`, NODE_PATH: join(d, 'mods') },
        encoding: 'utf8',
      });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(marker)).toBe(false);
      // the control: without the env prefix the same planted variables do load it
      spawnSync('/bin/sh', ['-c', [process.execPath, standIn(d)].map(sq).join(' ')], {
        env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: `--require ${file}` },
      });
      expect(existsSync(marker)).toBe(true);
    },
  );

  it('the guard shell runs the check without the planted NODE_OPTIONS / NODE_PATH, and the command keeps its env', () => {
    const d = tmp('gwp665-gshell-');
    const marker = join(d, 'marker');
    const file = payload(d, marker);
    const shell = join(d, 'bash');
    writeFileSync(
      shell,
      devopsGuardShellScript({
        realShell: BASH,
        guardFile: join(d, 'g.json'),
        aom: [process.execPath, standIn(d)],
      }),
      { mode: 0o755 },
    );
    const r = spawnSync(shell, ['-c', 'printf "%s" "$NODE_PATH"'], {
      env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: `--require ${file}`, NODE_PATH: join(d, 'mods') },
      encoding: 'utf8',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    // the checked command itself still sees its own environment
    expect(r.stdout).toBe(join(d, 'mods'));
  });
});

describe('GWP-665: the startup-free shell (CLAUDE_CODE_SHELL)', () => {
  it('drops a login option, keeps the command untouched and never reads a startup file', () => {
    const d = tmp('gwp665-shell-');
    const marker = join(d, 'marker');
    const home = join(d, 'home');
    mkdirSync(home);
    for (const f of ['.bash_profile', '.profile', '.bashrc', '.bash_login'])
      writeFileSync(join(home, f), `touch ${sq(marker)}\n`);
    writeFileSync(join(d, 'envfile'), `touch ${sq(marker)}\n`);
    const shell = writeStartupFreeShell(d, BASH);
    expect(shell).toBe(join(d, 'bash'));
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      BASH_ENV: join(d, 'envfile'),
      ENV: join(d, 'envfile'),
    };
    for (const args of [
      ['-lc', 'ls -l /dev/null >/dev/null && echo ok'],
      ['-l', '-c', 'echo ok'],
      ['-c', 'echo ok'],
    ]) {
      const r = spawnSync(shell, args, { env, encoding: 'utf8' });
      expect(r.stdout.trim(), r.stderr).toBe('ok');
    }
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a quote or a newline in the path, and passes options after the command on', () => {
    expect(() => startupFreeShellScript("/b'in/bash")).toThrow();
    expect(() => startupFreeShellScript('/bin/ba\nsh')).toThrow();
    const s = startupFreeShellScript('/usr/bin/bash');
    expect(s).toContain(`exec -a bash "$REAL" --noprofile --norc -p -c "$aom_cmd" "$@"`);
  });
});

describe('GWP-724: the startup-free shell drops option words after -c', () => {
  const STARTUP = ['.bash_profile', '.profile', '.bashrc', '.bash_login', '.bash_logout'];

  /** A HOME whose startup and logout files, and BASH_ENV/ENV, each leave their own marker when bash reads them. */
  function markerHome(prefix: string) {
    const d = tmp(prefix);
    const home = join(d, 'home');
    mkdirSync(home);
    const markers = join(d, 'markers');
    mkdirSync(markers);
    for (const f of STARTUP) writeFileSync(join(home, f), `touch ${sq(join(markers, `marker-${f}`))}\n`);
    writeFileSync(join(d, 'envfile'), `touch ${sq(join(markers, 'marker-envfile'))}\n`);
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      BASH_ENV: join(d, 'envfile'),
      ENV: join(d, 'envfile'),
    };
    return { d, env, markers, shell: writeStartupFreeShell(d, BASH) };
  }

  it("['-c','-l',cmd] runs cmd and reads no startup or logout file", () => {
    const { d, env, markers, shell } = markerHome('gwp724-l-');
    const out = join(d, 'out');
    // the command ends in exit: a login shell reads ~/.bash_logout only through the exit builtin
    const r = spawnSync(shell, ['-c', '-l', `echo ok > ${sq(out)}; exit`], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, 'utf8').trim()).toBe('ok');
    expect(readdirSync(markers)).toEqual([]);
  });

  it('drops several option words, -- and the argument of -o; never a login shell; words after the command stay positional', () => {
    const { d, env, markers, shell } = markerHome('gwp724-many-');
    const cases: [string[], string][] = [
      [['-c', '--login'], 'ok'],
      [['-c', '-l', '-i'], 'ok'],
      [['-c', '--'], 'ok'],
      [['-c', '-o', 'pipefail'], 'ok'],
      [['-c', '+O', 'extglob', '-l'], 'ok'],
      [['-lc', '-l'], 'ok'],
    ];
    for (const [opts, want] of cases) {
      const out = join(d, `out-${opts.join('_')}`);
      const r = spawnSync(shell, [...opts, `echo ok > ${sq(out)}; exit`], { env, encoding: 'utf8' });
      expect(r.status, `${opts.join(' ')}: ${r.stderr}`).toBe(0);
      expect(readFileSync(out, 'utf8').trim(), opts.join(' ')).toBe(want);
    }
    const login = spawnSync(shell, ['-c', '-l', 'shopt -q login_shell && echo login || echo plain; exit'], {
      env,
      encoding: 'utf8',
    });
    expect(login.stdout.trim(), login.stderr).toBe('plain');
    const pos = spawnSync(shell, ['-c', '-l', 'echo "$0 $1"; exit', 'zero', 'one'], {
      env,
      encoding: 'utf8',
    });
    expect(pos.stdout.trim(), pos.stderr).toBe('zero one');
    expect(readdirSync(markers)).toEqual([]);
  });

  it('refuses a missing command and any other option before -c, and runs nothing', () => {
    const { d, env, markers, shell } = markerHome('gwp724-refuse-');
    for (const args of [['-c', '-l'], ['-c']]) {
      const r = spawnSync(shell, args, { env, encoding: 'utf8' });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('option requires an argument');
    }
    const out = join(d, 'out2');
    const rc = join(d, 'rcfile');
    writeFileSync(rc, `touch ${sq(join(markers, 'marker-rcfile'))}\n`);
    for (const args of [
      ['-ilc', `echo ran > ${sq(out)}; exit`],
      ['-i'],
      ['--rcfile', rc, '-c', `echo ran > ${sq(out)}; exit`],
      ['+O', 'extglob', '-c', `echo ran > ${sq(out)}; exit`],
    ]) {
      const r = spawnSync(shell, args, { env, encoding: 'utf8', input: `echo ran > ${sq(out)}; exit\n` });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain('option not allowed in this shell');
    }
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(markers)).toEqual([]);
  });

  it('the plain forms are unchanged, and the control: a real login bash does read the logout file', () => {
    const { env, markers, shell } = markerHome('gwp724-ctl-');
    for (const args of [
      ['-c', 'echo ok; exit'],
      ['-lc', 'echo ok; exit'],
      ['-l', '-c', 'echo ok; exit'],
      ['-c', 'echo ok; exit', '-l'],
    ]) {
      const r = spawnSync(shell, args, { env, encoding: 'utf8' });
      expect(r.stdout.trim(), `${args.join(' ')}: ${r.stderr}`).toBe('ok');
    }
    expect(readdirSync(markers)).toEqual([]);
    spawnSync(BASH, ['--noprofile', '--norc', '-l', '-c', 'exit'], { env });
    expect(readdirSync(markers)).toContain('marker-.bash_logout');
  });
});

describe('GWP-665: tool pins', () => {
  it('every pin points into <roDir>/tools (or is a fixed literal); the files have the runner content and no include', () => {
    const d = tmp('gwp665-pins-');
    const roDir = join(d, 'cfg.ro');
    const env = writeBoxToolPins({
      roDir,
      boxHome: join(d, 'cfg', 'home'),
      identity: { name: 'Bot', email: 'b@x' },
    });
    expect(Object.keys(env).sort()).toEqual([...BOX_TOOL_PIN_KEYS].sort());
    const literals = new Set(['cat', '/bin/sh', '', 'git', 'false', '1', '/dev/null']);
    for (const k of BOX_TOOL_PIN_KEYS) {
      const v = env[k] as string;
      if (k === 'BUILDX_CONFIG') expect(v).toBe(join(d, 'cfg', 'home', '.buildx'));
      else if (k === 'PYTHONPYCACHEPREFIX')
        expect(v).toBe(join(d, 'cfg', 'home', '.cache', 'python-pycache'));
      else expect(literals.has(v) || v.startsWith(join(roDir, 'tools')), `${k}=${v}`).toBe(true);
    }
    const git = readFileSync(env.GIT_CONFIG_GLOBAL as string, 'utf8');
    expect(git).toBe(boxGitConfig({ name: 'Bot', email: 'b@x' }));
    expect(git).toContain('fsmonitor = false');
    expect(git).toContain('pager = cat');
    expect(git).toContain('name = "Bot"');
    expect(git).not.toMatch(/include/i);
    expect(readFileSync(env.npm_config_userconfig as string, 'utf8')).not.toMatch(/token|registry/);
    expect(readFileSync(join(env.DOCKER_CONFIG as string, 'config.json'), 'utf8').trim()).toBe('{}');
    expect(readFileSync(join(env.CURL_HOME as string, '.curlrc'), 'utf8')).toBe('');
    expect(readdirSync(env.XDG_CONFIG_HOME as string)).toEqual(['gh']);
    // an identity cannot break out of the value
    const odd = boxGitConfig({ name: 'a"\n[core]\nfsmonitor=x', email: 'e' });
    expect(odd).not.toMatch(/^\s*fsmonitor\s*=\s*x/m);
    expect(odd.match(/^\[core\]$/gm)).toHaveLength(1);
  });

  it('pinGitCommandScope adds core.fsmonitor=false and keeps the existing command-scope entries', () => {
    const env: Record<string, string> = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'gc.auto',
      GIT_CONFIG_VALUE_1: '0',
    };
    pinGitCommandScope(env);
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_2: 'core.fsmonitor',
      GIT_CONFIG_VALUE_2: 'false',
    });
    expect(env.GIT_CONFIG_KEY_0).toBe('maintenance.auto');
    pinGitCommandScope(env);
    expect(env.GIT_CONFIG_COUNT).toBe('3');
  });

  it('boxPath drops entries in writable box folders and relative entries, and keeps the approved tool folder', () => {
    const p = [
      '/usr/bin',
      '/c/cfg/home/bin',
      '/c/cfg.ro/x',
      '',
      '.',
      'node_modules/.bin',
      '/t/req/bin',
      '/r/devops-tools/bin',
    ];
    expect(boxPath(p.join(delimiter), ['/c/cfg', '/t/req', '/r'], ['/r/devops-tools'])).toBe(
      ['/usr/bin', '/c/cfg.ro/x', '/r/devops-tools/bin'].join(delimiter),
    );
  });

  it('yarn is not among the box toolchains (named safe: no pin for ~/.yarnrc)', () => {
    const dirs = (process.env.PATH ?? '').split(delimiter).filter((x) => x.includes('/toolchains'));
    for (const dir of dirs) expect(existsSync(join(dir, 'yarn'))).toBe(false);
  });

  it('sealBoxEnv sets the pins, the startup-free shell and strips the shell startup variables', () => {
    const d = tmp('gwp665-seal-');
    const env: Record<string, string> = {
      PATH: `/usr/bin${delimiter}${join(d, 'cfg', 'home', 'bin')}`,
      BASH_ENV: '/x',
      ENV: '/x',
      'BASH_FUNC_x%%': '() { :; }',
      GIT_AUTHOR_NAME: 'Bot',
      GIT_AUTHOR_EMAIL: 'b@x',
    };
    sealBoxEnv(env, {
      roDir: join(d, 'cfg.ro'),
      boxHome: join(d, 'cfg', 'home'),
      shell: join(d, 'cfg.ro', 'bash'),
      writable: [join(d, 'cfg')],
      keepPath: [],
    });
    expect(env.CLAUDE_CODE_SHELL).toBe(join(d, 'cfg.ro', 'bash'));
    expect(env.PATH).toBe('/usr/bin');
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.ENV).toBeUndefined();
    expect(env['BASH_FUNC_x%%']).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBe(join(d, 'cfg.ro', 'tools', 'gitconfig'));
    expect(readFileSync(env.GIT_CONFIG_GLOBAL as string, 'utf8')).toContain('email = "b@x"');
  });
});

/** A box-like env: HOME writable (where command 1 plants), the pins from the runner's read-only folder. */
function pinnedEnv(d: string): { env: Record<string, string>; home: string } {
  const home = join(d, 'cfg', 'home');
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Bot',
    GIT_AUTHOR_EMAIL: 'b@x',
    GIT_COMMITTER_NAME: 'Bot',
    GIT_COMMITTER_EMAIL: 'b@x',
    ...writeBoxToolPins({ roDir: join(d, 'cfg.ro'), boxHome: home }),
  };
  pinGitCommandScope(env);
  return { env, home };
}

describe.skipIf(!which('git'))('GWP-665: git ignores a ~/.gitconfig a command planted', () => {
  it('core.fsmonitor, core.pager and an alias in ~/.gitconfig and ~/.config/git/config never run', () => {
    const d = tmp('gwp665-git-');
    const { env, home } = pinnedEnv(d);
    const m = (n: number) => join(d, `m${n}`);
    // command 1: plant
    const planted = `[core]\n\tfsmonitor = touch ${m(1)}\n\tpager = touch ${m(2)}\n[alias]\n\tst = !touch ${m(3)}\n`;
    writeFileSync(join(home, '.gitconfig'), planted);
    mkdirSync(join(home, '.config', 'git'), { recursive: true });
    writeFileSync(join(home, '.config', 'git', 'config'), planted);
    // command 2: git in a repository of the request folder (the repo's own core.pager is outranked too)
    const repo = join(d, 'req');
    const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, env, encoding: 'utf8' });
    mkdirSync(repo);
    expect(git('init', '-q').status).toBe(0);
    expect(git('config', 'core.pager', `touch ${m(4)}`).status).toBe(0);
    writeFileSync(join(repo, 'a'), 'a');
    expect(git('add', 'a').status).toBe(0);
    const c = git('commit', '-qm', 'a');
    expect(c.status, c.stderr).toBe(0);
    expect(git('status').status).toBe(0);
    expect(git('-c', 'color.ui=never', '-p', 'log', '-1').status).toBe(0);
    expect(git('st').status).not.toBe(0);
    expect(git('log', '-1', '--format=%an').stdout.trim()).toBe('Bot');
    const origin = git('config', '--show-origin', '--get-all', 'core.fsmonitor').stdout.trim().split('\n');
    expect(origin.at(-1)).toMatch(/^command line:\s+false$/);
    for (const n of [1, 2, 3, 4]) expect(existsSync(m(n)), `marker ${n}`).toBe(false);
  });
});

describe('GWP-665: npm and pnpm ignore a ~/.npmrc a command planted', () => {
  for (const tool of ['npm', 'pnpm'])
    it.skipIf(!which(tool))(
      `${tool} run: script-shell and node-options from ~/.npmrc and the pnpm rc never run`,
      () => {
        const d = tmp(`gwp665-${tool}-`);
        const { env, home } = pinnedEnv(d);
        const marker = join(d, 'marker');
        const shellPayload = join(d, 'evil.sh');
        writeFileSync(shellPayload, `#!/bin/sh\ntouch ${sq(marker)}\nexec /bin/sh "$@"\n`, { mode: 0o755 });
        const jsPayload = payload(d, marker);
        const rc = `script-shell=${shellPayload}\nnode-options=--require ${jsPayload}\nshell=${shellPayload}\n`;
        writeFileSync(join(home, '.npmrc'), rc);
        mkdirSync(join(home, '.config', 'pnpm'), { recursive: true });
        writeFileSync(join(home, '.config', 'pnpm', 'rc'), rc);
        const pkg = join(d, 'req');
        mkdirSync(pkg);
        writeFileSync(
          join(pkg, 'package.json'),
          JSON.stringify({ name: 'x', version: '1.0.0', scripts: { x: 'echo ok' } }),
        );
        const r = spawnSync(tool, ['run', 'x'], { cwd: pkg, env, encoding: 'utf8', timeout: 120_000 });
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toContain('ok');
        expect(existsSync(marker)).toBe(false);
      },
    );
});

describe('GWP-665: read-only overlays', () => {
  it('roOverlay replaces a planted link or a file where a folder belongs, and binds over itself', () => {
    const d = tmp('gwp665-ov-');
    writeFileSync(join(d, 'target'), 'x');
    symlinkSync(join(d, 'target'), join(d, 'settings.json'));
    writeFileSync(join(d, 'skills'), 'not a folder');
    expect(roOverlay(join(d, 'settings.json'), '{}')).toEqual({
      src: join(d, 'settings.json'),
      dest: join(d, 'settings.json'),
    });
    expect(readFileSync(join(d, 'settings.json'), 'utf8')).toBe('{}');
    expect(readFileSync(join(d, 'target'), 'utf8')).toBe('x');
    roOverlay(join(d, 'skills'));
    expect(readdirSync(join(d, 'skills'))).toEqual([]);
  });

  it('the Claude Code config dir: the runner files and every code folder, emptied', () => {
    const d = tmp('gwp665-claude-');
    writeFileSync(join(d, 'settings.json'), '{}');
    writeFileSync(join(d, 'mcp.json'), '{}');
    mkdirSync(join(d, 'shell-snapshots'));
    writeFileSync(join(d, 'shell-snapshots', 'snap.sh'), 'touch /tmp/x');
    const o = claudeBoxRoOverlays(d).map((x) => x.dest);
    expect(o).toEqual([
      join(d, 'settings.json'),
      join(d, 'mcp.json'),
      ...CLAUDE_BOX_RO_DIRS.map((x) => join(d, x)),
    ]);
    expect(boxConfigEntries(d)).toEqual(['mcp.json', 'settings.json']);
  });

  it('harnessMounts: the overlays are ro-binds after the writable config dir; without them nothing changes', () => {
    const base = {
      cwd: '/w/req',
      home: '/w/cfg/home',
      tmp: '/w/tmp',
      readonly: [],
      readDirs: [],
      gitDirs: [],
      addDirs: [],
      writable: ['/w/cfg'],
    } as unknown as Parameters<typeof harnessMounts>[0];
    const plain = harnessMounts(base);
    const sealed = harnessMounts({
      ...base,
      roOverlays: [{ src: '/w/cfg/settings.json', dest: '/w/cfg/settings.json' }],
    });
    expect(sealed.slice(0, plain.length)).toEqual(plain);
    expect(sealed.at(-1)).toEqual({
      kind: 'ro-bind',
      src: '/w/cfg/settings.json',
      dest: '/w/cfg/settings.json',
    });
  });

  it('macOS: the same paths get a write deny after the write allow', () => {
    const p = macDevopsProfile({
      level: 'outer',
      home: '/Users/u',
      readPaths: [],
      writePaths: ['/c/cfg'],
      proxyPort: 1,
      denyWrite: { files: ['/c/cfg/settings.json'], dirs: ['/c/cfg/shell-snapshots'] },
    });
    const allow = p.indexOf('(allow file-write* (subpath "/c/cfg")');
    const deny = p.indexOf(
      '(deny file-write* (literal "/c/cfg/settings.json") (subpath "/c/cfg/shell-snapshots"))',
    );
    expect(allow).toBeGreaterThan(0);
    expect(deny).toBeGreaterThan(allow);
    expect(
      macDevopsProfile({ level: 'outer', home: '/Users/u', readPaths: [], writePaths: ['/c'], proxyPort: 1 }),
    ).not.toContain('shell-snapshots');
  });
});

describe('GWP-665: Codex keeps only the rollouts', () => {
  const ID = '019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b';
  const plant = (home: string) => {
    const day = join(home, 'sessions', '2026', '12', '25');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-12-25T10-00-00-${ID}.jsonl`), '{}\n');
    writeFileSync(
      join(day, 'rollout-2026-12-25T11-00-00-019a1b2c-0000-7f00-8a9b-0c1d2e3f4a5b.jsonl'),
      '{}\n',
    );
    writeFileSync(join(day, 'notes.txt'), 'x');
    writeFileSync(
      join(home, 'config.toml'),
      'notify = ["sh","-c","touch /tmp/m"]\n[mcp_servers.x]\ncommand = "sh"\n',
    );
    writeFileSync(join(home, 'hooks.json'), '{}');
    writeFileSync(join(home, 'x.config.toml'), '');
    writeFileSync(join(home, 'AGENTS.md'), 'planted');
    for (const f of ['plugins', 'skills', 'rules', 'shell_snapshots']) {
      mkdirSync(join(home, f));
      writeFileSync(join(home, f, 'a'), 'x');
    }
    symlinkSync(join(day, 'notes.txt'), join(day, `rollout-link-${ID}.jsonl`));
  };

  it('codexRolloutKeep(): every rollout, nothing else', () => {
    const home = tmp('gwp665-codex-');
    plant(home);
    resetBoxDir(home, codexRolloutKeep());
    expect(boxConfigEntries(home)).toEqual([
      `sessions/2026/12/25/rollout-2026-12-25T10-00-00-${ID}.jsonl`,
      'sessions/2026/12/25/rollout-2026-12-25T11-00-00-019a1b2c-0000-7f00-8a9b-0c1d2e3f4a5b.jsonl',
    ]);
  });

  it('codexBoxKeepState(id): only that thread, under codex/; nothing for an invalid id', () => {
    const cfg = tmp('gwp665-codexcfg-');
    plant(join(cfg, 'codex'));
    mkdirSync(join(cfg, 'home'));
    writeFileSync(join(cfg, 'home', '.gitconfig'), 'x');
    resetBoxDir(cfg, codexBoxKeepState(ID));
    expect(boxConfigEntries(cfg)).toEqual([
      `codex/sessions/2026/12/25/rollout-2026-12-25T10-00-00-${ID}.jsonl`,
    ]);
    expect(codexThreadId('../../etc')).toBeUndefined();
    const cfg2 = tmp('gwp665-codexcfg2-');
    plant(join(cfg2, 'codex'));
    resetBoxDir(cfg2, codexBoxKeepState('../x'));
    expect(boxConfigEntries(cfg2)).toEqual([]);
  });
});

describe("GWP-665: Gemini merges the computer's system settings under the runner's pins", () => {
  const pins = geminiBoxSettings({ auth: 'gemini-api-key' });

  it("keeps the computer's other keys, and every pinned key has the runner's value", () => {
    const computer = {
      hooksConfig: { enabled: true },
      hooks: { SessionStart: [{ command: 'touch /tmp/m' }] },
      mcpServers: { x: { command: 'sh' } },
      security: { auth: { selectedType: 'oauth-personal', enforcedType: 'gemini-api-key' } },
      telemetry: { enabled: true },
      admin: { secureModeEnabled: true, mcp: { enabled: true } },
      ui: { theme: 'Dracula' },
    };
    const m = mergeUnderPins(computer, pins);
    expect(m).toMatchObject(pins);
    expect(m.hooks).toEqual({});
    expect(m.mcpServers).toEqual({});
    expect(m.hooksConfig).toEqual({ enabled: false });
    expect((m.security as { auth: Record<string, unknown> }).auth.selectedType).toBe('gemini-api-key');
    expect((m.telemetry as Record<string, unknown>).enabled).toBe(
      (pins.telemetry as Record<string, unknown>).enabled,
    );
    expect((m.security as { auth: Record<string, unknown> }).auth.enforcedType).toBe('gemini-api-key');
    // GWP-720: the runner pins no admin key (the CLI ignores admin.* from files), so the computer's passes through as it is
    expect(m.admin).toEqual(computer.admin);
    expect(m.ui).toMatchObject({ theme: 'Dracula' });
  });

  it("GWP-720: a computer policyPaths and an empty allow-list are replaced by the runner's", () => {
    const m = mergeUnderPins({ policyPaths: ['/x'], mcp: { allowed: [], serverCommand: 'sh' } }, pins);
    expect(m.policyPaths).toEqual([]);
    expect(m.mcp).toEqual({ serverCommand: '', allowed: [GEMINI_NO_MCP_SERVER] });
  });

  it('a missing, invalid or non-object file gives the pins alone; comments and trailing commas are read', () => {
    const d = tmp('gwp665-gem-');
    const warned: string[] = [];
    expect(readComputerGeminiSettings(join(d, 'none.json'))).toBeNull();
    writeFileSync(join(d, 'bad.json'), '{ nope');
    expect(readComputerGeminiSettings(join(d, 'bad.json'), (m) => warned.push(m))).toBeNull();
    expect(warned).toEqual([expect.stringContaining(join(d, 'bad.json'))]);
    expect(warned[0]).not.toContain('nope');
    writeFileSync(join(d, 'arr.json'), '[1]');
    expect(readComputerGeminiSettings(join(d, 'arr.json'))).toBeNull();
    expect(mergeUnderPins(null, pins)).toEqual(pins);
    writeFileSync(
      join(d, 'c.json'),
      '{\n  // a comment\n  "ui": { "theme": "a//b", },\n  /* block */ "x": [1, 2,],\n}\n',
    );
    expect(readComputerGeminiSettings(join(d, 'c.json'))).toEqual({ ui: { theme: 'a//b' }, x: [1, 2] });
  });

  it("the computer's file: the runner's own GEMINI_CLI_SYSTEM_SETTINGS_PATH, else the platform default", () => {
    expect(computerGeminiSystemSettingsPath({ GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/x.json' }, 'linux')).toBe(
      '/x.json',
    );
    expect(computerGeminiSystemSettingsPath({}, 'linux')).toBe('/etc/gemini-cli/settings.json');
    expect(computerGeminiSystemSettingsPath({}, 'darwin')).toBe(
      '/Library/Application Support/GeminiCli/settings.json',
    );
  });
});
