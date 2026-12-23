import { spawn } from 'node:child_process';
import { statfsSync, statSync } from 'node:fs';
import { statfs as fsStatfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  DISK_STOP_MARGIN_BYTES,
  DISK_WARN_MARGIN_BYTES,
  type DiskBreakdown,
  type DiskBreakdownItem,
  type DiskUsageCategory,
  formatDiskGb,
  GIB,
  validateDiskLimitsGb,
} from '@aom/shared';
import { type DockerCli, defaultDockerCli } from '../checks/post-merge-images.ts';

/**
 * A full disk killed a shift in P5-27 (`/tmp` was full, #81) and the card was offered again every 39 seconds for hours.
 * Before a shift starts the runner checks the free space of the places a shift writes to (the OS temp folder, where each
 * agent's TMPDIR lives, and the data folder: worktrees, logs, caches) and refuses with `disk_full: ...`, which the server
 * answers with a back-off rather than an immediate retry.
 */
export const MIN_TMP_FREE_BYTES = 512 * 1024 * 1024;
export const MIN_DATA_FREE_BYTES = 1024 * 1024 * 1024;

/** Doctor's free-disk check: `failed` below this (no shift starts), `needs_you` below the warning level. */
export const FREE_DISK_FAIL_BYTES = MIN_DATA_FREE_BYTES;
/** 10 GiB: development stacks, images and worktrees need room. */
export const FREE_DISK_WARN_BYTES = 10 * 1024 ** 3;

export function freeBytes(path: string): number {
  const s = statfsSync(path);
  return Number(s.bavail) * Number(s.bsize);
}

const mb = (n: number): string => `${Math.round(n / (1024 * 1024))} MB`;

/** What is wrong with the disk, or null when there is room. A folder that cannot be measured is not a problem. */
export function diskProblem(
  dataDir: string,
  opts: {
    free?: (path: string) => number;
    tmpDir?: string;
    minTmp?: number;
    minData?: number;
  } = {},
): string | null {
  const free = opts.free ?? freeBytes;
  const tmpDir = opts.tmpDir ?? tmpdir();
  const checks: Array<[string, number]> = [
    [tmpDir, opts.minTmp ?? MIN_TMP_FREE_BYTES],
    [dataDir, opts.minData ?? MIN_DATA_FREE_BYTES],
  ];
  const lines: string[] = [];
  for (const [path, min] of checks) {
    let have: number;
    try {
      have = free(path);
    } catch {
      continue;
    }
    if (have < min) lines.push(`${path} has ${mb(have)} free (needs ${mb(min)})`);
  }
  if (lines.length === 0) return null;
  return `disk_full: ${lines.join('; ')}. No shift can start on this workstation until space is freed (the DevOps engineer can clean up).`;
}

const size = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : mb(n));

/**
 * Why a scratch clone of about `repoBytes` cannot be made in `dir` (a DevOps conflict request), or null when there is
 * room. Needed: the repository plus the normal free-space margin of the data folder. A folder that cannot be measured
 * passes, as in `diskProblem`.
 */
export function scratchCloneSpaceProblem(
  dir: string,
  repoBytes: number | null,
  opts: { free?: (path: string) => number; margin?: number } = {},
): string | null {
  const margin = opts.margin ?? MIN_DATA_FREE_BYTES;
  const need = (repoBytes ?? 0) + margin;
  let have: number;
  try {
    have = (opts.free ?? freeBytes)(dir);
  } catch {
    return null;
  }
  if (have >= need) return null;
  const repo = repoBytes === null ? 'size unknown' : `about ${size(repoBytes)}`;
  return `disk_full: a scratch clone for this conflict needs about ${size(need)} in ${dir} (the repository, ${repo}, plus a ${size(margin)} margin), but only ${size(have)} is free. Free disk space on this workstation, then try the request again. DevOps requests that do not resolve a conflict still run.`;
}

// ------------------------------------------------------------------ low-disk guard (warning and stop limits)

export {
  DEFAULT_DISK_STOP_BYTES,
  DEFAULT_DISK_WARN_BYTES,
  DISK_STOP_MARGIN_BYTES,
  DISK_WARN_MARGIN_BYTES,
} from '@aom/shared';

/** How often the guard reads the free space, and the time limits of one reading. */
export const DISK_READ_INTERVAL_MS = 60_000;
export const DISK_READ_TIMEOUT_MS = 5_000;
export const DISK_START_READ_TIMEOUT_MS = 2_000;
/** How long the last good reading stands in for a failed one. */
export const DISK_READING_MAX_AGE_MS = 5 * 60_000;
/** The status is sent at least this often (a fresh number on the Workstations page). */
export const DISK_STATUS_REFRESH_MS = 5 * 60_000;
/** Hard bound on measuring what uses the space (`du` and Docker), and how often it runs while the disk is low. */
export const DISK_BREAKDOWN_TIMEOUT_MS = 120_000;
export const DISK_BREAKDOWN_MIN_INTERVAL_MS = 30 * 60_000;
export const DOCKER_DF_TIMEOUT_MS = 20_000;

export interface DiskSpace {
  free: number;
  total: number;
}

type StatFs = (
  path: string,
) => Promise<{ bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }>;

/** Async free-space reading with a time limit (a hung network filesystem must not block the runner). Throws on error. */
export async function readFreeBytes(
  path: string,
  opts: { timeoutMs?: number; statfs?: StatFs } = {},
): Promise<DiskSpace> {
  const statfs: StatFs = opts.statfs ?? ((p) => fsStatfs(p));
  const timeoutMs = opts.timeoutMs ?? DISK_READ_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`reading the free space of ${path} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    const s = await Promise.race([statfs(path), timeout]);
    const bsize = Number(s.bsize);
    return { free: Number(s.bavail) * bsize, total: Number(s.blocks) * bsize };
  } finally {
    clearTimeout(timer);
  }
}

export type DiskLevel = 'ok' | 'warning' | 'stop';
export interface DiskLimits {
  warnBytes: number;
  stopBytes: number;
}

/**
 * The level after a reading of `free` bytes, with hysteresis: a level is left downwards at its limit, but upwards only
 * once the free space is back above the limit plus its margin, so space hovering around a limit does not flap.
 */
export function nextDiskLevel(prev: DiskLevel, free: number, l: DiskLimits): DiskLevel {
  if (free < l.stopBytes) return 'stop';
  if (prev === 'stop' && free < l.stopBytes + DISK_STOP_MARGIN_BYTES) return 'stop';
  if (free < l.warnBytes) return 'warning';
  if (prev !== 'ok' && free < l.warnBytes + DISK_WARN_MARGIN_BYTES) return 'warning';
  return 'ok';
}

/** Why a pair of limits in bytes cannot be used, or null (the shared GB rule). */
export function validateDiskLimits(warnBytes: number, stopBytes: number): string | null {
  return validateDiskLimitsGb(warnBytes / GIB, stopBytes / GIB);
}

/** Docker's sizes ("1.23GB", "512MB", "0B", "1.5kB"; SI, 1000-based); null when unreadable. */
export function parseDockerSize(s: string): number | null {
  const m = /^\s*([\d.]+)\s*([kKMGTP]?)B\s*$/.exec(s);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const pow = { '': 0, k: 1, K: 1, M: 2, G: 3, T: 4, P: 5 }[m[2] ?? ''] ?? 0;
  return Math.round(n * 1000 ** pow);
}

/** What fills the runner root, by first-level folder. */
const CATEGORY_OF_DIR: Record<string, DiskUsageCategory> = {
  worktrees: 'card_folders',
  reviews: 'card_folders',
  integration: 'card_folders',
  'worktree-builds': 'card_folders',
  agents: 'agent_folders',
  cache: 'caches',
  'graph-cache': 'caches',
  packs: 'caches',
};

export interface ExecResult {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string | undefined;
}
export type DiskExec = (argv: string[], timeoutMs: number) => Promise<ExecResult>;

/** Runs a measuring command at a low priority (`nice` when there is one), killed at the time limit. Never throws. */
export const defaultDiskExec: DiskExec = (argv, timeoutMs) =>
  new Promise((res) => {
    const [cmd, ...args] = process.platform === 'win32' ? argv : ['nice', '-n', '10', ...argv];
    let stdout = '';
    let timedOut = false;
    let done = false;
    const fin = (r: Partial<ExecResult>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res({ stdout, exitCode: null, timedOut, ...r });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd ?? '', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      res({ stdout: '', exitCode: null, timedOut: false, spawnError: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (b: Buffer) => {
      if (stdout.length < 1_000_000) stdout += b.toString('utf8');
    });
    child.on('error', (e) => fin({ spawnError: e.message }));
    child.on('close', (code) => fin({ exitCode: code }));
  });

export interface MeasureDeps {
  exec?: DiskExec;
  docker?: DockerCli | null;
  /** The Guildwise tool folder (outside the root); counted under caches when on the same drive. */
  toolRoot?: string | null;
  /** Device id of a path (`statSync(p).dev`); throws when it cannot be read. */
  deviceOf?: (path: string) => number;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  now?: () => Date;
}

/**
 * What uses the space on the drive of `root`, largest first. One `du` call over the root (and the tool folder), so the
 * hard links the package store shares across worktrees count once; Docker from `docker system df`. Never throws: a part
 * that cannot be measured makes the result `partial` (or `failed` when nothing was measured) with a note.
 */
export async function measureDiskUsage(root: string, deps: MeasureDeps = {}): Promise<DiskBreakdown> {
  const exec = deps.exec ?? defaultDiskExec;
  const platform = deps.platform ?? process.platform;
  const deviceOf = deps.deviceOf ?? ((p: string) => statSync(p).dev);
  const timeoutMs = deps.timeoutMs ?? DISK_BREAKDOWN_TIMEOUT_MS;
  const totals = new Map<DiskUsageCategory, number>();
  const add = (c: DiskUsageCategory, n: number) => totals.set(c, (totals.get(c) ?? 0) + n);
  const notes: string[] = [];
  let measured = false;
  let dockerElsewhere = false;

  let rootDev: number | null = null;
  try {
    rootDev = deviceOf(root);
  } catch {
    rootDev = null;
  }
  const sameDrive = (p: string): boolean => {
    try {
      return rootDev !== null && deviceOf(p) === rootDev;
    } catch {
      return false;
    }
  };

  if (platform === 'win32') {
    notes.push('folder sizes cannot be measured on this system');
  } else {
    const toolRoot = deps.toolRoot && sameDrive(deps.toolRoot) ? deps.toolRoot : null;
    const r = await exec(['du', '-kx', '-d', '1', root, ...(toolRoot ? [toolRoot] : [])], timeoutMs);
    const rootNorm = root.replace(/\/+$/, '');
    let lines = 0;
    for (const line of r.stdout.split('\n')) {
      const m = /^(\d+)\s+(.+)$/.exec(line);
      if (!m?.[1] || !m[2]) continue;
      const bytes = Number(m[1]) * 1024;
      const p = m[2].replace(/\/+$/, '');
      if (toolRoot && p === toolRoot.replace(/\/+$/, '')) {
        add('caches', bytes);
        lines++;
        continue;
      }
      if (p === rootNorm || !p.startsWith(`${rootNorm}/`)) continue;
      const name = p.slice(rootNorm.length + 1);
      if (name.includes('/')) continue;
      add(CATEGORY_OF_DIR[name] ?? 'other_runner_data', bytes);
      lines++;
    }
    if (lines > 0) measured = true;
    if (r.spawnError) notes.push('du is not available');
    else if (r.timedOut) notes.push(`du timed out after ${Math.round(timeoutMs / 1000)} s`);
    else if (lines === 0) notes.push('du printed no sizes');
  }

  if (deps.docker === null) {
    // Docker measurement switched off.
  } else {
    const docker = deps.docker ?? defaultDockerCli();
    const df = await docker.run(['system', 'df', '--format', '{{json .}}'], {
      timeoutMs: DOCKER_DF_TIMEOUT_MS,
    });
    if (df.spawnError) notes.push('Docker is not installed');
    else if (df.timedOut) notes.push('Docker did not answer');
    else if (df.exitCode !== 0) notes.push('Docker is not reachable');
    else {
      let sum = 0;
      let rows = 0;
      for (const line of df.output.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const row = JSON.parse(t) as { Size?: string };
          const n = row.Size ? parseDockerSize(row.Size) : null;
          if (n !== null) {
            sum += n;
            rows++;
          }
        } catch {
          // not a row
        }
      }
      if (rows === 0) notes.push('Docker printed no sizes');
      else {
        measured = true;
        add('docker', sum);
        if (platform !== 'linux') dockerElsewhere = true;
        else {
          const info = await docker.run(['info', '--format', '{{.DockerRootDir}}'], {
            timeoutMs: DOCKER_DF_TIMEOUT_MS,
          });
          const dockerRoot = info.exitCode === 0 ? info.output.trim().split('\n')[0]?.trim() : '';
          dockerElsewhere = !dockerRoot || !sameDrive(dockerRoot);
        }
      }
    }
  }

  const items: DiskBreakdownItem[] = [...totals.entries()]
    .map(([category, bytes]) => ({
      category,
      bytes: Math.max(0, Math.round(bytes)),
      ...(category === 'docker' && dockerElsewhere ? { elsewhere: true } : {}),
    }))
    .sort((a, b) => b.bytes - a.bytes);
  const note = notes.length ? notes.join('; ').slice(0, 300) : undefined;
  return {
    state: !measured ? 'failed' : notes.length ? 'partial' : 'complete',
    measuredAt: (deps.now?.() ?? new Date()).toISOString(),
    items,
    ...(note ? { note } : {}),
  };
}

/** The text a held start is refused with (`disk_low:` tells the server it is a wait, not a broken workstation). */
export function diskHoldText(root: string, free: number, l: DiskLimits): string {
  return `disk_low: ${root} has ${formatDiskGb(free)} free, under the stop limit of ${formatDiskGb(l.stopBytes)}. Running shifts go on; new shifts start again by themselves once ${formatDiskGb(l.stopBytes + DISK_STOP_MARGIN_BYTES)} is free.`;
}
