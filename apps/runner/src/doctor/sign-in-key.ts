import type { RuntimeInfo } from '@aom/shared';

/**
 * The sign-in facts of the runtimes report, as one string: it changes when an AI provider is signed in or out, a key is
 * stored or removed, or an account is added, made main or changes login. Usage limits, models and versions are left
 * out, so a usage-limit flip does not run the AI sign-in check again (a limited runtime is reported unavailable too, so
 * a limited runtime counts as available here).
 */
export function signInKeyOf(runtimes: readonly RuntimeInfo[]): string {
  return JSON.stringify(
    runtimes.map((r) => ({
      id: r.id,
      available: r.available || r.usage === 'limited',
      auth: r.auth ?? null,
      authVia: r.authVia ?? null,
      keys: (r.keys ?? []).map((k) => [k.provider, k.source, k.orgKey ?? false, k.accounts ?? []]),
      providers: (r.providers ?? []).map((p) => [p.id, p.keySource ?? null, p.problem ?? null]),
      accounts: (r.accounts ?? []).map((a) => [a.key, a.main, a.source, a.email ?? null, a.login]),
    })),
  );
}
