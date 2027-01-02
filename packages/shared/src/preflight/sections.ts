import type { PreflightCheckId, PreflightState } from './index.ts';
import { PREFLIGHT_CHECK_IDS } from './index.ts';
import { checkIdOf } from './steps.ts';

/** The Settings sections, in the order of the Settings navigation. */
export const HEALTH_SECTIONS = ['computers', 'ai', 'code', 'tools', 'devices', 'org'] as const;
export type HealthSection = (typeof HEALTH_SECTIONS)[number];

/**
 * The Settings section each preflight check belongs to. A `Record` forces a decision for every new check id at compile
 * time. No check is organization-wide today, so none maps to `org`.
 */
export const PREFLIGHT_SECTION: Record<PreflightCheckId, Exclude<HealthSection, 'org'>> = {
  node: 'computers',
  config: 'computers',
  sandbox: 'computers',
  'sandbox-windows-steps': 'computers',
  'server-connection': 'computers',
  'server-ca': 'computers',
  'server-health': 'computers',
  'pairing-config': 'computers',
  'pairing-server': 'computers',
  'sealing-key': 'computers',
  'free-disk': 'computers',
  virtualization: 'computers',
  'handoff-check': 'computers',
  'handoff-check-socat': 'computers',
  'claude-cli': 'ai',
  'ai-runtime-sign-in': 'ai',
  git: 'code',
  repos: 'code',
  'repo-broken': 'code',
  'git-host-sign-in': 'code',
  'upload-scanner': 'tools',
  'pdf-renderer': 'tools',
  'pdf-renderer-old-folder': 'tools',
  'test-service': 'tools',
  'test-services': 'tools',
  'test-service-shm': 'tools',
  'docker-cli': 'tools',
  'docker-daemon': 'tools',
  'devops-box': 'tools',
  'merge-check': 'tools',
  'docker-server-stack': 'tools',
  'pinned-fetch': 'tools',
  'yt-dlp': 'tools',
  'yt-dlp-unused': 'tools',
  pnpm: 'tools',
  'approval-passkey': 'devices',
};

const KNOWN_IDS: ReadonlySet<string> = new Set(PREFLIGHT_CHECK_IDS);

/** The section of a record; an id from a newer runner that this build does not know goes to Computers. */
export function sectionOfRecord(recordId: string): Exclude<HealthSection, 'org'> {
  const id = checkIdOf(recordId);
  return KNOWN_IDS.has(id) ? PREFLIGHT_SECTION[id as PreflightCheckId] : 'computers';
}

const RANK: Record<PreflightState, number> = {
  ok: 0,
  optional: 0,
  running: 1,
  waiting: 1,
  warning: 2,
  needs_you: 3,
  failed: 4,
};

/**
 * The worst of a list of states: failed > needs_you > warning > waiting | running > ok | optional. An empty list is ok;
 * `optional` never outranks `ok` (both are nothing to do), and an unknown state counts as `optional`.
 */
export function worstState(states: readonly PreflightState[]): PreflightState {
  let worst: PreflightState = 'ok';
  for (const s of states) if ((RANK[s] ?? 0) > RANK[worst]) worst = s;
  return worst;
}
