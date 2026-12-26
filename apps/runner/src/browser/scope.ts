/**
 * What the runner's browser (`aom browser`, docs/RUNNER.md "Runner browser tool") may reach in one shift: the shift's local
 * environment ports, its allowed test services and the deployed target's hosts. Nothing else. `urlProblem` gives the clear
 * message; the browser box (`--unshare-net`) and its own egress proxy are what enforce it.
 */
export interface BrowserScope {
  /** Loopback ports of the shift's local environment (forwarded into the box). */
  envPorts: number[];
  /** Allowed local test services as `127.0.0.1:<port>` (the `testServiceDomain` form). */
  testServices: string[];
  /** Host names of a deployed target (lower case, no port). */
  targetHosts: string[];
}

export const emptyScope = (): BrowserScope => ({ envPorts: [], testServices: [], targetHosts: [] });

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost']);

/** The loopback ports the browser may open: the environment's and the test services'. */
export function scopePorts(scope: BrowserScope): number[] {
  const ports = new Set(scope.envPorts);
  for (const t of scope.testServices) {
    const m = /^(?:127\.0\.0\.1|localhost):(\d+)$/.exec(t);
    if (m?.[1]) ports.add(Number(m[1]));
  }
  return [...ports].sort((a, b) => a - b);
}

/** One line for the shift note and for refusals: what the browser can reach. */
export function describeScope(scope: BrowserScope): string {
  const parts = [
    ...scopePorts(scope).map((p) => `http://127.0.0.1:${p}/`),
    ...scope.targetHosts.map((h) => `https://${h}/`),
  ];
  return parts.length ? parts.join(', ') : 'nothing (no environment, test service or target for this shift)';
}

/**
 * Why the browser may not open `raw`, or null when it may. Only http and https (and `about:blank`); the host is a loopback
 * name with a port in scope, or a target host. Other loopback addresses (`127.0.0.2`, `[::1]`, `[::ffff:127.0.0.1]`), file,
 * chrome, data and javascript URLs, and any other host are refused.
 */
export function urlProblem(raw: string, scope: BrowserScope): string | null {
  if (raw.trim() === 'about:blank') return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return `"${raw}" is not a URL; give a full http:// or https:// address. Reachable: ${describeScope(scope)}`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return `only http and https pages can be opened (not ${u.protocol}). Reachable: ${describeScope(scope)}`;
  if (u.username || u.password) return 'a URL with a user name or password cannot be opened';
  const host = u.hostname.toLowerCase();
  if (LOOPBACK_NAMES.has(host)) {
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (scopePorts(scope).includes(port)) return null;
    return `port ${port} on this workstation is not part of this shift's environment or test services. Reachable: ${describeScope(scope)}`;
  }
  if (scope.targetHosts.some((h) => h.toLowerCase() === host)) return null;
  return `${host} is not a host this shift may reach. Reachable: ${describeScope(scope)}`;
}
