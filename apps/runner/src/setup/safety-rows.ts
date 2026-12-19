import type { SafetySettingId, SafetyState } from '@aom/shared';
import type { Policy } from '../policy/schema.ts';
import { initialChoices } from './choices.ts';
import { readAllOffers } from './offers.ts';
import { parseSetupOptions } from './options.ts';
import { policyForPreset, type SafetyInputs } from './safety-apply.ts';

/** One of the twelve settings with the value the policy holds, in the words of the terminal screen. */
export interface SafetyRow {
  id: SafetySettingId;
  n: string;
  label: string;
  value: string;
  /** Rows 1 and 5: the organisations or repositories behind the count. */
  items?: { key: string; name: string; on: boolean }[];
}

const yn = (b: boolean) => (b ? 'Yes' : 'No');
const DOCKER: Record<string, string> = {
  rootless: 'Its own private Docker',
  host: 'Docker already on this computer',
  none: 'No Docker',
};

/** The twelve settings (terminal screen items 0 to 11) of `policy`. Reading changes nothing. */
export function safetyRows(policy: Policy, inp: SafetyInputs): SafetyRow[] {
  const offered = readAllOffers([...inp.pairingDirs]);
  const c = initialChoices({
    current: policy,
    orgs: offered.orgs,
    repos: offered.repos,
    opts: parseSetupOptions({}, {}),
    platform: inp.platform,
    interactive: false,
  });
  const helpers = c.orgs.filter((o) => o.agentId && !o.notOffered);
  const on = helpers.filter((o) => o.allow).length;
  const scripts = c.repos.filter((r) => r.allow).length;
  return [
    {
      id: 'profile',
      n: '0',
      label: 'How much DevOps may do without asking',
      value: policy.trustProfile === 'standard' ? 'Balanced' : 'Strict',
    },
    {
      id: 'helpers',
      n: '1',
      label: 'DevOps helpers that may work outside the safety box',
      value: helpers.length ? `Yes for ${on} of ${helpers.length}` : 'No helper yet',
      items: helpers.map((o) => ({ key: o.orgId, name: o.orgName, on: o.allow })),
    },
    {
      id: 'devopsRequests',
      n: '2',
      label: 'When the website asks a DevOps helper for something',
      value: c.devopsRequests === 'ask' ? 'Ask me first' : 'Start without asking',
    },
    {
      id: 'docker',
      n: '3',
      label: 'Docker, for apps your agents build and test',
      value: DOCKER[policy.docker] ?? String(policy.docker),
    },
    {
      id: 'deploy',
      n: '4',
      label: 'Publishing your apps',
      value: c.deploy === 'ask' ? 'Ask me first' : 'Never from this computer',
    },
    {
      id: 'installScripts',
      n: '5',
      label: 'Install scripts that come with your code projects',
      value: c.repos.length ? `Yes for ${scripts} of ${c.repos.length}` : 'No project yet',
      items: c.repos.map((r) => ({ key: r.id, name: r.name, on: r.allow })),
    },
    { id: 'ytdlp', n: '6', label: 'Video transcripts (yt-dlp)', value: 'Set in the terminal' },
    {
      id: 'devopsInstall',
      n: '7',
      label: 'DevOps helpers may install the tools projects need',
      value: yn(c.devopsInstallChosen && c.devopsInstall),
    },
    {
      id: 'toolInstall',
      n: '8',
      label: 'DevOps may download the tools projects need (checksum-checked)',
      value: yn(c.toolInstall),
    },
    { id: 'hygiene', n: '9', label: 'Tidy the code folders every day', value: yn(c.hygiene) },
    {
      id: 'ceiling',
      n: '10',
      label: 'The most DevOps may get from a click (Docker, internet for test containers)',
      value: `Docker ${yn(c.ceilingDocker)}, internet ${yn(c.containerEgress)}`,
    },
    { id: 'e2eBrowser', n: '11', label: 'Browser for end-to-end tests', value: 'Set in the terminal' },
  ];
}

/** What a click on each preset would set: computed with the code that writes it, so it cannot drift. */
export function presetPreview(
  current: Policy,
  inp: SafetyInputs,
): { balanced: SafetyRow[]; strict: SafetyRow[] } {
  return {
    balanced: safetyRows(policyForPreset(current, 'balanced', inp), inp),
    strict: safetyRows(policyForPreset(current, 'strict', inp), inp),
  };
}

/**
 * What `safety.state` tells one server. `inp` must hold only that pairing's folder, so rows 1 and 5 never name an
 * organisation or repository of another organisation sharing this computer.
 */
export function safetyState(
  policy: Policy,
  inp: SafetyInputs,
  o: { choiceOpen: boolean; canChange: 'passkey' | 'terminal' },
): SafetyState {
  const rows = safetyRows(policy, inp);
  return {
    preset: policy.trustProfile === 'standard' ? 'balanced' : 'strict',
    choiceOpen: o.choiceOpen,
    canChange: o.canChange,
    settings: rows.map((r) => ({
      id: r.id,
      value: r.value.slice(0, 80),
      ...(r.items ? { items: r.items.slice(0, 200) } : {}),
    })),
    switches: {
      devopsRequests: policy.devopsRequests === 'auto' ? 'auto' : 'ask',
      deploy: policy.deploy === 'off' ? 'off' : 'ask',
      devopsInstall: policy.devopsInstall === true,
      toolInstall: policy.toolInstall === true,
      hygiene: policy.hygiene === 'ask' ? 'ask' : 'run',
      ceilingDocker: policy.ceiling.docker,
      containerEgress: policy.ceiling.containerEgress,
    },
  };
}
