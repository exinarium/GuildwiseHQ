import type { AiRuntimeAccount, AiRuntimeTile, IntegrationStatus } from '@aom/shared';
import { formatUntil } from '../components/UsageLimitBanner.tsx';
import { RUNTIME_NAMES } from '../pages/ai-signin/words.ts';

/** The four AI services of a computer, in the order the page lists them. */
export const AI_SERVICES = ['claude', 'chatgpt', 'gemini', 'keys'] as const;
export type AiService = (typeof AI_SERVICES)[number];
export type AiLoginService = Exclude<AiService, 'keys'>;
/** The login runtime (integration kind and account scope) of each sign-in service. */
export const LOGIN_KIND = { claude: 'claude-code', chatgpt: 'codex', gemini: 'gemini' } as const;
export type AiServiceState = 'connected' | 'not_connected' | 'attention' | 'unknown';

export interface AiServiceFact {
  service: AiService;
  state: AiServiceState;
  /** Sign-ins: the e-mail of the main account. Keys: the providers with a key in effect, in words. */
  account?: string;
  /** Claude signed in with an API key: the last 4 characters, as the runner reported them (never more). */
  keyEnding?: string;
  /** ISO time of the last check (sign-ins only; keys have no report time of their own). */
  checkedAt?: string;
  /** One sentence when not connected, needing attention or usage-limited. */
  detail?: string;
  /** The named accounts (sign-ins) or named key accounts, with whether each is usable. */
  named: Array<{ key: string; ok: boolean }>;
  /** Keys row: the providers with a key in effect, and whose key it is. */
  keys?: Array<{ scope: string; label: string; source: 'workstation' | 'org' }>;
}

const ATTENTION = new Set<IntegrationStatus['state']>(['refused', 'expired', 'needs_sign_in', 'unreachable']);

const notInstalled = (service: AiLoginService) =>
  `${RUNTIME_NAMES[service]} is not installed on this computer.`;
const UPDATE_RUNNER_LOGIN = 'Update the Guildwise app on this computer to keep accounts here.';
const UPDATE_RUNNER_KEYS = 'Update the Guildwise app on this computer to keep model keys here.';
const NO_KEY = 'No model key on this computer.';
const namedNotSignedIn = (key: string) => `The account ${key} is not signed in.`;
const usageLimit = (until?: string) => `Usage limit until ${until ? formatUntil(until) : 'later'}`;

const mainOf = (tile: AiRuntimeTile | undefined): AiRuntimeAccount | undefined =>
  tile?.accounts.find((a) => a.main);

function loginFact(
  service: AiLoginService,
  statuses: IntegrationStatus[] | undefined,
  tiles: AiRuntimeTile[] | undefined,
): AiServiceFact {
  const kind = LOGIN_KIND[service];
  const tile = tiles?.find((t) => t.id === kind);
  const named = (tile?.accounts ?? [])
    .filter((a) => !a.main)
    .map((a) => ({ key: a.key, ok: a.state === 'ok' }));
  const main = statuses?.find((s) => s.kind === kind && s.instance === '');
  const dMain = mainOf(tile);
  let fact: AiServiceFact;
  if (main) {
    const state: AiServiceState =
      main.state === 'connected' ? 'connected' : ATTENTION.has(main.state) ? 'attention' : 'not_connected';
    const detail =
      main.state === 'unavailable' ? notInstalled(service) : state !== 'connected' ? main.detail : undefined;
    fact = {
      service,
      state,
      ...(main.account ? { account: main.account } : {}),
      ...(main.keyEnding ? { keyEnding: main.keyEnding } : {}),
      checkedAt: main.checkedAt,
      ...(detail ? { detail } : {}),
      named,
    };
  } else if (tile) {
    if (tile.runnerTooOld) fact = { service, state: 'attention', detail: UPDATE_RUNNER_LOGIN, named };
    else if (tile.installed === false)
      fact = { service, state: 'not_connected', detail: notInstalled(service), named };
    else {
      const state: AiServiceState =
        dMain?.state === 'ok' ? 'connected' : dMain?.state === 'expired' ? 'attention' : 'not_connected';
      fact = {
        service,
        state,
        ...(dMain?.email && state === 'connected' ? { account: dMain.email } : {}),
        ...(dMain?.detail && state !== 'connected' ? { detail: dMain.detail } : {}),
        named,
      };
    }
  } else {
    return { service, state: 'unknown', named };
  }
  if (fact.state === 'connected') {
    const off = named.find((n) => !n.ok);
    if (off) return { ...fact, state: 'attention', detail: namedNotSignedIn(off.key) };
    if (dMain?.usage === 'limited') return { ...fact, detail: usageLimit(dMain.limitedUntil) };
  }
  return fact;
}

function keysFact(tiles: AiRuntimeTile[] | undefined): AiServiceFact {
  if (!tiles) return { service: 'keys', state: 'unknown', named: [] };
  const keyTiles = tiles.filter((t) => t.kind === 'key');
  if (keyTiles.length > 0 && keyTiles.every((t) => t.runnerTooOld))
    return { service: 'keys', state: 'attention', detail: UPDATE_RUNNER_KEYS, named: [] };
  const keys: NonNullable<AiServiceFact['keys']> = [];
  const named: AiServiceFact['named'] = [];
  for (const t of keyTiles) {
    const main = mainOf(t);
    if (main?.state === 'ok')
      keys.push({ scope: t.id, label: t.label, source: main.source ?? 'workstation' });
    for (const a of t.accounts.filter((x) => !x.main)) named.push({ key: a.key, ok: a.state === 'ok' });
  }
  if (keys.length === 0 && !named.some((n) => n.ok))
    return { service: 'keys', state: 'not_connected', detail: NO_KEY, named };
  return {
    service: 'keys',
    state: 'connected',
    ...(keys.length ? { account: keys.map((k) => k.label).join(', ') } : {}),
    named,
    keys,
  };
}

/**
 * The state of each AI service on one computer: sign-ins from the integrations read model first, then the AI runtime
 * tiles; model keys from the tiles. Never holds a key, token or path: the only key characters are `keyEnding` (max 4).
 */
export function aiServiceFacts(
  statuses: IntegrationStatus[] | undefined,
  tiles: AiRuntimeTile[] | undefined,
): Record<AiService, AiServiceFact> {
  return {
    claude: loginFact('claude', statuses, tiles),
    chatgpt: loginFact('chatgpt', statuses, tiles),
    gemini: loginFact('gemini', statuses, tiles),
    keys: keysFact(tiles),
  };
}

/**
 * The runner's answer for the main ChatGPT (Codex) or Gemini sign-in: may the page sign it out (`page`), or is it also the person's
 * own and stays a terminal step (`terminal`, with the reason and the one step). Absent: an older runner, or nobody is signed in.
 */
export function mainSignOut(
  statuses: readonly IntegrationStatus[] | undefined,
  kind: string,
): IntegrationStatus['signOut'] | undefined {
  return statuses?.find((s) => s.kind === kind && s.instance === '')?.signOut;
}
