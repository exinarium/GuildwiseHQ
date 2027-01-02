/**
 * The non-interactive flags of `guildwise-runner setup` (R20 "Non-interactive"), each also readable as a `GUILDWISE_*`
 * environment variable. They come from the person or the installer's command line, never from the server or the
 * installer template. A flag beats its variable.
 */

import { isInstanceName } from './admin-command.ts';

export class SetupError extends Error {
  constructor(
    message: string,
    readonly exitCode = 2,
  ) {
    super(message);
  }
}

export interface RawSetupFlags {
  yes?: boolean;
  guided?: boolean;
  runnerUser?: string;
  wslDistro?: string;
  legacy?: string;
  acceptRootEquivalent?: boolean;
  devopsOrgs?: string;
  docker?: string;
  dockerFound?: string;
  dockerSocket?: string;
  acceptSharedDaemon?: boolean;
  acceptDockerChange?: boolean;
  deploy?: string;
  deployPinCommit?: boolean;
  allowUnsignedFrom?: string[];
  dataDir?: string;
  instance?: string;
  devopsRequests?: string;
  toolInstall?: string;
  hygiene?: string;
  ceilingDocker?: string;
  containerEgress?: string;
  allowScripts?: string;
  withYtdlp?: boolean;
  noYtdlp?: boolean;
  /** commander's `--no-ytdlp` sets `ytdlp: false`. */
  ytdlp?: boolean;
  withPlaywrightBrowser?: boolean;
  noPlaywrightBrowser?: boolean;
  /** commander's `--no-playwright-browser` sets `playwrightBrowser: false`. */
  playwrightBrowser?: boolean;
  wslDistroName?: string;
}

export type DockerMode = 'rootless' | 'host' | 'shared' | 'none';
/** `rootful`: a root daemon; `desktop`: Docker Desktop (macOS); `own`: the runner's own rootless daemon; `shared`: another user's rootless daemon. */
export type DockerFound = 'rootful' | 'desktop' | 'own' | 'shared' | 'none';

export const DESKTOP_SOCKET_RE = /^\/Users\/[^/]+\/\.docker\/run\/docker\.sock$/;
export const SHARED_SOCKET_RE = /^\/(?:var\/)?run\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/docker\.sock$/;

export interface SetupOptions {
  yes: boolean;
  /**
   * The terminal installer's route: every question takes the `--yes` value, except the one safety choice (Balanced or
   * Strict), asked once when there is a keyboard. The summary table is not printed (the installer prints the step).
   */
  guided: boolean;
  runnerUser?: 'dedicated' | 'current';
  /** Windows installer only (the dedicated WSL distro); accepted so the flags map one to one. */
  wslDistro?: 'dedicated' | 'default';
  /** Installer only (the old-install quarantine, R21); accepted so the flags map one to one. */
  legacy?: 'quarantine' | 'remove';
  acceptRootEquivalent: boolean;
  /**
   * `none`, or the organizations to grant by exact name (case-insensitive) or id; each must be offered by the server
   * (no `owned` shortcut [rv6-6]). Resolved against the offers in `choices.ts`.
   */
  devopsOrgs?: 'none' | string[];
  /** Item 2: DevOps tasks from the website wait for a local yes (`ask`) or start (`auto`). */
  devopsRequests?: 'ask' | 'auto';
  /** quiet-approvals item 8: checksum-checked tool downloads without asking. */
  toolInstall?: boolean;
  /** quiet-approvals item 9: the daily tidy-up as a fixed routine without asking. */
  hygiene?: 'run' | 'ask';
  /** quiet-approvals item 10: the ceiling's Docker and test-container internet. */
  ceilingDocker?: boolean;
  containerEgress?: boolean;
  /** Item 5: offered repositories (URL or name) whose installs may run their scripts. */
  allowScripts?: string[];
  /** Item 6: install yt-dlp into the runner's own folder (default yes). */
  withYtdlp?: boolean;
  /** Item 11: download the end-to-end test browser (Playwright Chromium) now (default no). */
  withPlaywrightBrowser?: boolean;
  /** Windows: the WSL distro the runner lives in (stored as runnerUser.wslDistro, used by the copy-paste commands). */
  wslDistroName?: string;
  docker?: DockerMode;
  /** What the installer's `detect_docker` saw (a suggestion for the question, never a grant). */
  dockerFound?: DockerFound;
  /** `host` on macOS: the Docker Desktop socket; `shared`: the other daemon's socket. */
  dockerSocket?: string;
  /** Typed acceptance of a shared rootless daemon (owner 2026-11-21). */
  acceptSharedDaemon: boolean;
  /** A re-run: accepts changing the Docker mode to rootless or none (otherwise the typed `change-docker`). */
  acceptDockerChange?: boolean;
  deploy?: 'ask' | 'off';
  deployPinCommit?: boolean;
  allowUnsignedFrom?: string[];
  dataDir?: string;
  /** A named runner instance (`guildwise-runner-<name>`); absent: the single runner of before. */
  instance?: string;
}

/** Words that would grant more than one named organization: refused [rv6-6]. */
const SHORTCUTS = ['owned', 'all', 'any', '*'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function oneOf<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (!(allowed as readonly string[]).includes(value))
    throw new SetupError(`--${name} must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)})`);
  return value as T;
}

function truthy(v: string | undefined): boolean {
  return v === '1' || v === 'true' || v === 'yes';
}

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** An exact origin (`https://host[:port]`), as policy.json `allowUnsignedUpdatesFrom` compares it. */
export function exactOrigin(v: string): string {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new SetupError(
      `--allow-unsigned-from needs an origin like https://hq.example.com (got ${JSON.stringify(v)})`,
    );
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== v.replace(/\/$/, ''))
    throw new SetupError(
      `--allow-unsigned-from needs an exact origin without a path (got ${JSON.stringify(v)})`,
    );
  return u.origin;
}

/** `--instance <name>`: lowercase letters, digits and inner dashes, at most 15 (INSTANCE_RE). */
export function parseInstance(v: string | undefined): string | undefined {
  if (v === undefined || v === '') return undefined;
  if (!isInstanceName(v))
    throw new SetupError(
      `--instance takes lowercase letters, digits and inner dashes, at most 15, not node, guildwise-admin, deploy-compose or docker (got ${JSON.stringify(v)})`,
    );
  return v;
}

export function parseSetupOptions(raw: RawSetupFlags, env: NodeJS.ProcessEnv = process.env): SetupOptions {
  const e = (k: string): string | undefined => {
    const v = env[`GUILDWISE_${k}`];
    return v === undefined || v === '' ? undefined : v;
  };
  const devopsRaw = raw.devopsOrgs ?? e('DEVOPS_ORGS');
  let devopsOrgs: SetupOptions['devopsOrgs'];
  if (devopsRaw !== undefined) {
    if (devopsRaw.trim() === 'none') devopsOrgs = 'none';
    else {
      const names = list(devopsRaw);
      const bad = names.filter(
        (n) => SHORTCUTS.includes(n.toLowerCase()) || /\p{Cc}/u.test(n) || n.length > 200,
      );
      if (names.length === 0 || bad.length > 0)
        throw new SetupError(
          `--devops-orgs takes none or organization names or ids separated by commas (no shortcuts such as "owned"); not accepted: ${bad.join(', ') || '(empty)'}`,
        );
      devopsOrgs = [...new Set(names.map((n) => (UUID_RE.test(n) ? n.toLowerCase() : n)))];
    }
  }
  const yesNo = (off: boolean, on: boolean, envKey: string): boolean | undefined =>
    off
      ? false
      : on
        ? true
        : /^(1|true|yes|y)$/i.test(e(envKey) ?? '')
          ? true
          : /^(0|false|no|n)$/i.test(e(envKey) ?? '')
            ? false
            : undefined;
  const ytdlpRaw = yesNo(raw.ytdlp === false || raw.noYtdlp === true, raw.withYtdlp === true, 'WITH_YTDLP');
  const browserRaw = yesNo(
    raw.playwrightBrowser === false || raw.noPlaywrightBrowser === true,
    raw.withPlaywrightBrowser === true,
    'WITH_PLAYWRIGHT_BROWSER',
  );
  const scriptsRaw = list(raw.allowScripts ?? e('ALLOW_SCRIPTS'));
  const toolInstall = oneOf('tool-install', raw.toolInstall ?? e('TOOL_INSTALL'), ['on', 'off'] as const);
  const hygiene = oneOf('hygiene', raw.hygiene ?? e('HYGIENE'), ['run', 'ask'] as const);
  const ceilingDocker = oneOf('ceiling-docker', raw.ceilingDocker ?? e('CEILING_DOCKER'), [
    'on',
    'off',
  ] as const);
  const containerEgress = oneOf('container-egress', raw.containerEgress ?? e('CONTAINER_EGRESS'), [
    'on',
    'off',
  ] as const);
  const distro = raw.wslDistroName ?? e('WSL_DISTRO_NAME');
  if (distro !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(distro))
    throw new SetupError(
      `--wsl-distro-name takes letters, digits, dots, dashes and underscores (got ${JSON.stringify(distro)})`,
    );
  const unsignedRaw = raw.allowUnsignedFrom?.length ? raw.allowUnsignedFrom : list(e('ALLOW_UNSIGNED_FROM'));
  const opts: SetupOptions = {
    yes: raw.yes === true || truthy(e('YES')),
    guided: raw.guided === true,
    runnerUser: oneOf('runner-user', raw.runnerUser ?? e('RUNNER_USER'), ['dedicated', 'current'] as const),
    wslDistro: oneOf('wsl-distro', raw.wslDistro ?? e('WSL_DISTRO'), ['dedicated', 'default'] as const),
    legacy: oneOf('legacy', raw.legacy ?? e('LEGACY'), ['quarantine', 'remove'] as const),
    acceptRootEquivalent: raw.acceptRootEquivalent === true || truthy(e('ACCEPT_ROOT_EQUIVALENT')),
    devopsOrgs,
    docker: oneOf('docker', raw.docker ?? e('DOCKER'), ['rootless', 'host', 'shared', 'none'] as const),
    dockerFound: oneOf('docker-found', raw.dockerFound ?? e('DOCKER_FOUND'), [
      'rootful',
      'desktop',
      'own',
      'shared',
      'none',
    ] as const),
    dockerSocket: raw.dockerSocket ?? e('DOCKER_SOCKET'),
    acceptSharedDaemon: raw.acceptSharedDaemon === true || truthy(e('ACCEPT_SHARED_DAEMON')),
    acceptDockerChange: raw.acceptDockerChange === true || truthy(e('ACCEPT_DOCKER_CHANGE')),
    deploy: oneOf('deploy', raw.deploy ?? e('DEPLOY'), ['ask', 'off'] as const),
    deployPinCommit: raw.deployPinCommit === true || truthy(e('DEPLOY_PIN_COMMIT')) ? true : undefined,
    allowUnsignedFrom: unsignedRaw.length > 0 ? [...new Set(unsignedRaw.map(exactOrigin))] : undefined,
    dataDir: raw.dataDir,
    instance: parseInstance(raw.instance ?? e('INSTANCE')),
    devopsRequests: oneOf('devops-requests', raw.devopsRequests ?? e('DEVOPS_REQUESTS'), [
      'ask',
      'auto',
    ] as const),
    ...(toolInstall !== undefined ? { toolInstall: toolInstall === 'on' } : {}),
    ...(hygiene !== undefined ? { hygiene } : {}),
    ...(ceilingDocker !== undefined ? { ceilingDocker: ceilingDocker === 'on' } : {}),
    ...(containerEgress !== undefined ? { containerEgress: containerEgress === 'on' } : {}),
    ...(scriptsRaw.length > 0 ? { allowScripts: [...new Set(scriptsRaw)] } : {}),
    ...(ytdlpRaw !== undefined ? { withYtdlp: ytdlpRaw } : {}),
    ...(browserRaw !== undefined ? { withPlaywrightBrowser: browserRaw } : {}),
    ...(distro !== undefined ? { wslDistroName: distro } : {}),
  };
  if (opts.docker === 'host' && !opts.acceptRootEquivalent)
    throw new SetupError(
      '--docker host makes the Guildwise app root-equivalent: it needs --accept-root-equivalent',
    );
  if (opts.docker === 'shared' && !opts.acceptSharedDaemon)
    throw new SetupError(
      '--docker shared lets the Guildwise app control every container on that daemon: it needs --accept-shared-daemon',
    );
  if (
    opts.dockerSocket !== undefined &&
    !DESKTOP_SOCKET_RE.test(opts.dockerSocket) &&
    !SHARED_SOCKET_RE.test(opts.dockerSocket)
  )
    throw new SetupError(
      `--docker-socket takes /Users/<you>/.docker/run/docker.sock (macOS) or /run/<name>/docker.sock (got ${JSON.stringify(opts.dockerSocket)})`,
    );
  return opts;
}
