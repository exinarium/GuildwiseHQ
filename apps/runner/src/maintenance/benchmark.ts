import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, cp, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSafeGitRef } from '@aom/shared';
import type { MaintenanceKind } from '../policy/maintenance.ts';
import { redactSecrets } from '../secrets/redact.ts';
import type { MaintenanceLogEvent } from './log.ts';
import { maskKnown, scanOutput } from './secret-scan.ts';
import { MAINTENANCE_DEVOPS_WORDS as W } from './words.ts';

/**
 * The review benchmark with this computer's main sign-in, run by the runner for a DevOps shift while the maintenance
 * permission is on for its organization. The real harness (`review-benchmark run`) runs from a worktree the runner makes
 * of a commit of the working branch (merged code only), as the runner user, with an environment built from nothing: the
 * harness reads the sign-in itself from the runner's store, so it never passes through argv, env, the shift or this module.
 */
export const KIND: MaintenanceKind = 'review.benchmark.main_signin';
const MODEL_RE = /^[A-Za-z0-9._:/@-]{1,100}$/;
const CASES_RE = /^[a-z0-9][a-z0-9-]{0,40}(,[a-z0-9][a-z0-9-]{0,40}){0,49}$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const CONSOLE_CAP = 20 * 1024 * 1024;
const TAIL_LINES = 200;
const STOP_GRACE_MS = 10_000;
/** One review call's time limit in the harness, for the run's timeout. */
const CALL_MS = 10 * 60_000;
const EXTRA_MS = 30 * 60_000;

export type JobState = 'running' | 'completed' | 'failed' | 'stopped' | 'timed_out';

export interface BenchmarkJob {
  runId: string;
  orgId: string;
  shiftId: string;
  requestId: string;
  repo: string;
  commit: string;
  models: string[];
  samples: number;
  cases: string | null;
  dryRun: boolean;
  out: string;
  startedAt: string;
  pid: number | null;
  state: JobState;
  exit: number | null;
  result?: string;
  withheld?: number;
  /** Files kept although a secret shape matched in them (no sign-in value): their names, at most 50. */
  flagged?: string[];
  /** How many files were flagged (can be more than the names kept). */
  flaggedCount?: number;
  /** The starting shift's request folder (the copy target at the end). */
  requestDir?: string | null;
  /** Where the output was copied for the shift (absent: it stays in the data dir only). */
  copiedTo?: string;
}

export interface ChildLike {
  pid?: number | undefined;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(ev: 'exit', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface BenchmarkDeps {
  /** The runner's data dir (`--data-dir` of the harness). */
  dataDir: string;
  allowed: (orgId: string, kind: MaintenanceKind) => boolean;
  log: (e: MaintenanceLogEvent) => void;
  /** A card note through the live shift (rejects quietly when it ended). */
  note: (shiftId: string, text: string) => Promise<void>;
  /** The registered clone of this repository for this organization (null: not a repository the runner serves for it). */
  repoOf: (orgId: string, remoteNormalized: string) => Promise<{ localPath: string; name: string } | string>;
  git: (cwd: string, args: string[]) => Promise<{ code: number; stdout: string }>;
  /** The offline, sandboxed dependency install of a worktree (`prepareWorktree`). */
  prepare: (worktree: string) => Promise<{ ok: boolean; note: string }>;
  spawn: (argv: string[], o: { cwd: string; env: Record<string, string> }) => ChildLike;
  /** Stops the process group. */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** The verified node/pnpm bin folders (only when their tool folder matches its pin). */
  verifiedBins: () => string[];
  /** The pnpm executable to start the harness with. */
  pnpm: () => string;
  /**
   * Every Claude sign-in value (configured token or key, and the access and refresh tokens on disk, of the model login and
   * of every MCP sign-in), read in the runner's process for the scan only (never written).
   */
  secretValues: () => string[];
  home: string;
  /** The working folder of a live process (null: gone, or not readable on this platform). */
  pidCwd: (pid: number) => string | null;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  /** The recursive copy of the output at the end (default `copyTree`). */
  copyTree?: (from: string, to: string) => Promise<void>;
}

/** The output copy at the end of a run: off the event loop (libuv's thread pool), links copied as links. */
export function copyTree(from: string, to: string): Promise<void> {
  return cp(from, to, { recursive: true, verbatimSymlinks: true });
}

export interface StartInput {
  orgId: string;
  shiftId: string;
  requestId: string;
  remoteNormalized: string;
  /** The starting shift's request folder: the output is copied there at the end (null: none). */
  requestDir?: string | null;
  /** The working branch of the request card's repository: only its merged code runs (absent: refused). */
  workingBranch?: string | null;
  params: Record<string, unknown>;
}

type Validated = {
  models: string[];
  samples: number;
  cases: string | null;
  dryRun: boolean;
  commit: string | null;
};

export function validateParams(p: Record<string, unknown>): Validated | string {
  const models = Array.isArray(p.model) ? p.model : typeof p.model === 'string' ? [p.model] : [];
  if (models.length < 1 || models.length > 3) return 'name one to three models with --model';
  if (!models.every((m) => typeof m === 'string' && MODEL_RE.test(m))) return 'a model id is not valid';
  const samples = p.samples === undefined ? 3 : p.samples;
  if (typeof samples !== 'number' || !Number.isInteger(samples) || samples < 1 || samples > 20)
    return '--samples is a whole number from 1 to 20';
  const cases = p.cases === undefined ? null : p.cases;
  if (cases !== null && (typeof cases !== 'string' || !CASES_RE.test(cases)))
    return '--cases is a comma-separated list of case ids';
  if (p.dryRun !== undefined && typeof p.dryRun !== 'boolean') return '--dry-run takes no value';
  const commit = p.commit === undefined ? null : p.commit;
  if (commit !== null && (typeof commit !== 'string' || !COMMIT_RE.test(commit.toLowerCase())))
    return '--commit is 7 to 40 hex characters';
  return {
    models: models as string[],
    samples,
    cases,
    dryRun: p.dryRun === true,
    commit: commit ? commit.toLowerCase() : null,
  };
}

/** The harness command line, from validated values only (no shell). */
export function benchArgv(pnpm: string, v: Validated, out: string, dataDir: string): string[] {
  return [
    pnpm,
    '--filter',
    '@aom/runner',
    'exec',
    'tsx',
    'src/cli.ts',
    'review-benchmark',
    'run',
    ...v.models.flatMap((m) => ['--model', m]),
    '--samples',
    String(v.samples),
    ...(v.cases ? ['--cases', v.cases] : []),
    v.dryRun ? '--dry-run' : '--yes',
    '--out',
    out,
    '--data-dir',
    dataDir,
  ];
}

/** The harness environment, built from nothing: no CI, no token, nothing of the runner's own env. */
export function benchEnv(bins: readonly string[], home: string, tmp: string): Record<string, string> {
  return {
    PATH: [...bins, '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    HOME: home,
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
  };
}

const ok = (result: unknown) => ({ ok: true as const, result });
const no = (error: string) => ({ ok: false as const, error });
export type Answer = ReturnType<typeof ok> | ReturnType<typeof no>;

interface Live {
  job: BenchmarkJob;
  tail: string[];
  /** The sign-in values at start (a refresh during the run rotates them); memory only, never on the saved job. */
  startValues: string[];
  consoleBytes: number;
  stopReason: string | null;
  /** The process ended: its end steps run (no stop may signal its pid any more). */
  exited: boolean;
  done: Promise<void>;
}

export class BenchmarkService {
  private live: Live | null = null;
  private readonly root: string;
  private readonly registry: string;
  private readonly now: () => number;

  constructor(private readonly d: BenchmarkDeps) {
    this.root = join(d.dataDir, 'maintenance', 'benchmark');
    this.registry = join(d.dataDir, 'maintenance', 'benchmark-jobs.json');
    this.now = d.now ?? Date.now;
  }

  jobs(): BenchmarkJob[] {
    try {
      const v = JSON.parse(readFileSync(this.registry, 'utf8')) as unknown;
      return Array.isArray(v) ? (v as BenchmarkJob[]) : [];
    } catch {
      return [];
    }
  }

  /** The sign-in values right now; none when they cannot be read (never thrown, never logged). */
  private knownValues(): string[] {
    try {
      return this.d.secretValues();
    } catch {
      return [];
    }
  }

  private save(job: BenchmarkJob): void {
    const all = this.jobs().filter((j) => j.runId !== job.runId);
    all.push(job);
    mkdirSync(join(this.d.dataDir, 'maintenance'), { recursive: true, mode: 0o700 });
    const tmp = `${this.registry}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all.slice(-50), null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.registry);
  }

  /**
   * On runner start: a job left `running` by an earlier runner is marked stopped. Its process group is killed only when
   * the saved pid still runs in that job's worktree, so a reused pid of an unrelated process is never hit.
   */
  markStale(): void {
    for (const j of this.jobs()) {
      if (j.state !== 'running') continue;
      if (j.pid && this.isHarness(j)) {
        try {
          this.d.kill(j.pid, 'SIGKILL');
        } catch {
          // gone already
        }
      }
      const done = { ...j, state: 'stopped' as const, result: W.stoppedRestart };
      this.save(done);
      this.d.log({ ...this.who(done), decision: 'allowed', text: this.endText(done) });
    }
  }

  private isHarness(j: BenchmarkJob): boolean {
    if (!j.pid || !COMMIT_RE.test(j.commit)) return false;
    const cwd = this.d.pidCwd(j.pid);
    if (cwd === null) return false;
    const want = join(this.root, 'by-commit', j.commit);
    if (cwd === want) return true;
    try {
      return cwd === realpathSync(want);
    } catch {
      return false;
    }
  }

  private who(j: Pick<BenchmarkJob, 'shiftId' | 'orgId'>) {
    return { shiftId: j.shiftId, orgId: j.orgId, kind: KIND };
  }

  private refuse(i: { shiftId: string; orgId: string }, reason: string): Answer {
    this.d.log({
      ...this.who(i),
      decision: 'refused',
      text: `Review benchmark refused under the maintenance permission: ${reason}`,
    });
    return no(reason);
  }

  private endText(j: BenchmarkJob): string {
    return `Review benchmark finished under the maintenance permission: ${j.repo} at ${j.commit.slice(0, 12)}, model ${j.models.join(', ')}, ${j.samples} samples, output ${j.out}, result ${j.result ?? j.state}; ${j.withheld ?? 0} files withheld${j.flaggedCount ? `; ${j.flaggedCount} files flagged (secret shape only, kept)` : ''}${j.copiedTo ? `; copied to ${j.copiedTo}` : ''}`;
  }

  async start(i: StartInput): Promise<Answer> {
    const v = validateParams(i.params);
    if (typeof v === 'string') return this.refuse(i, v);
    if (this.live) return this.refuse(i, W.busy(this.live.job.runId));
    if (!this.d.allowed(i.orgId, KIND))
      return this.refuse(i, 'the maintenance permission is off for this organization on this computer');
    if (!i.remoteNormalized) return this.refuse(i, 'this request names no repository of this organization');
    const wb = i.workingBranch ?? '';
    if (!wb || !isSafeGitRef(wb)) return this.refuse(i, W.noWorkingBranch);
    const repo = await this.d.repoOf(i.orgId, i.remoteNormalized);
    if (typeof repo === 'string') return this.refuse(i, repo);
    const clone = repo.localPath;
    // D1: only merged code of the working branch, after a fresh fetch by the runner itself. The full remote ref, so a
    // local branch or a tag of the same name is never picked.
    const fetched = await this.d.git(clone, ['fetch', '--quiet', 'origin']);
    if (fetched.code !== 0) return this.refuse(i, 'the runner could not fetch the repository');
    const branch = `refs/remotes/origin/${wb}`;
    const tip = await this.d.git(clone, ['rev-parse', '--verify', `${branch}^{commit}`]);
    if (tip.code !== 0) return this.refuse(i, `the working branch ${wb} was not found in the repository`);
    const want = v.commit ?? tip.stdout.trim();
    const full = await this.d.git(clone, ['rev-parse', '--verify', `${want}^{commit}`]);
    if (full.code !== 0) return this.refuse(i, W.notOnBranch);
    const commit = full.stdout.trim();
    const anc = await this.d.git(clone, ['merge-base', '--is-ancestor', commit, branch]);
    if (anc.code !== 0) return this.refuse(i, W.notOnBranch);
    for (const f of ['benchmarks/review-defects/manifest.json', 'apps/runner/src/cli.ts']) {
      const has = await this.d.git(clone, ['cat-file', '-e', `${commit}:${f}`]);
      if (has.code !== 0) return this.refuse(i, `this commit has no review benchmark (${f} is missing)`);
    }
    // a worktree per commit, in a runner folder no box can write; the smoke and full runs share one install. It is
    // reused only once its install finished (the ready mark beside it); a worktree whose install failed is removed, and
    // one left without the mark (a runner that stopped in between) gets its install run again.
    const worktree = join(this.root, 'by-commit', commit);
    const ready = `${worktree}.ready`;
    if (!existsSync(worktree)) rmSync(ready, { force: true });
    if (!existsSync(ready)) {
      if (!existsSync(worktree)) {
        mkdirSync(join(this.root, 'by-commit'), { recursive: true, mode: 0o700 });
        const added = await this.d.git(clone, ['worktree', 'add', '--detach', worktree, commit]);
        if (added.code !== 0) return this.refuse(i, 'the runner could not make a worktree of this commit');
      }
      const prep = await this.d.prepare(worktree);
      if (!prep.ok) {
        await this.d.git(clone, ['worktree', 'remove', '--force', worktree]);
        rmSync(worktree, { recursive: true, force: true });
        await this.d.git(clone, ['worktree', 'prune']);
        return this.refuse(i, `the dependencies could not be installed: ${prep.note}`);
      }
      writeFileSync(ready, `${new Date(this.now()).toISOString()}\n`, { mode: 0o600 });
    }
    // the permission is read again right before the start (a switch-off during the preparation counts)
    if (!this.d.allowed(i.orgId, KIND))
      return this.refuse(i, 'the maintenance permission is off for this organization on this computer');
    // another start may have begun while this one fetched and prepared
    const other = this.live as Live | null;
    if (other) return this.refuse(i, W.busy(other.job.runId));
    const runId = randomUUID();
    const runDir = join(this.root, runId);
    const out = join(runDir, 'out');
    const tmp = join(runDir, 'tmp');
    mkdirSync(out, { recursive: true, mode: 0o700 });
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const argv = benchArgv(this.d.pnpm(), v, out, this.d.dataDir);
    const env = benchEnv(this.d.verifiedBins(), this.d.home, tmp);
    const job: BenchmarkJob = {
      runId,
      orgId: i.orgId.toLowerCase(),
      shiftId: i.shiftId,
      requestId: i.requestId,
      repo: repo.name,
      commit,
      models: v.models,
      samples: v.samples,
      cases: v.cases,
      dryRun: v.dryRun,
      out,
      startedAt: new Date(this.now()).toISOString(),
      pid: null,
      state: 'running',
      exit: null,
      requestDir: i.requestDir ?? null,
    };
    const startValues = this.knownValues();
    let child: ChildLike;
    try {
      child = this.d.spawn(argv, { cwd: worktree, env });
    } catch (err) {
      return this.refuse(
        i,
        `the benchmark could not start: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    job.pid = child.pid ?? null;
    let resolveDone: () => void = () => {};
    const live: Live = {
      job,
      tail: [],
      startValues,
      consoleBytes: 0,
      stopReason: null,
      exited: false,
      done: new Promise<void>((r) => {
        resolveDone = r;
      }),
    };
    this.live = live;
    this.save(job);
    const consoleFile = join(out, 'console.log');
    const take = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      for (const line of text.split('\n')) if (line) live.tail.push(line);
      if (live.tail.length > TAIL_LINES) live.tail.splice(0, live.tail.length - TAIL_LINES);
      if (live.consoleBytes >= CONSOLE_CAP) return;
      const room = CONSOLE_CAP - live.consoleBytes;
      const part = text.length > room ? `${text.slice(0, room)}\n[cut off at 20 MB]\n` : text;
      live.consoleBytes += Buffer.byteLength(part);
      try {
        appendFileSync(consoleFile, part, { mode: 0o600 });
      } catch {
        // the tail stays in memory
      }
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const calls = v.models.length * v.samples * (v.cases ? v.cases.split(',').length : 21);
    const timer = (this.d.setTimer ?? setTimeout)(
      () => {
        if (this.live === live) this.stop('timed_out', 'timed out');
      },
      calls * CALL_MS + EXTRA_MS,
    );
    timer.unref?.();
    child.on('exit', (code) => {
      void this.finish(live, code).finally(resolveDone);
    });
    const plan = `${v.models.join(', ')}, ${v.samples} samples, ${v.cases ?? 'all cases'}${v.dryRun ? ' (dry run)' : ''}.`;
    this.d.log({
      ...this.who(job),
      decision: 'allowed',
      text: `Review benchmark started under the maintenance permission: ${repo.name} at ${commit.slice(0, 12)}, model ${v.models.join(', ')}, ${v.samples} samples, ${v.cases ?? 'all cases'}, output ${out}`,
    });
    await this.d.note(i.shiftId, W.startNote({ repo: repo.name, commit, out, plan })).catch(() => {});
    return ok({ runId, out, commit, plan });
  }

  private stop(state: 'stopped' | 'timed_out', reason: string): void {
    const live = this.live;
    if (!live || live.stopReason || live.exited) return;
    live.stopReason = reason;
    live.job.state = state;
    const pid = live.job.pid;
    if (!pid) return;
    try {
      this.d.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
    const t = (this.d.setTimer ?? setTimeout)(() => {
      if (this.live === live)
        try {
          this.d.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
    }, STOP_GRACE_MS);
    t.unref?.();
  }

  /** A folder the end steps expected is not there: one line naming it (paths only); the run goes on. */
  private missingFolder(job: BenchmarkJob, what: string): void {
    this.d.log({
      ...this.who(job),
      decision: 'allowed',
      text: `Review benchmark under the maintenance permission: ${what}`,
    });
  }

  private async finish(live: Live, code: number | null): Promise<void> {
    // first: no stop (a switch-off tick, the timeout) may signal the ended process or change its state from here on
    live.exited = true;
    const job = live.job;
    job.exit = code;
    if (live.stopReason) job.result = live.stopReason;
    else if (code === 0) {
      job.state = 'completed';
      job.result = 'completed';
    } else {
      job.state = 'failed';
      job.result = `failed (exit ${code ?? 'signal'})`;
    }
    await this.copyStaged(job);
    let scanned = false;
    try {
      const scan = scanOutput(job.out, [...live.startValues, ...this.d.secretValues()]);
      job.withheld = scan.withheld.length;
      job.flaggedCount = scan.flagged.length;
      job.flagged = scan.flagged.slice(0, 50);
      if (scan.missing)
        this.missingFolder(job, `the output folder ${job.out} is missing; nothing was scanned or copied`);
      else scanned = true;
    } catch {
      // the scan did not finish: nothing leaves the data dir (fail closed)
      job.withheld = 0;
    }
    if (scanned) {
      const copied = await this.copyForShift(job);
      if (copied) job.copiedTo = copied;
    }
    this.live = null;
    this.save(job);
    this.d.log({ ...this.who(job), decision: 'allowed', text: this.endText(job) });
    await this.d
      .note(
        job.shiftId,
        W.endNote({
          result: job.result ?? job.state,
          out: job.out,
          withheld: job.withheld ?? 0,
          flagged: job.flaggedCount ?? 0,
          copiedTo: job.copiedTo ?? null,
        }),
      )
      .catch(() => {});
  }

  /**
   * After the scan: the output is copied into the starting shift's request folder, so the shift can read the report and
   * quote it on the card. The copy is made in the run's own folder (no box can write it) and then moved in by one rename,
   * so nothing the shift placed in its folder can redirect the write. The copy runs off the event loop. Null: no folder
   * (the request ended) or the copy failed; the original always stays in the data dir.
   */
  private async copyForShift(job: BenchmarkJob): Promise<string | null> {
    const reqDir = job.requestDir;
    if (!reqDir) return null;
    let isDir = false;
    try {
      isDir = lstatSync(reqDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      this.missingFolder(job, `the request folder ${reqDir} is missing; the output stays in ${job.out}`);
      return null;
    }
    const stage = join(this.root, job.runId, 'share');
    try {
      await rm(stage, { recursive: true, force: true });
      await (this.d.copyTree ?? copyTree)(job.out, stage);
      const to = join(reqDir, `benchmark-${job.runId}`);
      await rename(stage, to);
      return to;
    } catch {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
      return null;
    }
  }

  /** The staged index of the run's set, next to the output (the staged folders stay unreadable to agents). */
  private async copyStaged(job: BenchmarkJob): Promise<void> {
    const out = job.out;
    let id = '';
    try {
      const r = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')) as {
        meta?: { setChecksum?: unknown };
      };
      const sum = typeof r.meta?.setChecksum === 'string' ? r.meta.setChecksum : '';
      id = /^[0-9a-f]{16,64}$/.test(sum) ? sum.slice(0, 16) : '';
    } catch {
      // no result: nothing staged to copy
    }
    if (!id) return;
    const staged = join(this.d.dataDir, 'benchmarks', 'review', id, 'staged.json');
    if (!existsSync(staged)) {
      this.missingFolder(job, `the staged folder ${dirname(staged)} is missing; no staged index was copied`);
      return;
    }
    try {
      await mkdir(join(out, 'staged'), { recursive: true, mode: 0o700 });
      await copyFile(staged, join(out, 'staged', 'staged.json'));
    } catch {
      // the staged index stays out of the output
    }
  }

  /** D5: a switch-off stops the live run at once (called from the 2-second approvals tick and every status call). */
  enforceGrant(): void {
    const live = this.live;
    if (!live || live.stopReason) return;
    if (!this.d.allowed(live.job.orgId, KIND)) this.stop('stopped', W.stoppedOff);
  }

  async status(i: { orgId: string; shiftId: string; params: Record<string, unknown> }): Promise<Answer> {
    this.enforceGrant();
    const runId = typeof i.params.runId === 'string' ? i.params.runId : '';
    const wait = typeof i.params.wait === 'number' ? Math.min(Math.max(i.params.wait, 0), 30) : 0;
    const org = i.orgId.toLowerCase();
    const live = this.live && this.live.job.runId === runId && this.live.job.orgId === org ? this.live : null;
    if (live && wait > 0)
      await Promise.race([live.done, new Promise((r) => setTimeout(r, wait * 60_000).unref?.())]);
    const job = this.live?.job.runId === runId ? this.live.job : this.jobs().find((j) => j.runId === runId);
    if (!job || job.orgId !== org)
      return no(`no review benchmark run ${runId || '(no id)'} for this organization`);
    const own = this.live?.job.runId === runId ? this.live : null;
    const tail = own ? own.tail.slice(-50) : [];
    const values = tail.length ? [...(own?.startValues ?? []), ...this.knownValues()] : [];
    return ok({
      runId: job.runId,
      state: job.state,
      // false while the run's process or its end steps (the output copy and scan) still run; the final values follow
      ended: !own,
      exit: job.exit,
      result: job.result ?? null,
      out: job.out,
      withheld: job.withheld ?? 0,
      flagged: job.flagged ?? [],
      copiedTo: job.copiedTo ?? null,
      tail: tail.map((l) => redactSecrets(maskKnown(l, values))),
    });
  }

  /** Test hook: resolves when the live run has ended and its end steps ran. */
  idle(): Promise<void> {
    return this.live ? this.live.done : Promise.resolve();
  }
}
