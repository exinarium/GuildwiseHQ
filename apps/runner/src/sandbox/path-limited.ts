import { NOT_RUNNER_SANDBOX_REASON, pathLimitedEditRefusal } from '@aom/shared';
import { probeMacScopedBox } from '../box/macos-launch.ts';
import { type WriteScope, writeScopeFor } from './write-scope.ts';

/**
 * Which enforcement a path-limited session (the architect, the writer: `isPathLimitedEdit`) gets (docs/RUNNER.md, "Path-limited
 * edit"). One explicit rule, never a silent fallback to an unconfined launch:
 * - `runner-box`: the runner's harness sandbox with a write scope (Linux and WSL2, the sandbox probe passes);
 * - `seatbelt`: the runner's Seatbelt box with the same write scope (macOS, the Seatbelt probe passes);
 * - `refused`: the full refusal text, naming the guarantee and the reason, never the vendor.
 * The CLIs' own sandboxes (Codex's permission profile, Gemini's) are not counted as equivalent: none is proven by a test to keep
 * writes inside the allowed paths. The runner's sandbox mode setting does not apply: a path-limited session is boxed or refused.
 */
export type PathLimitedEnforcement =
  | { kind: 'runner-box' }
  | { kind: 'seatbelt' }
  | { kind: 'refused'; reason: string };

export type PathLimitedRuntime = 'claude-code' | 'codex' | 'gemini' | 'opencode';

type Probe = () => { ok: boolean; reason: string };

const runProbe = (p: Probe): { ok: boolean; reason: string } => {
  try {
    return p();
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
};

export function pathLimitedEnforcement(i: {
  runtime: PathLimitedRuntime;
  platform: NodeJS.Platform;
  /** Codex: which sandbox the session would use (its own profile on macOS or when configured `native`). */
  codexSandbox?: 'harness' | 'native';
  probe: Probe;
  /** macOS: can the runner's Seatbelt box start here (default: `probeMacScopedBox`). */
  seatbeltProbe?: Probe;
}): PathLimitedEnforcement {
  // macOS: the runner's Seatbelt box replaces every CLI's own sandbox (Codex's profile included) for these roles
  if (i.platform === 'darwin') {
    const sb = runProbe(i.seatbeltProbe ?? (() => probeMacScopedBox(i.platform)));
    if (!sb.ok)
      return {
        kind: 'refused',
        reason: pathLimitedEditRefusal(
          `the Guildwise app's private space on macOS (Seatbelt) cannot start here (${sb.reason})`,
        ),
      };
    return { kind: 'seatbelt' };
  }
  if (i.platform !== 'linux')
    return {
      kind: 'refused',
      reason: pathLimitedEditRefusal(
        `the Guildwise app's private space runs on Linux and WSL2 only, and it is not available on ${i.platform}`,
      ),
    };
  if (i.runtime === 'codex' && i.codexSandbox === 'native')
    return { kind: 'refused', reason: pathLimitedEditRefusal(NOT_RUNNER_SANDBOX_REASON) };
  const probe = runProbe(i.probe);
  if (!probe.ok)
    return {
      kind: 'refused',
      reason: pathLimitedEditRefusal(`the Guildwise app's private space cannot start here (${probe.reason})`),
    };
  return { kind: 'runner-box' };
}

/** Which launcher boxes a path-limited session on this platform (the selector has already said it can start). */
export function scopedLauncherFor(platform: NodeJS.Platform): 'seatbelt' | 'bwrap' {
  return platform === 'darwin' ? 'seatbelt' : 'bwrap';
}

/**
 * The session a path-limited start returns, with the write scope its box was started with (`RuntimeSession.writeScope`): a merge
 * of main during the session that conflicts outside it is undone. A session without a scope is returned as it is.
 */
export function withWriteScope<S extends object>(session: S, scope: WriteScope | null | undefined): S {
  return scope ? Object.assign(session, { writeScope: scope }) : session;
}

/**
 * For a harness adapter: the write scope of a path-limited card shift, or a thrown `runtime_role_refused: path-limited edit
 * cannot be enforced ...` when it cannot be enforced. Null for a session that is not path-limited.
 */
export function harnessWriteScope(i: {
  pathLimited: boolean;
  runtime: PathLimitedRuntime;
  platform: NodeJS.Platform;
  codexSandbox?: 'harness' | 'native';
  probe: Probe;
  seatbeltProbe?: Probe;
  cwd: string;
  globs: string[];
  warn?: (m: string) => void;
}): WriteScope | null {
  if (!i.pathLimited) return null;
  const e = pathLimitedEnforcement(i);
  if (e.kind === 'refused') throw new Error(`runtime_role_refused: ${e.reason}`);
  const s = writeScopeFor(i.cwd, i.globs, i.warn ? { warn: i.warn } : {});
  if (!s.ok) throw new Error(`runtime_role_refused: ${pathLimitedEditRefusal(s.reason)}`);
  return s.scope;
}
