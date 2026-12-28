import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from '@playwright/test';
import { E2E_DIR, IN_AGENT_SESSION, paths, ROOT } from './env.ts';
import { withWaitBudget } from './wait-budget.ts';

/**
 * Runner processes started by the tests (pair + start). The default runner (`paths.runnerData`) is the one the M1
 * specs use; M3 specs run more runners, each with its own data dir (`home`). Pids are recorded so global teardown can
 * kill them all.
 */
const current = new Map<string, ChildProcess>();
const logFile = (home: string) => (home === paths.runnerData ? paths.runnerLog : `${home}.out.log`);

/** A test runner's own policy folder, beside its data dir in E2E_DIR (never ~/.config/aom-runner). */
export const runnerPolicyDir = (home: string = paths.runnerData): string => `${home}-policy`;

/** A test runner's own tool folder, beside its data dir (never the computer's real one); not created, so nothing to trust. */
export const runnerToolchainsDir = (home: string = paths.runnerData): string => `${home}-toolchains`;

export function runnerEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AOM_RUNNER_MOCK: '1',
    AOM_ALLOW_LOCAL_REMOTES: '1',
    AOM_MOCK_STEP_MS: process.env.AOM_MOCK_STEP_MS ?? '1000',
    AOM_RUNNER_HOME: home,
    // the agents' temp dirs (`aom-<hash>`, `aom-run-*`) live in the suite's dir, which the next run deletes, not in /tmp.
    // Only the runners get it: in the suite's own env it would read as "inside a tester shift" (test-services.ts).
    // A tester shift's own value wins.
    AOM_AGENT_TMP_ROOT: process.env.AOM_AGENT_TMP_ROOT ?? join(E2E_DIR, 'agent-tmp'),
    // every runner (and its CLI calls) reads and writes its own approval settings. The caller's own value never applies
    // (all runners would share one folder); a spec may still pass another one in `extra`.
    AOM_RUNNER_POLICY_DIR: runnerPolicyDir(home),
    // and its own tool folder: the computer's real one is not the tests' to guard (trust step, first-time questions).
    AOM_RUNNER_TOOLCHAINS_ROOT: runnerToolchainsDir(home),
    ...extra,
  };
}

/** The built runner is a prerequisite of every spec that starts one: fail at once and name it, do not wait for a timeout. */
export function assertRunnerBuilt(bin: string = paths.runnerBin): void {
  if (!existsSync(bin))
    throw new Error(
      `the built runner is missing: ${bin} (apps/runner/dist/aom-runner.mjs; build it with pnpm --filter runner build)`,
    );
}

export function pairRunner(
  server: string,
  code: string,
  name: string,
  home = paths.runnerData,
  extraEnv: Record<string, string> = {},
): string {
  assertRunnerBuilt();
  return execFileSync(
    'node',
    [
      paths.runnerBin,
      'pair',
      '--server',
      server,
      '--code',
      code,
      '--name',
      name,
      '--mock',
      '--data-dir',
      home,
    ],
    { env: runnerEnv(home, extraEnv), encoding: 'utf8' },
  );
}

/**
 * The owner's local approval for a test runner, written into that runner's own policy folder before its first start (the runner
 * adopts and seals the file then). Never from an agent session: it refuses, like the runner's own guard, and clears no variable.
 */
export function writeOwnerPolicy(dir: string, policy: Record<string, unknown>): void {
  assertOwnerTerminal();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'policy.json'), `${JSON.stringify(policy)}\n`, { mode: 0o600 });
}

/** Every helper that writes the owner's local approval settings starts here: never from an agent session. */
export function assertOwnerTerminal(): void {
  if (IN_AGENT_SESSION)
    throw new Error('the local approval settings are never written from an agent session');
}

/** The runner of `home` has started (and sealed its policy) already. */
export const runnerStarted = (home: string): boolean =>
  existsSync(join(runnerPolicyDir(home), 'policy.key')) || existsSync(join(home, 'keys', 'policy-sealed'));

/**
 * The owner's choices made at setup, written before the runner's first start (the runner adopts and seals them then):
 * merged into what this run already wrote there (the vault approvals), never replacing it.
 */
export function ownerSetupBeforeStart(
  home: string,
  settings: { setupDone?: true; hygiene?: 'run' | 'ask' },
): void {
  assertOwnerTerminal();
  if (runnerStarted(home))
    throw new Error(`the runner of ${home} has started already: set this before its first start`);
  const dir = runnerPolicyDir(home);
  const file = join(dir, 'policy.json');
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1 };
  writeOwnerPolicy(dir, { ...cur, ...settings });
}

/** `guildwise-runner devops grant <org> --agent <agent>` on the runner of `home`, as the owner would type it. */
export function grantDevops(home: string, grant: { orgId: string; agentId: string }): string {
  assertOwnerTerminal();
  return execFileSync('node', [paths.runnerBin, 'devops', 'grant', grant.orgId, '--agent', grant.agentId], {
    env: runnerEnv(home),
    encoding: 'utf8',
  });
}

/** `guildwise-runner maintenance on|off <org>` on the runner of `home`, as the owner would type it. */
export function maintenanceSwitch(home: string, state: 'on' | 'off', orgId: string): string {
  assertOwnerTerminal();
  return execFileSync('node', [paths.runnerBin, 'maintenance', state, orgId], {
    env: runnerEnv(home),
    encoding: 'utf8',
  });
}

/** `guildwise-runner deny <id>` on the runner of `home`, as the owner would type it. */
export function denyHeld(home: string, holdId: string): string {
  assertOwnerTerminal();
  return execFileSync('node', [paths.runnerBin, 'deny', holdId], { env: runnerEnv(home), encoding: 'utf8' });
}

/** `guildwise-runner approve <id>` at a terminal (it asks; `yes` is typed), as the owner would. Linux and macOS. */
export function approveHeld(home: string, holdId: string): string {
  assertOwnerTerminal();
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const cmd = [process.execPath, paths.runnerBin, 'approve', holdId].map(quote).join(' ');
  const args =
    process.platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', cmd] : ['-qec', cmd, '/dev/null'];
  const r = spawnSync('script', args, {
    env: runnerEnv(home),
    input: 'yes\n',
    encoding: 'utf8',
    timeout: 60_000,
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\r/g, '');
  if (r.status !== 0) throw new Error(`approve ${holdId} failed (${r.status}): ${out}`);
  return out;
}

export function addRepoRoot(dir: string, home = paths.runnerData): void {
  assertRunnerBuilt();
  execFileSync('node', [paths.runnerBin, 'repos', 'add', dir, '--data-dir', home], {
    env: runnerEnv(home),
    encoding: 'utf8',
  });
}

export function startRunner(extraEnv: Record<string, string> = {}, home = paths.runnerData): ChildProcess {
  assertRunnerBuilt();
  stopOtherSpecsRunners();
  const out = openSync(logFile(home), 'a');
  const child = spawn('node', [paths.runnerBin, 'start', '--mock', '--data-dir', home], {
    env: runnerEnv(home, extraEnv),
    stdio: ['ignore', out, out],
    detached: true,
  });
  closeSync(out);
  current.set(home, child);
  recordPid(home, child.pid, specFile());
  return child;
}

/**
 * A runner process whose `ci.run` answers come from a script (e2e/support/ci-script-host.ts, run with the repository's tsx):
 * the product's runner host with the CI executor swapped, and `deploy.*` approved. `AOM_E2E_CI_SCRIPT` names the folder with
 * the answers and the received commands (see ci-script.ts). Stopped by the global teardown like any recorded runner.
 */
export function startScriptedCiRunner(
  extraEnv: Record<string, string>,
  home = paths.runnerData,
): ChildProcess {
  stopOtherSpecsRunners();
  const tsxCli = join(
    dirname(createRequire(join(ROOT, 'package.json')).resolve('tsx/package.json')),
    'dist',
    'cli.mjs',
  );
  const out = openSync(logFile(home), 'a');
  const child = spawn(process.execPath, [tsxCli, join(ROOT, 'e2e', 'support', 'ci-script-host.ts')], {
    env: runnerEnv(home, extraEnv),
    stdio: ['ignore', out, out],
    detached: true,
    cwd: ROOT,
  });
  closeSync(out);
  current.set(home, child);
  recordPid(home, child.pid, specFile());
  return child;
}

/** SIGKILL the runner process group (the runner plus any mock-agent child), like a crash. */
export function killRunner(signal: NodeJS.Signals = 'SIGKILL', home = paths.runnerData): void {
  const pid = current.get(home)?.pid ?? readPids()[home];
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
  // A pause (SIGSTOP) and its continue (SIGCONT) keep the runner alive: it must stay known for the next signal and for the stop at the end.
  if (signal === 'SIGSTOP' || signal === 'SIGCONT') return;
  current.delete(home);
  forgetPid(home);
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
/** A live (not zombie) process in the group: a stopped child of this very process stays a zombie until it is reaped. */
const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        // "pid (comm) state ppid pgrp ...": comm may hold spaces and brackets, so read after the last ")"
        const rest = readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').pop()?.split(' ') ?? [];
        if (rest[0] !== 'Z' && Number(rest[2]) === pgid) return true;
      } catch {
        /* gone meanwhile */
      }
    }
    return false;
  } catch {
    return true;
  }
};

/**
 * Stop the runner of `home` and wait until its whole process group is gone (SIGTERM, then SIGKILL after `graceMs`), then
 * forget its pid. Synchronous, because it also runs from a process 'exit' handler. A runner that is ending its shift may
 * still run the end-of-shift branch check, so it must be gone before the next spec makes branches. `graceMs` is a
 * cleanup limit, not a test time limit.
 */
export function stopRunnerSync(home: string, graceMs = 15_000): void {
  const pid = current.get(home)?.pid ?? readPids()[home];
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  for (const until = Date.now() + graceMs; groupAlive(pid) && Date.now() < until; ) sleepSync(100);
  if (groupAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 50 && groupAlive(pid); i++) sleepSync(100);
  }
  current.delete(home);
  forgetPid(home);
}

/** The spec file that is running now ('unknown' outside a test or hook). */
function specFile(): string {
  try {
    return test.info().file;
  } catch {
    return 'unknown';
  }
}

/**
 * Every runner another spec file left behind (also after its failure or a crashed worker) is stopped, and waited for,
 * before this spec starts a runner: all runners share the toy clone, and a runner that sees a card branch another runner
 * made during its own shift removes it. The default-home runner (`paths.runnerData`) is left out on purpose: it belongs
 * to the M1 chain across files (pairing, core-loop, desk, chat ...), which manages it with `stopRunnerAndWait`.
 */
export function stopOtherSpecsRunners(): void {
  const me = specFile();
  for (const [home, owner] of Object.entries(readAll().owners ?? {}))
    if (home !== paths.runnerData && owner !== me) stopRunnerSync(home);
}

// Each Playwright project is one spec file here, in its own worker, and the worker is replaced after a failed test, so
// the worker's exit is the end of the spec: the runners it started stop with it (the default-home runner lives on, see
// stopOtherSpecsRunners). If a project ever matches several files, stopOtherSpecsRunners still covers the gap.
process.once('exit', () => {
  for (const home of [...current.keys()]) if (home !== paths.runnerData) stopRunnerSync(home);
});

type ApiGet = { get(url: string): Promise<{ json(): Promise<unknown> }> };

/** True when the server shows a connected workstation for the caller (`api` is the member's request context). */
export async function runnerConnected(api: ApiGet): Promise<boolean> {
  const body = (await (await api.get('/api/workstations')).json()) as {
    workstations?: Array<{ connected?: boolean }>;
  };
  return (body.workstations ?? []).some((w) => w.connected === true);
}

/**
 * End the default-home runner (SIGTERM, the pid recorded by whichever spec started it) and wait until the server shows
 * no connected workstation for the member, so the next `startRunner()` on the shared workstation is the only one.
 */
export async function stopRunnerAndWait(api: ApiGet, timeoutMs = 30_000): Promise<void> {
  killRunner('SIGTERM');
  await withWaitBudget(timeoutMs, async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await runnerConnected(api))) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('timed out waiting for the runner to disconnect');
  });
}

/** Global teardown: every runner any spec started. */
export function killAllRunners(signal: NodeJS.Signals = 'SIGTERM'): void {
  const homes = new Set([...current.keys(), ...Object.keys(readPids())]);
  for (const h of homes) killRunner(signal, h);
}

/** Global teardown: the policy folders of every runner a spec started (they live as long as the run, restarts need them). */
export function removeRunnerPolicyDirs(): void {
  const homes = new Set([
    ...current.keys(),
    ...Object.keys(readPids()),
    ...Object.keys(readAll().owners ?? {}),
  ]);
  for (const h of homes) rmSync(runnerPolicyDir(h), { recursive: true, force: true });
}

const readAll = (): Record<string, any> =>
  existsSync(paths.pids) ? JSON.parse(readFileSync(paths.pids, 'utf8')) : {};

function readPids(): Record<string, number> {
  const all = readAll();
  return { ...(all.runners ?? {}), ...(all.runner ? { [paths.runnerData]: all.runner } : {}) };
}

function recordPid(home: string, pid: number | undefined, owner: string): void {
  const all = readAll();
  if (home === paths.runnerData) all.runner = pid;
  else all.runners = { ...(all.runners ?? {}), [home]: pid };
  all.owners = { ...(all.owners ?? {}), [home]: owner };
  writeFileSync(paths.pids, JSON.stringify(all));
}

/** Drop the pid of `home`; its owner stays, so the global teardown still knows the home (policy folder). */
function forgetPid(home: string): void {
  const all = readAll();
  if (home === paths.runnerData) delete all.runner;
  else if (all.runners) delete all.runners[home];
  writeFileSync(paths.pids, JSON.stringify(all));
}

/**
 * Linux: SIGTERM the fake web servers of our user (busybox `httpd`, python `http.server`) whose command line names `dir`.
 * The fake docker of the deploy specs starts them in the background and nothing stops them on `compose down`. Limited to
 * web servers because `dir` is a fixed path someone may be reading (`tail -f` of a log). Returns the number signalled.
 */
export function killFakeServers(dir: string): number {
  if (process.platform !== 'linux') return 0;
  const uid = process.getuid?.();
  const inside = `${dir.replace(/\/+$/, '')}/`;
  let n = 0;
  let entries: string[] = [];
  try {
    entries = readdirSync('/proc');
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (uid !== undefined && statSync(`/proc/${name}`).uid !== uid) continue;
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const exe = basename(args[0] ?? '');
      const server =
        exe === 'httpd' || (exe === 'busybox' && args[1] === 'httpd') || args.includes('http.server');
      if (!server || !args.some((a) => a === dir || a.includes(inside))) continue;
      process.kill(Number(name), 'SIGTERM');
      n++;
    } catch {
      /* gone meanwhile, or not ours */
    }
  }
  return n;
}
