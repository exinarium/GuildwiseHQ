import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  ASSISTANT_PACK_ARGV,
  ASSISTANT_PACK_DIR,
  ASSISTANT_PACK_GENERATOR_PATH,
  touchesAssistantPack,
} from '@aom/shared';
import { statusLinesWithoutStubs } from '../adapters/sandbox-placeholders.ts';
import { git } from '../git/git.ts';
import type { Attribution } from './attribute.ts';
import type { Captured, CheckLaunch } from './run.ts';

/**
 * The generated assistant knowledge pack (`apps/server/src/assistant/pack`) in a card's handoff and docs stage. One
 * generator (`assistant:pack`, with `--check` to compare without writing); this module only decides when it applies,
 * reads its output and regenerates it for a writer. Never runs the server unit suite.
 */

/** Paths changed in the worktree (untracked files one by one), read with `-z`; a rename's old path is skipped. */
export async function changedPaths(wt: string): Promise<string[]> {
  const fields = (await git(wt, ['status', '--porcelain', '-z', '-uall'])).stdout.split('\0');
  const out: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] as string;
    if (f.length < 4) continue;
    out.push(f.slice(3));
    if (f[0] === 'R' || f[0] === 'C') i++;
  }
  return out;
}

/** The pack check and the regeneration apply: the repository has the generator and the card diff touches an input or the pack. */
export function assistantPackApplies(worktree: string, changed: readonly string[]): boolean {
  return existsSync(join(worktree, ASSISTANT_PACK_GENERATOR_PATH)) && touchesAssistantPack(changed);
}

/** The paths that are not under the pack folder. */
export const outsidePack = (paths: readonly string[]): string[] =>
  paths.filter((p) => relative(ASSISTANT_PACK_DIR, p).startsWith('..'));

const DRIFT_LINE = /^assistant-pack: (stale|missing|extra) (\S.*)$/;

/** The `{ kind, file }` entries of the generator's `--check` output (its marker lines). */
export function packDriftLines(output: string): Array<{ kind: string; file: string }> {
  const out: Array<{ kind: string; file: string }> = [];
  for (const line of output.split(/\r?\n/)) {
    const m = DRIFT_LINE.exec(line.trim());
    if (m) out.push({ kind: m[1] as string, file: (m[2] as string).trim() });
  }
  return out;
}

/** The generator's drift as findings (the shape a check's output is judged in), `changed` by the card diff. */
export function packAttribution(output: string, changed: ReadonlySet<string>): Attribution {
  const findings = packDriftLines(output).map((d) => ({
    line: `${d.kind} ${d.file}`,
    paths: [d.file],
    changed: changed.has(d.file),
  }));
  const introduced = findings.filter((f) => f.changed).map((f) => f.line);
  const elsewhere = findings.filter((f) => !f.changed).map((f) => f.line);
  return {
    findings,
    introduced,
    elsewhere,
    introducedCount: introduced.length,
    elsewhereCount: elsewhere.length,
    unattributed: 0,
  };
}

export type RegenerateResult =
  | { ran: false }
  | { ran: true; ok: false; reason: string }
  | { ran: true; ok: true; files: string[] }
  | { refused: string };

export interface RegenerateInput {
  worktree: string;
  /** The card diff against its base. */
  changedPaths: readonly string[];
  /** The sandbox launch of a command in the worktree (the worktree writable). */
  launch: (argv: string[]) => Promise<CheckLaunch>;
  run: (l: CheckLaunch) => Promise<Captured>;
  /** Commits exactly these pack files. */
  commit: (files: string[]) => Promise<void>;
}

/** Paths with pending changes in the worktree (the sandbox's placeholder files are not work). */
async function pendingPaths(wt: string): Promise<string[]> {
  const s = await statusLinesWithoutStubs(wt);
  if (!s.ok) throw new Error('git status failed');
  return s.lines.map((l) => {
    const p = l.slice(3);
    return (p.includes(' -> ') ? (p.split(' -> ').pop() as string) : p).replace(/^"|"$/g, '');
  });
}

/**
 * The docs stage: when the card changed an input of the pack or the pack, runs the generator in the worktree and commits
 * the changed pack files only. No diff, no commit; no trigger, no run. A generator that cannot run is not a refusal (the
 * handoff check reports it); a change outside the pack is.
 */
export async function regenerateAssistantPack(i: RegenerateInput): Promise<RegenerateResult> {
  if (!assistantPackApplies(i.worktree, i.changedPaths)) return { ran: false };
  let l: CheckLaunch | undefined;
  try {
    l = await i.launch([...ASSISTANT_PACK_ARGV]);
    const c = await i.run(l);
    if (c.aborted || c.timedOut || c.spawnError !== undefined || c.exitCode !== 0)
      return {
        ran: true,
        ok: false,
        reason: c.timedOut
          ? 'timed out'
          : (c.spawnError ??
            `exit ${c.exitCode ?? '?'}: ${c.output.trim().split('\n').slice(-3).join(' | ')}`),
      };
  } catch (err) {
    return { ran: true, ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    l?.forwards?.close();
  }
  const pending = await pendingPaths(i.worktree);
  const outside = outsidePack(pending);
  if (outside.length > 0)
    return {
      refused: `regenerating the assistant knowledge pack changed ${outside.slice(0, 10).join(', ')}; nothing was handed on. Ask with \`aom question --topic code\`, quoting this`,
    };
  if (pending.length === 0) return { ran: true, ok: true, files: [] };
  await i.commit(pending);
  return { ran: true, ok: true, files: pending };
}
