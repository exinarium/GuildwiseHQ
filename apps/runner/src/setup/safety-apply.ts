import { dirname, join } from 'node:path';
import type { Policy } from '../policy/schema.ts';
import { applyChoices, initialChoices, presetChoices } from './choices.ts';
import { readAllOffers } from './offers.ts';
import { parseSetupOptions } from './options.ts';
import { codeFoldersOf } from './trust.ts';
import { clonesDir } from './workspace.ts';

/** The two presets of the one safety choice (A6). Balanced is today's Standard, Strict is today's Strict. */
export type SafetyPreset = 'balanced' | 'strict';
export const SAFETY_PRESETS: readonly SafetyPreset[] = ['balanced', 'strict'];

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
