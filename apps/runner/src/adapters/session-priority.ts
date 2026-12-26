import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync, writeFileSync } from 'node:fs';
import { getPriority } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { descendants } from './proc-tree.ts';

/**
 * Agent sessions, and every process they start, run at a lower CPU priority than the runner and its handoff checks
 * (docs/RUNNER.md, "Session priority"). The session is started through `nice -n <offset>`, which sets the value and then
 * execs the agent (same pid, every thread niced, inherited by every child). Lowering a nice value needs root, so a
 * session cannot undo it. On Linux the scheduler autogroup of each session is lowered too (best effort: the session's
 * owner may reset it). When the platform refuses, sessions run unwrapped and one warning is logged. A probe that gets no
 * answer (a loaded machine: it timed out, or the child could not be started for want of resources) decides nothing:
 * sessions run unwrapped until a probe answers, which is tried again before the next session starts.
 */

export interface SessionPriorityConfig {
  /** How much nicer than the runner a session runs (0: off). */
  nice: number;
  /** Linux: also lower the scheduler autogroup of each session. */
  autogroup: boolean;
}

export interface SessionPriority {
  /** The argv prefix of a session ([] when off or unavailable), e.g. ['/usr/bin/nice', '-n', '10']. */
  prefix: string[];
  /** The nice value a session runs at (the runner's own plus the offset, at most 19); undefined when off. */
  target?: number;
  /** Lower the autogroup of each session as well (Linux with autogroup on). */
  autogroup: boolean;
}

export const DEFAULT_SESSION_PRIORITY: SessionPriorityConfig = { nice: 10, autogroup: true };
/** How often the autogroup of new session leaders under a live session is lowered. */
export const PRIORITY_KEEPER_MS = 10_000;

const MAX_NICE = 19;
const OFF: SessionPriority = { prefix: [], autogroup: false };

export interface SessionPriorityDeps {
  log?: { warn(msg: string): void };
  /** The `nice` program (absent: looked for). `null`: there is none. */
  niceBin?: string | null;
  /**
   * Runs a child through the prefix and returns the nice value it printed (undefined when it could not run,
   * `PROBE_NO_ANSWER` when it got no answer in time).
   */
  probe?: (prefix: string[]) => ProbeResult;
  /** `/proc/self/limits` text (Linux). */
  readLimits?: () => string | undefined;
  /** Whether the scheduler autogroup is on (Linux). */
  autogroupEnabled?: () => boolean;
  platform?: NodeJS.Platform;
  /** The runner's own nice value. */
  ownNice?: () => number;
}

/** The probe got no answer (timed out, or no resources to start the child): it says nothing about the platform. */
export const PROBE_NO_ANSWER = 'no-answer';
export type ProbeResult = number | undefined | typeof PROBE_NO_ANSWER;

let current: SessionPriority | undefined;
/** The configuration to decide again with before the next session, after a probe that got no answer. */
let retry: { cfg: SessionPriorityConfig; deps: SessionPriorityDeps } | undefined;
/** The no-answer warning is logged once per runner lifetime. */
let noAnswerWarned = false;

const defaultLog = { warn: (m: string) => process.stderr.write(`${new Date().toISOString()} WARN ${m}\n`) };

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first executable called `name` on `path` (a PATH value). */
export function findOnPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const p = join(dir, name);
    if (isExecutable(p)) return p;
  }
  return undefined;
}

function findNice(): string | undefined {
  for (const p of ['/usr/bin/nice', '/bin/nice']) if (isExecutable(p)) return p;
  return findOnPath('nice', process.env.PATH);
}

/** Spawn errors of a loaded machine: they say nothing about whether `nice` works. */
const TRANSIENT = new Set(['ETIMEDOUT', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);

/**
 * What a probe child's result says: the nice value it printed; `PROBE_NO_ANSWER` when it timed out, was killed, or
 * could not start for want of resources; undefined (refused) for anything else (no such program, not allowed, a
 * non-zero exit, no number printed).
 */
export function probeResultOf(r: {
  error?: { code?: string } | undefined;
  signal?: NodeJS.Signals | null;
  status: number | null;
  stdout?: string | null;
}): ProbeResult {
  if (r.error?.code && TRANSIENT.has(r.error.code)) return PROBE_NO_ANSWER;
  if (r.error) return undefined;
  if (r.signal) return PROBE_NO_ANSWER;
  if (r.status !== 0) return undefined;
  const n = Number.parseInt(String(r.stdout ?? '').trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function realProbe(prefix: string[]): ProbeResult {
  const r = spawnSync(
    prefix[0] as string,
    [...prefix.slice(1), process.execPath, '-e', 'process.stdout.write(String(require("os").getPriority()))'],
    { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return probeResultOf({
    error: r.error as NodeJS.ErrnoException | undefined,
    signal: r.signal,
    status: r.status,
    stdout: r.stdout,
  });
}

function readOwnLimits(): string | undefined {
  try {
    return readFileSync('/proc/self/limits', 'utf8');
  } catch {
    return undefined;
  }
}

function autogroupOn(): boolean {
  try {
    return readFileSync('/proc/sys/kernel/sched_autogroup_enabled', 'utf8').trim() === '1';
  } catch {
    return false;
  }
}

/** The hard "Max nice priority" of `/proc/self/limits` (unlimited: 40); undefined when it cannot be read. */
export function hardNiceLimit(limits: string | undefined): number | undefined {
  const line = limits?.split('\n').find((l) => l.startsWith('Max nice priority'));
  if (!line) return undefined;
  const parts = line.slice('Max nice priority'.length).trim().split(/\s+/);
  const hard = parts[1];
  if (hard === undefined) return undefined;
  if (hard === 'unlimited') return 40;
  const n = Number.parseInt(hard, 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Decides once how sessions are lowered: finds `nice`, checks with one probe child that it really lowers the priority,
 * and warns once when it cannot (the sessions then run at the runner's priority). Called at the runner's start.
 */
export function configureSessionPriority(
  cfg: SessionPriorityConfig,
  deps: SessionPriorityDeps = {},
): SessionPriority {
  noAnswerWarned = false;
  current = settle(cfg, deps);
  return current;
}

/** Decides; a probe with no answer leaves sessions unwrapped for now and the decision open for the next session. */
function settle(cfg: SessionPriorityConfig, deps: SessionPriorityDeps): SessionPriority {
  const d = decide(cfg, deps);
  if (d !== PROBE_NO_ANSWER) {
    retry = undefined;
    return d;
  }
  retry = { cfg, deps };
  if (!noAnswerWarned) {
    noAnswerWarned = true;
    (deps.log ?? defaultLog).warn(
      "session priority: the test child got no answer within 2 s (a busy machine?); sessions run at the runner's priority until it answers, tried again before each session",
    );
  }
  return OFF;
}

function decide(
  cfg: SessionPriorityConfig,
  deps: SessionPriorityDeps,
): SessionPriority | typeof PROBE_NO_ANSWER {
  const log = deps.log ?? defaultLog;
  const platform = deps.platform ?? process.platform;
  if (cfg.nice <= 0 || platform === 'win32') return OFF;
  let own: number;
  try {
    own = (deps.ownNice ?? (() => getPriority()))();
  } catch {
    own = 0;
  }
  if (own >= MAX_NICE) return OFF;
  const target = Math.min(MAX_NICE, own + cfg.nice);
  const niceBin = deps.niceBin === undefined ? findNice() : (deps.niceBin ?? undefined);
  if (!niceBin) {
    log.warn(
      "session priority could not be lowered (no 'nice' program found); sessions run at the runner's priority",
    );
    return OFF;
  }
  const prefix = [niceBin, '-n', String(cfg.nice)];
  const got = (deps.probe ?? realProbe)(prefix);
  if (got === PROBE_NO_ANSWER) return PROBE_NO_ANSWER;
  if (got !== target) {
    log.warn(
      `session priority could not be lowered (a test child ran at ${got === undefined ? 'no known' : `nice ${got}`}, expected ${target}); sessions run at the runner's priority`,
    );
    return OFF;
  }
  if (platform === 'linux') {
    const hard = hardNiceLimit((deps.readLimits ?? readOwnLimits)());
    if (hard !== undefined && 20 - hard <= own)
      log.warn(
        `sessions run at nice ${target}, but the nice limit of this runner (${hard}) lets them lower it back to the runner's; set LimitNICE=0 for the service`,
      );
  }
  const autogroup = cfg.autogroup && platform === 'linux' && (deps.autogroupEnabled ?? autogroupOn)();
  return { prefix, target, autogroup };
}

/**
 * The decision in force (configured with the defaults on first use when the runner did not configure it). While the
 * last probe got no answer, it probes again first (at most the probe's 2 s), so a session uses the answer once one comes.
 */
export function sessionPriority(): SessionPriority {
  if (retry) current = settle(retry.cfg, retry.deps);
  current ??= settle(DEFAULT_SESSION_PRIORITY, {});
  return current;
}

/** Tests: forget the decision (the next `sessionPriority()` decides again). */
export function resetSessionPriority(): void {
  current = undefined;
  retry = undefined;
  noAnswerWarned = false;
}

/**
 * The argv a session is spawned with: `bin` behind the priority prefix. `bin` is resolved first (the child's PATH);
 * a bin that does not resolve is not wrapped, so a missing program stays a start failure (ENOENT), not an exit 127.
 */
export function wrapArgv(
  bin: string,
  args: string[],
  opts: { env: Record<string, string>; inheritEnv: boolean; cwd: string; priority?: SessionPriority },
): { bin: string; args: string[]; wrapped: boolean } {
  const pr = opts.priority ?? sessionPriority();
  if (pr.prefix.length === 0) return { bin, args, wrapped: false };
  let resolved: string | undefined;
  if (bin.includes('/')) {
    const abs = resolve(opts.cwd, bin);
    if (isExecutable(abs)) resolved = abs;
  } else {
    resolved = findOnPath(bin, opts.env.PATH ?? (opts.inheritEnv ? process.env.PATH : undefined));
  }
  if (!resolved) return { bin, args, wrapped: false };
  return { bin: pr.prefix[0] as string, args: [...pr.prefix.slice(1), resolved, ...args], wrapped: true };
}

/** The nice value of the autogroup of `pid` (`/autogroup-123 nice 0`); undefined when it cannot be read. */
export function autogroupNice(pid: number): number | undefined {
  try {
    const m = /nice\s+(-?\d+)/.exec(readFileSync(`/proc/${pid}/autogroup`, 'utf8'));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** Lowers the autogroup of `pid` to `target` when it is higher (Linux, best effort). True when it wrote. Never throws. */
export function lowerAutogroup(pid: number, target: number): boolean {
  const now = autogroupNice(pid);
  if (now === undefined || now >= target) return false;
  try {
    writeFileSync(`/proc/${pid}/autogroup`, String(target));
    return true;
  } catch {
    return false;
  }
}

/** The session id of `pid` (field 6 of `/proc/<pid>/stat`); undefined when it is gone. */
function sessionIdOf(pid: number): number | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
    const sid = Number(rest[3]);
    return Number.isFinite(sid) ? sid : undefined;
  } catch {
    return undefined;
  }
}

/** Lowers the autogroup of every process under `pid` that leads a session of its own (`setsid`, `bwrap --new-session`). */
export function lowerDescendantAutogroups(pid: number, target: number): number {
  let n = 0;
  for (const p of descendants(pid)) if (sessionIdOf(p) === p && lowerAutogroup(p, target)) n++;
  return n;
}

/**
 * Lowers the session's autogroup now and, every `everyMs`, the autogroups new session leaders under it got. Returns
 * the stop function. Does nothing (and returns a no-op) without autogroup or a target.
 */
export function startPriorityKeeper(
  pid: number | undefined,
  pr: SessionPriority = sessionPriority(),
  everyMs = PRIORITY_KEEPER_MS,
): () => void {
  if (!pid || !pr.autogroup || pr.target === undefined) return () => {};
  const target = pr.target;
  lowerAutogroup(pid, target);
  const t = setInterval(() => {
    try {
      lowerDescendantAutogroups(pid, target);
    } catch {
      // best effort
    }
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
