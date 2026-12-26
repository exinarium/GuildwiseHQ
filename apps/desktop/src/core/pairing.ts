/**
 * How the app pairs the runner. A4a ships the code (the 6-character code from the Workstations page); pairing by
 * download link registers a `link` method here later, and the controller tries `link` first, then `code`.
 */
export interface PairInput {
  server: string;
  code: string;
}

export interface PairOutcome {
  ok: boolean;
  detail: string;
}

export interface PairingMethod {
  kind: 'link' | 'code';
  available(): Promise<boolean>;
  pair(input: PairInput): Promise<PairOutcome>;
}

/** Trims and upper-cases the code; the server checks it. Null when it cannot be a code or the address is not http(s). */
export function normalizePairInput(server: string, code: string): PairInput | null {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z0-9-]{4,20}$/.test(c)) return null;
  let url: URL;
  try {
    url = new URL(server.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return { server: url.origin + url.pathname.replace(/\/+$/, ''), code: c };
}

/** The runner situation decides how the code reaches it. */
export type CodeRoute = 'install' | 'app-api' | 'admin';

export function codeRoute(runner: 'not-installed' | 'running' | 'other'): CodeRoute {
  return runner === 'not-installed' ? 'install' : runner === 'running' ? 'app-api' : 'admin';
}

export function codePairing(pair: (input: PairInput) => Promise<PairOutcome>): PairingMethod {
  return { kind: 'code', available: async () => true, pair };
}

/** The first available method, link before code. */
export async function pickPairing(methods: readonly PairingMethod[]): Promise<PairingMethod | undefined> {
  const ordered = [...methods].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'link' ? -1 : 1));
  for (const m of ordered) if (await m.available()) return m;
  return undefined;
}
