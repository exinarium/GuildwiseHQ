import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { execa } from 'execa';
import { BREW_BIN_DIRS, userBinDirs } from '../toolchain/exec.ts';

/** A login CLI that keeps running while the user finishes it in their browser. */
export interface LoginProcess {
  /** Everything printed so far (stdout and stderr, raw: escapes included). Never leaves the runner. */
  output(): string;
  /** Calls back on every chunk. */
  onOutput(cb: () => void): void;
  /** Writes to the CLI's stdin (the terminal, with a pty). */
  write(text: string): void;
  /** The exit code when it ends. */
  done: Promise<number>;
  kill(): void;
  /** The signal that ended the process, once `done` resolved (absent: it exited by itself, or unknown). */
  signal?(): string | undefined;
}

export interface LoginSpawnSpec {
  cmd: string;
  args: string[];
  /** The CLI draws a terminal screen and needs a TTY (the `claude` ones). */
  pty: boolean;
  env?: Record<string, string>;
  cwd?: string;
  /** Hard limit; the process is killed after this. */
  timeoutMs: number;
  /** A person is at this process's terminal: on macOS the CLI runs on that terminal (not through a relay). */
  terminal?: boolean;
}

export type LoginSpawner = (spec: LoginSpawnSpec) => LoginProcess;

/** How a login command is started, by platform (pure: the tests pin it for every platform). */
export type LoginSpawnPlan =
  /** No pseudo-terminal needed. */
  | { via: 'plain'; cmd: string; args: string[] }
  /** Linux: util-linux `script -qfec "<cmd>" /dev/null` with a wide terminal. */
  | { via: 'script-linux'; cmd: 'script'; args: string[] }
  /** macOS, nobody at the terminal (the web page, a service): BSD `script` with a real pipe as its input. */
  | { via: 'script-relay'; cmd: '/bin/bash'; args: string[] }
  /** macOS, a person at the terminal: BSD `script` on that terminal, recording the screen to a private file. */
  | { via: 'script-tty'; cmd: '/usr/bin/script'; args: string[]; record: string }
  /** Native Windows: no script(1). */
  | { via: 'none' };

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Keeps the pty open for a second after the CLI exits, so its last output (the token) is not lost on macOS. */
export const DARWIN_INNER_TTY = '"$0" "$@"; s=$?; sleep 1; exit $s';
/** The relay's pty has no size (its input is not a terminal): give it a wide one, so a token or URL never wraps. */
export const DARWIN_INNER_RELAY = `stty cols 1000 rows 50 2>/dev/null; ${DARWIN_INNER_TTY}`;
/**
 * BSD `script` refuses the socket Node gives a child as stdin (`tcgetattr`: EOPNOTSUPP) but accepts a real pipe
 * (ENOTTY): `cat` turns Node's socket into a pipe. Only stock macOS programs, by absolute path (bash 3.2 has `< <(…)`).
 */
export const DARWIN_RELAY =
  'exec /usr/bin/script -q /dev/null /bin/sh -c "$1" "${@:2}" < <(exec /bin/cat 2>/dev/null)';

/**
 * Wraps a command in `script(1)` so it gets a pseudo-terminal without a native module (the runner ships as a tgz without
 * any). Linux: `script -qfec "<cmd>" /dev/null` with a wide terminal (a long token or URL never wraps); macOS: the
 * relay (`DARWIN_RELAY`). Native Windows has no script(1): null.
 */
export function ptyWrap(
  cmd: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } | null {
  const plan = loginSpawnPlan({ cmd, args, pty: true, timeoutMs: 0 }, { platform });
  return plan.via === 'none' ? null : { cmd: plan.cmd, args: plan.args };
}

/**
 * How `spec` is started on `platform`. `spec.terminal` matters on macOS only: the CLI then runs on the person's own
 * terminal and `record` (a file in a private folder) receives a copy of the screen. Linux and Windows ignore it.
 */
export function loginSpawnPlan(
  spec: LoginSpawnSpec,
  opts: { platform?: NodeJS.Platform; record?: string } = {},
): LoginSpawnPlan {
  const platform = opts.platform ?? process.platform;
  if (!spec.pty) return { via: 'plain', cmd: spec.cmd, args: spec.args };
  if (platform === 'linux')
    return {
      via: 'script-linux',
      cmd: 'script',
      args: [
        '-qfec',
        `stty cols 1000 rows 50 2>/dev/null; exec ${[spec.cmd, ...spec.args].map(shQuote).join(' ')}`,
        '/dev/null',
      ],
    };
  if (platform === 'darwin' && spec.terminal) {
    const record = opts.record ?? join(spec.cwd ?? tmpdir(), 'login-screen');
    return {
      via: 'script-tty',
      cmd: '/usr/bin/script',
      args: ['-q', '-t', '0', record, '/bin/sh', '-c', DARWIN_INNER_TTY, spec.cmd, ...spec.args],
      record,
    };
  }
  if (platform === 'darwin')
    return {
      via: 'script-relay',
      cmd: '/bin/bash',
      args: ['-c', DARWIN_RELAY, 'guildwise-login', DARWIN_INNER_RELAY, spec.cmd, ...spec.args],
    };
  return { via: 'none' };
}

/** The part of a started child the spawner uses (execa's result promise has it). */
export interface RunChild extends PromiseLike<{ exitCode?: number; signal?: string }> {
  pid?: number | undefined;
  stdout?: Readable | null;
  stderr?: Readable | null;
  stdin?: Writable | null;
  kill(signal?: NodeJS.Signals): boolean;
}

export type RunFn = (cmd: string, args: string[], options: Record<string, unknown>) => RunChild;

/** The person's terminal modes: saved before `script` takes the terminal, restored after (BSD script does not when killed). */
export interface TerminalModes {
  save(): string | undefined;
  restore(saved: string): void;
}

const realModes: TerminalModes = {
  save: () => {
    const r = spawnSync('/bin/stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' });
    const s = r.status === 0 ? r.stdout.trim() : '';
    return s || undefined;
  },
  restore: (saved) => {
    spawnSync('/bin/stty', [saved], { stdio: ['inherit', 'ignore', 'ignore'] });
  },
};

export interface LoginSpawnerDeps {
  platform?: NodeJS.Platform;
  run?: RunFn;
  modes?: TerminalModes;
  /** How often the recorded screen is read (macOS terminal route). */
  pollMs?: number;
}

/** The login spawner: a hard time limit, a quiet environment (nothing tries to open a desktop browser), output kept raw. */
export function makeLoginSpawner(deps: LoginSpawnerDeps = {}): LoginSpawner {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? (execa as unknown as RunFn);
  return (spec) => {
    let out = '';
    const cbs: Array<() => void> = [];
    const feed = (b: Buffer | string) => {
      out += String(b);
      for (const cb of cbs) cb();
    };
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...spec.env,
      NO_COLOR: '1',
      COLUMNS: '1000',
      BROWSER: 'true',
      PATH: [spec.env?.PATH ?? '', ...userBinDirs(), process.env.PATH ?? '', ...BREW_BIN_DIRS]
        .filter(Boolean)
        .join(delimiter),
    };
    if (spec.pty && platform === 'darwin' && spec.terminal)
      return spawnOnTerminal(spec, env, run, deps.modes ?? realModes, deps.pollMs ?? 300);
    const plan = loginSpawnPlan(spec, { platform });
    if (plan.via === 'none' || plan.via === 'script-tty') {
      const done = Promise.resolve(127);
      feed('This workstation has no pseudo-terminal support (script is missing).\n');
      return {
        output: () => out,
        onOutput: (cb) => void cbs.push(cb),
        write: () => undefined,
        done,
        kill: () => undefined,
      };
    }
    // util-linux script runs its -c command through $SHELL: under sudo that is the app account's
    // /usr/sbin/nologin ("This account is currently not available"). Give it a real shell; the
    // macOS plans name /bin/sh themselves.
    const childEnv = plan.via === 'script-linux' ? { ...env, SHELL: '/bin/sh' } : env;
    const child = run(plan.cmd, plan.args, {
      reject: false,
      stdin: 'pipe',
      env: childEnv,
      extendEnv: false,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      timeout: spec.timeoutMs,
      detached: platform !== 'win32',
      cleanup: true,
    });
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    child.stdin?.on('error', () => undefined);
    let signal: string | undefined;
    const kill = () => {
      try {
        if (child.pid && platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill();
      } catch {
        // already gone
      }
      setTimeout(() => {
        try {
          if (child.pid && platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        } catch {
          // gone
        }
      }, 2000).unref();
    };
    return {
      output: () => out,
      onOutput: (cb) => void cbs.push(cb),
      write: (text) => void child.stdin?.write(text),
      done: Promise.resolve(child).then((r) => {
        signal = r.signal ?? undefined;
        return typeof r.exitCode === 'number' ? r.exitCode : 1;
      }),
      kill,
      signal: () => signal,
    };
  };
}

/**
 * macOS, a person at the terminal: `/usr/bin/script` runs the CLI on that very terminal (stdio inherited, in the
 * terminal's foreground group) and records the screen to a file in a private folder, which is read for the link and
 * the token. The folder is removed and the terminal modes restored on every exit path, before `done` resolves.
 */
function spawnOnTerminal(
  spec: LoginSpawnSpec,
  env: Record<string, string>,
  run: RunFn,
  modes: TerminalModes,
  pollMs: number,
): LoginProcess {
  let out = '';
  const cbs: Array<() => void> = [];
  if (spec.cwd) clearStaleRecords(spec.cwd, spec.timeoutMs);
  const dir = mkdtempSync(join(spec.cwd ?? tmpdir(), 'login-'));
  let child: RunChild;
  let saved: string | undefined;
  const cleanup = () => {
    if (saved) {
      try {
        modes.restore(saved);
      } catch {
        // the terminal is gone
      }
      saved = undefined;
    }
    rmSync(dir, { recursive: true, force: true });
  };
  const plan = loginSpawnPlan(spec, { platform: 'darwin', record: join(dir, 'screen') });
  if (plan.via !== 'script-tty') throw new Error('not a terminal plan');
  try {
    chmodSync(dir, 0o700);
    saved = modes.save();
    child = run(plan.cmd, plan.args, {
      reject: false,
      stdio: 'inherit',
      env,
      extendEnv: false,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
    });
  } catch (err) {
    cleanup();
    throw err;
  }
  const read = () => {
    let now: string;
    try {
      now = readFileSync(plan.record, 'utf8');
    } catch {
      return;
    }
    if (now.length === out.length) return;
    out = now;
    for (const cb of cbs) cb();
  };
  const timer = setInterval(read, pollMs);
  timer.unref();
  // the same hard time limit as the other routes
  const limit = setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }, spec.timeoutMs);
  limit.unref();
  let signal: string | undefined;
  const done = Promise.resolve(child)
    .then(
      (r) => {
        signal = r.signal ?? undefined;
        return typeof r.exitCode === 'number' ? r.exitCode : 1;
      },
      () => 1,
    )
    .then((code) => {
      clearInterval(timer);
      clearTimeout(limit);
      try {
        read();
      } finally {
        cleanup();
      }
      return code;
    });
  return {
    output: () => out,
    onOutput: (cb) => void cbs.push(cb),
    // the person types into the CLI's own screen
    write: () => undefined,
    done,
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    },
    signal: () => signal,
  };
}

/**
 * Removes the screen-record folders of earlier sign-ins that never cleaned up (the runner was killed): any `login-*`
 * folder older than the time limit, so a sign-in that is still running keeps its own.
 */
export function clearStaleRecords(dir: string, maxAgeMs: number, now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith('login-')) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > maxAgeMs) rmSync(path, { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}

/** The real thing, for this computer's platform. */
export const spawnLoginProcess: LoginSpawner = makeLoginSpawner();
