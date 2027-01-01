import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { delimiter, join } from 'node:path';
import { adminCommand } from '../setup/admin-command.ts';
import { cliHint } from './local-command.ts';
import type { Policy } from './schema.ts';
import { writeFileAtomic } from './store.ts';

/**
 * The runner's Docker (DESIGN deps-without-sudo §3), applied to the runner's own environment in `start()` before
 * RunnerHost exists, so every docker step it launches (DevOps, test services opted into Docker) reaches the daemon the
 * policy names and nothing else:
 *   rootless  DOCKER_HOST = the runner's own socket under /run/user/<uid>, and the root-owned binaries first on PATH
 *   host      DOCKER_HOST from policy.json `dockerHost` (a Mac's Docker Desktop socket), else the default socket
 *   shared    DOCKER_HOST = the shared daemon's socket from policy.json
 *   none      DOCKER_HOST is removed (an inherited value never picks a daemon)
 * The start-up check reads the inherited DOCKER_HOST before this runs (see cli.ts start()).
 */
export function dockerEnvFor(
  policy: Pick<Policy, 'docker'> & Partial<Pick<Policy, 'dockerHost'>>,
  uid: number | null,
  adminDir: string,
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (policy.docker === 'rootless' && uid !== null) {
    out.DOCKER_HOST = `unix:///run/user/${uid}/docker.sock`;
    const bin = join(adminDir, 'docker');
    const rest = (env.PATH ?? '').split(delimiter).filter((p) => p && p !== bin);
    out.PATH = [bin, ...rest].join(delimiter);
    out.DOCKER_CLI_PLUGIN_EXTRA_DIRS = join(bin, 'cli-plugins');
    out.XDG_RUNTIME_DIR = env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
  } else if ((policy.docker === 'host' || policy.docker === 'shared') && policy.dockerHost) {
    out.DOCKER_HOST = policy.dockerHost;
  } else if (policy.docker !== 'host') {
    out.DOCKER_HOST = undefined;
  }
  return out;
}

/** Applies `dockerEnvFor` to `env` (process.env by default). */
export function applyDockerEnv(
  policy: Pick<Policy, 'docker'> & Partial<Pick<Policy, 'dockerHost'>>,
  uid: number | null,
  adminDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const [k, v] of Object.entries(dockerEnvFor(policy, uid, adminDir, env))) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
}

/**
 * quiet-approvals phase B: the real daemon socket the Docker gatekeeper fronts, per the policy's Docker mode (the runner's
 * own rootless daemon, a shared rootless daemon, Docker Desktop on a Mac or the installed daemon). Null: no Docker.
 */
export function daemonSocket(
  policy: Pick<Policy, 'docker'> & Partial<Pick<Policy, 'dockerHost'>>,
  uid: number | null,
): string | null {
  const strip = (h: string): string => h.replace(/^unix:\/\//, '');
  if (policy.docker === 'rootless') return uid === null ? null : `/run/user/${uid}/docker.sock`;
  if (policy.docker === 'shared') return policy.dockerHost ? strip(policy.dockerHost) : null;
  if (policy.docker === 'host') return policy.dockerHost ? strip(policy.dockerHost) : '/var/run/docker.sock';
  return null;
}

/** Why DevOps has no Docker here, in plain words; null when it has. */
export const DOCKER_CEILING_OFF_REASON =
  'Docker is off on this computer (the limit set in Approvals on this computer, "The most DevOps may get")';
/** The computer was set up without Docker on purpose: never worded as a missing daemon. */
export const DOCKER_SET_UP_WITHOUT_REASON = 'this computer was set up without Docker (Docker mode "none")';
export const DOCKER_NO_DAEMON_REASON = 'no Docker daemon was found on this computer';

/**
 * Why Docker cannot be used on this computer: the ceiling is off, the computer was set up without Docker (mode "none"),
 * or a mode that expects a daemon names no socket. Null when a daemon socket is known.
 */
export function dockerUnavailableFor(
  policy: Pick<Policy, 'docker'> & Partial<Pick<Policy, 'dockerHost'>> & { ceiling: { docker: boolean } },
  uid: number | null,
): string | null {
  if (!policy.ceiling.docker) return DOCKER_CEILING_OFF_REASON;
  if (policy.docker === 'none') return DOCKER_SET_UP_WITHOUT_REASON;
  if (!daemonSocket(policy, uid)) return DOCKER_NO_DAEMON_REASON;
  return null;
}

/** What `pingDockerDaemon` found: the daemon's version, or the cause of the failure in plain words. */
export type DockerPing = { ok: true; version: string; socket: string } | { ok: false; cause: string };

const PING_BODY_MAX = 64 * 1024;

/**
 * card 21: the Development environment check's "Docker daemon" line. The runner sends one `GET /version` to the daemon
 * socket the policy names (`daemonSocket`: rootless, shared or host) itself, in process. Why not the `docker` CLI:
 *   - unboxed, it would be looked up on a PATH whose first entry is the toolchains bin folder (`toolchain/exec.ts`), which
 *     the boxed recipes may write: a planted `docker` shim would run with the runner's own rights;
 *   - in the tool box it can never work: the box has no Docker plumbing (no `/run`, no socket, no DOCKER_HOST) by design;
 *   - the Docker gatekeeper is started per DevOps run and refuses `/info`.
 * This executes nothing and reads no repository input, so the sandbox stays as it is. An EACCES cause says "permission
 * denied" (the installer's business, `DOCKER_BY_INSTALLER`).
 */
export function pingDockerDaemon(socket: string, timeoutMs = 10_000): Promise<DockerPing> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: DockerPing): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const req = httpRequest(
      { socketPath: socket, path: '/version', method: 'GET', headers: { host: 'docker' } },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > PING_BODY_MAX) {
            done({ ok: false, cause: `the Docker daemon at ${socket} sent an answer larger than 64 KiB` });
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('error', () =>
          done({ ok: false, cause: `the Docker daemon at ${socket} broke off its answer` }),
        );
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          let version: unknown;
          try {
            version = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { Version?: unknown })?.Version;
          } catch {
            version = undefined;
          }
          if (status >= 200 && status < 300 && typeof version === 'string' && version)
            done({ ok: true, version, socket });
          else
            done({
              ok: false,
              cause: `the Docker daemon at ${socket} gave no version (HTTP ${status})`,
            });
        });
      },
    );
    const timer = setTimeout(() => {
      done({
        ok: false,
        cause: `the Docker daemon at ${socket} did not answer within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`}`,
      });
      req.destroy();
    }, timeoutMs);
    req.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code;
      done({
        ok: false,
        cause:
          code === 'ENOENT'
            ? `no Docker socket at ${socket}`
            : code === 'EACCES' || code === 'EPERM'
              ? `permission denied on ${socket}`
              : code === 'ECONNREFUSED'
                ? `the Docker daemon at ${socket} is not running`
                : `could not reach the Docker daemon at ${socket} (${code ?? err.message})`,
      });
    });
    req.end();
  });
}

type DockerFields = Pick<Policy, 'docker'> & Partial<Pick<Policy, 'dockerHost' | 'runnerUser'>>;

/** The guildwise-admin arguments that set up this policy's Docker mode (null: nothing to run). */
export function dockerAdminArgs(
  p: DockerFields,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  const user = p.runnerUser?.mode === 'current' ? ['--user', p.runnerUser.name] : [];
  const sock = p.dockerHost?.replace(/^unix:\/\//, '');
  switch (p.docker) {
    case 'rootless':
      return ['docker', 'rootless', ...user];
    case 'shared':
      return sock ? ['docker', 'shared', '--docker-socket', sock, '--accept-shared-daemon', ...user] : null;
    case 'host':
      return [
        'docker',
        'host',
        '--accept-root-equivalent',
        ...(platform === 'darwin' && sock ? ['--desktop-socket', sock] : []),
        ...user,
      ];
    default:
      return null;
  }
}

/** "policy says <mode> but there is no socket at <path>; run <command>", or null when the socket exists (or no Docker). */
export function missingDockerSocket(
  p: DockerFields,
  o: {
    uid: number | null;
    instance: string | null;
    exists?: (path: string) => boolean;
    platform?: NodeJS.Platform;
  },
): string | null {
  const socket = daemonSocket(p, o.uid);
  if (!socket || (o.exists ?? existsSync)(socket)) return null;
  const args = dockerAdminArgs(p, o.platform);
  return args
    ? `policy says ${p.docker} but there is no socket at ${socket}; run ${adminCommand(args, o.instance)}`
    : null;
}

// ---------------------------------------------------------------- the Docker choice last accepted (visibility only)

export interface DockerChoice {
  docker: Policy['docker'];
  dockerHost?: string;
  at: string;
  by: 'setup' | 'record-shared-docker' | 'start';
}

const CHOICE_FILE = 'docker-choice.json';
const DOCKER_MODES = ['rootless', 'host', 'shared', 'none'];

/** What `docker-choice.json` beside the policy holds; null when it is missing or unreadable. Not authority: it only warns. */
export function readDockerChoice(dir: string): DockerChoice | null {
  try {
    const v = JSON.parse(readFileSync(join(dir, CHOICE_FILE), 'utf8')) as Partial<DockerChoice>;
    if (!v || !DOCKER_MODES.includes(v.docker as string) || typeof v.at !== 'string') return null;
    return v as DockerChoice;
  } catch {
    return null;
  }
}

export function writeDockerChoice(
  dir: string,
  p: DockerFields,
  by: DockerChoice['by'],
  at: string = new Date().toISOString(),
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rec: DockerChoice = {
    docker: p.docker,
    ...(p.dockerHost ? { dockerHost: p.dockerHost } : {}),
    at,
    by,
  };
  writeFileAtomic(join(dir, CHOICE_FILE), `${JSON.stringify(rec, null, 2)}\n`, 0o600);
}

/** A notice when the sealed mode differs from the one last accepted; null otherwise. */
export function dockerChoiceNotice(rec: DockerChoice | null, p: DockerFields): string | null {
  if (!rec || rec.docker === p.docker) return null;
  return `the Docker choice changed from ${rec.docker} to ${p.docker} since ${rec.by} on ${rec.at}, without a change accepted in setup; check it, then run ${cliHint('setup')} to confirm it`;
}
