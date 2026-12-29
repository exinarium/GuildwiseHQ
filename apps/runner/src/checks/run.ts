import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ASSISTANT_PACK_CHECK_ARGV,
  ASSISTANT_PACK_CHECK_NAME,
  ASSISTANT_PACK_COMMAND,
  CHECK_EVIDENCE_MAX,
  CHECKS_BUDGET_MS,
  type CheckEvidence,
  type CheckStatus,
  checkStatusPasses,
  checkTimeLimitHint,
  GUARD_TIMEOUT_MIN,
  guardTestPath,
  type HandoffGuard,
  type IntegrationSuite,
  isSafeRelativeDir,
  loadAtTimeoutText,
  type MachineLoad,
  machineLoadLine,
  overloadedText,
  overloadedTimeout,
  timeoutRetryMin,
  UNIT_BUDGET_MS,
  UNIT_HANDOFF_TIMEOUT_MIN,
} from '@aom/shared';
import { setenvArgs, writeFdArgs } from '../runs/sandbox-env.ts';
import type { TestServiceDecision } from '../sandbox/test-services.ts';
import { CHECK_BRIDGE_EXIT, CHECK_ENV_PREFIX } from '../shims.ts';
import { assistantPackApplies, packAttribution } from './assistant-pack.ts';
import { type Attribution, attribute, type Finding, stripAnsi } from './attribute.ts';
import { type GuardPlan, planGuards } from './guards.ts';
import { narrowUnitRun, relatedScopeNote } from './related-scope.ts';
import { runScheduled } from './schedule.ts';
import {
  failingTestFiles,
  failingTests,
  failureSeen,
  handoffUnitRuns,
  type UnitRun,
  unitCounts,
} from './units.ts';

/** The most output of one check the runner keeps in memory (the rest is dropped and the result says so). */
export const CHECK_OUTPUT_CAP = 2 * 1024 * 1024;
const REFUSAL_MAX = 8000;
const KILL_GRACE_MS = 2000;
// (a bare ENOENT in a tool's output is a missing file, not a missing tool: only `spawn <cmd> ENOENT` counts)
export const MISSING_TOOL =
  /command not found|: not found|ERR_PNPM_NO_SCRIPT|Missing script:|is not recognized as an internal or external command|spawn \S+ ENOENT/i;

export interface CheckLaunch {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  /** Arguments bwrap reads from fd 3 (`--args 3`): the sandbox environment, kept out of the world-readable command line. */
  fdArgs?: readonly string[];
  sandbox?: 'sandboxed' | 'off';
  /** Private tmp dir to remove afterwards (the caller does). */
  tmp?: string;
  /** A handoff unit run's test service forwarders (GWP-248): closed after the run; their failures name an environment problem. */
  forwards?: {
    forwards: ReadonlyArray<{ name: string; host: string; port: number }>;
    failures(): string[];
    close(): void;
  };
  /** The test service decisions of this run, refused ones included (to say why a port is closed). */
  services?: readonly TestServiceDecision[];
}

/** Adds variables to what the launched command sees: inside the sandbox (fd 3) when it has one, else its environment. */
export function withExtraEnv(l: CheckLaunch, extra: Record<string, string>): CheckLaunch {
  return l.fdArgs
    ? { ...l, fdArgs: [...l.fdArgs, ...setenvArgs(extra)] }
    : { ...l, env: { ...l.env, ...extra } };
}

/** What a launch is for: `unit` (a builder's handoff unit run, which may reach the declared test services) or a check. */
export interface LaunchOptions {
  unit: boolean;
}

/** Which files the handing-off role may edit (the guard's own scope rules), and what to do about the rest. */
export interface CheckScope {
  /** May this role edit the repository-relative path? */
  mayEdit: (path: string) => boolean;
  /** The role that can fix a finding in a path this role may not edit. */
  ownerOf: (path: string) => string;
  /**
   * True (a builder): a check whose only findings are in files the role may not edit is `deferred` (owed by the owner, does
   * not block). False (a tester, a writer): it still refuses, and the refusal says who can fix it and how to report it.
   */
  defer: boolean;
  /** Tester or writer: how to hand a finding in a file it may not edit to the role that can fix it. */
  reportHint?: string;
}

export interface RunChecksInput {
  /** The confirmed checks (lint, format, typecheck) of the card's repository. */
  suites: readonly IntegrationSuite[];
  /** A builder's handoff: the confirmed unit suites (the tests of the changed files run, see `checks/units.ts`). */
  units?: readonly IntegrationSuite[];
  worktree: string;
  changedPaths: readonly string[];
  headSha: string;
  /** Where the full output of each check is written. */
  logDir: string;
  /** Builds the sandboxed command line; may throw (no sandbox, Docker): the check is then `error`. Absent: no check can run. */
  launch?: (argv: string[], key: string, opts: LaunchOptions) => Promise<CheckLaunch>;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
  budgetMs?: number;
  unitBudgetMs?: number;
  /** The most the checks and the unit runs together may take (absent: their own budgets only). */
  totalBudgetMs?: number;
  /**
   * The whole handoff budget before preparation time (milliseconds), only to name it in messages. With a total, the
   * groups' own caps follow the total (the suites' own limits still apply to each run).
   */
  handoffBudgetMs?: number;
  /**
   * How many unit runs may run at once (absent: 1, one after the other). The checks always run one at a time, first.
   * Suites that name the same `exclusive` resource never overlap whatever the limit.
   */
  concurrency?: number;
  /** Results by head and check, so a second `aom handoff` at the same head does not run them again (never `error`/`timeout`). */
  cache?: Map<string, { evidence: CheckEvidence; log: string }>;
  /** Absent: every file counts as the role's own (nothing is deferred). */
  scope?: CheckScope;
  /** The project runs the full unit suites after each merge: a narrowed run's note says so (absent: says nothing). */
  postMergeUnits?: boolean;
  /**
   * The unit suites the guard tests may run in (a builder: its units; a tester: the brief's `guardSuites`). Absent: no
   * guard runs (and none is reported).
   */
  guardUnits?: readonly IntegrationSuite[];
  /** Test seam: the guard table (production: `HANDOFF_GUARDS`). */
  guardTable?: readonly HandoffGuard[];
  /**
   * A builder, tester or writer handoff only (never the conflict pre-move step): a run stopped at its own limit runs once
   * more with `timeoutRetryMin` of its limit (GWP-454). Absent: no retry.
   */
  timeoutRetry?: {
    /** The most all retries of this handoff may add to its deadline (ms; the supervisor passes the handoff budget). */
    allowanceMs: number;
    /** Called when a retry starts (progress line; the in-flight deadline grows by `retryMs`). */
    onRetry?: (r: TimeoutRetryStart) => void;
    /** Called when an overloaded timeout starts waiting for the load to drop before its retry (GWP-744). */
    onWait?: (w: TimeoutRetryWait) => void;
  };
  /**
   * Reads the machine load after a timed-out run (GWP-744). An overloaded first timeout waits for the load to drop
   * (at most `maxWaitMs`) inside the one timeout retry. Absent: no snapshot and no wait (the behaviour before).
   */
  load?: {
    snapshot(): Promise<MachineLoad | undefined>;
    waitForDrop(
      threshold: number,
      maxMs: number,
      signal?: AbortSignal,
    ): Promise<{ waitedMs: number; dropped: boolean }>;
    /** The longest an overloaded timeout waits before its retry (ms; the runner setting). */
    maxWaitMs: number;
  };
  /** Test seam: the length of one minute for the suites' own limits (production 60_000). */
  minuteMs?: number;
  /**
   * Absent or true: the built-in assistant pack check runs when it applies (every handoff). False: it is left out (the
   * conflict pre-move step runs it once, with the format and lint checks, and not again with the other checks).
   */
  assistantPack?: boolean;
}

/** A timeout retry that starts (GWP-454). */
export interface TimeoutRetryStart {
  name: string;
  kind: 'check' | 'unit';
  firstLimitMin: number;
  retryLimitMin: number;
  /** What the retry adds to the deadline: its grant plus the time it waited for the load to drop. */
  retryMs: number;
  /** How long it waited for the load to drop first (ms; 0: no wait). */
  waitedMs: number;
  /** The first run timed out while the machine was overloaded. */
  overloaded?: MachineLoad;
}

/** An overloaded timeout that waits for the load to drop before its retry (GWP-744). */
export interface TimeoutRetryWait {
  name: string;
  kind: 'check' | 'unit';
  firstLimitMin: number;
  load: MachineLoad;
  maxWaitMs: number;
}

/** What happened to one guard test of the repository at this handoff. */
export interface GuardReport {
  name: string;
  ran: boolean;
  status?: CheckStatus;
  counts?: string;
  skipped?: 'no_match' | 'no_suite' | 'no_command';
}

export interface RunChecksResult {
  evidence: CheckEvidence[];
  /** The checks that refuse the handoff: every status except passed, deferred and regression_only. */
  blocking: CheckEvidence[];
  /** The text that refuses the handoff (empty when nothing blocks). */
  refusal: string;
  /**
   * The refusal without the note that a result came from the shift's cache: the same refusal reads the same whether its
   * results are fresh or cached, so the card gets it once. Absent: use `refusal`.
   */
  refusalKey?: string;
  /** One line for the accepted handoff: what ran. */
  summary: string;
  /**
   * The blocking checks that could not run at all (missing tool, could not start, no launcher, timed out, stopped, budget
   * used up, a runner problem), as opposed to a check that ran and failed. Normal handoffs still refuse on these; only the
   * conflict pre-move step reads this list.
   */
  couldNotRun: Array<{ name: string; command: string; reason: string }>;
  /** The stop signal fired before the run finished: the result is no verdict (the conflict pre-move step drops it). */
  aborted?: true;
  /** Every guard test the repository has: ran (with its verdict and counts) or skipped (and why). Empty without guards. */
  guards: GuardReport[];
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'check';
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export interface Captured {
  output: string;
  capped: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  /** The process group leader's pid (a detached run on POSIX only): what a timeout retry reaps first. */
  pid?: number;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Kills what is left of a timed-out run's process group (SIGKILL) and waits until it is gone (true) or `waitMs` passed
 * (false). A grandchild that ignored the SIGTERM can outlive `capture`, which stops waiting once its pipes close.
 */
export async function reapGroup(pid: number | undefined, waitMs = 5000): Promise<boolean> {
  if (!pid || process.platform === 'win32') return true;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    return true; // already gone
  }
  for (const end = Date.now() + waitMs; Date.now() < end; await delay(100)) {
    try {
      process.kill(-pid, 0);
    } catch {
      return true;
    }
  }
  return false;
}

function killGroup(
  child: { pid?: number; kill: (s?: NodeJS.Signals) => boolean },
  sig: NodeJS.Signals,
): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    // already gone
  }
}

/** Runs one launched command in `cwd` and collects its output (capped), with a timeout and an abort signal. */
export function capture(
  l: CheckLaunch,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  spawnImpl: typeof nodeSpawn,
  opts?: { lowPriority?: boolean },
): Promise<Captured> {
  return new Promise((resolveP) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let capped = false;
    let timedOut = false;
    let aborted = false;
    let done = false;
    let kill: NodeJS.Timeout | undefined;
    let pid: number | undefined;
    const finish = (c: Partial<Captured>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (kill) clearTimeout(kill);
      signal?.removeEventListener('abort', onAbort);
      resolveP({
        output: Buffer.concat(chunks).toString('utf8'),
        capped,
        exitCode: null,
        timedOut,
        aborted,
        ...(pid ? { pid } : {}),
        ...c,
      });
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = spawnImpl(l.cmd, l.args, {
        cwd,
        env: l.env,
        detached: process.platform !== 'win32',
        shell: process.platform === 'win32',
        stdio: l.fdArgs ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      });
      if (process.platform !== 'win32' && child.pid) pid = child.pid;
      if (l.fdArgs) writeFdArgs(child, l.fdArgs);
      if (opts?.lowPriority && child.pid) {
        try {
          // best effort: the post-merge run yields the CPU to shifts and handoff checks (children inherit it)
          setPriority(child.pid, 10);
        } catch {
          // not allowed here
        }
      }
    } catch (err) {
      resolveP({
        output: '',
        capped: false,
        exitCode: null,
        timedOut: false,
        aborted: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const stop = () => {
      killGroup(child, 'SIGTERM');
      kill = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS);
      kill.unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
      // do not wait for a process that ignores the signals
      setTimeout(() => finish({}), KILL_GRACE_MS + 500).unref?.();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
      setTimeout(() => finish({}), KILL_GRACE_MS + 500).unref?.();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const onData = (b: Buffer) => {
      if (size >= CHECK_OUTPUT_CAP) {
        capped = true;
        return;
      }
      const room = CHECK_OUTPUT_CAP - size;
      const piece = b.length > room ? b.subarray(0, room) : b;
      if (b.length > room) capped = true;
      chunks.push(piece);
      size += piece.length;
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err) => finish({ spawnError: err.message }));
    child.on('close', (code) => finish({ exitCode: code }));
  });
}

/** The order the checks run in: format, lint, typecheck (quick checks first, so lint never gets a leftover budget). */
export function checkOrder(suite: Pick<IntegrationSuite, 'name' | 'cmd'>): number {
  const t = `${suite.name} ${suite.cmd.join(' ')}`.toLowerCase();
  if (/typecheck|type-check|check-types|\btsc\b|mypy/.test(t)) return 2;
  if (/format|\bfmt\b|prettier|\bblack\b|isort|gofmt/.test(t)) return 0;
  return 1;
}

/** Format and lint checks: seconds of work. The conflict pre-move step runs them before every other check. */
export function isFastCheck(suite: Pick<IntegrationSuite, 'name' | 'cmd'>): boolean {
  const order = checkOrder(suite);
  if (order === 2) return false;
  if (order === 0) return true;
  const t = `${suite.name} ${suite.cmd.join(' ')}`.toLowerCase();
  return /\blint\b|eslint|biome|ruff|clippy|golangci|stylelint|rubocop|flake8|pylint|ktlint|swiftlint/.test(
    t,
  );
}

const TAIL_LINES = 20;
const HEAD_LINES = 10;

const nonEmptyLines = (output: string): string[] =>
  stripAnsi(output)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim());

const lastLines = (output: string, n = TAIL_LINES): string[] =>
  nonEmptyLines(output)
    .slice(-n)
    .map((l) => l.slice(0, 300));

/** The first lines of the output, only when it is longer than the tail (so nothing is shown twice). */
const firstLines = (output: string): string[] | undefined => {
  const all = nonEmptyLines(output);
  return all.length > TAIL_LINES ? all.slice(0, HEAD_LINES).map((l) => l.slice(0, 300)) : undefined;
};

/** `tail` and, when the output is longer than the tail, `head` of a row that ran without a verdict. */
const outputEnds = (output: string): Pick<CheckEvidence, 'head' | 'tail'> => {
  const head = firstLines(output);
  return { ...(head ? { head } : {}), tail: lastLines(output) };
};

/** The refusal lines of a row's output: its first lines (when the output was long), then its last lines. */
const outputLines = (ev: CheckEvidence): string[] => [
  ...(ev.head?.length ? ['First lines of its output:', ...ev.head.map((l) => `  ${l}`)] : []),
  ...(ev.tail?.length ? ['Last lines of its output:', ...ev.tail.map((l) => `  ${l}`)] : []),
];

/** The first "X: not found" style line of the output, quoted in a missing-tool verdict. */
const missingLine = (output: string): string | undefined =>
  stripAnsi(output)
    .split(/\r?\n/)
    .find((l) => MISSING_TOOL.test(l))
    ?.trim()
    .slice(0, 200);

type Verdict = Pick<CheckEvidence, 'status' | 'summary' | 'unfinished'> & {
  /** Set when the check could not run (no verdict on the code), as opposed to running and failing. */
  noRun?: true;
};

/** "timed out after 5 minutes", or after a timeout retry "timed out after 5 minutes, retried with 10 minutes, timed out again". */
const timedOutText = (timeoutMin: number, firstMin?: number): string =>
  firstMin === undefined
    ? `timed out after ${plural(timeoutMin, 'minute')}`
    : `timed out after ${plural(firstMin, 'minute')}, retried with ${plural(timeoutMin, 'minute')}, timed out again`;

/** What did not produce a verdict, or null when the run ended normally (`firstMin`: the limit of a timed-out first run). */
function noVerdict(timeoutMin: number, c: Captured, firstMin?: number): Verdict | null {
  if (c.aborted)
    return { status: 'error', summary: 'stopped: the shift ended while the check was running', noRun: true };
  if (c.spawnError !== undefined) {
    return /ENOENT/.test(c.spawnError)
      ? { status: 'error', summary: `missing tool: ${c.spawnError}`.slice(0, 500), noRun: true }
      : { status: 'error', summary: `could not start: ${c.spawnError}`.slice(0, 500), noRun: true };
  }
  if (c.timedOut) return { status: 'timeout', summary: timedOutText(timeoutMin, firstMin), noRun: true };
  return null;
}

const missingTool = (c: Captured): Verdict => {
  const line = missingLine(c.output);
  return {
    status: 'error',
    summary: `missing tool or script: the command could not run here${line ? ` ("${line}")` : ` (exit ${c.exitCode ?? '?'})`}`,
    noRun: true,
  };
};

/**
 * A check's verdict: passed (exit 0), failed (any finding, in any file of the repository), timeout, or error (missing
 * tool, could not start, stopped, output incomplete with no findings, a non-zero exit naming no file).
 */
export function judge(
  suite: Pick<IntegrationSuite, 'timeoutMin'>,
  c: Captured,
  a: Attribution,
  firstMin?: number,
): Verdict {
  const nv = noVerdict(suite.timeoutMin, c, firstMin);
  if (nv) return nv;
  if (c.exitCode === 0) return { status: 'passed', summary: 'passed' };
  const total = a.introducedCount + a.elsewhereCount;
  if (c.exitCode === 126 || c.exitCode === 127 || (total === 0 && MISSING_TOOL.test(c.output)))
    return missingTool(c);
  if (total > 0) {
    const parts = [
      ...(a.introducedCount ? [`${a.introducedCount} in files this card changed`] : []),
      ...(a.elsewhereCount ? [`${a.elsewhereCount} in other files`] : []),
    ];
    return { status: 'failed', summary: `${plural(total, 'problem')}: ${parts.join(', ')}` };
  }
  if (a.incomplete)
    return { status: 'error', summary: `the output is incomplete, so it cannot be judged: ${a.incomplete}` };
  return { status: 'error', summary: `failed (exit ${c.exitCode ?? '?'}) without naming a file` };
}

/**
 * The assistant pack check's verdict: passed (exit 0), failed (the generator named stale pack files), timeout, or error. A
 * non-zero exit that names no file is the generator not running here (an environment problem), never a stale pack.
 */
export function judgePack(timeoutMin: number, c: Captured, a: Attribution, firstMin?: number): Verdict {
  const nv = noVerdict(timeoutMin, c, firstMin);
  if (nv) return nv;
  if (c.exitCode === 0)
    return { status: 'passed', summary: 'passed: the assistant pack matches the help articles' };
  const n = a.findings.length;
  if (n > 0) return { status: 'failed', summary: `${plural(n, 'pack file')} out of date` };
  const line = missingLine(c.output);
  return {
    status: 'error',
    summary: `the pack generator could not run here (an environment problem, not a stale pack): ${line ? `"${line}"` : `exit ${c.exitCode ?? '?'}`}`,
    noRun: true,
  };
}

/** A unit run's verdict: passed (exit 0), failed (failing test files named), timeout, or error. */
export function judgeUnit(
  timeoutMin: number,
  c: Captured,
  failing: readonly string[],
  firstMin?: number,
): Verdict {
  const nv = noVerdict(timeoutMin, c, firstMin);
  if (nv && nv.status === 'timeout') {
    // Ran out of time: a failure seen before the cut is a failure; otherwise "not finished, no failures" (GWP-118).
    const f = failureSeen(stripAnsi(c.output));
    const names = [...new Set([...failing, ...f.files])];
    if (f.seen || names.length)
      return {
        status: 'failed',
        summary: `${names.length ? plural(names.length, 'test file') : 'tests'} failing (timed out before the run finished)`,
      };
    return {
      status: 'timeout',
      unfinished: 'timed_out',
      summary: `not finished, no failures: ${timedOutText(timeoutMin, firstMin)}`,
    };
  }
  if (nv) return nv;
  if (c.exitCode === 0) return { status: 'passed', summary: 'passed' };
  if (c.exitCode === 126 || c.exitCode === 127 || (failing.length === 0 && MISSING_TOOL.test(c.output)))
    return missingTool(c);
  if (failing.length > 0)
    return { status: 'failed', summary: `${plural(failing.length, 'test file')} failing` };
  if (/\b[1-9]\d* failed\b/i.test(c.output)) return { status: 'failed', summary: 'tests failed' };
  return { status: 'error', summary: `failed (exit ${c.exitCode ?? '?'}) without naming a failing test` };
}

/** "12 tests in 3 files" style counts of a unit run, or '' when the output printed none (GWP-248). */
export function countsText(output: string): string {
  const c = unitCounts(output);
  if (!c.tests && !c.files) return '';
  const parts: string[] = [];
  if (c.tests) {
    const t = c.tests;
    parts.push(
      t.failed
        ? `${t.failed} failed, ${t.passed} passed of ${plural(t.total, 'test')}`
        : plural(t.total, 'test'),
    );
  }
  if (c.files) parts.push(`${c.tests ? 'in ' : ''}${plural(c.files.total, 'file')}`);
  return parts.join(' ');
}

const ECONNREFUSED_LOOPBACK = /ECONNREFUSED\s+(127\.\d+\.\d+\.\d+|::1|\[::1\]):(\d+)/;
const TEST_SERVICES_SETTING_NAME = 'Project settings > Local test services';

const domainOf = (host: string, port: number): string =>
  `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;

/**
 * Why a unit run that did not pass is an environment problem on this workstation rather than a failure in the code
 * (GWP-248), or undefined. In order: the runner's own forwarder could not connect to a declared test service (strong);
 * the check's bridge exited `CHECK_BRIDGE_EXIT` with a `CHECK_ENV_PREFIX` line; and only when no failing test file is
 * named, a connection refused to a loopback host:port in the output. `environment` is the host:port when one is known.
 */
export function environmentProblem(
  c: Captured,
  failing: readonly string[],
  l: Pick<CheckLaunch, 'forwards' | 'services'> | undefined,
): { text: string; environment?: string } | undefined {
  if (c.exitCode === 0 || c.aborted || c.timedOut || c.spawnError !== undefined) return undefined;
  const failed = l?.forwards?.failures() ?? [];
  if (failed.length) {
    const first = failed[0] as string;
    const named = (l?.forwards?.forwards ?? []).find((f) => domainOf(f.host, f.port) === first);
    return {
      text: `the test service ${named ? `${named.name} (${first})` : first}, declared in ${TEST_SERVICES_SETTING_NAME}, did not accept a connection on this workstation`,
      environment: first,
    };
  }
  const output = stripAnsi(c.output);
  if (c.exitCode === CHECK_BRIDGE_EXIT) {
    const line = output
      .split(/\r?\n/)
      .find((x) => x.includes(CHECK_ENV_PREFIX))
      ?.trim();
    if (line) {
      const text = line
        .slice(line.indexOf(CHECK_ENV_PREFIX) + CHECK_ENV_PREFIX.length)
        .trim()
        .slice(0, 300);
      const hp = /((?:127\.0\.0\.1|localhost|\[::1\]):\d+)/.exec(text)?.[1];
      return { text, ...(hp ? { environment: hp } : {}) };
    }
  }
  if (failing.length) return undefined;
  const m = ECONNREFUSED_LOOPBACK.exec(output);
  if (!m) return undefined;
  const host = (m[1] as string).replace(/^\[|\]$/g, '');
  const port = Number(m[2]);
  const hp = domainOf(host, port);
  const declared = (l?.services ?? []).filter(
    (d) => d.port === port && (d.host === host || (d.host === 'localhost' && host.startsWith('127.'))),
  );
  const refused = declared.find(
    (d): d is Extract<TestServiceDecision, { state: 'refused' }> => d.state === 'refused',
  );
  if (refused)
    return {
      text: `the tests tried ${hp} (${refused.name}), which is not reachable from handoff checks: ${refused.reason}`,
      environment: hp,
    };
  if (declared.length)
    return {
      text: `the tests could not connect to ${hp} (${(declared[0] as TestServiceDecision).name}): nothing accepted the connection on this workstation`,
      environment: hp,
    };
  return {
    text: `the tests tried ${hp}, which is not declared in ${TEST_SERVICES_SETTING_NAME}; handoff checks can reach only declared test services`,
    environment: hp,
  };
}

const cmdText = (argv: readonly string[]): string => argv.join(' ').slice(0, 500);
const LIST_MAX = 20;

/** The refusal's line about a guard test: what it checks and why it ran. */
function guardLine(plan: GuardPlan): string {
  const g = plan.guard;
  const files = g.tests.map((t) => guardTestPath(g, t)).join(', ');
  const m = plan.matched ?? [];
  const why = m.length
    ? ` It ran because the card changed ${m[0]}${m.length > 1 ? ` (and ${m.length - 1} more)` : ''}.`
    : '';
  return `the guard "${g.name}" (${files}) checks the whole codebase, not only the files you changed: ${g.about}.${why}`;
}

/** The report's sentence about the guards: which ran and how, which were skipped and why ('' without guards). */
export function guardSentence(guards: readonly GuardReport[]): string {
  if (!guards.length) return '';
  const ran = guards
    .filter((g) => g.ran)
    .map(
      (g) =>
        `${g.name} ${g.status === 'passed' ? 'passed' : g.status === 'deferred' ? 'failed (deferred)' : g.status}${g.counts ? ` (${g.counts})` : ''}`,
    );
  const noMatch = guards.filter((g) => g.skipped === 'no_match').map((g) => g.name);
  const noSuite = guards.filter((g) => g.skipped === 'no_suite').map((g) => g.name);
  const noCommand = guards.filter((g) => g.skipped === 'no_command').map((g) => g.name);
  const parts = [
    ...ran,
    ...(noMatch.length ? [`skipped, no changed path matched: ${noMatch.join(', ')}`] : []),
    ...(noSuite.length ? [`skipped, no unit suite for its workspace here: ${noSuite.join(', ')}`] : []),
    ...(noCommand.length
      ? [`skipped, its unit suite's command cannot run one test file: ${noCommand.join(', ')}`]
      : []),
  ];
  return `Guard tests: ${parts.join('; ')}.`;
}

function refusalText(
  blocking: Array<{ ev: CheckEvidence; log: string; guard?: GuardPlan }>,
  scope?: CheckScope,
  guardText = '',
  cachedNames: string[] = [],
): string {
  const parts: string[] = [];
  for (const { ev, log, guard } of blocking) {
    const what = ev.kind === 'unit' ? 'the unit tests' : 'the check';
    const lines: string[] = [];
    if (guard) {
      lines.push(guardLine(guard));
      const fixAt = guard.guard.fixIn ?? guard.matched?.[0];
      if (fixAt && scope && !scope.defer && scope.reportHint && !scope.mayEdit(fixAt))
        lines.push(`Only a ${scope.ownerOf(fixAt)} can fix ${fixAt}. ${scope.reportHint}`);
    }
    if (ev.environment !== undefined) {
      lines.push(
        `${what} "${ev.name}" (\`${ev.command}\`) could not run: this is an environment problem on this workstation, not a failure in your code: ${ev.summary}.`,
        `Ask DevOps to start it (\`aom devops "start the test service ${ev.environment}"\`) or ask with \`aom question --topic environment\`, quoting this. Do not change or skip tests to get around it.`,
      );
      lines.push(...outputLines(ev));
    } else if (ev.unfinished) {
      lines.push(`${what} "${ev.name}" (\`${ev.command}\`) did not finish (no failures): ${ev.summary}.`);
      lines.push(...outputLines(ev));
    } else if (overloadedTimeout(ev)) {
      const m = (ev.load?.retry ?? ev.load?.first) as MachineLoad;
      lines.push(
        `${what} "${ev.name}" (\`${ev.command}\`) timed out because the machine was overloaded: ${overloadedText(m).replace(/^The machine was overloaded: /, '')} This is an environment problem on this workstation, not a failure in your code or in the check.`,
      );
      if (ev.timeoutRetry?.retryLimitMin)
        lines.push(
          ev.load?.waitedMs
            ? `It was run once more after waiting ${plural(Math.max(1, Math.round(ev.load.waitedMs / 60_000)), 'minute')} for the load to drop, and timed out again.`
            : 'It was run once more and timed out again.',
        );
      lines.push(
        'Wait a few minutes and run `aom handoff` again: the checks run afresh. Do not change the check, its limits or the tests.',
      );
      lines.push(...outputLines(ev));
    } else if (ev.status === 'error' || ev.status === 'timeout') {
      lines.push(
        `${what} "${ev.name}" (\`${ev.command}\`) did not produce a verdict (${ev.status === 'timeout' ? 'timed out' : 'error'}): ${ev.summary}.`,
      );
      if (ev.status === 'timeout' && ev.timeoutRetry)
        lines.push(
          `It ran past its own time limit, so this is not a finding in your code. If the workstation was busy, the project owner can raise the limit: ${checkTimeLimitHint(ev.kind)}. Ask with \`aom question --topic environment\`, quoting this.`,
        );
      const at = ev.status === 'timeout' ? (ev.load?.retry ?? ev.load?.first) : undefined;
      if (at) lines.push(loadAtTimeoutText(at));
      lines.push(...outputLines(ev));
    } else {
      lines.push(`${what} "${ev.name}" (\`${ev.command}\`) fails: ${ev.summary}.`);
      const inChanged = ev.introducedCount ?? ev.introduced.length;
      if (inChanged)
        lines.push(`In files this card changed (${inChanged}):`, ...ev.introduced.map((l) => `  ${l}`));
      if (ev.elsewhereCount)
        lines.push(`In other files (${ev.elsewhereCount}):`, ...ev.elsewhere.map((l) => `  ${l}`));
      if (ev.owed?.length && !scope?.defer) {
        lines.push(
          `Only a ${ev.owedBy ?? 'builder'} can fix these files (you may not edit them): ${ev.owed.length} problem(s), listed above.`,
        );
        if (scope?.reportHint) lines.push(scope.reportHint);
      }
    }
    if (ev.owed?.length && scope?.defer)
      lines.push(
        `Owed by the ${ev.owedBy ?? 'tester'} (does not block you, ${ev.owedCount ?? ev.owed.length}):`,
        ...ev.owed.map((l) => `  ${l}`),
      );
    if (ev.fix && ev.name === ASSISTANT_PACK_CHECK_NAME)
      lines.push(
        `Fix: run \`${ev.fix}\` (it rebuilds the pack from the help articles; never edit the pack by hand), commit the result, then hand off again.`,
      );
    else if (ev.fix)
      lines.push(`Fix: \`${ev.fix}\` may repair formatting and imports: run it, review the diff, commit.`);
    if (log) lines.push(`Full output: ${log}`);
    parts.push(lines.join('\n'));
  }
  if (cachedNames.length)
    parts.push(
      `${cachedNames.map((n) => `"${n}"`).join(', ')} refused with a result from an earlier run at this commit (cached in this shift). If something outside git changed since (for example node_modules was removed or reinstalled), run \`aom checks rerun\`, then hand off again. Never make an empty commit to get a new result.`,
    );
  // every blocking row timed out on an overloaded machine: wait and run again, no question (it would Block the card)
  const allOverloaded = blocking.length > 0 && blocking.every(({ ev }) => overloadedTimeout(ev));
  parts.push(
    (allOverloaded
      ? [
          'The machine was overloaded by other work: this is not a failure in your code. Wait a few minutes, then run `aom handoff` again.',
          'Nothing was handed on.',
        ]
      : [
          'Every lint, format and typecheck finding blocks, in any file of the repository, also in files you did not change. Fix them, commit, then run `aom handoff` again.',
          'If a check itself cannot run here (a missing tool, a broken environment), ask with `aom question --topic environment`, quoting this.',
          'Nothing was handed on.',
        ]
    ).join('\n'),
  );
  if (guardText) parts.push(guardText);
  const text = parts.join('\n\n');
  return text.length <= REFUSAL_MAX
    ? text
    : `${text.slice(0, REFUSAL_MAX - 40)}\n[cut]\nNothing was handed on.`;
}

/** Splits a failed check's findings into the role's own and those it may not edit (owed by another role). */
function splitFindings(
  a: Attribution,
  scope: CheckScope | undefined,
): { own: Finding[]; owed: Finding[]; owedBy?: string } {
  if (!scope) return { own: a.findings, owed: [] };
  const own: Finding[] = [];
  const owed: Finding[] = [];
  const owners = new Set<string>();
  for (const f of a.findings) {
    const editable = f.paths.length === 0 || f.paths.some((p) => scope.mayEdit(p));
    if (editable) own.push(f);
    else {
      owed.push(f);
      for (const p of f.paths) owners.add(scope.ownerOf(p));
    }
  }
  return { own, owed, ...(owners.size ? { owedBy: [...owners].join(' or ') } : {}) };
}

/**
 * After a package install in `dir`, every shift working there gets an EMPTY check cache (the environment changed, the
 * cached results are from before it). The map is replaced, not cleared: a check run already in flight keeps writing into
 * the old map, so its pre-install results are not cached. Shifts in other worktrees keep theirs. Returns how many shifts
 * lost their cache.
 */
export function forgetCheckResultsIn(
  shifts: Iterable<{
    worktree?: { path: string } | undefined;
    checkCache?: Map<string, unknown> | undefined;
  }>,
  dir: string,
): number {
  const key = resolve(dir);
  let n = 0;
  for (const s of shifts)
    if (s.worktree && resolve(s.worktree.path) === key && s.checkCache) {
      s.checkCache = new Map();
      n++;
    }
  return n;
}

/**
 * Runs the confirmed checks of the card's repository on the committed tree (the worktree, after the autocommit), one after
 * the other under a shared budget, in the order format, lint, typecheck; then a builder's unit test runs under their own
 * budget, up to `concurrency` at a time (never two that name the same `exclusive` resource); their rows keep the job order. Whole repository: a finding in any file refuses the handoff (findings are grouped by "this card changed" only to
 * guide the agent). A check that produced no verdict (error, timeout) refuses too. A builder's findings only in files it
 * may not edit (E2E test content) are `deferred`, owed by the tester.
 */
export async function runHandoffChecks(i: RunChecksInput): Promise<RunChecksResult> {
  const now = i.now ?? Date.now;
  const spawnImpl = i.spawnImpl ?? nodeSpawn;
  const changed = new Set(i.changedPaths);
  const evidence: CheckEvidence[] = [];
  const logs: string[] = [];
  /** Parallel to `evidence`: why the job could not run, when it could not. */
  const notRuns: Array<string | undefined> = [];
  /** Parallel to `evidence`: the guard test a row is for. */
  const guardOf: Array<GuardPlan | undefined> = [];
  /** Parallel to `evidence`: the row came from the shift's cache. */
  const cachedOf: boolean[] = [];
  const sha8 = i.headSha.slice(0, 8);
  const exists = (rel: string) => existsSync(join(i.worktree, rel));
  try {
    mkdirSync(i.logDir, { recursive: true });
  } catch {
    // the log is a convenience
  }

  interface Job {
    suite: IntegrationSuite;
    kind: 'check' | 'unit';
    argv: string[];
    timeoutMin: number;
    narrowed?: UnitRun['narrowed'];
    /** The built-in assistant pack check (the generator's `--check`). */
    pack?: true;
    /** A guard test (run whatever the related run selects, never narrowed). */
    guard?: GuardPlan;
  }
  const checkJobs: Job[] = [...i.suites]
    .map((suite, ix) => ({ suite, ix }))
    .sort((a, b) => checkOrder(a.suite) - checkOrder(b.suite) || a.ix - b.ix)
    .map(({ suite }) => ({ suite, kind: 'check' as const, argv: suite.cmd, timeoutMin: suite.timeoutMin }));
  if (i.assistantPack !== false && assistantPackApplies(i.worktree, i.changedPaths))
    checkJobs.unshift({
      // seconds of work: it runs first, so lint can never leave it without budget
      suite: {
        name: ASSISTANT_PACK_CHECK_NAME,
        cwd: '.',
        timeoutMin: 2,
        fix: [ASSISTANT_PACK_COMMAND],
      } as unknown as IntegrationSuite,
      kind: 'check',
      argv: [...ASSISTANT_PACK_CHECK_ARGV],
      timeoutMin: 2,
      pack: true,
    });
  const unitJobs: Job[] = [];
  // guards first: a long related run can never leave them without budget; they never go through `narrowUnitRun`
  const guardPlans = i.guardUnits
    ? planGuards({
        worktree: i.worktree,
        changed: i.changedPaths,
        units: i.guardUnits,
        ...(i.guardTable ? { table: i.guardTable } : {}),
      })
    : [];
  for (const plan of guardPlans) {
    if (!plan.suite || !plan.argv) continue;
    unitJobs.push({
      suite: { ...plan.suite, name: `guard ${plan.guard.name}` },
      kind: 'unit',
      argv: plan.argv,
      timeoutMin: plan.guard.timeoutMin ?? GUARD_TIMEOUT_MIN,
      guard: plan,
    });
  }
  for (const u of i.units ?? []) {
    if (!u.handoffCmd?.length) {
      evidence.push({
        name: u.name.slice(0, 60),
        command: cmdText(u.cmd),
        cwd: u.cwd,
        kind: 'unit',
        status: 'regression_only',
        exitCode: null,
        durationMs: 0,
        summary: 'not run at handoff: runs at regression',
        introduced: [],
        elsewhere: [],
        elsewhereCount: 0,
      });
      logs.push('');
      notRuns.push(undefined);
      guardOf.push(undefined);
    }
  }
  for (const r0 of handoffUnitRuns(i.units ?? [], i.changedPaths, exists)) {
    const r = isSafeRelativeDir(r0.suite.cwd)
      ? await narrowUnitRun(r0, resolve(i.worktree, r0.suite.cwd))
      : r0;
    unitJobs.push({
      suite: r.suite,
      kind: 'unit',
      argv: r.argv,
      ...(r.narrowed ? { narrowed: r.narrowed } : {}),
      timeoutMin: r.suite.handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN,
    });
  }

  /**
   * A guard row's own rules on top of the unit verdict (it mutates the row and returns why it could not run): a run that
   * counted no test is an error (a wrong path must never pass through `--passWithNoTests`); a failure lists the failing
   * assertions; a failure whose fix is in a file the role may not edit is deferred to its owner when the role defers.
   */
  const judgeGuard = (
    plan: GuardPlan,
    ev: CheckEvidence,
    output: string,
    notRun: string | undefined,
  ): string | undefined => {
    const g = plan.guard;
    if (ev.status === 'passed' && !unitCounts(output).tests?.total) {
      ev.status = 'error';
      ev.summary =
        'the guard test file did not run (no tests counted): check the guard table and the test file';
      Object.assign(ev, outputEnds(output));
      return ev.summary;
    }
    if (ev.status !== 'failed') return notRun;
    const prefix = ev.cwd && ev.cwd !== '.' ? `${ev.cwd.replace(/\/+$/, '')}/` : '';
    const lines = failingTests(output, LIST_MAX).map((t) => {
      const first = t.message
        ?.split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l);
      return `FAIL ${prefix}${t.file}${t.name ? ` > ${t.name}` : ''}${first ? `: ${first}` : ''}`.slice(
        0,
        300,
      );
    });
    if (lines.length) {
      ev.introduced = lines.slice(0, LIST_MAX);
      ev.introducedCount = lines.length;
    }
    if (g.fixIn && i.scope?.defer && !i.scope.mayEdit(g.fixIn)) {
      const owedBy = i.scope.ownerOf(g.fixIn);
      ev.status = 'deferred';
      ev.owed = ev.introduced.length ? ev.introduced : [`FAIL ${guardTestPath(g, g.tests[0] ?? '')}`];
      ev.owedCount = ev.introducedCount ?? ev.owed.length;
      ev.owedBy = owedBy;
      ev.introduced = [];
      delete ev.introducedCount;
      ev.summary =
        `${ev.summary}; owed by the ${owedBy}: the fix is in ${g.fixIn}, which you may not edit; does not block this handoff`.slice(
          0,
          500,
        );
    }
    return notRun;
  };

  const handoffMin = i.handoffBudgetMs ? Math.round(i.handoffBudgetMs / 60_000) : 0;
  /** What one job came to: its evidence row, its log file, and the cache key when the row may be cached. */
  type JobRow = {
    ev: CheckEvidence;
    log: string;
    cacheKey?: string;
    notRun?: string;
    guard?: GuardPlan;
    /** The row came from the shift's cache (an earlier run at this commit), not from a run now. */
    cached?: boolean;
  };
  /** `budget` grows when a timeout retry is granted (GWP-454), so the retry and the jobs after it lose no time. */
  type Group = { started: number; budget: number; deadlineCut: boolean };
  const minuteMs = i.minuteMs ?? 60_000;
  /**
   * The share of the timeout retry allowance claimed so far (ms). A retry claims its share in the same tick as the
   * allowance check, before any await, so runs that time out together never claim the same share; a retry that does
   * not start gives its share back.
   */
  let reservedMs = 0;
  /** What the timeout retries that really started added to the deadline of this handoff so far (ms). */
  let extraMs = 0;
  const runJob = async (job: Job, ix: number, group: Group): Promise<JobRow> => {
    const { budget, deadlineCut } = group;
    {
      const { suite } = job;
      const base = {
        name: suite.name.slice(0, 60),
        command: cmdText(job.argv),
        cwd: suite.cwd,
        kind: job.kind,
        ...(suite.fix ? { fix: suite.fix.join(' ').slice(0, 500) } : {}),
      };
      const fail = (status: 'error' | 'timeout', summary: string, durationMs = 0): JobRow => ({
        ev: {
          ...base,
          status,
          exitCode: null,
          durationMs,
          summary,
          introduced: [],
          elsewhere: [],
          elsewhereCount: 0,
        },
        log: '',
        notRun: summary.slice(0, 300),
      });
      if (!isSafeRelativeDir(suite.cwd)) return fail('error', 'the folder must stay inside the repository');
      const nar = job.narrowed;
      const noteText = nar
        ? `${relatedScopeNote(i.postMergeUnits === true)} (related would select ${nar.wouldSelect} of ${nar.suiteFiles} test files, ran ${nar.ran})`
        : '';
      if (nar && nar.ran === 0) {
        return {
          ev: {
            ...base,
            status: 'passed',
            exitCode: null,
            durationMs: 0,
            summary: `passed: no test file imports or is named after the changed files; ${noteText}`.slice(
              0,
              500,
            ),
            introduced: [],
            elsewhere: [],
            elsewhereCount: 0,
            narrowed: nar,
          },
          log: '',
        };
      }
      const key = `${i.headSha}\0${job.kind}\0${suite.name}\0${job.argv.join(' ')}\0${suite.cwd}`;
      const hit = i.cache?.get(key);
      if (hit) return { ev: hit.evidence, log: hit.log, cached: true };
      // taken when the job really starts, after it waited for a slot or for a resource it must not share
      const remaining = group.budget - (now() - group.started);
      if (remaining <= 1000) {
        if (job.kind === 'unit') {
          return {
            ev: {
              ...base,
              status: 'timeout',
              unfinished: 'not_run',
              exitCode: null,
              durationMs: 0,
              summary:
                deadlineCut && handoffMin
                  ? `not run: the handoff deadline was reached (the ${handoffMin}-minute handoff budget was used up)`
                  : 'not run: deadline reached',
              introduced: [],
              elsewhere: [],
              elsewhereCount: 0,
            },
            log: '',
          };
        }
        return fail(
          'error',
          deadlineCut
            ? handoffMin
              ? `not run: the handoff deadline was reached (the ${handoffMin}-minute handoff budget was used up)`
              : 'not run: the handoff deadline was reached'
            : `not run: the ${Math.round(budget / 60_000)}-minute budget was used up`,
        );
      }
      if (!i.launch) return fail('error', 'this runner cannot run checks');
      // stopped: do not spawn a process only to kill it at once
      if (i.signal?.aborted) return fail('error', 'stopped: the shift ended while the check was running');
      let l: CheckLaunch;
      try {
        // one key per job: the tmp dir (HOME, /tmp, the service forwarders' sockets) is named after it, so runs at the same time share none
        l = await i.launch(job.argv, `${job.kind === 'unit' ? 'u' : 'c'}${ix}-${sha8}`, {
          unit: job.kind === 'unit',
        });
      } catch (err) {
        return fail('error', (err instanceof Error ? err.message : String(err)).slice(0, 500));
      }
      const cwd = resolve(i.worktree, suite.cwd);
      const logBase = `${job.kind === 'unit' ? 'unit-' : ''}${slug(suite.name)}-${sha8}`;
      /** Runs the launched command once with `limitMs`, then writes its log (`-retry` for a timeout retry). */
      const attempt = async (launched: CheckLaunch, limitMs: number, logSuffix: string) => {
        const started = now();
        let c: Captured;
        try {
          c = await capture(launched, cwd, limitMs, i.signal, spawnImpl);
        } finally {
          launched.forwards?.close();
        }
        const ms = Math.max(0, now() - started);
        const logPath = join(i.logDir, `${logBase}${logSuffix}.log`);
        let written = '';
        try {
          writeFileSync(logPath, c.output);
          written = logPath;
        } catch {
          // not fatal
        }
        return { cap: c, durationMs: ms, output: stripAnsi(c.output), log: written };
      };
      const ownMs = job.timeoutMin * minuteMs;
      let { cap, durationMs, output, log } = await attempt(l, Math.min(ownMs, remaining), '');
      let budgetCut = cap.timedOut && remaining < ownMs;
      // GWP-744: the machine load at a timeout (also one cut by the budget); a probe failure never changes the verdict
      const snapshot = async (): Promise<MachineLoad | undefined> =>
        i.load ? await i.load.snapshot().catch(() => undefined) : undefined;
      const firstLoad = cap.timedOut && !cap.aborted ? await snapshot() : undefined;
      let retryLoad: MachineLoad | undefined;
      let waitedMs = 0;
      // GWP-454: a handoff run stopped at its own limit (not by the budget, not with a failure already seen) runs once more
      let timeoutRetry: CheckEvidence['timeoutRetry'];
      let firstMin: number | undefined;
      let judgeMin = job.timeoutMin;
      let retryNote = '';
      if (
        i.timeoutRetry &&
        cap.timedOut &&
        !cap.aborted &&
        cap.spawnError === undefined &&
        !budgetCut &&
        (job.kind !== 'unit' || (!failureSeen(output).seen && failingTestFiles(output).length === 0))
      ) {
        const retryMin = timeoutRetryMin(job.timeoutMin);
        const grantMs = Math.min(retryMin * minuteMs, i.timeoutRetry.allowanceMs - reservedMs);
        timeoutRetry = { firstLimitMin: job.timeoutMin, firstDurationMs: durationMs };
        if (grantMs < ownMs) {
          retryNote = `; not retried: the timeout retries of this handoff already added ${plural(Math.ceil(reservedMs / 60_000), 'minute')}`;
        } else {
          // an overloaded first timeout may wait for the load to drop first, within what the allowance has left (GWP-744)
          const waitMs =
            firstLoad?.overloaded && i.load
              ? Math.max(0, Math.min(i.load.maxWaitMs, i.timeoutRetry.allowanceMs - reservedMs - grantMs))
              : 0;
          // claimed now, with no await between the check above and this line: a parallel run cannot claim it too
          reservedMs += grantMs + waitMs;
          let started = false;
          try {
            const reaped = await reapGroup(cap.pid);
            if (reaped && waitMs > 0 && i.load && firstLoad && !i.signal?.aborted) {
              i.timeoutRetry.onWait?.({
                name: suite.name,
                kind: job.kind,
                firstLimitMin: job.timeoutMin,
                load: firstLoad,
                maxWaitMs: waitMs,
              });
              const w = await i.load
                .waitForDrop(firstLoad.threshold, waitMs, i.signal)
                .catch(() => ({ waitedMs: 0, dropped: false }));
              waitedMs = Math.min(waitMs, Math.max(0, Math.round(w.waitedMs)));
            }
            if (!reaped) {
              retryNote = "; not retried: the first run's processes did not stop";
            } else if (!i.signal?.aborted) {
              let l2: CheckLaunch;
              try {
                l2 = await i.launch(job.argv, `${job.kind === 'unit' ? 'u' : 'c'}${ix}r-${sha8}`, {
                  unit: job.kind === 'unit',
                });
              } catch (err) {
                return fail(
                  'error',
                  `${(err instanceof Error ? err.message : String(err)).slice(0, 400)} (the timeout retry could not start)`,
                  durationMs,
                );
              }
              started = true;
              // the deadline grows by the retry's own limit and its wait: it is never cut by the budget and later jobs lose no time
              extraMs += grantMs + waitedMs;
              group.budget += grantMs + waitedMs;
              const retryLimitMin = Math.max(
                job.timeoutMin,
                Math.min(retryMin, Math.floor(grantMs / minuteMs)),
              );
              i.timeoutRetry.onRetry?.({
                name: suite.name,
                kind: job.kind,
                firstLimitMin: job.timeoutMin,
                retryLimitMin,
                retryMs: grantMs + waitedMs,
                waitedMs,
                ...(firstLoad?.overloaded ? { overloaded: firstLoad } : {}),
              });
              const firstDurationMs = durationMs;
              l = l2;
              ({ cap, durationMs, output, log } = await attempt(l2, grantMs, '-retry'));
              durationMs += firstDurationMs;
              budgetCut = false;
              timeoutRetry = { firstLimitMin: job.timeoutMin, retryLimitMin, firstDurationMs };
              firstMin = job.timeoutMin;
              judgeMin = retryLimitMin;
              const waitText = waitedMs
                ? `; it waited ${plural(Math.max(1, Math.round(waitedMs / 60_000)), 'minute')} for the load to drop before the retry`
                : '';
              const overloadedFirst = firstLoad?.overloaded
                ? ` because the machine was overloaded (${machineLoadLine(firstLoad)})`
                : '';
              retryNote =
                cap.timedOut && !cap.aborted
                  ? waitText
                  : !cap.aborted && cap.spawnError === undefined && cap.exitCode === 0
                    ? overloadedFirst
                      ? `; passed on retry; the first run timed out after ${plural(job.timeoutMin, 'minute')}${overloadedFirst}, and the retry ran after the load dropped (limit ${plural(retryLimitMin, 'minute')})`
                      : `; the first run timed out after ${plural(job.timeoutMin, 'minute')}, passed on retry (limit ${plural(retryLimitMin, 'minute')})`
                    : ` (after the first run timed out after ${plural(job.timeoutMin, 'minute')}${overloadedFirst})${waitText}`;
              if (cap.timedOut && !cap.aborted) retryLoad = await snapshot();
            }
          } finally {
            // a retry that did not start gives its share back; one that started gives back the wait it did not use
            if (!started) reservedMs -= grantMs + waitMs;
            else reservedMs -= waitMs - waitedMs;
          }
        }
      }
      let ev: CheckEvidence;
      let notRun: string | undefined;
      const budgetText = handoffMin
        ? `timed out: the ${handoffMin}-minute handoff budget ran out`
        : `timed out: the ${budget >= 60_000 ? `${Math.round(budget / 60_000)}-minute` : `${Math.round(budget / 1000)}-second`} budget for these runs ran out`;
      if (job.kind === 'unit') {
        const failing = failingTestFiles(output);
        const timedOutFailing = cap.timedOut ? failureSeen(output).files : undefined;
        const env = environmentProblem(cap, failing, l);
        const counts = countsText(output);
        const judged = judgeUnit(judgeMin, cap, failing, firstMin);
        const v0: Verdict = env
          ? { status: 'error', summary: `environment problem: ${env.text}` }
          : counts && judged.status === 'passed'
            ? { status: 'passed', summary: `passed: ${counts}` }
            : counts && judged.status === 'failed'
              ? { ...judged, summary: `${judged.summary} (${counts})` }
              : judged;
        const v1: Verdict = !budgetCut
          ? v0
          : v0.unfinished
            ? { ...v0, summary: `not finished, no failures: ${budgetText}` }
            : v0.status === 'failed'
              ? v0
              : { ...v0, summary: budgetText };
        const verdict: Verdict = retryNote ? { ...v1, summary: `${v1.summary}${retryNote}` } : v1;
        const prefix = suite.cwd && suite.cwd !== '.' ? `${suite.cwd.replace(/\/+$/, '')}/` : '';
        const named = (timedOutFailing ?? failing).map((f) => `FAIL ${prefix}${f}`);
        ev = {
          ...base,
          status: verdict.status,
          ...(verdict.unfinished ? { unfinished: verdict.unfinished } : {}),
          exitCode: cap.exitCode,
          durationMs,
          summary: nar
            ? `${verdict.summary.slice(0, 500 - noteText.length - 2)}; ${noteText}`
            : verdict.summary.slice(0, 500),
          ...(nar ? { narrowed: nar } : {}),
          introduced: verdict.status === 'failed' ? named.slice(0, LIST_MAX) : [],
          ...(verdict.status === 'failed' ? { introducedCount: named.length } : {}),
          elsewhere: [],
          elsewhereCount: 0,
          ...(verdict.status === 'error' ||
          verdict.status === 'timeout' ||
          (verdict.status === 'failed' && !named.length)
            ? outputEnds(cap.output)
            : {}),
          ...(env && !budgetCut ? { environment: (env.environment ?? 'test services').slice(0, 200) } : {}),
          ...(timeoutRetry ? { timeoutRetry } : {}),
        };
        if (env || (verdict.noRun && verdict.status !== 'failed')) notRun = ev.summary.slice(0, 300);
        if (job.guard) notRun = judgeGuard(job.guard, ev, output, notRun);
      } else {
        const attributed = job.pack
          ? packAttribution(output, changed)
          : attribute(output, {
              cwd: suite.cwd,
              changed,
              exists,
              argv: job.argv,
              worktree: i.worktree,
              capped: cap.capped,
            });
        const v0 = job.pack
          ? judgePack(judgeMin, cap, attributed, firstMin)
          : judge({ timeoutMin: judgeMin }, cap, attributed, firstMin);
        const verdict = budgetCut ? { ...v0, summary: budgetText } : v0;
        ev = {
          ...base,
          status: verdict.status,
          exitCode: cap.exitCode,
          durationMs,
          summary: `${verdict.summary}${retryNote}`.slice(0, 500),
          ...(timeoutRetry ? { timeoutRetry } : {}),
          introduced: [],
          elsewhere: [],
          elsewhereCount: 0,
          ...(verdict.status === 'error' || verdict.status === 'timeout' ? outputEnds(cap.output) : {}),
        };
        if (verdict.noRun) notRun = ev.summary.slice(0, 300);
        if (verdict.status === 'failed') {
          const { own, owed, owedBy } = splitFindings(attributed, i.scope);
          const blockingFindings = i.scope?.defer ? own : attributed.findings;
          const inChanged = blockingFindings.filter((f) => f.changed).map((f) => f.line);
          const inOther = blockingFindings.filter((f) => !f.changed).map((f) => f.line);
          ev.introduced = inChanged.slice(0, LIST_MAX);
          ev.introducedCount = inChanged.length;
          ev.elsewhere = inOther.slice(0, LIST_MAX);
          ev.elsewhereCount = inOther.length;
          if (owed.length) {
            ev.owed = owed.map((f) => f.line).slice(0, LIST_MAX);
            ev.owedCount = owed.length;
            if (owedBy) ev.owedBy = owedBy;
          }
          if (i.scope?.defer && own.length === 0 && owed.length > 0) {
            // Deferred only when every finding was seen and matched to a file: an incomplete output or a diagnostic that
            // names no file of the repository may hide the role's own problems, so the check then blocks.
            const why = attributed.incomplete
              ? `the output is incomplete (${attributed.incomplete})`
              : attributed.unattributed > 0
                ? `${plural(attributed.unattributed, 'diagnostic line')} name no file of the repository the runner could match`
                : '';
            if (why) {
              const all = attributed.findings;
              const inC = all.filter((f) => f.changed).map((f) => f.line);
              const inO = all.filter((f) => !f.changed).map((f) => f.line);
              ev.introduced = inC.slice(0, LIST_MAX);
              ev.introducedCount = inC.length;
              ev.elsewhere = inO.slice(0, LIST_MAX);
              ev.elsewhereCount = inO.length;
              delete ev.owed;
              delete ev.owedCount;
              delete ev.owedBy;
              ev.summary = `${verdict.summary}; not deferred to the ${owedBy ?? 'tester'}: ${why}`.slice(
                0,
                500,
              );
            } else {
              ev.status = 'deferred';
              ev.summary = `${plural(owed.length, 'problem')} only in files the ${owedBy ?? 'tester'} owns: owed by the ${owedBy ?? 'tester'}, does not block this handoff`;
            }
          }
        }
      }
      if (firstLoad) {
        ev.load = {
          first: firstLoad,
          ...(retryLoad ? { retry: retryLoad } : {}),
          ...(waitedMs ? { waitedMs } : {}),
        };
        if (overloadedTimeout(ev)) {
          const m = retryLoad ?? firstLoad;
          const busy = m.busiest
            .slice(0, 3)
            .map((b) => `${b.label} ${Math.round(b.cpuPct)}%`)
            .join(', ');
          ev.summary =
            `the machine was overloaded (${machineLoadLine(m)}${busy ? `; busiest: ${busy}` : ''}): ${ev.summary}`.slice(
              0,
              500,
            );
          if (notRun) notRun = ev.summary.slice(0, 300);
        }
      }
      return {
        ev,
        log,
        ...(ev.status !== 'error' && ev.status !== 'timeout' ? { cacheKey: key } : {}),
        ...(notRun ? { notRun } : {}),
      };
    }
  };
  /** Runs the jobs with at most `limit` at once; the rows are pushed in job order, so the report is the same at any limit. */
  const runGroup = async (jobs: Job[], budget: number, deadlineCut = false, limit = 1): Promise<void> => {
    const group: Group = { started: now(), budget, deadlineCut };
    const rows = await runScheduled<Job, JobRow>(
      jobs,
      limit,
      (j) => j.suite.exclusive ?? [],
      (j, ix) => runJob(j, ix, group),
      (j, _ix, err): JobRow => ({
        ev: {
          name: j.suite.name.slice(0, 60),
          command: cmdText(j.argv),
          cwd: j.suite.cwd,
          kind: j.kind,
          status: 'error',
          exitCode: null,
          durationMs: 0,
          summary: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          introduced: [],
          elsewhere: [],
          elsewhereCount: 0,
        },
        log: '',
        notRun: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      }),
    );
    for (const [ix, r] of rows.entries()) {
      evidence.push(r.ev);
      logs.push(r.log);
      notRuns.push(r.notRun);
      guardOf.push(jobs[ix]?.guard);
      cachedOf.push(r.cached === true);
      if (r.cacheKey) i.cache?.set(r.cacheKey, { evidence: r.ev, log: r.log });
    }
  };

  // `totalBudgetMs` caps both groups together (the whole handoff must fit inside the agent's command wait).
  const t0 = now();
  const total = i.totalBudgetMs ?? Number.POSITIVE_INFINITY;
  const hasTotal = i.totalBudgetMs !== undefined;
  const checksOwn = i.budgetMs ?? (hasTotal ? total : CHECKS_BUDGET_MS);
  await runGroup(checkJobs, Math.min(checksOwn, total), total <= checksOwn);
  // a timeout retry among the checks moved the handoff deadline by its own limit (GWP-454)
  const unitsOwn = i.unitBudgetMs ?? (hasTotal ? total + extraMs : UNIT_BUDGET_MS);
  const unitsLeft = total + extraMs - (now() - t0);
  await runGroup(
    unitJobs,
    Math.min(unitsOwn, unitsLeft),
    unitsLeft <= unitsOwn,
    Math.max(1, i.concurrency ?? 1),
  );

  const guards: GuardReport[] = guardPlans.map((plan) => {
    const ix = guardOf.indexOf(plan);
    if (ix < 0) return { name: plan.guard.name, ran: false, skipped: plan.skipped ?? 'no_match' };
    const e = evidence[ix] as CheckEvidence;
    // a unit row's summary holds its counts: "passed: <counts>" or "... (<counts>)"
    const counts =
      /\(((?:\d+ failed, \d+ passed of )?\d+ tests?(?: in \d+ files?)?)\)/.exec(e.summary)?.[1] ??
      /^passed: (\d+ tests?(?: in \d+ files?)?)/.exec(e.summary)?.[1];
    return { name: plan.guard.name, ran: true, status: e.status, ...(counts ? { counts } : {}) };
  });
  const guardText = guardSentence(guards);

  // the report holds at most CHECK_EVIDENCE_MAX entries (a project at both caps plus the pack check): blocking ones first
  if (evidence.length > CHECK_EVIDENCE_MAX) {
    const order = evidence
      .map((e, ix) => ({
        e,
        l: logs[ix] ?? '',
        n: notRuns[ix],
        g: guardOf[ix],
        c: cachedOf[ix] === true,
        rank: checkStatusPasses(e.status) ? 1 : 0,
        ix,
      }))
      .sort((a, b) => a.rank - b.rank || a.ix - b.ix)
      .slice(0, CHECK_EVIDENCE_MAX)
      .sort((a, b) => a.ix - b.ix);
    evidence.splice(0, evidence.length, ...order.map((o) => o.e));
    logs.splice(0, logs.length, ...order.map((o) => o.l));
    notRuns.splice(0, notRuns.length, ...order.map((o) => o.n));
    guardOf.splice(0, guardOf.length, ...order.map((o) => o.g));
    cachedOf.splice(0, cachedOf.length, ...order.map((o) => o.c));
  }

  const blockingIdx = evidence.flatMap((e, ix) => (checkStatusPasses(e.status) ? [] : [ix]));
  const blocking = blockingIdx.map((ix) => evidence[ix] as CheckEvidence);
  const couldNotRun = blockingIdx.flatMap((ix) => {
    const reason = notRuns[ix];
    const e = evidence[ix] as CheckEvidence;
    return reason ? [{ name: e.name, command: e.command, reason }] : [];
  });
  const refusalRows = blockingIdx.map((ix) => {
    const g = guardOf[ix];
    return { ev: evidence[ix] as CheckEvidence, log: logs[ix] ?? '', ...(g ? { guard: g } : {}) };
  });
  const cachedNames = blockingIdx.flatMap((ix) =>
    cachedOf[ix] ? [(evidence[ix] as CheckEvidence).name] : [],
  );
  const refusal = blocking.length ? refusalText(refusalRows, i.scope, guardText, cachedNames) : '';
  // the same refusal from cached results reads like the fresh one, so the card does not get it twice
  const refusalKey =
    blocking.length && cachedNames.length ? refusalText(refusalRows, i.scope, guardText) : refusal;
  const bits = evidence.map((e) => {
    const n = e.kind === 'unit' ? `unit tests "${e.name}"` : e.name;
    // a timeout that could have been retried but was not (no allowance left, or the retry could not start)
    const notRetried = e.timeoutRetry !== undefined && e.timeoutRetry.retryLimitMin === undefined;
    return e.status === 'passed'
      ? e.timeoutRetry?.retryLimitMin
        ? `${n} passed on retry (the first run timed out at its ${e.timeoutRetry.firstLimitMin}-min limit${e.load?.first.overloaded ? ' while the machine was overloaded' : ''}; retry limit ${e.timeoutRetry.retryLimitMin} min)`
        : `${n} passed`
      : e.status === 'deferred'
        ? `${n}: ${e.summary}`
        : e.status === 'regression_only'
          ? `${n} not run at handoff (runs at regression)`
          : e.unfinished === 'not_run'
            ? `${n} not run (deadline reached)`
            : e.unfinished
              ? notRetried
                ? `${n} timed out (no failures), not retried`
                : `${n} not finished (no failures)`
              : overloadedTimeout(e)
                ? `${n} timed out (the machine was overloaded)${notRetried ? ', not retried' : ''}`
                : e.status === 'timeout' && notRetried
                  ? `${n} timed out, not retried`
                  : `${n} ${e.status}`;
  });
  const extraMin = Math.ceil(extraMs / 60_000);
  const retryText = extraMs
    ? `Timeout retries added up to ${extraMin} min${handoffMin ? ` to the ${handoffMin}-min handoff budget` : ' to the handoff deadline'}.`
    : '';
  const summary = [bits.length ? `Checks: ${bits.join('; ')}.` : '', retryText, guardText]
    .filter(Boolean)
    .join(' ');
  return {
    evidence,
    blocking,
    refusal,
    refusalKey,
    summary,
    couldNotRun,
    guards,
    ...(i.signal?.aborted ? { aborted: true as const } : {}),
  };
}
