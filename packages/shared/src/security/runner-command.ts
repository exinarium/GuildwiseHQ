import { localCliOk, SHORT_CLI_RE } from './local-steps.ts';

/**
 * The one builder of runner command text for the server and the web. The runner reports two prefixes in its hello
 * (`hello.local.cli`, the full form, and `hello.local.shortCli`, the /usr/local/bin command when it is in place); every
 * text that tells a person to run the runner program on a given computer is built here from those values. When neither
 * is known (a computer not paired yet, a runner older than 1.10.0) the text shows a placeholder and the help line, never
 * a bare `guildwise-runner` that would not work.
 */

export const RUNNER_COMMAND_PLACEHOLDER = '<runner command>';

/** Shown wherever the command of a computer is not known. */
export const RUNNER_COMMAND_HELP =
  'The command is guildwise-runner (guildwise-runner-<name> for a named install) on a computer set up with a recent version of the Guildwise app. ' +
  'On an older setup it is sudo -u <its user> -H <its home>/.local/bin/guildwise-runner. Settings › Computers shows the exact command of each computer.';

/** What a runner reported about its command (`WorkstationDto.localAuthority`, `hello.local`). */
export interface RunnerCliInfo {
  cli?: string | null | undefined;
  shortCli?: string | null | undefined;
}

/** The fixed subcommand words a caller adds: no quotes, no shell metacharacters. */
const SUB_RE = /^[A-Za-z0-9 ._:/@=<>|-]+$/;

/** The prefix a person types on that computer, or null when unknown. */
export function runnerCliPrefix(info: RunnerCliInfo | null | undefined): string | null {
  if (info?.shortCli && SHORT_CLI_RE.test(info.shortCli)) return info.shortCli;
  // the bare 'guildwise-runner' an older runner reported as a fallback never works for a dedicated user
  if (info?.cli && info.cli !== 'guildwise-runner' && localCliOk(info.cli)) return info.cli;
  return null;
}

/**
 * `<prefix> <sub>`, or `<runner command> <sub>` with `known: false` when the prefix is unknown (the caller then shows
 * RUNNER_COMMAND_HELP and offers no copy button).
 */
export function runnerCommandText(
  info: RunnerCliInfo | null | undefined,
  sub: string,
): { text: string; known: boolean } {
  if (!SUB_RE.test(sub)) throw new Error(`runner subcommand has characters a shell would interpret: ${sub}`);
  const prefix = runnerCliPrefix(info);
  return prefix
    ? { text: `${prefix} ${sub}`, known: true }
    : { text: `${RUNNER_COMMAND_PLACEHOLDER} ${sub}`, known: false };
}

/**
 * Builds the runner command of a computer for a subcommand: `cliHint` in the runner, the workstation's reported command
 * on the web. Every shared text that tells someone to run the runner program takes one from its caller.
 */
export type RunnerCommandFor = (sub: string) => string;

/** Plain text (CLI output, refusals, agent prompts): the command of that computer, or the placeholder with the help line. */
export function runnerCommandHint(info: RunnerCliInfo | null | undefined, sub: string): string {
  const t = runnerCommandText(info, sub);
  return t.known ? t.text : `${t.text} (${RUNNER_COMMAND_HELP})`;
}

/**
 * Both forms of a runner command in one plain phrase, for where the computer's own command is not known: no placeholder,
 * no backticks, no pointer to another page.
 */
export function runnerCommandForms(sub: string): string {
  if (!SUB_RE.test(sub) || /[<>|]/.test(sub))
    throw new Error(`runner subcommand has characters a shell would interpret: ${sub}`);
  return `guildwise-runner ${sub}, or guildwise-runner-work ${sub} on an install named work`;
}

/** Where nothing says which computer: the placeholder with the help line. */
export const unknownRunnerHint: RunnerCommandFor = (sub) => runnerCommandHint(null, sub);

/**
 * How the Guildwise app is installed on a computer: `system` runs as its own user (a system service on Linux, the
 * LaunchDaemon on a Mac), `own` runs as the person's own account, `wsl` inside Windows' Linux. `instance` is the name of
 * a named install (`--instance`), or null.
 */
export type RunnerInstallKind = 'system' | 'own' | 'wsl';
export const RUNNER_INSTALL_KINDS: readonly RunnerInstallKind[] = ['system', 'own', 'wsl'];
export interface RunnerInstall {
  kind: RunnerInstallKind;
  instance: string | null;
}

const USER_INSTANCE_RE = /(?:^|\s)(?:sudo|wsl -d \S+) -u guildwise-runner(?:-([a-z0-9-]+))? /;
const SHORT_INSTANCE_RE = /^guildwise-runner(?:-([a-z0-9-]+))?$/;

/** The install of a computer, read from the command it reported; null when it reported none it can be read from. */
export function runnerInstallOf(info: RunnerCliInfo | null | undefined): RunnerInstall | null {
  if (info?.shortCli && SHORT_CLI_RE.test(info.shortCli)) {
    return { kind: 'system', instance: SHORT_INSTANCE_RE.exec(info.shortCli)?.[1] ?? null };
  }
  const cli = info?.cli;
  // the bare 'guildwise-runner' an older runner reported as a fallback says nothing about the install
  if (!cli || cli === 'guildwise-runner' || !localCliOk(cli)) return null;
  const m = USER_INSTANCE_RE.exec(cli);
  if (cli.startsWith('wsl ')) return { kind: 'wsl', instance: m?.[1] ?? null };
  if (cli.startsWith('sudo ')) return { kind: 'system', instance: m?.[1] ?? null };
  if (cli.startsWith('/')) return { kind: 'own', instance: null };
  // a short command guildwise-runner-<name> reported as cli
  const short = SHORT_INSTANCE_RE.exec(cli);
  return short ? { kind: 'system', instance: short[1] ?? null } : null;
}
