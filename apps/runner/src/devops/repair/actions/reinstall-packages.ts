import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { ReinstallPackagesParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { statusLinesWithoutStubs } from '../../../adapters/sandbox-placeholders.ts';
import { git } from '../../../git/git.ts';
import { submoduleInstallDirs } from '../../../toolchain/prepare-worktree.ts';
import { secretPathOf } from '../../guard.ts';
import { readManifest, saveManifest } from '../backup.ts';
import type { InstallStep, RepairAction, RepairContext } from '../types.ts';
import { refusal } from '../words.ts';

type P = z.infer<typeof ReinstallPackagesParamsSchema>;
type Tool = InstallStep['tool'];

/** At most this many `node_modules` entries are moved aside. */
export const MAX_MODULE_DIRS = 2000;
/** Install backups are kept this long (or until the next reinstall of the same worktree). */
export const INSTALL_RETAIN_MS = 24 * 60 * 60 * 1000;
export const REINSTALL_BUDGET_MS = 15 * 60 * 1000;

/** The lockfiles a Node install root may have, in the order they are looked for, with their tool. */
const LOCKFILES: Array<[string, Tool]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

/** The frozen, offline form of each tool's install: it never rewrites the lockfile and never fetches. */
export function frozenInstallArgs(tool: Tool, yarnBerry = false): string[] {
  const off = ['--offline'];
  switch (tool) {
    case 'pnpm':
      return ['install', '--frozen-lockfile', ...off];
    case 'npm':
      return ['ci', ...off];
    case 'yarn':
      return yarnBerry ? ['install', '--immutable'] : ['install', '--frozen-lockfile', ...off];
    case 'bun':
      return ['install', '--frozen-lockfile'];
  }
}

/**
 * What a failed offline reinstall tells DevOps: the package store lacks something, and a registry install is not a repair
 * action; it goes through the locked-dependency install, which fetches from the allowed registries.
 */
const OFFLINE_FAILED =
  "the package store may lack a package; a registry install is not a repair action: the card's next shift asks for the locked install from the allowed registries with `aom devops install <tool>`";

export const installsRoot = (dataDir: string): string => join(dataDir, 'repair-installs');

const sha256 = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');

/** Every entry named node_modules under `root` (lstat only, never into .git or a node_modules), relative paths. */
export function findModuleDirs(root: string, limit = MAX_MODULE_DIRS + 1): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (out.length >= limit) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (out.length >= limit) return;
      if (n === '.git') continue;
      const p = join(dir, n);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (n === 'node_modules') {
        out.push(relative(root, p));
        continue;
      }
      if (st.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort();
}

/**
 * The filled submodules (`git submodule status`: not `-`) that need their own install: a manifest of their own and not
 * covered by the root's workspace (`submoduleInstallDirs`, as at a worktree's preparation).
 */
async function submoduleRoots(wt: string): Promise<string[]> {
  if (!existsSync(join(wt, '.gitmodules'))) return [];
  const st = await git(wt, ['submodule', 'status']);
  if (st.exitCode !== 0) return [];
  const filled = st.stdout
    .split('\n')
    .filter((l) => l.length > 1 && l[0] !== '-')
    .map((l) => l.slice(1).trim().split(' ')[1] ?? '')
    .filter(Boolean);
  return submoduleInstallDirs(wt, filled);
}

/** Drops install backups older than 24 h, and every other one of `worktree` when `exceptId` is a newer reinstall. */
export function pruneInstallBackups(
  dataDir: string,
  now: number,
  sameWorktree?: { worktree: string; exceptId: string },
): string[] {
  const root = installsRoot(dataDir);
  const removed: string[] = [];
  let ids: string[];
  try {
    ids = readdirSync(root);
  } catch {
    return removed;
  }
  for (const id of ids) {
    const dir = join(root, id);
    let meta: { at?: number; worktree?: string } = {};
    try {
      meta = JSON.parse(readFileSync(join(dir, 'install.json'), 'utf8'));
    } catch {}
    const at = meta.at ?? statSync(dir).mtimeMs;
    const old = now - at > INSTALL_RETAIN_MS;
    const superseded =
      !!sameWorktree && id !== sameWorktree.exceptId && meta.worktree === sameWorktree.worktree;
    if (!old && !superseded) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(id);
    } catch {}
  }
  return removed;
}

interface Data {
  roots: Array<{ dir: string; tool: Tool; lockfile: string; sha256: string; berry: boolean }>;
  modules: string[];
  status: string[];
  steps?: Array<{ label: string; ok: boolean; ms: number }>;
}

interface Extra {
  installDir: string;
  head: string;
  worktree: string;
  lockfiles: Array<{ path: string; sha256: string }>;
  moved: Array<{ path: string; symlink: boolean }>;
  report?: Record<string, unknown>;
}

const statusOf = async (wt: string): Promise<string[]> => {
  const st = await statusLinesWithoutStubs(wt);
  return st.ok ? st.lines : [];
};

/** Moves `rel` (relative to the worktree) into `toRoot/rel`; the parent folders are made as needed. */
const moveInto = (wt: string, rel: string, toRoot: string) => {
  const to = join(toRoot, rel);
  mkdirSync(dirname(to), { recursive: true });
  renameSync(join(wt, rel), to);
};

/** Reinstalls the worktree's packages from its committed lockfile, frozen and offline, moving every node_modules aside first. */
export const reinstallPackages: RepairAction<P> = {
  name: 'reinstall-packages',
  params: ReinstallPackagesParamsSchema,
  summary:
    'reinstall-packages: move every node_modules aside and reinstall from the committed lockfile, frozen and offline',
  long: { budgetMs: REINSTALL_BUDGET_MS },
  async plan(ctx, p) {
    // the repair sandbox has no network: a registry install is refused here, before anything is moved
    if (p.online === true) return { refused: refusal('online_install') };
    const wt = ctx.target.worktree;
    const sub = (ctx.target.card.projectPath ?? '').replace(/^\.?\/*/, '').replace(/\/+$/, '');
    if (sub.split('/').includes('..')) return { refused: refusal('other_project', sub) };
    // the project folder, then every filled submodule the root workspace does not cover (the preparation's own rule)
    const dirs = [sub, ...(await submoduleRoots(wt)).filter((d) => d !== sub)];
    const roots: Data['roots'] = [];
    const lockAbs: string[] = [];
    for (const dir of dirs) {
      const rootDir = dir ? join(wt, dir) : wt;
      const found = LOCKFILES.find(([f]) => existsSync(join(rootDir, f)));
      if (!found) continue;
      const [lockName, tool] = found;
      const lockRel = dir ? `${dir}/${lockName}` : lockName;
      // a submodule's lockfile is committed in the submodule's own repository
      const tracked = await git(rootDir, ['ls-files', '--error-unmatch', '--', lockName]);
      if (tracked.exitCode !== 0)
        return { refused: refusal('lockfile_changed', `${lockRel} is not committed`) };
      const same = await git(rootDir, ['diff', '--quiet', 'HEAD', '--', lockName]);
      if (same.exitCode !== 0) return { refused: refusal('lockfile_changed', lockRel) };
      if (ctx.deps.shifts?.installRunning?.(rootDir)) return { refused: refusal('install_running') };
      const berry = tool === 'yarn' && existsSync(join(rootDir, '.yarnrc.yml'));
      roots.push({ dir: dir || '.', tool, lockfile: lockRel, sha256: sha256(join(wt, lockRel)), berry });
      lockAbs.push(join(wt, lockRel));
    }
    if (!roots.length) return { refused: refusal('not_node', sub || '.') };
    if (!ctx.deps.install) return { refused: refusal('unsupported', 'no installer on this runner') };
    mkdirSync(installsRoot(ctx.deps.dataDir), { recursive: true, mode: 0o700 });
    if (statSync(installsRoot(ctx.deps.dataDir)).dev !== statSync(wt).dev)
      return { refused: refusal('other_disk') };
    const modules = findModuleDirs(wt);
    if (modules.length > MAX_MODULE_DIRS)
      return { refused: refusal('too_large', `more than ${MAX_MODULE_DIRS} node_modules folders`) };
    for (const m of modules) {
      if (secretPathOf(join(wt, m), ctx.deps.guard, false)) return { refused: refusal('secret_path', m) };
      const ls = await git(wt, ['ls-files', '--', m]);
      if (ls.stdout.trim()) return { refused: refusal('tracked_modules', m) };
    }
    const data: Data = {
      roots,
      modules,
      status: await statusOf(wt),
    };
    return {
      touches: { refs: [], head: false, index: false, worktreeFiles: false, files: lockAbs },
      describe: `reinstall the packages of ${roots.map((r) => (r.dir === '.' ? 'the worktree' : r.dir)).join(', ')} from ${roots
        .map((r) => `${r.lockfile} with ${r.tool}`)
        .join(', ')}, frozen and offline, after moving ${modules.length} node_modules folder(s) aside`,
      data: data as unknown as Record<string, unknown>,
    };
  },
  async backupExtra(ctx, plan) {
    const data = plan.data as unknown as Data;
    const wt = ctx.target.worktree;
    const now = ctx.deps.now?.() ?? Date.now();
    pruneInstallBackups(ctx.deps.dataDir, now);
    const installDir = join(installsRoot(ctx.deps.dataDir), ctx.id);
    mkdirSync(installDir, { recursive: true, mode: 0o700 });
    const head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    const moved: Extra['moved'] = [];
    try {
      for (const m of data.modules) {
        const symlink = lstatSync(join(wt, m)).isSymbolicLink();
        moveInto(wt, m, join(installDir, 'moved'));
        moved.push({ path: m, symlink });
      }
    } catch (e) {
      // put back what already moved, then refuse: nothing changed
      for (const m of moved.reverse()) renameSync(join(installDir, 'moved', m.path), join(wt, m.path));
      rmSync(installDir, { recursive: true, force: true });
      throw e;
    }
    const extra: Extra = {
      installDir,
      head,
      worktree: wt,
      lockfiles: data.roots.map((r) => ({ path: r.lockfile, sha256: r.sha256 })),
      moved,
    };
    const meta = JSON.stringify({ at: now, worktree: wt, id: ctx.id });
    writeFileSync(join(installDir, 'install.json'), meta, { mode: 0o600 });
    return extra as unknown as Record<string, unknown>;
  },
  async apply(ctx, plan) {
    const data = plan.data as unknown as Data;
    const install = ctx.deps.install;
    if (!install) throw new Error('no installer on this runner');
    const steps: InstallStep[] = data.roots.map((r) => ({
      dir: r.dir,
      tool: r.tool,
      args: frozenInstallArgs(r.tool, r.berry),
    }));
    const out = await install({
      worktree: ctx.target.worktree,
      steps,
      signal: ctx.signal ?? new AbortController().signal,
    });
    data.steps = out.map((s) => ({ label: s.label, ok: s.ok, ms: s.ms }));
    const bad = out.find((s) => !s.ok);
    if (bad)
      throw new Error(
        `${bad.label} failed: ${bad.output.trim().split('\n').slice(-5).join(' / ').slice(0, 600)}; ${OFFLINE_FAILED}`,
      );
  },
  async verify(ctx, plan) {
    const data = plan.data as unknown as Data;
    const wt = ctx.target.worktree;
    for (const r of data.roots) {
      const now = existsSync(join(wt, r.lockfile)) ? sha256(join(wt, r.lockfile)) : 'missing';
      if (now !== r.sha256) return `the install changed ${r.lockfile}`;
    }
    const status = await statusOf(wt);
    if (status.join('\n') !== data.status.join('\n')) return 'the install changed files git tracks or sees';
    return null;
  },
  async after(ctx, plan) {
    const data = plan.data as unknown as Data;
    const wt = ctx.target.worktree;
    const stray = data.modules.filter((m) => !existsSync(join(wt, m)));
    plan.describe = [
      `reinstalled the packages from ${data.roots.map((r) => r.lockfile).join(', ')} (offline); lockfile unchanged (sha256 ${data.roots.map((r) => r.sha256.slice(0, 12)).join(', ')})`,
      data.modules.length
        ? `moved aside: ${data.modules.map((m) => (stray.includes(m) ? `${m} (stray, not recreated)` : m)).join(', ')}`
        : 'no node_modules folder was there',
    ].join('; ');
    // a newer reinstall of this worktree supersedes the older install backups
    pruneInstallBackups(ctx.deps.dataDir, ctx.deps.now?.() ?? Date.now(), { worktree: wt, exceptId: ctx.id });
    await saveReport(ctx, {
      lockfiles: data.roots.map((r) => ({ path: r.lockfile, sha256: r.sha256 })),
      moved: data.modules.map((m) => ({ path: m, stray: stray.includes(m) })),
      steps: data.steps ?? [],
      source: 'offline',
    });
  },
  async restoreExtra(ctx, raw) {
    const extra = raw as unknown as Extra;
    const wt = ctx.target.worktree;
    if (!existsSync(join(extra.installDir, 'moved')) && extra.moved.length)
      return ['the install backup was pruned; run reinstall-packages again instead'];
    const missing: string[] = [];
    // what the new install made goes aside too (kept with the backup), then the old folders come back
    const replaced = join(extra.installDir, `replaced-${Date.now()}`);
    for (const m of findModuleDirs(wt)) {
      try {
        moveInto(wt, m, replaced);
      } catch (e) {
        missing.push(`${m}: ${(e as Error).message}`);
      }
    }
    for (const m of extra.moved) {
      try {
        mkdirSync(dirname(join(wt, m.path)), { recursive: true });
        renameSync(join(extra.installDir, 'moved', m.path), join(wt, m.path));
      } catch (e) {
        missing.push(`${m.path}: ${(e as Error).message}`);
      }
    }
    for (const m of extra.moved)
      if (!existsSync(join(wt, m.path)) && !isLink(join(wt, m.path))) missing.push(m.path);
    return [...new Set(missing)];
  },
};

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Keeps the structured report in the local manifest (`extra.report`). */
export async function saveReport(ctx: RepairContext, report: Record<string, unknown>): Promise<void> {
  const m = readManifest(ctx.deps.dataDir, ctx.id);
  if (m) saveManifest(ctx.deps.dataDir, { ...m, extra: { ...(m.extra ?? {}), report } });
}
