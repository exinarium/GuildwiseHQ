import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVOPS_GUARANTEES } from '@aom/shared';

/**
 * The DevOps guard shell: the bash of a DevOps box whose CLI has no hook of its own (opencode). It is bound read-only over the
 * box's bash (`HarnessSandboxInput.guardShell`), so the command the CLI starts with `$SHELL -c <command>` is first judged by
 * `aom devops-guard --shell-check`: the same classifier, guard file and DevOps audit as Claude Code's hook. Exit 0 runs the
 * command with the real bash; anything else refuses it (exit 126, the reason on stderr).
 *
 * Only the CLI's top-level call is judged, as the hook judges only the Bash tool's command: after a check the shell sets
 * `GUARDED_MARKER`, so the shells a checked command starts (a build script, `npm run`) pass. The CLI itself never has the marker
 * (the launch removes it), and a command cannot set it for its own check. A top-level call that is not `[-l] -c <command>` is
 * refused: an unknown way of starting the shell shows up as a refusal, not as a gap.
 *
 * No startup file ever runs unchecked (GWP-623): the guard script runs privileged (`#!<bash> -p`), and every bash it starts gets
 * `--noprofile --norc`. The checked command runs in a non-login shell (`-c`, never `-l`), with `-p` (so `BASH_ENV`, `ENV` and
 * exported functions are not read) and an argv[0] that never starts with `-` (which would make a login shell).
 */

/** Set by the guard shell for the commands a checked command starts; never in the CLI's environment. */
export const GUARDED_MARKER = 'AOM_DEVOPS_GUARDED';

/** Exit code of a refused command (the shell's "cannot execute"). */
export const GUARD_SHELL_REFUSED = 126;

/** Variables that make bash run file content or imported functions it was never asked to run (GWP-623). */
export const SHELL_STARTUP_ENV = ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS'] as const;

/** Removes from a guarded box's CLI environment everything that would make a bash run unchecked code at its start. */
export function stripShellStartupEnv(env: Record<string, string>): void {
  for (const k of SHELL_STARTUP_ENV) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('BASH_FUNC_')) delete env[k];
}

export interface GuardShellScript {
  /** The real bash, as the shell sees it (in the box: `GUARD_REAL_SHELL_IN_BOX`). */
  realShell: string;
  /** The guard file (`GuardConfig` JSON) the check reads. */
  guardFile: string;
  /** The `aom` command words (`selfCommand('aom')`): the node binary and its script. */
  aom: string[];
}

const sq = (s: string): string => `'${s}'`;

/** The guard shell's script. Every path is baked in as a single-quoted literal; nothing is looked up on PATH. */
export function devopsGuardShellScript(o: GuardShellScript): string {
  for (const p of [o.realShell, o.guardFile, ...o.aom])
    if (/['\n\r]/.test(p) || !p)
      throw new Error('a path with a quote or a newline cannot go into the DevOps guard shell');
  if (!o.aom.length) throw new Error('the DevOps guard shell needs the aom command');
  const startedOddly = `Refused by the DevOps guard (shell_form, ${DEVOPS_GUARANTEES.approval}): the shell was started in a way the runner cannot check, so nothing was run.`;
  const checkFailed = `Refused by the DevOps guard (guard_error, ${DEVOPS_GUARANTEES.approval}): the check could not run, so the command was not run.`;
  return `#!${o.realShell} -p
# The DevOps box's shell: the runner checks each command of the CLI before it runs. No startup file runs unchecked: this script
# is privileged (-p), and every bash it starts gets --noprofile --norc (GWP-623).
REAL=${sq(o.realShell)}
case "$0" in -*) aom_guard_argv0="$REAL" ;; *) aom_guard_argv0="$0" ;; esac
if [ "\${${GUARDED_MARKER}:-}" = 1 ]; then exec -a "$aom_guard_argv0" "$REAL" --noprofile --norc "$@"; fi
aom_guard_refuse() { printf '%s\\n' "$1" >&2; exit ${GUARD_SHELL_REFUSED}; }
aom_guard_cmd=""
aom_guard_mode=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|--login|--noprofile|--norc) shift ;;
    -c|-lc|-cl) shift; if [ "$#" -ge 1 ]; then aom_guard_mode=c; aom_guard_cmd="$1"; shift; fi; break ;;
    *) break ;;
  esac
done
if [ "$aom_guard_mode" != c ] || [ "$#" -ne 0 ]; then aom_guard_refuse ${sq(startedOddly)}; fi
unset BASH_ENV ENV
printf '%s' "$aom_guard_cmd" | ${GUARDED_MARKER}= AOM_DEVOPS_GUARD=${sq(o.guardFile)} ${o.aom.map(sq).join(' ')} devops-guard --shell-check
aom_guard_rc=$?
if [ "$aom_guard_rc" -eq 2 ]; then exit ${GUARD_SHELL_REFUSED}; fi
if [ "$aom_guard_rc" -ne 0 ]; then aom_guard_refuse ${sq(checkFailed)}; fi
export ${GUARDED_MARKER}=1
exec -a "$aom_guard_argv0" "$REAL" --noprofile --norc -p -c "$aom_guard_cmd"
`;
}

/** Writes the guard shell into `dir` (next to the guard file) as `bash`, mode 0555; returns its path. */
export function writeDevopsGuardShell(dir: string, o: GuardShellScript): string {
  const file = join(dir, 'bash');
  writeFileSync(file, devopsGuardShellScript(o), { mode: 0o555 });
  chmodSync(file, 0o555);
  return file;
}
