import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { sandboxMissing } from '../adapters/claude-policy.ts';
import { probeDevopsBox, probeHarnessSandbox } from '../adapters/harness-session.ts';
import type { ShiftStartInput } from '../adapters/types.ts';
import { classifyCommand, type GuardConfig, grantFolder, realBase } from '../devops/guard.ts';
import { selfCommand } from '../shims.ts';
import { accountHome } from '../toolchain/user-install.ts';
import { probeBwrap } from './bwrap.ts';
import { type GrantContext, type OpenedFolder, openGrantFolder } from './folder-check.ts';
import { recordGrantFolder } from './grant-record.ts';

/**
 * The DevOps safety box's runtime-neutral pieces (the runner builds the box; any CLI runs in it). Claude Code keeps its own
 * launch and calls these; the harness runtimes (opencode) launch their CLI in the same box with them. None of them reads or
 * writes a runtime's own settings: the box, the fd grants and the grant record hold the guarantees.
 */

/** A write grant folder the box binds by its checked fd. */
export type OpenedGrant = OpenedFolder & { writable: boolean };

/** The grant folders a box opened: once (re-derived from approved commands), Always, refused, and the ones that existed. */
export interface OpenedGrants {
  once: OpenedGrant[];
  always: OpenedGrant[];
  refused: Array<{ g: string; reason: string }>;
  existed: string[];
}

/**
 * Why the DevOps box cannot start on this computer (Linux: bubblewrap 0.8+, the harness sandbox's self-test, the box
 * itself with its read-only root), or null. The same probe sequence as Claude Code's `boxMissing` before its model check.
 */
export function devopsBoxProbe(platform?: NodeJS.Platform, pathVar?: string): string | null {
  const missing = sandboxMissing(platform, pathVar);
  if (missing) return missing;
  const bw = probeBwrap();
  if (!bw.ok) return bw.reason;
  const hs = probeHarnessSandbox(platform);
  if (!hs.ok) return hs.reason;
  const db = probeDevopsBox(platform);
  if (!db.ok) return db.reason;
  return null;
}

/**
 * gate-fixes-3: every spelling of a path under the account home the guard may see: as given (passwd home), its real path,
 * and under the home the guard resolves `~` with.
 */
export function pathSpellings(p: string, realHome: string): string[] {
  const out = new Set([resolve(p)]);
  try {
    out.add(realpathSync(p));
  } catch {
    /* not there yet */
  }
  const rel = relative(accountHome(), p);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out.add(join(realHome, rel));
  return [...out];
}

/**
 * gate-fixes-5 (S7): folders outside the home folder a write grant never opens: the real node prefix and the runner's
 * own install (both spellings).
 */
export function devopsGrantExtraDeny(): string[] {
  const out = new Set<string>();
  try {
    out.add(dirname(dirname(realpathSync(process.execPath))));
  } catch {
    /* no node path */
  }
  const script = selfCommand('aom').at(-1);
  if (script) {
    const d = dirname(script);
    // a source checkout runs src/aom/aom-cli.ts: its install is the package folder
    out.add(d.endsWith(`${'/'}src${'/'}aom`) ? dirname(dirname(d)) : d);
  }
  return [...out].flatMap((p) => [p, realBase(p)]).filter((p, i, a) => a.indexOf(p) === i);
}

/**
 * gate-fixes-5 (F1): the box's write grant folders, opened by checked fd (Linux):
 * (a) Allow once: re-derived from the shift's approved commands by the guard itself (never a path from the server);
 * (b) Always: the narrowed `allowedPaths`.
 * Each one passes `openGrantFolder` (the ceiling, the deny lists, the plan's own folders, no link, own, not writable by
 * others, no git) and is made if missing. Parents first, nested duplicates dropped, at most `MAX_GRANTS`. Each folder is
 * recorded (`recordGrantFolder` under `runnerRoot`) before the box can write it; one that cannot be recorded is not opened.
 */
export function openBoxGrants(
  input: Pick<ShiftStartInput, 'devopsGuard' | 'cwd' | 'onceWriteFolders'>,
  cfg: GuardConfig | undefined,
  ctx: GrantContext,
  alwaysPaths: readonly string[],
  runnerRoot: string | undefined,
): OpenedGrants {
  const MAX_GRANTS = 16;
  const once: string[] = [];
  const derive: GuardConfig | undefined = cfg
    ? { ...cfg, approvedCommands: [], writeRoots: [...(cfg.writeRoots ?? [])] }
    : undefined;
  for (const c of derive ? (input.devopsGuard?.approvedCommands ?? []) : []) {
    if (!derive) break;
    for (let i = 0; i < 8; i++) {
      let v: ReturnType<typeof classifyCommand>;
      try {
        v = classifyCommand(c, derive, input.cwd, {});
      } catch {
        break;
      }
      if (v.decision !== 'refused' || v.rule !== 'paths' || !v.target) break;
      const g = grantFolder(v.target, !!v.targetIsDir);
      if (once.includes(g)) break;
      once.push(g);
      derive.writeRoots?.push(g);
    }
  }
  // p3 card 8: the `--write` folders of a locally approved outside run (outer box only: `cfg` is its guard config)
  for (const w of cfg ? (input.onceWriteFolders ?? []) : []) {
    if (!isAbsolute(w)) continue;
    const g = resolve(w);
    if (!once.includes(g)) once.push(g);
  }
  const always = alwaysPaths.filter((p) => isAbsolute(p)).map((p) => resolve(p));
  const inside = (c: string, p: string) => c === p || c.startsWith(`${p}/`);
  const all = [...new Set([...always, ...once])].sort((a, b) => a.length - b.length);
  const picked: string[] = [];
  for (const g of all) if (!picked.some((p) => inside(g, p))) picked.push(g);
  const out: OpenedGrants = { once: [], always: [], refused: [], existed: [] };
  for (const [i, g] of picked.entries()) {
    if (i >= MAX_GRANTS) {
      out.refused.push({ g, reason: `more than ${MAX_GRANTS} folders in one request` });
      continue;
    }
    const existed = existsSync(g);
    const r = openGrantFolder(g, ctx);
    if (!r.ok) {
      out.refused.push({ g, reason: r.reason });
      process.stderr.write(`WARN DevOps box: ${r.reason}\n`);
      continue;
    }
    // review 22-3: recorded before the box can write it; a folder that cannot be recorded is not opened
    if (runnerRoot) {
      try {
        recordGrantFolder(runnerRoot, r.folder.real);
      } catch (err) {
        r.folder.close();
        out.refused.push({ g, reason: `could not record the folder (${String(err)})` });
        continue;
      }
    }
    if (existed) out.existed.push(g);
    // an Always folder covering a once folder makes it Always
    (always.some((a) => inside(g, a) || inside(a, g)) ? out.always : out.once).push({
      ...r.folder,
      writable: true,
    });
  }
  return out;
}

/** gate-fixes-5: the runner's lines on the write grants, added to the session's instructions. */
export function boxGrantLines(
  g: OpenedGrants | undefined,
  boxHome: string,
  realHome: string,
  unavailable?: string,
): string {
  const lines: string[] = [
    `- In this box \`~\` and $HOME are your private box home (${boxHome}), not ${realHome}: write outside the box only by the full path, and never report a write through \`~\` as done. /tmp is private to this shift and does not persist (it is gone when the shift ends); /var/tmp cannot be written here. Everything outside the folders listed here is read-only.`,
  ];
  if (unavailable)
    lines.push(`- Writing outside the box: ${unavailable}; such writes fail, never report them as done.`);
  for (const f of [...(g?.always ?? []), ...(g?.once ?? [])])
    lines.push(`- On the real disk for this request: ${f.real} (write it by its full path).`);
  for (const r of g?.refused ?? [])
    lines.push(`- Not opened: ${r.g}: ${r.reason}. Writes there fail; never report them as done.`);
  for (const e of g?.existed ?? []) lines.push(`- ${e} exists already: use \`mkdir -p\`, not \`mkdir\`.`);
  return `\n\n## Writing on this computer (from the runner)\n${lines.join('\n')}\n`;
}
