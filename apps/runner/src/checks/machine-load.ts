import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import type { BusyShift, MachineLoad } from '@aom/shared';
import { envOf } from '../shifts/orphans.ts';

/**
 * The machine load at a handoff check timeout (GWP-744): the load average, the cores and which shifts used the processors.
 * Read only after a timed-out attempt (never on a timer), with no root rights, on Linux (`/proc`) and macOS (`ps`).
 */

/** A timeout counts as "the machine was overloaded" above this x the cores (runner setting `handoffOverloadFactor`). */
export const OVERLOAD_FACTOR_DEFAULT = 1.5;
/** The longest an overloaded timeout waits for the load to drop before its one retry (runner setting `handoffOverloadWaitMin`). */
export const OVERLOAD_WAIT_MAX_MIN_DEFAULT = 5;
/** How often the wait reads load1. */
export const OVERLOAD_POLL_MS = 15_000;
/** The window of the per-process sample on Linux. */
export const LOAD_SAMPLE_MS = 1000;
/** The most a snapshot may take; slower ones are dropped (no snapshot, the verdict is unchanged). */
export const SNAPSHOT_CAP_MS = 5000;
const TOP = 5;

export const RUNNER_CHECKS_LABEL = 'handoff checks (runner)';
export const OTHER_LABEL = 'other';

/** One process in a sample: its share of the whole machine's processor time (0..1) and the shift it heads, if any. */
export interface ProcCpu {
  pid: number;
  ppid: number;
  share: number;
  shiftId?: string;
}

/** Where the load comes from (a fake in tests). */
export interface LoadSource {
  loadavg(): [number, number, number];
  cores(): number;
  /** One sample of every process's share. null: not available on this platform. */
  procs(): Promise<ProcCpu[] | null>;
  runnerPid: number;
}

export interface ShiftLabel {
  label: string;
  cardRef?: string;
  role?: string;
}

const SHIFT_ID = /AOM_SHIFT_ID=([0-9a-f-]{8,64})/i;

/** `/proc/<pid>/stat`: ppid and utime+stime (ticks); null when it cannot be read. The comm may hold spaces and parentheses. */
export function parseProcStat(text: string): { ppid: number; ticks: number } | null {
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const rest = text
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  // rest[0] state, rest[1] ppid, ..., rest[11] utime, rest[12] stime
  const ppid = Number(rest[1]);
  const ticks = Number(rest[11]) + Number(rest[12]);
  if (!Number.isFinite(ppid) || !Number.isFinite(ticks)) return null;
  return { ppid, ticks };
}

/** `/proc/stat`: the total ticks of all cores (the sum of the first `cpu` line). */
export function parseTotalTicks(text: string): number | null {
  const line = text.split('\n').find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const sum = line
    .trim()
    .split(/\s+/)
    .slice(1)
    .reduce((a, v) => a + (Number(v) || 0), 0);
  return sum > 0 ? sum : null;
}

/** Two Linux samples into shares: Δ(process ticks) / Δ(total ticks). A process only in the second counts all its time. */
export function sharesFromSamples(
  before: { total: number; procs: Map<number, { ppid: number; ticks: number }> },
  after: { total: number; procs: Map<number, { ppid: number; ticks: number }> },
): Array<{ pid: number; ppid: number; share: number }> {
  const dTotal = after.total - before.total;
  const out: Array<{ pid: number; ppid: number; share: number }> = [];
  for (const [pid, a] of after.procs) {
    const b = before.procs.get(pid);
    const d = a.ticks - (b?.ticks ?? 0);
    out.push({ pid, ppid: a.ppid, share: dTotal > 0 ? Math.max(0, Math.min(1, d / dTotal)) : 0 });
  }
  return out;
}

/** macOS `ps -A -ww -E -o pid=,ppid=,%cpu=,command=`: share = %cpu / (100 x cores); the shift id from the environment text. */
export function parsePsE(text: string, cores: number): ProcCpu[] {
  const out: ProcCpu[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s?(.*)$/.exec(line);
    if (!m) continue;
    const pct = Number((m[3] ?? '0').replace(',', '.'));
    const shift = SHIFT_ID.exec(m[4] ?? '')?.[1];
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      share: Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100 / Math.max(1, cores))) : 0,
      ...(shift ? { shiftId: shift.toLowerCase() } : {}),
    });
  }
  return out;
}

const shiftIdOfEnv = (lines: readonly string[]): string | undefined => {
  for (const l of lines) if (l.startsWith('AOM_SHIFT_ID=')) return l.slice(13).toLowerCase() || undefined;
  return undefined;
};

function readLinuxSample(): { total: number; procs: Map<number, { ppid: number; ticks: number }> } | null {
  let total: number | null;
  try {
    total = parseTotalTicks(readFileSync('/proc/stat', 'utf8'));
  } catch {
    return null;
  }
  if (total === null) return null;
  const procs = new Map<number, { ppid: number; ticks: number }>();
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return null;
  }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const st = parseProcStat(readFileSync(`/proc/${n}/stat`, 'utf8'));
      if (st) procs.set(Number(n), st);
    } catch {
      // gone, or not ours to read
    }
  }
  return { total, procs };
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The real source: `os.loadavg()`, the cores, and `/proc` (Linux) or `ps -E` (macOS); other platforms have no process table. */
export function realLoadSource(platform: NodeJS.Platform = process.platform): LoadSource {
  const cores = () => Math.max(1, availableParallelism());
  return {
    loadavg: () => {
      const [a = 0, b = 0, c = 0] = loadavg();
      return [a, b, c];
    },
    cores,
    runnerPid: process.pid,
    procs: async () => {
      if (platform === 'linux') {
        const before = readLinuxSample();
        if (!before) return null;
        await sleepMs(LOAD_SAMPLE_MS);
        const after = readLinuxSample();
        if (!after) return null;
        return sharesFromSamples(before, after).map((p) => {
          const shiftId = shiftIdOfEnv(envOf(p.pid));
          return shiftId ? { ...p, shiftId } : p;
        });
      }
      if (platform === 'darwin') {
        return new Promise<ProcCpu[] | null>((res) => {
          execFile(
            'ps',
            ['-A', '-ww', '-E', '-o', 'pid=,ppid=,%cpu=,command='],
            { timeout: 3000, maxBuffer: 32 * 1024 * 1024 },
            (err, stdout) => res(err ? null : parsePsE(String(stdout), cores())),
          );
        });
      }
      return null;
    },
  };
}

/**
 * Pure: groups the processes by shift (each process with a shift id heads its subtree; a nearer head wins), labels them,
 * and keeps the top 5 by share plus "other". Unattributed descendants of the runner (and the runner itself) are its
 * handoff checks.
 */
export function machineLoadOf(i: {
  avg: [number, number, number];
  cores: number;
  procs: ProcCpu[] | null;
  runnerPid: number;
  factor: number;
  labelOf: (shiftId: string) => ShiftLabel;
  at: string;
  selfPid?: number;
}): MachineLoad {
  const [load1, load5, load15] = i.avg.map((n) => Math.max(0, Number.isFinite(n) ? n : 0)) as [
    number,
    number,
    number,
  ];
  const cores = Math.max(1, Math.round(i.cores));
  const threshold = i.factor * cores;
  const busiest: BusyShift[] = [];
  if (i.procs?.length) {
    const byPid = new Map(i.procs.map((p) => [p.pid, p]));
    const groupOf = new Map<number, string>();
    /** The group of a pid: its own shift, else its parent's group; the runner, else other. */
    const resolveGroup = (pid: number): string => {
      const path: number[] = [];
      let cur: number | undefined = pid;
      let found = `o:${OTHER_LABEL}`;
      const seen = new Set<number>();
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        const known = groupOf.get(cur);
        if (known) {
          found = known;
          break;
        }
        const p = byPid.get(cur);
        if (p?.shiftId) {
          found = `s:${p.shiftId}`;
          path.push(cur);
          break;
        }
        if (cur === i.runnerPid) {
          found = `o:${RUNNER_CHECKS_LABEL}`;
          path.push(cur);
          break;
        }
        path.push(cur);
        cur = p && p.ppid !== cur ? p.ppid : undefined;
      }
      for (const q of path) groupOf.set(q, found);
      return found;
    };
    const sums = new Map<string, { share: number; procs: number }>();
    for (const p of i.procs) {
      if (i.selfPid !== undefined && p.pid === i.selfPid && i.selfPid !== i.runnerPid) continue;
      const g = resolveGroup(p.pid);
      const s = sums.get(g) ?? { share: 0, procs: 0 };
      s.share += p.share;
      s.procs += 1;
      sums.set(g, s);
    }
    const pct = (share: number) => Math.round(Math.min(100, Math.max(0, share * 100)) * 10) / 10;
    const other = sums.get(`o:${OTHER_LABEL}`);
    const named = [...sums.entries()]
      .filter(([g, s]) => g !== `o:${OTHER_LABEL}` && s.share > 0)
      .sort((a, b) => b[1].share - a[1].share);
    let rest = other?.share ?? 0;
    let restProcs = other?.procs ?? 0;
    for (const [ix, [g, s]] of named.entries()) {
      if (ix >= TOP) {
        rest += s.share;
        restProcs += s.procs;
        continue;
      }
      if (g.startsWith('s:')) {
        const l = i.labelOf(g.slice(2));
        busiest.push({
          label: l.label.slice(0, 80),
          ...(l.cardRef ? { cardRef: l.cardRef.slice(0, 40) } : {}),
          ...(l.role ? { role: l.role.slice(0, 40) } : {}),
          cpuPct: pct(s.share),
          procs: s.procs,
        });
      } else busiest.push({ label: g.slice(2), cpuPct: pct(s.share), procs: s.procs });
    }
    if (rest > 0) busiest.push({ label: OTHER_LABEL, cpuPct: pct(rest), procs: restProcs });
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    at: i.at.slice(0, 40),
    load1: round(load1),
    load5: round(load5),
    load15: round(load15),
    cores,
    threshold: round(threshold),
    overloaded: Math.max(load1, load5) > threshold,
    busiest,
  };
}

/** Reads one snapshot; never throws, gives up after `capMs` (undefined: no snapshot, nothing changes). */
export async function takeSnapshot(
  src: LoadSource,
  opts: {
    factor: number;
    labelOf: (shiftId: string) => ShiftLabel;
    now?: () => Date;
    capMs?: number;
  },
): Promise<MachineLoad | undefined> {
  try {
    const avg = src.loadavg();
    const cores = src.cores();
    let timer: NodeJS.Timeout | undefined;
    const capped = new Promise<'cap'>((r) => {
      timer = setTimeout(() => r('cap'), opts.capMs ?? SNAPSHOT_CAP_MS);
      timer.unref?.();
    });
    let procs: ProcCpu[] | null;
    try {
      const got = await Promise.race([src.procs().catch(() => null), capped]);
      procs = got === 'cap' ? null : got;
    } finally {
      if (timer) clearTimeout(timer);
    }
    // Windows: no load average and no process table
    if (avg.every((n) => !n) && !procs) return undefined;
    return machineLoadOf({
      avg,
      cores,
      procs,
      runnerPid: src.runnerPid,
      factor: opts.factor,
      labelOf: opts.labelOf,
      at: (opts.now?.() ?? new Date()).toISOString(),
      selfPid: process.pid,
    });
  } catch {
    return undefined;
  }
}

/**
 * Polls load1 every `pollMs` until it is below `threshold`, for at most `maxMs`, or until `signal` fires. Returns the
 * time waited and whether the load dropped.
 */
export async function waitForLoadDrop(
  src: Pick<LoadSource, 'loadavg'>,
  threshold: number,
  maxMs: number,
  o: {
    signal?: AbortSignal;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<{ waitedMs: number; dropped: boolean }> {
  const now = o.now ?? Date.now;
  // the default sleep wakes at once when the shift stops
  const sleep =
    o.sleep ??
    ((ms: number) =>
      new Promise<void>((r) => {
        const t = setTimeout(done, ms);
        function done() {
          clearTimeout(t);
          o.signal?.removeEventListener('abort', done);
          r();
        }
        o.signal?.addEventListener('abort', done, { once: true });
      }));
  const poll = Math.max(1, o.pollMs ?? OVERLOAD_POLL_MS);
  const start = now();
  const load1 = () => {
    try {
      return src.loadavg()[0];
    } catch {
      return 0;
    }
  };
  for (;;) {
    const waited = Math.max(0, now() - start);
    if (o.signal?.aborted) return { waitedMs: waited, dropped: false };
    if (load1() <= threshold) return { waitedMs: waited, dropped: true };
    if (waited >= maxMs) return { waitedMs: Math.min(waited, maxMs), dropped: false };
    await sleep(Math.min(poll, maxMs - waited));
  }
}
