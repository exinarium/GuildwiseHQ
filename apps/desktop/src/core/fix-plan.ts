import type { FixResult, PreflightCheck, ResolvedFix } from '@aom/shared';
import type { Command, Elevated } from './elevate.ts';
import { splitWindowsAdmin, type WindowsAdminFix } from './windows-admin.ts';
import type { WinAdminOutcome } from './windows-setup.ts';
import { WORDS } from './words.ts';

export interface FixPlan {
  /** Run together behind ONE system prompt. */
  admin: string[];
  /** Run through the runner's app API, no prompt. */
  runner: string[];
}

/** A line offers Fix when it is not ok, not in flight, and its fix is available here. */
export function canFix(check: PreflightCheck, fixes: Record<string, ResolvedFix>): boolean {
  if (check.state !== 'failed' && check.state !== 'needs_you') return false;
  return !!check.fixId && !!fixes[check.fixId]?.available;
}

/**
 * Plans Fix (one line: `selection` = its record id) or Fix all (`selection` = 'all'). Manual and unavailable fixes are
 * dropped; each fix id appears once.
 */
export function planFixes(
  checks: readonly PreflightCheck[],
  fixes: Record<string, ResolvedFix>,
  selection: string | 'all',
): FixPlan {
  const plan: FixPlan = { admin: [], runner: [] };
  for (const check of checks) {
    if (selection !== 'all' && check.id !== selection) continue;
    if (!canFix(check, fixes) || !check.fixId) continue;
    const runAs = fixes[check.fixId]?.runAs;
    const list = runAs === 'admin' ? plan.admin : runAs === 'runner' ? plan.runner : undefined;
    if (list && !list.includes(check.fixId)) list.push(check.fixId);
  }
  return plan;
}

export interface FixDeps {
  /** One elevated `guildwise-admin fix <ids> --json`. */
  elevate(cmd: Command): Promise<Elevated>;
  adminTool: string;
  runnerFix(ids: string[]): Promise<FixResult[]>;
  /**
   * Windows only: the Windows fix ids (turn-on-windows-feature, install-wsl2) go to ONE elevated
   * `Guildwise.exe --admin fix`; the other admin ids keep going to guildwise-admin inside WSL as root (no prompt).
   */
  windowsAdmin?(ids: WindowsAdminFix[]): Promise<WinAdminOutcome>;
}

/** Shown on a Windows fix line when Windows needs the one restart to finish it. */
export const WINDOWS_RESTART_DETAIL = 'Windows needs one restart to finish this.';

export interface FixOutcome {
  results: FixResult[];
  /** The admin ids that did not run because the prompt was refused or cancelled. */
  refused: string[];
}

/**
 * Parses `guildwise-admin fix --json` output: one `{id, ok, detail}` per line. An id with no line gets `missing`
 * (by default: it did not report back).
 */
export function parseAdminResults(
  stdout: string,
  ids: readonly string[],
  missing = 'The fix did not report back.',
): FixResult[] {
  const seen = new Map<string, FixResult>();
  for (const line of stdout.split('\n')) {
    try {
      const r = JSON.parse(line) as Partial<FixResult>;
      if (typeof r.id === 'string' && ids.includes(r.id) && typeof r.ok === 'boolean')
        seen.set(r.id, {
          id: r.id,
          ok: r.ok,
          detail: typeof r.detail === 'string' ? r.detail.slice(0, 600) : '',
        });
    } catch {
      // not a result line
    }
  }
  return ids.map((id) => seen.get(id) ?? { id, ok: false, detail: missing });
}

/** Runs a plan: at most one elevated process, then the runner fixes whatever happened to it. */
export async function runPlan(plan: FixPlan, deps: FixDeps): Promise<FixOutcome> {
  const results: FixResult[] = [];
  let refused: string[] = [];
  let admin = plan.admin;
  if (deps.windowsAdmin) {
    const split = splitWindowsAdmin(plan.admin);
    admin = split.wslRoot;
    if (split.elevated.length) {
      const outcome = await deps.windowsAdmin(split.elevated).catch(() => 'failed' as const);
      if (outcome === 'refused') refused = [...split.elevated];
      else
        results.push(
          ...split.elevated.map((id) => ({
            id,
            ok: outcome !== 'failed',
            detail:
              outcome === 'restart'
                ? WINDOWS_RESTART_DETAIL
                : outcome === 'failed'
                  ? 'Windows did not finish turning on the Linux feature.'
                  : '',
          })),
        );
    }
  }
  if (admin.length) {
    const r = await deps.elevate({ file: deps.adminTool, args: ['fix', ...admin, '--json'] });
    if (r.ok) results.push(...parseAdminResults(r.stdout, admin));
    else if (r.reason === 'refused') refused = [...refused, ...admin];
    // a fix that reported keeps its own reason; only the ones that did not get the process's error
    else
      results.push(...parseAdminResults(r.stdout ?? '', admin, r.detail || 'The fix stopped with an error.'));
  }
  if (plan.runner.length) {
    try {
      results.push(...(await deps.runnerFix(plan.runner)));
    } catch {
      results.push(...plan.runner.map((id) => ({ id, ok: false, detail: WORDS.runnerNoAnswer })));
    }
  }
  return { results, refused };
}
