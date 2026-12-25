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

/**
 * GWP-665: variables that make node (or the dynamic loader) load code or data that is not the guard's own. The guard's node is
 * started without them, whatever a checked command or a settings file put into the CLI's environment.
 */
export const GUARD_LOADER_ENV = [
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_COMPILE_CACHE',
  'NODE_ICU_DATA',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'GCONV_PATH',
] as const;

/** GWP-665: `env` from `/usr/bin` (read-only in every box, on Linux and macOS), used to start the guard without the loader env. */
export const GUARD_ENV_BIN = '/usr/bin/env';

/**
 * GWP-665: the words that start the DevOps guard (`aom devops-guard`) as a hook command: `/usr/bin/env -u NODE_OPTIONS … node
 * aom.mjs devops-guard`. The interpreter and the script are the runner's own (`selfCommand('aom')`).
 */
export function guardCommandWords(aom: readonly string[]): string[] {
  if (!aom.length) throw new Error('the DevOps guard needs the aom command');
  return [GUARD_ENV_BIN, ...GUARD_LOADER_ENV.flatMap((k) => ['-u', k]), ...aom, 'devops-guard'];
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
printf '%s' "$aom_guard_cmd" | ( unset ${GUARD_LOADER_ENV.join(' ')}; ${GUARDED_MARKER}= AOM_DEVOPS_GUARD=${sq(o.guardFile)} ${o.aom.map(sq).join(' ')} devops-guard --shell-check )
aom_guard_rc=$?
if [ "$aom_guard_rc" -eq 2 ]; then exit ${GUARD_SHELL_REFUSED}; fi
if [ "$aom_guard_rc" -ne 0 ]; then aom_guard_refuse ${sq(checkFailed)}; fi
export ${GUARDED_MARKER}=1
exec -a "$aom_guard_argv0" "$REAL" --noprofile --norc -p -c "$aom_guard_cmd"
`;
}

/**
 * GWP-665: a bash that never reads a startup file, for `CLAUDE_CODE_SHELL` in the Claude Code DevOps box. Claude Code starts its
 * shell as a login shell (`-l`, `-lc`) when it has no snapshot, and bash would then read `~/.bash_profile` / `~/.profile` from
 * the writable box HOME (zsh on macOS reads `~/.zshenv` for every shell). Options before the command are dropped, `-lc`/`-cl`
 * become `-c`, and nothing from the command string on is touched. Claude Code accepts only a path whose name is `bash`.
 * GWP-724: bash also reads options after `-c` (`['-c','-l',cmd]` would start a login shell, which reads `~/.bash_logout` on
 * `exit`), so every `-`/`+` word after `-c` is dropped too (with the argument of `-o`/`-O`); the first other word is the
 * command. A missing command and any other option word before `-c` (`-i`, `--rcfile`, `-ilc` …) are refused with exit 2.
 */
export function startupFreeShellScript(realShell: string): string {
  if (!realShell || /['\n\r]/.test(realShell))
    throw new Error('a path with a quote or a newline cannot go into the startup-free shell');
  return `#!${realShell} -p
# The Claude Code DevOps box's shell: no startup file is read (no login shell, no rc file, privileged mode).
REAL=${sq(realShell)}
unset BASH_ENV ENV
aom_refuse() { printf 'bash: %s\\n' "$1" >&2; exit 2; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|--login|--noprofile|--norc|-p) shift ;;
    -c|-lc|-cl)
      shift
      # bash still reads options after -c: drop them all (with the argument of -o/-O), so none reaches the real bash
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -o|+o|-O|+O) shift; if [ "$#" -gt 0 ]; then shift; fi ;;
          -*|+*) shift ;;
          *) break ;;
        esac
      done
      if [ "$#" -eq 0 ]; then aom_refuse '-c: option requires an argument'; fi
      aom_cmd="$1"; shift; exec -a bash "$REAL" --noprofile --norc -p -c "$aom_cmd" "$@" ;;
    -*|+*) aom_refuse "$1: option not allowed in this shell" ;;
    *) break ;;
  esac
done
exec -a bash "$REAL" --noprofile --norc -p "$@"
`;
}

/** GWP-665: writes the startup-free shell into `dir` as `bash`, mode 0555; returns its path. */
export function writeStartupFreeShell(dir: string, realShell: string): string {
  const file = join(dir, 'bash');
  writeFileSync(file, startupFreeShellScript(realShell), { mode: 0o555 });
  chmodSync(file, 0o555);
  return file;
}

/** Writes the guard shell into `dir` (next to the guard file) as `bash`, mode 0555; returns its path. */
export function writeDevopsGuardShell(dir: string, o: GuardShellScript): string {
  const file = join(dir, 'bash');
  writeFileSync(file, devopsGuardShellScript(o), { mode: 0o555 });
  chmodSync(file, 0o555);
  return file;
}
