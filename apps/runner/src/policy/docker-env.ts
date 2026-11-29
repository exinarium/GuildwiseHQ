import { request as httpRequest } from 'node:http';
import { delimiter, join } from 'node:path';
import type { Policy } from './schema.ts';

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
