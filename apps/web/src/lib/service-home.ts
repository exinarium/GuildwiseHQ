/**
 * Where each service of a computer is set up. Code hosts live on Settings > Code hosting, AI sign-ins and model keys on
 * Settings > AI accounts, everything else (issue trackers, MCP servers, delivery) on the computer's Integrations page.
 * Every link to a service setup is built here, so no page can send people to a second setup place.
 */
import { parseFocus } from './integrations.ts';

export type SetupHome = 'code' | 'ai';

/** Integration kinds whose one home is Settings > Code hosting. */
export const CODE_HOME_KINDS = ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh'] as const;

/** Kinds and key scopes whose one home is Settings > AI accounts (login runtimes, key scopes, opencode). */
export const AI_HOME_KINDS = [
  'claude-code',
  'codex',
  'gemini',
  'anthropic',
  'openai',
  'google',
  'openai-compatible',
  'bedrock',
  'vertex',
  'gateway',
  'direct',
  'opencode',
] as const;

const CODE = new Set<string>(CODE_HOME_KINDS);
const AI = new Set<string>(AI_HOME_KINDS);

/** The Settings page a kind is set up on, or null when it stays on Integrations. */
export function homeOfKind(kind: string): SetupHome | null {
  if (CODE.has(kind)) return 'code';
  if (AI.has(kind)) return 'ai';
  return null;
}

/** Link to a tile of the Integrations page (`focus=<kind>[:<instance>]`, `connect=1` opens the Connect dialog). */
function integrationsLink(
  workstationId: string | null | undefined,
  focus?: string,
  opts?: { connect?: boolean },
): string {
  const base = workstationId ? `/settings/computers/${workstationId}/integrations` : '/integrations';
  const sp = new URLSearchParams();
  if (focus) sp.set('focus', focus);
  if (focus && opts?.connect) sp.set('connect', '1');
  const s = sp.toString();
  return s ? `${base}?${s}` : base;
}

/** `/settings/code` or `/settings/ai`, with `computer`, `service` (`<kind>[:<instance>]` or a row id) and `connect=1`. */
export function settingsLink(
  home: SetupHome,
  o?: { computer?: string | null; service?: string | null; connect?: boolean },
): string {
  const sp = new URLSearchParams();
  if (o?.computer) sp.set('computer', o.computer);
  if (o?.service) sp.set('service', o.service);
  if (o?.service && o.connect) sp.set('connect', '1');
  const s = sp.toString();
  return `/settings/${home}${s ? `?${s}` : ''}`;
}

/** The one link builder for any service of a computer: code hosts and AI accounts go to Settings, the rest to Integrations. */
export function serviceLink(
  workstationId: string | null | undefined,
  focus?: string,
  opts?: { connect?: boolean },
): string {
  const parsed = parseFocus(focus ?? null);
  const home = parsed ? homeOfKind(parsed.kind) : null;
  if (home) return settingsLink(home, { computer: workstationId, service: focus, connect: opts?.connect });
  return integrationsLink(workstationId, focus, opts);
}

const CODE_HASHES = new Set(['#group-git', '#h-git']);
const AI_HASHES = new Set(['#group-ai', '#h-ai', '#h-ai-keys']);

/** Where an old Integrations address for a code host or AI account goes now, or null (it stays on Integrations). */
export function legacySetupTarget(
  workstationId: string | null,
  search: URLSearchParams,
  hash: string,
): string | null {
  const focus = search.get('focus');
  const parsed = parseFocus(focus);
  if (parsed) {
    const home = homeOfKind(parsed.kind);
    if (!home) return null;
    return settingsLink(home, {
      computer: workstationId,
      service: focus,
      connect: search.get('connect') === '1',
    });
  }
  if (CODE_HASHES.has(hash)) return settingsLink('code', { computer: workstationId });
  if (AI_HASHES.has(hash)) return settingsLink('ai', { computer: workstationId });
  return null;
}

export interface SettingsTarget {
  computer: string | null;
  service: string | null;
  connect: boolean;
  /** `github=<id>`: open that computer's GitHub questions. */
  access: boolean;
}

/** What a Settings page should open, from its query. Accepts `github=<id>` (the GitHub questions of one computer). */
export function settingsTarget(search: URLSearchParams): SettingsTarget {
  const computer = search.get('computer') || null;
  const github = search.get('github') || null;
  if (github && !computer) return { computer: github, service: 'github', connect: false, access: true };
  return {
    computer,
    service: search.get('service') || null,
    connect: search.get('connect') === '1',
    access: false,
  };
}

export type SetupState = 'connected' | 'not_connected' | 'attention' | 'unknown';

/**
 * One line for a status block: attention wins, then connected, then not connected. Unknown facts count as not connected
 * unless every fact is unknown. `names` are the labels in the winning state, in input order.
 */
export function summarizeSetup(facts: Array<{ label: string; state: SetupState }>): {
  state: SetupState;
  names: string[];
} {
  if (facts.length === 0 || facts.every((f) => f.state === 'unknown')) return { state: 'unknown', names: [] };
  for (const state of ['attention', 'connected'] as const) {
    const names = facts.filter((f) => f.state === state).map((f) => f.label);
    if (names.length) return { state, names };
  }
  return { state: 'not_connected', names: [] };
}
