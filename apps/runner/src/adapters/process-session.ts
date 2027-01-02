import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Usage } from '@aom/shared';
import { execa } from 'execa';
import { killToolProcesses } from './proc-tree.ts';
import { sessionPriority, startPriorityKeeper, wrapArgv } from './session-priority.ts';
import type { NativeSubagentUsage, RuntimeEvent, RuntimeSession } from './types.ts';

export interface ProcessSpec {
  /** GWP-538: the process runs in a box that binds the other branches' refs read-only (the harness box). */
  otherBranchesFenced?: boolean;
  bin: string;
  args: string[];
  /** quiet-approvals R5-B1: open fds handed to the child at 3, 4, ... (bubblewrap's `--bind-fd`); closed after spawn. */
  extraFds?: number[];
  cwd: string;
  env: Record<string, string>;
  /** Maps one stdout line to runtime events. */
  parseLine: (line: string) => RuntimeEvent[];
  usage: () => Usage;
  /** The session's context size right now (see `RuntimeSession.contextTokens`). */
  contextTokens?: () => number;
  /** The usage of the session's first model call (see `RuntimeSession.firstCallUsage`). */
  firstCallUsage?: () => Usage | undefined;
  /** Native subagents the session ran, read after it ended (Claude Code). */
  nativeSubagentUsage?: () => NativeSubagentUsage[];
  /** Also pass the runner's own environment to the child (default). Agent sessions with an allow-listed `env` set false. */
  inheritEnv?: boolean;
  /** Written to the child's stdin (then closed); without it stdin is closed. Keeps a big prompt out of argv (E2BIG). */
  input?: string;
  /** Raw stdout lines are appended here. */
  logFile?: string;
  /** Appended to the exit event's error when the process fails (e.g. a parsed API error). */
  exitError?: () => string | undefined;
  /**
   * GWP-698: a runtime's own reading of a failed exit (its exit code and the stderr tail). When it gives a text, the exit
   * event's error is that text (and the stderr part it keeps) instead of the raw stderr tail. Asked only on a failure.
   */
  failureText?: (code: number | null, stderrTail: string) => { text: string; stderr?: string } | undefined;
  /** Did the process fail because the runtime's login does not work? (Given the stderr tail and exit code; asked only on a failure.) */
  authFailure?: (stderrTail: string, code: number | null) => boolean;
  /** Did the process fail because the subscription's usage limit was hit? The reset time when so. (Asked only on a failure.) */
  usageLimit?: (stderrTail: string) => { until: Date; parsed: boolean } | undefined;
  /** Runs once the process is gone, before the exit event is announced (collecting what the session left behind). */
  onExit?: (r: {
    code: number | null;
    authFailed: boolean;
    usageLimit?: { until: Date; parsed: boolean };
  }) => void | Promise<void>;
  /** How long SIGTERM gets before the whole process group is killed (default 10 s). */
  killAfterMs?: number;
  /** How long what the agent left running in its group gets after the agent exited, before it is killed (default 3 s). */
  leftoverGraceMs?: number;
  /**
   * `bin` is a wrapper that runs the agent as its only child (the main-clone shield's bwrap): the agent's tool commands
   * (`killTools`) are found under that child, not under the spawned process.
   */
  agentWrapped?: boolean;
}

const POSIX = process.platform !== 'win32';
/** What the agent left in its process group gets this long after the agent exited by itself (SIGTERM, then SIGKILL). */
export const LEFTOVER_GRACE_MS = 3000;
/** Process groups of the live children, killed when the runner exits (a detached child no longer follows the runner). */
const liveGroups = new Set<number>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const pid of liveGroups) signalGroup(pid, 'SIGKILL');
  });
}

/** Signals the child's whole process group (the child leads its own, see `detached`). False when it is gone. */
function signalGroup(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

class EventQueue {
  private items: RuntimeEvent[] = [];
  private waiters: Array<(r: IteratorResult<RuntimeEvent>) => void> = [];
  private done = false;

  push(e: RuntimeEvent): void {
    const w = this.waiters.shift();
    if (w) w({ value: e, done: false });
    else this.items.push(e);
  }

  end(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  iterable(): AsyncIterable<RuntimeEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<RuntimeEvent>> => {
          const item = this.items.shift();
          if (item) return Promise.resolve({ value: item, done: false });
          if (this.done) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => this.waiters.push(resolve));
        },
      }),
    };
  }
}

/** Spawns a child process (no shell) and exposes it as a `RuntimeSession`. Shared by the Claude and mock adapters. */
export function spawnSession(spec: ProcessSpec): RuntimeSession {
  const queue = new EventQueue();
  if (spec.logFile) mkdirSync(dirname(spec.logFile), { recursive: true });

  // A lower CPU priority for the session and everything it starts (`nice` execs the agent: the pid stays the same)
  const priority = sessionPriority();
  const argv = POSIX
    ? wrapArgv(spec.bin, spec.args, {
        env: spec.env,
        inheritEnv: spec.inheritEnv ?? true,
        cwd: spec.cwd,
        priority,
      })
    : { bin: spec.bin, args: spec.args, wrapped: false };
  const sub = execa(argv.bin, argv.args, {
    cwd: spec.cwd,
    env: spec.env,
    extendEnv: spec.inheritEnv ?? true,
    reject: false,
    ...(spec.extraFds?.length
      ? {
          ...(spec.input !== undefined ? { input: spec.input } : {}),
          stdio: [spec.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe', ...spec.extraFds] as never,
        }
      : {
          ...(spec.input !== undefined ? { input: spec.input } : { stdin: 'ignore' as const }),
          stdout: 'pipe' as const,
          stderr: 'pipe' as const,
        }),
    // A process group of its own: stopping the agent also stops whatever its tools left running.
    ...(POSIX ? { detached: true } : { forceKillAfterDelay: 10_000 }),
    cleanup: true,
  });
  const pid = sub.pid;
  if (POSIX && pid) {
    liveGroups.add(pid);
    installExitHook();
  }
  const stopKeeper = POSIX && argv.wrapped ? startPriorityKeeper(pid, priority) : () => {};
  let lastActivity = Date.now();
  sub.stdout?.on('data', () => {
    lastActivity = Date.now();
  });

  let stderrTail = '';
  sub.stderr?.on('data', (c: Buffer) => {
    stderrTail = (stderrTail + c.toString('utf8')).slice(-2000);
  });
  const rl = sub.stdout ? createInterface({ input: sub.stdout }) : null;
  rl?.on('line', (line) => {
    if (spec.logFile) {
      try {
        appendFileSync(spec.logFile, `${line}\n`);
      } catch {
        // log is best effort
      }
    }
    for (const ev of spec.parseLine(line)) queue.push(ev);
  });

  let exited = false;
  let killRequested = false;
  const finished = (async () => {
    const r = await sub;
    exited = true;
    stopKeeper();
    if (POSIX && pid) {
      // What the agent left running in its group (servers, watchers, load generators) goes with it: SIGTERM now, SIGKILL
      // after a short grace. The group stays in `liveGroups` until then, so a runner exit still kills it.
      if (signalGroup(pid, 'SIGTERM')) {
        const t = setTimeout(() => {
          signalGroup(pid, 'SIGKILL');
          liveGroups.delete(pid);
        }, spec.leftoverGraceMs ?? LEFTOVER_GRACE_MS);
        t.unref?.();
      } else liveGroups.delete(pid);
    } else if (pid) liveGroups.delete(pid);
    // Let readline drain remaining lines before announcing the exit.
    await new Promise<void>((resolve) => {
      if (!rl) return resolve();
      rl.once('close', () => resolve());
      setTimeout(resolve, 500).unref?.();
    });
    const code = typeof r.exitCode === 'number' ? r.exitCode : null;
    const failed = code !== 0;
    // No exit code and no signal: the process never ran (execa reports the failed spawn here, it does not throw).
    const startFailed = r.failed && code === null && !r.signal;
    const known = failed && !startFailed ? spec.failureText?.(code, stderrTail) : undefined;
    const error = failed
      ? [
          known?.text,
          spec.exitError?.(),
          // not shortMessage: it repeats the whole command line, prompt included
          startFailed ? (r.originalMessage ?? r.message?.split('\n')[0] ?? 'spawn failed') : undefined,
          known ? known.stderr?.trim() : stderrTail.trim(),
        ]
          .filter(Boolean)
          .join(' | ')
          .slice(0, 1000) || undefined
      : undefined;
    const authFailed = failed && !startFailed && spec.authFailure?.(stderrTail, code) === true;
    const limit = failed && !startFailed && !authFailed ? spec.usageLimit?.(stderrTail) : undefined;
    try {
      await spec.onExit?.({ code, authFailed, ...(limit ? { usageLimit: limit } : {}) });
    } catch {
      // best effort
    }
    queue.push({
      kind: 'exit',
      code,
      ...(r.signal ? { signal: String(r.signal) } : {}),
      ...(startFailed ? { startFailed: true as const } : {}),
      ...(authFailed ? { authFailed: true as const } : {}),
      ...(limit ? { usageLimit: { until: limit.until.toISOString() } } : {}),
      ...(error ? { error } : {}),
    });
    queue.end();
  })();

  return {
    ...(spec.otherBranchesFenced ? { otherBranchesFenced: true } : {}),
    events: () => queue.iterable(),
    async stop() {
      if (!exited) {
        if (POSIX && pid) {
          signalGroup(pid, 'SIGTERM');
          const t = setTimeout(() => signalGroup(pid, 'SIGKILL'), spec.killAfterMs ?? 10_000);
          t.unref?.();
          await finished;
          clearTimeout(t);
          signalGroup(pid, 'SIGKILL'); // what the agent left behind in the group
          return;
        }
        if (!killRequested) {
          killRequested = true;
          sub.kill('SIGTERM');
        }
      }
      await finished;
    },
    killTools: () => killToolProcesses(pid, spec.agentWrapped ? { wrapped: true } : {}),
    lastActivityAt: () => lastActivity,
    usage: spec.usage,
    ...(spec.contextTokens ? { contextTokens: spec.contextTokens } : {}),
    ...(spec.firstCallUsage ? { firstCallUsage: spec.firstCallUsage } : {}),
    ...(spec.nativeSubagentUsage ? { nativeSubagentUsage: spec.nativeSubagentUsage } : {}),
  };
}
