import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { RegressionAvailability, RegressionCatalogArea } from '@aom/shared';

/**
 * Can the hosted-build and desktop areas of "What the regression runs" run on this computer (GWP-384)? Docker areas are
 * not checked here: the suite job reports them through its own Docker handling.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const HEALTH_TIMEOUT_MS = 5000;

export function commandOnPath(name: string, pathEnv: string | undefined = process.env.PATH): boolean {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // not in this folder
    }
  }
  return false;
}

export interface ProbeDeps {
  onPath?: (name: string) => boolean;
  fetchFn?: (
    url: string,
    init: { signal: AbortSignal; redirect: 'manual' },
  ) => Promise<{
    ok: boolean;
    status: number;
    headers?: { get(name: string): string | null };
    body?: { cancel(): Promise<void> } | null;
  }>;
}

export async function probeAvailability(
  areas: ReadonlyArray<Pick<RegressionCatalogArea, 'name' | 'part' | 'requires' | 'healthUrl'>>,
  dockerReason: string | null,
  deps: ProbeDeps = {},
): Promise<RegressionAvailability> {
  const onPath = deps.onPath ?? ((n: string) => commandOnPath(n));
  const doFetch = deps.fetchFn ?? ((u, i) => fetch(u, i));
  const out: Record<string, { ok: boolean; detail?: string }> = {};
  const health = new Map<string, { ok: boolean; detail?: string }>();
  for (const a of areas) {
    if (a.part !== 'hosted' && a.part !== 'desktop') continue;
    const missing = (a.requires ?? []).filter((r) => !onPath(r));
    if (missing.length) {
      out[a.name] = { ok: false, detail: `${missing.join(', ')} not installed on this computer` };
      continue;
    }
    if (a.healthUrl) {
      let r = health.get(a.healthUrl);
      if (!r) {
        r = await checkHealth(a.healthUrl, doFetch);
        health.set(a.healthUrl, r);
      }
      if (!r.ok) {
        out[a.name] = r;
        continue;
      }
    }
    out[a.name] = { ok: true };
  }
  return {
    docker: dockerReason ? { ok: false, detail: dockerReason.replace(/^not run: /, '') } : { ok: true },
    areas: out,
  };
}

async function checkHealth(
  url: string,
  doFetch: NonNullable<ProbeDeps['fetchFn']>,
): Promise<{ ok: boolean; detail?: string }> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return { ok: false, detail: 'health URL is not valid' };
  }
  if (!LOOPBACK.has(host)) return { ok: false, detail: 'health URL must be loopback' };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), HEALTH_TIMEOUT_MS);
  try {
    // redirects are not followed: only the configured URL itself answering 2xx is healthy
    const r = await doFetch(url, { signal: ctl.signal, redirect: 'manual' });
    void r.body?.cancel().catch(() => {});
    if (r.status >= 300 && r.status < 400) {
      const to = r.headers?.get('location');
      return {
        ok: false,
        detail:
          `${url} answered ${r.status} (redirect to ${to ?? 'no Location'}); redirects are not followed`.slice(
            0,
            300,
          ),
      };
    }
    return r.status >= 200 && r.status < 300
      ? { ok: true }
      : { ok: false, detail: `${url} answered ${r.status}`.slice(0, 300) };
  } catch {
    return { ok: false, detail: `${url} did not answer`.slice(0, 300) };
  } finally {
    clearTimeout(t);
  }
}
