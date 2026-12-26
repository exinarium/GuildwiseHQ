import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { SafetyChange } from '@aom/shared';
import * as grants from '../policy/grants.ts';
import type { Policy } from '../policy/schema.ts';
import { applyChoices, initialChoices, presetChoices } from './choices.ts';
import { readAllOffers } from './offers.ts';
import { parseSetupOptions } from './options.ts';
import { codeFoldersOf } from './trust.ts';
import { clonesDir } from './workspace.ts';

/** The two presets of the one safety choice (A6). Balanced is today's Standard, Strict is today's Strict. */
export type SafetyPreset = 'balanced' | 'strict';
export const SAFETY_PRESETS: readonly SafetyPreset[] = ['balanced', 'strict'];

type SafetySettingsSet = Extract<SafetyChange, { kind: 'settings' }>['set'];

/** A settings change that names something this computer was not offered (an organisation, a repository). */
export class SafetyChangeRefused extends Error {}

/** The settings on disk are no longer the ones a held change was asked against: nothing is written. */
export class SafetyChangeStale extends Error {}

/** What setup reads to build the same choices the terminal builds: the pairings' offers and the code folders. */
export interface SafetyInputs {
  pairingDirs: readonly string[];
  home: string;
  /** Where the runner keeps its data (the folder that holds `worktrees`). */
  runnerRoot: string;
  /** The folder of policy.json. */
  policyFile: string;
  platform: NodeJS.Platform;
}

/** True when at least one pairing has told this computer which helpers and repositories it offers. */
export function hasOffers(inp: SafetyInputs): boolean {
  const o = readAllOffers([...inp.pairingDirs]);
  return o.orgs.length > 0 || o.repos.length > 0;
}

/**
 * The next policy for a preset, through the same code the terminal uses: initialChoices -> presetChoices -> applyChoices.
 * It does not touch the setup-only fields (setupDone, runner user, Docker): setup already ran.
 */
export function policyForPreset(current: Policy, preset: SafetyPreset, inp: SafetyInputs): Policy {
  const offered = readAllOffers([...inp.pairingDirs]);
  const mode = current.runnerUser?.mode ?? 'dedicated';
  const code = codeFoldersOf([...inp.pairingDirs], clonesDir(inp.home, mode), {
    home: inp.home,
    policyRoot: dirname(inp.policyFile),
    runnerRoot: inp.runnerRoot,
    worktrees: join(inp.runnerRoot, 'worktrees'),
  });
  const choices = initialChoices({
    current,
    orgs: offered.orgs,
    repos: offered.repos,
    opts: parseSetupOptions({}, {}),
    platform: inp.platform,
    interactive: false,
  });
  const chosen = presetChoices({ ...choices, codeFolders: code.folders }, preset);
  const next = structuredClone(current);
  applyChoices(chosen, next);
  return next;
}

/**
 * The settings a held change may set besides a preset. Each goes through the same function the page and the CLI use.
 * Helpers and install scripts may only name what the pairings offer this computer; anything else is refused whole.
 */
export function policyForSettings(current: Policy, set: SafetySettingsSet, inp?: SafetyInputs): Policy {
  let next = current;
  if (set.devopsRequests !== undefined) next = grants.devopsRequests(next, set.devopsRequests);
  if (set.deploy !== undefined) next = grants.deployMode(next, set.deploy);
  if (set.devopsInstall !== undefined) next = grants.devopsInstall(next, set.devopsInstall);
  if (set.toolInstall !== undefined) next = grants.toolInstall(next, set.toolInstall);
  if (set.hygiene !== undefined) next = grants.hygiene(next, set.hygiene);
  if (set.ceilingDocker !== undefined || set.containerEgress !== undefined)
    next = {
      ...next,
      ceiling: {
        ...next.ceiling,
        docker: set.ceilingDocker ?? next.ceiling.docker,
        containerEgress: set.containerEgress ?? next.ceiling.containerEgress,
      },
    };
  if (set.helpers || set.installScripts) {
    if (!inp) throw new SafetyChangeRefused('nothing is offered to this computer');
    const offered = readAllOffers([...inp.pairingDirs]);
    for (const [orgId, allow] of Object.entries(set.helpers ?? {})) {
      const o = offered.orgs.find((x) => x.orgId === orgId);
      if (!o?.devopsAgentId) throw new SafetyChangeRefused(`organisation ${orgId} has no DevOps helper here`);
      next = allow ? grants.devopsGrant(next, orgId, o.devopsAgentId) : grants.devopsRevoke(next, orgId);
    }
    for (const [key, allow] of Object.entries(set.installScripts ?? {})) {
      const r = offered.repos.find((x) => grants.repoScriptsKey(x.url) === key);
      if (!r) throw new SafetyChangeRefused(`repository ${key} is not offered to this computer`);
      next = grants.repoScripts(next, r.url, allow);
    }
  }
  return next;
}

export function applySafetyChange(current: Policy, ch: SafetyChange, inp: SafetyInputs): Policy {
  return ch.kind === 'preset'
    ? policyForPreset(current, ch.preset, inp)
    : policyForSettings(current, ch.set, inp);
}

/** sha256 of the twelve settings' fields: the compare-and-set base of a held change. */
export function safetyHash(p: Policy): string {
  // the maintenance permission is never part of a server-proposed change: left out, so existing hashes stay the same
  const { maintenance: _maintenance, ...devops } = p.devops;
  const view = {
    trustProfile: p.trustProfile ?? null,
    devops,
    devopsRequests: p.devopsRequests ?? null,
    deploy: p.deploy ?? null,
    devopsInstall: p.devopsInstall ?? null,
    toolInstall: p.toolInstall ?? null,
    hygiene: p.hygiene ?? null,
    installScripts: p.installScripts ?? null,
    ceiling: p.ceiling ?? null,
    dependencyInstallRepos: p.dependencyInstallRepos ?? null,
  };
  return createHash('sha256').update(JSON.stringify(view)).digest('hex');
}
