import { userInfo } from 'node:os';
import { join } from 'node:path';
import { localCliOk, localCommandOk, RUNNER_COMMAND_HELP, RUNNER_COMMAND_PLACEHOLDER } from '@aom/shared';
import { isDedicatedUser } from '../setup/admin-command.ts';
import { type ShortCommandDeps, shortCommandInPlace, shortCommandName } from '../setup/short-command.ts';

/**
 * The one renderer of copy-paste commands for local approvals (easy-runner-setup). The runner builds every command
 * itself and sends it with each held item and local step; the server and the web only show it after checking it against
 * the shared grammar (`localCommandOk`). The same line is printed in the runner log.
 *
 * - Dedicated runner user: `sudo -u <user> -H <passwd home>/.local/bin/guildwise-runner` (sudo's `secure_path` never
 *   finds a bare `guildwise-runner`, so the path is always absolute).
 * - The person's own account: the absolute bin path.
 * - WSL: `wsl -d <distro> [-u <runner user>] -- <path>` so it can be pasted into a Windows terminal.
 *
 * - The installer's short command: `guildwise-runner[-<instance>]` in /usr/local/bin (`detectShortCli`), used for
 *   every text a person reads (`cliHint`) and, when the server accepts it, for the commands sent with held items.
 *
 * A CLI part that fails the grammar gives null: a bare `guildwise-runner` never works behind sudo, so it is never shown.
 */

export interface LocalCliContext {
  /** The account the runner runs as. */
  username: string;
  /** That account's home from the passwd database (not $HOME). */
  home: string;
  /** Set under WSL (the distro name, from `runnerUser.wslDistro` or `WSL_DISTRO_NAME`). */
  wslDistro?: string;
}

/** The path the installer links the runner command to. */
export function localBinPath(home: string): string {
  return join(home, '.local', 'bin', 'guildwise-runner').replaceAll('\\', '/');
}

/** The full CLI part of every local command for this runner; null when it would not pass the grammar. */
export function localCli(ctx: LocalCliContext): string | null {
  const bin = localBinPath(ctx.home);
  let cli: string;
  // WSL: pasted into a Windows terminal; the dedicated runner user is named, so the command runs as it (not as the
  // distro's default user, who could not read the runner's home or policy)
  if (ctx.wslDistro)
    cli = isDedicatedUser(ctx.username)
      ? `wsl -d ${ctx.wslDistro} -u ${ctx.username} -- ${bin}`
      : `wsl -d ${ctx.wslDistro} -- ${bin}`;
  else if (isDedicatedUser(ctx.username)) cli = `sudo -u ${ctx.username} -H ${bin}`;
  else cli = bin;
  return localCliOk(cli) ? cli : null;
}

/**
 * The installer's short command for this runner (`guildwise-runner`, `guildwise-runner-uat`) when it is in place:
 * the root-owned /usr/local/bin file with the marker for this user. Null under WSL (the `wsl -d` form stays) and for a
 * person's own account. A read-only check.
 */
export function detectShortCli(ctx: LocalCliContext, deps?: Partial<ShortCommandDeps>): string | null {
  if (ctx.wslDistro) return null;
  const name = shortCommandName(ctx.username);
  return name && shortCommandInPlace(ctx.username, deps) ? name : null;
}

/** The distro this runner lives in when it runs under WSL (`WSL_DISTRO_NAME`); undefined elsewhere. */
export function detectWslDistro(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = env.WSL_DISTRO_NAME;
  return name && /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : undefined;
}

/** The context of the running process (the runner, or the CLI run as the runner user). */
export function currentCliContext(env: NodeJS.ProcessEnv = process.env): LocalCliContext {
  const u = userInfo();
  const wsl = detectWslDistro(env);
  return { username: u.username, home: u.homedir, ...(wsl ? { wslDistro: wsl } : {}) };
}

/**
 * A full local command: `<cli> <verb words> <args>`. Returns null when the result does not match the shared grammar
 * (an argument that would need quoting, an option-looking value, a wrong type): nothing unsafe is ever shown.
 */
export function localCommand(
  cli: string | null | undefined,
  verb: string,
  args: readonly string[] = [],
): string | null {
  if (!cli) return null;
  const cmd = [cli, verb, ...args].join(' ');
  return localCommandOk(cmd) ? cmd : null;
}

/**
 * The CLI part for this runner as setup recorded it: under WSL the distro stored in `runnerUser.wslDistro` (systemd
 * services have no WSL_DISTRO_NAME), so every command, the approvals page's own included, has the `wsl -d` shape.
 */
export function runnerCli(
  policy: { runnerUser?: { wslDistro?: string } | undefined } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return localCli(runnerCliContext(policy, env));
}

function runnerCliContext(
  policy: { runnerUser?: { wslDistro?: string } | undefined } | undefined,
  env: NodeJS.ProcessEnv,
): LocalCliContext & { demo: boolean } {
  // demos and help videos only (the mock runtime): show a demo runner user, never the recording person's own home
  const demo = env.AOM_RUNNER_MOCK === '1' && env.AOM_MOCK_RUNNER_USER;
  const ctx =
    demo && isDedicatedUser(demo) ? { username: demo, home: `/home/${demo}` } : currentCliContext(env);
  const wsl = policy?.runnerUser?.wslDistro;
  return { ...(wsl ? { ...ctx, wslDistro: wsl } : ctx), demo: !!demo && isDedicatedUser(demo) };
}

/**
 * The prefix a person types for this runner: the short command when it is in place, else the full form. Null when
 * neither is known. The demo runtime always shows the full demo form.
 */
export function runnerPrefix(
  policy: { runnerUser?: { wslDistro?: string } | undefined } | undefined,
  env: NodeJS.ProcessEnv = process.env,
  deps?: Partial<ShortCommandDeps>,
): string | null {
  const ctx = runnerCliContext(policy, env);
  return (ctx.demo ? null : detectShortCli(ctx, deps)) ?? localCli(ctx);
}

/** The prefix a person types for the runner of `ctx`: its short command when in place, else the full form. */
export function prefixFor(ctx: LocalCliContext, deps?: Partial<ShortCommandDeps>): string | null {
  return detectShortCli(ctx, deps) ?? localCli(ctx);
}

/** `<prefix> <sub>` for a known prefix, else the placeholder form with the help line. */
export function hintText(prefix: string | null | undefined, sub: string): string {
  return prefix ? `${prefix} ${sub}` : `${RUNNER_COMMAND_PLACEHOLDER} ${sub} (${RUNNER_COMMAND_HELP})`;
}

let hintPrefix: string | null | undefined;

/**
 * The one function every runner message and CLI hint uses to tell a person to run the runner program:
 * `guildwise-runner-uat approvals passkey add` on a computer with the short command, else
 * `sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner approvals passkey add`.
 * The runner and its CLI both run as the runner user, so the context of this process is the right one.
 */
export function cliHint(sub: string): string {
  if (hintPrefix === undefined) hintPrefix = runnerPrefix(undefined);
  return hintText(hintPrefix, sub);
}

/** Tests only: forget the memoised prefix (or set one). */
export function resetCliHint(prefix?: string | null): void {
  hintPrefix = prefix;
}
