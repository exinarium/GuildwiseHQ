/** Where the dev/preview proxy sends API calls when nothing is configured. */
export const DEFAULT_API_PROXY_TARGET = 'http://127.0.0.1:4600';

export type ProxyTarget = { target: string; headers?: { Origin: string } };

const toOrigin = (name: string, value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an http(s) origin such as http://localhost:4600, got "${value}"`);
  }
  const bare =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.hostname !== '' &&
    !url.username &&
    !url.password &&
    (url.pathname === '/' || url.pathname === '') &&
    !url.search &&
    !url.hash;
  if (!bare)
    throw new Error(
      `${name} must be an http(s) origin (scheme, host, port; no path, query or credentials) such as http://localhost:4600, got "${value}"`,
    );
  return url.origin;
};

/**
 * API_PROXY_TARGET sets the proxy target. API_PROXY_REWRITE_ORIGIN=true (case-insensitive; anything else is off) also sends
 * Origin: <target>, for a test environment whose server accepts its own address in development (moved ports, where the
 * AOM_* names cannot be set). The legacy AOM_API_TARGET (screenshot harness) always rewrites Origin. None of these reach
 * client code.
 */
export const resolveProxyTarget = (env: Record<string, string | undefined>): ProxyTarget => {
  const rewrite = env.API_PROXY_REWRITE_ORIGIN?.trim().toLowerCase() === 'true';
  const withOrigin = (target: string): ProxyTarget => ({ target, headers: { Origin: target } });
  const primary = env.API_PROXY_TARGET?.trim();
  if (primary) {
    const target = toOrigin('API_PROXY_TARGET', primary);
    return rewrite ? withOrigin(target) : { target };
  }
  const legacy = env.AOM_API_TARGET?.trim();
  if (legacy) {
    const target = toOrigin('AOM_API_TARGET', legacy);
    return { target, headers: { Origin: target } };
  }
  return rewrite ? withOrigin(DEFAULT_API_PROXY_TARGET) : { target: DEFAULT_API_PROXY_TARGET };
};
