/**
 * The sandbox environment for bwrap, passed over fd 3 (`--args 3`) so the host `bwrap` process never holds it and the
 * world-readable command line never shows it. Dependency-free on purpose (only `node:` imports, none from the runner).
 */

/** `--setenv K V` for each variable. Throws on a NUL or "=" in a name or a NUL in a value (fd 3 is NUL-separated). */
export function setenvArgs(env: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    // a NUL in a name or value would add bwrap options of its own (fail closed, as spawn did)
    if (k.includes('\0') || k.includes('=') || v.includes('\0')) {
      throw new Error(
        `the environment variable ${JSON.stringify(k.replace(/\0/g, ''))} has a name or value that cannot be passed to the sandbox (NUL byte or "=" in the name)`,
      );
    }
    out.push('--setenv', k, v);
  }
  return out;
}

/** `--clearenv` then `--setenv K V` for each variable: what bwrap reads from fd 3. */
export function sandboxEnvArgs(env: Record<string, string>): string[] {
  return ['--clearenv', ...setenvArgs(env)];
}

/** Writes the fd-3 block to a just-spawned bwrap. Never throws and never blocks the child. */
export function writeFdArgs(child: { stdio?: ReadonlyArray<unknown> }, fdArgs: readonly string[]): void {
  const fd3 = child.stdio?.[3] as (NodeJS.WritableStream & { resume?: () => void }) | null | undefined;
  if (!fd3) return;
  fd3.on('error', () => {}); // bwrap failed to start or exited early: EPIPE must not crash the runner
  fd3.resume?.();
  fd3.end(Buffer.from(fdArgs.map((a) => `${a}\0`).join(''), 'utf8'));
}

/** Locale, time zone and CA settings a sandboxed process may take from the runner's environment. */
export const HOST_LOCALE_CA_ENV = [
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;
/** The workstation's proxy (services use the host network). */
export const HOST_PROXY_ENV = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
] as const;
/** Who the process runs as (getpass, some build tools). */
export const HOST_IDENTITY_ENV = ['USER', 'LOGNAME', 'SHELL'] as const;
