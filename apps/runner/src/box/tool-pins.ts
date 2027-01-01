import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { pycacheEnv } from '../sandbox/pycache-env.ts';
import { stripShellStartupEnv } from './guard-shell.ts';

/**
 * GWP-665: the runner's own config files for the tools a DevOps box command runs (git, npm, pnpm, curl, docker, ...), written
 * into `<roDir>/tools` (read-only in the box), and the environment that points every tool there. A checked command can write
 * `~/.gitconfig`, `~/.npmrc` or `~/.config/...` in the writable box HOME; with these pins no later command of the same turn
 * reads them, so a planted `core.fsmonitor`, `script-shell` or credential helper never runs. The environment outranks every
 * file a command can write, the repository's own `.git/config` and project `.npmrc` included for the keys that run code.
 *
 * Named as safe without a pin (docs/RUNNER.md, "Tool config files in the DevOps box"): ssh (reads `~/.ssh` through the passwd
 * entry, never the box HOME), readline (`~/.inputrc`: commands run in non-interactive shells), yarn, cargo, gem, gradle and
 * maven (not among the box's toolchains), .NET (NuGet.Config holds no code).
 */

export interface ToolPinInput {
  /** The runner's read-only folder beside the config dir (`<configDir>.ro`). */
  roDir: string;
  /** The box HOME (writable): buildx keeps its state there. */
  boxHome: string;
  /** The commit identity (from the box env's `GIT_AUTHOR_*`), when known. */
  identity?: { name: string; email: string };
  /** A runtime's own read-only `XDG_CONFIG_HOME` (opencode), kept instead of the empty one. */
  xdgConfigHome?: string;
}

/** The env keys the pins set (for tests and the doc table). */
export const BOX_TOOL_PIN_KEYS = [
  'GIT_CONFIG_GLOBAL',
  'GIT_PAGER',
  'npm_config_userconfig',
  'npm_config_script_shell',
  'npm_config_shell',
  'npm_config_node_options',
  'npm_config_git',
  'npm_config_update_notifier',
  'pnpm_config_script_shell',
  'pnpm_config_node_options',
  'XDG_CONFIG_HOME',
  'GH_CONFIG_DIR',
  'PYTHONNOUSERSITE',
  'PYTHONPYCACHEPREFIX',
  'PIP_CONFIG_FILE',
  'CURL_HOME',
  'WGETRC',
  'DOCKER_CONFIG',
  'BUILDX_CONFIG',
  'KUBECONFIG',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'TF_CLI_CONFIG_FILE',
] as const;

/** A git config value on one line, without the characters that would end or escape it. */
const gitValue = (s: string): string => s.replace(/[\r\n"\\]/g, '').trim();

/** The runner's global git config: no include (an included file could lie in the writable HOME), nothing that runs a program. */
export function boxGitConfig(identity?: { name: string; email: string }): string {
  const user =
    identity && gitValue(identity.name) && gitValue(identity.email)
      ? `[user]\n\tname = "${gitValue(identity.name)}"\n\temail = "${gitValue(identity.email)}"\n`
      : '';
  return `${user}[commit]
\tgpgsign = false
[core]
\tautocrlf = false
\tfsmonitor = false
\tpager = cat
[init]
\tdefaultBranch = main
[maintenance]
\tauto = false
[gc]
\tauto = 0
[protocol "ext"]
\tallow = never
`;
}

/** The runner's npm user config (never the owner's `~/.npmrc`: no registry token goes into the box). */
export const BOX_NPMRC = 'update-notifier=false\nfund=false\n';

/** Writes the runner's tool config files into `<roDir>/tools` and returns the env that points every tool there. */
export function writeBoxToolPins(i: ToolPinInput): Record<string, string> {
  const tools = join(i.roDir, 'tools');
  const xdg = join(tools, 'xdg');
  const docker = join(tools, 'docker');
  mkdirSync(join(xdg, 'gh'), { recursive: true, mode: 0o755 });
  mkdirSync(docker, { recursive: true, mode: 0o755 });
  const file = (name: string, content: string) => {
    const p = join(tools, name);
    writeFileSync(p, content, { mode: 0o444 });
    return p;
  };
  const empty = file('empty', '');
  writeFileSync(join(docker, 'config.json'), '{}\n', { mode: 0o444 });
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: file('gitconfig', boxGitConfig(i.identity)),
    // outranks every core.pager, the repository's own included
    GIT_PAGER: 'cat',
    npm_config_userconfig: file('npmrc', BOX_NPMRC),
    // these outrank the project .npmrc too (npm and pnpm read the npm_config_ spelling; pnpm 10+ also the pnpm_config_ one)
    npm_config_script_shell: '/bin/sh',
    npm_config_shell: '/bin/sh',
    npm_config_node_options: '',
    npm_config_git: 'git',
    npm_config_update_notifier: 'false',
    pnpm_config_script_shell: '/bin/sh',
    pnpm_config_node_options: '',
    XDG_CONFIG_HOME: i.xdgConfigHome ?? xdg,
    GH_CONFIG_DIR: join(xdg, 'gh'),
    PYTHONNOUSERSITE: '1',
    // compiled Python files go to the box's own home, never next to the modules of a pinned tool folder
    ...pycacheEnv(i.boxHome),
    PIP_CONFIG_FILE: '/dev/null',
    CURL_HOME: tools,
    WGETRC: file('wgetrc', ''),
    DOCKER_CONFIG: docker,
    BUILDX_CONFIG: join(i.boxHome, '.buildx'),
    KUBECONFIG: file('kubeconfig', ''),
    AWS_CONFIG_FILE: empty,
    AWS_SHARED_CREDENTIALS_FILE: empty,
    TF_CLI_CONFIG_FILE: file('terraformrc', ''),
  };
  file('.curlrc', '');
  return env;
}

/** The identity of the box env's `GIT_AUTHOR_*`, when both are set. */
export function identityOf(
  env: Record<string, string | undefined>,
): { name: string; email: string } | undefined {
  const name = env.GIT_AUTHOR_NAME ?? env.GIT_COMMITTER_NAME;
  const email = env.GIT_AUTHOR_EMAIL ?? env.GIT_COMMITTER_EMAIL;
  return name && email ? { name, email } : undefined;
}

/**
 * Adds `core.fsmonitor=false` to the command-scope `GIT_CONFIG_COUNT` list of `env` (the highest git config scope: it outranks a
 * repository's `.git/config`), keeping the existing entries.
 */
export function pinGitCommandScope(env: Record<string, string>): void {
  let count = Number(env.GIT_CONFIG_COUNT ?? '0') || 0;
  for (let k = 0; k < count; k++)
    if (env[`GIT_CONFIG_KEY_${k}`] === 'core.fsmonitor') {
      env[`GIT_CONFIG_VALUE_${k}`] = 'false';
      return;
    }
  env[`GIT_CONFIG_KEY_${count}`] = 'core.fsmonitor';
  env[`GIT_CONFIG_VALUE_${count}`] = 'false';
  count++;
  env.GIT_CONFIG_COUNT = String(count);
}

/**
 * GWP-665: the Claude Code DevOps box's environment, sealed for the turn: the tool pins, `core.fsmonitor=false` at command
 * scope, no PATH entry in a writable box folder, the startup-free shell as `CLAUDE_CODE_SHELL`, and nothing that makes a bash
 * run a startup file or an imported function.
 */
export function sealBoxEnv(
  env: Record<string, string>,
  o: { roDir: string; boxHome: string; shell: string; writable: string[]; keepPath: string[] },
): void {
  const identity = identityOf(env);
  Object.assign(
    env,
    writeBoxToolPins({ roDir: o.roDir, boxHome: o.boxHome, ...(identity ? { identity } : {}) }),
  );
  pinGitCommandScope(env);
  if (env.PATH !== undefined) env.PATH = boxPath(env.PATH, o.writable, o.keepPath);
  env.CLAUDE_CODE_SHELL = o.shell;
  stripShellStartupEnv(env);
}

const inside = (p: string, dir: string): boolean => {
  const r = relative(dir, p);
  return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !r.startsWith(sep));
};

/**
 * Drops the PATH entries inside a writable box folder (the box HOME, tmp, the request folder, the config dir), so a command
 * cannot plant `git` for the next one; `keep` (the outer box's approved tool folder) stays. An empty or relative entry
 * (resolved against the writable working folder) is dropped too.
 */
export function boxPath(path: string, writable: readonly string[], keep: readonly string[] = []): string {
  return path
    .split(delimiter)
    .filter((e) => isAbsolute(e) && (keep.some((k) => inside(e, k)) || !writable.some((w) => inside(e, w))))
    .join(delimiter);
}
