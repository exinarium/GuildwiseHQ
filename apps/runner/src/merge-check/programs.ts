import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { codexInstallDirs, detectCodex, findBinary } from '../adapters/codex.ts';
import { detectGemini, geminiInstallDirs } from '../adapters/gemini.ts';
import { detectOpencode, opencodeInstallDirs } from '../adapters/opencode.ts';

/**
 * The approved programs a test inside the merge-check box may run beyond the system folders: the assistant CLIs the
 * runner's adapters detect (never with a sign-in: the box has a fresh HOME, no keys and no network), a throw-away
 * Postgres, nginx and bubblewrap. A fixed list in code; a program that is not installed is `missing` (installing it is
 * DevOps work, not the service's). Only the program's own install folder is bound, read-only, never a sign-in folder.
 */

export const APPROVED_PROGRAM_IDS = [
  'claude',
  'codex',
  'gemini',
  'opencode',
  'postgres',
  'nginx',
  'bwrap',
] as const;
export type ApprovedProgramId = (typeof APPROVED_PROGRAM_IDS)[number];

export interface ApprovedProgram {
  id: ApprovedProgramId;
  state: 'found' | 'missing';
  /** The binary (its real path), when found. */
  bin?: string;
  /** Folders bound read-only into the box at the same path (empty: already under /usr). */
  dirs: string[];
  /** The names linked into the box bin dir. */
  links: Array<{ name: string; target: string }>;
}

export interface ProgramFinder {
  pathVar: string;
  home: string;
  exists?: (p: string) => boolean;
  readdir?: (p: string) => string[];
  realpath?: (p: string) => string;
  /** Tests swap the detectors. */
  find?: Partial<Record<'claude' | 'codex' | 'gemini' | 'opencode', () => string | undefined>>;
}

const underUsr = (p: string) => p === '/usr' || p.startsWith('/usr/');

/** The newest `/usr/lib/postgresql/<v>/bin`. */
export function postgresBinDir(
  exists: (p: string) => boolean = existsSync,
  readdir: (p: string) => string[] = (p) => readdirSync(p),
): string | undefined {
  const base = '/usr/lib/postgresql';
  let vs: string[] = [];
  try {
    vs = readdir(base).filter((v) => /^\d+(\.\d+)?$/.test(v));
  } catch {
    return undefined;
  }
  vs.sort((a, b) => Number(b) - Number(a));
  for (const v of vs) {
    const d = join(base, v, 'bin');
    if (exists(join(d, 'postgres')) && exists(join(d, 'initdb'))) return d;
  }
  return undefined;
}

const POSTGRES_TOOLS = ['postgres', 'initdb', 'pg_ctl', 'psql', 'createdb', 'pg_isready'];

/** Resolves each approved program. Never throws. */
export function approvedPrograms(f: ProgramFinder): ApprovedProgram[] {
  const exists = f.exists ?? existsSync;
  const real = f.realpath ?? ((p: string) => realpathSync(p));
  const tryReal = (p: string) => {
    try {
      return real(p);
    } catch {
      return p;
    }
  };
  const missing = (id: ApprovedProgramId): ApprovedProgram => ({ id, state: 'missing', dirs: [], links: [] });
  const cli = (
    id: 'claude' | 'codex' | 'gemini' | 'opencode',
    detect: () => string | undefined,
    dirsOf: (bin: string) => string[],
  ): ApprovedProgram => {
    let bin: string | undefined;
    try {
      bin = (f.find?.[id] ?? detect)();
    } catch {
      bin = undefined;
    }
    if (!bin) return missing(id);
    const target = tryReal(bin);
    const dirs = dirsOf(bin).filter((d) => !underUsr(d));
    return { id, state: 'found', bin: target, dirs, links: [{ name: id, target }] };
  };
  const opts = { pathVar: f.pathVar, home: f.home };
  const out: ApprovedProgram[] = [
    cli(
      'claude',
      () => findBinary('claude', f.pathVar, f.home),
      (b) => [dirname(tryReal(b))],
    ),
    cli(
      'codex',
      () => detectCodex(undefined, opts),
      (b) => {
        try {
          return codexInstallDirs(b);
        } catch {
          return [dirname(tryReal(b))];
        }
      },
    ),
    cli(
      'gemini',
      () => detectGemini(undefined, opts),
      (b) => {
        try {
          return geminiInstallDirs(b);
        } catch {
          return [dirname(tryReal(b))];
        }
      },
    ),
    cli(
      'opencode',
      () => detectOpencode(undefined, opts),
      (b) => {
        try {
          return opencodeInstallDirs(b);
        } catch {
          return [dirname(tryReal(b))];
        }
      },
    ),
  ];
  const pg = postgresBinDir(exists, f.readdir);
  out.push(
    pg
      ? {
          id: 'postgres',
          state: 'found',
          bin: join(pg, 'postgres'),
          dirs: [],
          links: POSTGRES_TOOLS.filter((t) => exists(join(pg, t))).map((t) => ({
            name: t,
            target: join(pg, t),
          })),
        }
      : missing('postgres'),
  );
  out.push(
    exists('/usr/sbin/nginx')
      ? { id: 'nginx', state: 'found', bin: '/usr/sbin/nginx', dirs: [], links: [] }
      : missing('nginx'),
  );
  out.push(
    exists('/usr/bin/bwrap')
      ? { id: 'bwrap', state: 'found', bin: '/usr/bin/bwrap', dirs: [], links: [] }
      : missing('bwrap'),
  );
  return out;
}
