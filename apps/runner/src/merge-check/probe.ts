import { type BoxForbidden, boxBindRefusal } from './box.ts';
import type { ApprovedProgram, ApprovedProgramId } from './programs.ts';

/**
 * The merge-check service's start-up probes: which approved programs the box can use (a program that is not installed, or
 * whose folder the box may not show, is left out with the reason), each available program's version, bubblewrap and the
 * job limits. `merge-check status` shows the result; a left-out program is never bound into the box (`boxPrograms` uses
 * the same `boxBindRefusal`).
 */

/** How the service sees one approved program: usable in the box, or left out with the reason. */
export interface ProgramHealth {
  id: ApprovedProgramId;
  state: 'available' | 'left_out';
  /** Why it is left out: 'not installed', or the box rule that refuses one of its folders. */
  reason?: string;
  /** First line of `<bin> --version` (nginx: `-v`), when the start-up probe got one. */
  version?: string;
  /** The version probe failed (informational: the program stays available). */
  versionProblem?: string;
}

export interface BwrapHealth {
  ok: boolean;
  reason: string;
  version?: string;
}

export interface MergeCheckProbes {
  /** ISO time the start-up probes finished; null while they run. */
  probedAt: string | null;
  /** Job limits (delegated cgroup): `mergeCheckUnavailable`'s answer. */
  cgroup: { ok: boolean; reason: string | null };
  /** Bubblewrap: version and the flags the box needs (null while the probes run). */
  bwrap: BwrapHealth | null;
  /** What a test inside the box can do (`unshare-net`, `nested-bwrap`, `unix-socket`); empty while the probes run or off Linux. */
  box: Record<string, BoxCheckResult>;
  programs: ProgramHealth[];
  /** One line per left-out program: `codex (not installed)`, `claude (the box would show the credential folder ...)`. */
  leftOut: string[];
}

export interface BoxCheckResult {
  ok: boolean;
  reason?: string;
}

/** One box capability probe: a command run with `ProbeRun`; exit 0 is ok. */
export interface BoxCheck {
  name: string;
  bin: string;
  args: string[];
}

/**
 * The box capabilities the merge check relies on, each a throw-away bubblewrap box over the read-only root: no network
 * (`--unshare-net`), a nested bubblewrap inside it, and a Unix socket a test binds in the box's own /tmp.
 */
export function boxChecks(bwrap: string, node: string): BoxCheck[] {
  const base = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--unshare-net',
  ];
  return [
    { name: 'unshare-net', bin: bwrap, args: [...base, '--', '/bin/true'] },
    {
      name: 'nested-bwrap',
      bin: bwrap,
      args: [
        ...base,
        '--',
        bwrap,
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--unshare-net',
        '--',
        '/bin/true',
      ],
    },
    {
      name: 'unix-socket',
      bin: bwrap,
      args: [
        ...base,
        '--',
        node,
        '-e',
        "require('net').createServer().listen('/tmp/probe.sock',function(){this.close()})",
      ],
    },
  ];
}

/** Runs `<bin> <args>` with a fixed env, a throw-away HOME and a time limit; never throws. */
export type ProbeRun = (bin: string, args: string[]) => Promise<{ code: number | null; out: string }>;

/** Synchronous, no process started: missing -> left out 'not installed'; a folder `boxBindRefusal` refuses -> left out. */
export function programHealth(programs: readonly ApprovedProgram[], f: BoxForbidden): ProgramHealth[] {
  return programs.map((p): ProgramHealth => {
    if (p.state === 'missing' || !p.bin) return { id: p.id, state: 'left_out', reason: 'not installed' };
    for (const d of p.dirs) {
      const why = boxBindRefusal(d, f);
      if (why) return { id: p.id, state: 'left_out', reason: why };
    }
    return { id: p.id, state: 'available' };
  });
}

/** `codex (not installed)` for each left-out program. */
export function leftOutLines(ph: readonly ProgramHealth[]): string[] {
  return ph.filter((p) => p.state === 'left_out').map((p) => `${p.id} (${p.reason ?? 'left out'})`);
}

/** The health before the asynchronous probes finished: the program states only. */
export function initialProbes(ph: ProgramHealth[], unavailable: string | null): MergeCheckProbes {
  return {
    probedAt: null,
    cgroup: { ok: !unavailable, reason: unavailable },
    bwrap: null,
    box: {},
    programs: ph,
    leftOut: leftOutLines(ph),
  };
}

const versionArgs = (id: ApprovedProgramId): string[] => (id === 'nginx' ? ['-v'] : ['--version']);

/** The start-up probes: `programHealth`, then each available program's version and bubblewrap, in parallel. Never throws. */
export async function runStartupProbes(o: {
  programs: readonly ApprovedProgram[];
  forbidden: BoxForbidden;
  unavailable: string | null;
  run: ProbeRun;
  bwrap?: () => BwrapHealth;
  /** The box capability probes (Linux with a working bubblewrap only); absent: none. */
  boxChecks?: readonly BoxCheck[];
  now?: () => number;
}): Promise<MergeCheckProbes> {
  const ph = programHealth(o.programs, o.forbidden);
  const bins = new Map(o.programs.map((p) => [p.id, p.bin]));
  const programs = await Promise.all(
    ph.map(async (p): Promise<ProgramHealth> => {
      const bin = bins.get(p.id);
      if (p.state !== 'available' || !bin) return p;
      try {
        const r = await o.run(bin, versionArgs(p.id));
        const first = r.out.trim().split('\n')[0]?.trim().slice(0, 200) ?? '';
        if (r.code === 0 && first) return { ...p, version: first };
        return {
          ...p,
          versionProblem: r.code === 0 ? 'no version printed' : `exit ${r.code ?? 'killed'}`,
        };
      } catch (err) {
        return { ...p, versionProblem: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
  let bwrap: BwrapHealth;
  try {
    bwrap = o.bwrap ? o.bwrap() : { ok: false, reason: 'not probed' };
  } catch (err) {
    bwrap = { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const box: Record<string, BoxCheckResult> = {};
  if (bwrap.ok)
    await Promise.all(
      (o.boxChecks ?? []).map(async (c) => {
        try {
          const r = await o.run(c.bin, c.args);
          box[c.name] =
            r.code === 0
              ? { ok: true }
              : {
                  ok: false,
                  reason: `exit ${r.code ?? 'killed'}${r.out.trim() ? `: ${r.out.trim().split('\n')[0]?.slice(0, 200)}` : ''}`,
                };
        } catch (err) {
          box[c.name] = { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  return {
    probedAt: new Date((o.now ?? Date.now)()).toISOString(),
    cgroup: { ok: !o.unavailable, reason: o.unavailable },
    bwrap,
    box,
    programs,
    leftOut: leftOutLines(programs),
  };
}

/** One log line: `merge-check probes: available claude, bwrap; left out: codex (not installed)`. */
export function probesLine(p: MergeCheckProbes): string {
  const avail = p.programs.filter((x) => x.state === 'available').map((x) => x.id);
  const boxBad = Object.entries(p.box)
    .filter(([, r]) => !r.ok)
    .map(([n, r]) => `${n} (${r.reason ?? 'failed'})`);
  return `merge-check probes: available ${avail.join(', ') || 'none'}; left out: ${p.leftOut.join(', ') || 'none'}${
    p.bwrap && !p.bwrap.ok ? `; bubblewrap: ${p.bwrap.reason}` : ''
  }${boxBad.length ? `; box: ${boxBad.join(', ')}` : ''}${p.cgroup.ok ? '' : `; job limits: ${p.cgroup.reason}`}`;
}
