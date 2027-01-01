/**
 * APP-21: the fixed paths and the name and path rules of Apple builds (design sections 3 and 3.4). The root-owned admin
 * tool keeps the same values (a test keeps them equal).
 */

import { join } from 'node:path';

export const APPLE_ROOT = '/Library/GuildwiseApple';
export const BROKER_PATH = `${APPLE_ROOT}/broker`;
export const MACHINE_STOPPED = `${APPLE_ROOT}/stopped`;
export const SUDOERS_PREFIX = '/etc/sudoers.d/guildwise_apple_';
export const KINDS = ['build', 'phone', 'watch'] as const;
export type Kind = (typeof KINDS)[number];
/** Reserved for later versions: accepted by no command of this one. */
export const RESERVED_KINDS = ['tablet'] as const;

export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
export const RUN_ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
export const PATH_PART_RE = /^[A-Za-z0-9._][A-Za-z0-9._ -]{0,127}$/;
export const SCHEME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
export const DEVICE_RE = /^[A-Za-z0-9][A-Za-z0-9 ().,-]{0,63}$/;
export const ONLY_TESTING_RE = /^[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+){0,2}$/;
export const SHOT_NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;
export const SIMULATOR_NAMES: Record<Exclude<Kind, 'build'>, string> = {
  phone: 'gw-phone',
  watch: 'gw-watch',
};
export const RESULT_FILES = ['counts.json', 'failures.json', 'steps.json', 'full.log'] as const;

export interface SlotPaths {
  slot: number;
  dir: string;
  mark: string;
  limits: string;
  profile: string;
  template: string;
  control: string;
  stopped: string;
  home: string;
  sudoers: string;
  buildUser: string;
}

/** The per-person paths; a second person is slot 2 (a later version), so nothing here changes for it. */
export function slotPaths(slot: number): SlotPaths {
  if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw new Error(`not a valid slot: ${slot}`);
  const dir = `${APPLE_ROOT}/people/${slot}`;
  return {
    slot,
    dir,
    mark: `${dir}/mark.json`,
    limits: `${dir}/limits.json`,
    profile: `${dir}/profile.sb`,
    template: `${dir}/home-template`,
    control: `${dir}/control`,
    stopped: `${dir}/control/stopped`,
    home: `${dir}/home`,
    sudoers: `${SUDOERS_PREFIX}${slot}`,
    buildUser: buildUserName(slot),
  };
}

export function buildUserName(slot: number): string {
  if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw new Error(`not a valid slot: ${slot}`);
  return `_gwapple${slot}`;
}

export function isBuildUserName(name: string): boolean {
  return /^_gwapple[1-9]$/.test(name);
}

/** A user of the Guildwise app that may own Apple builds: a valid name, not root, not a build user. */
export function isRunnerUserName(name: string): boolean {
  return USER_RE.test(name) && name !== 'root' && !name.startsWith('_gwapple');
}

/** A relative path inside the commit: at most 8 parts, no `.` or `..`, no leading `/`, no `\`, no control character. */
export function isSafeRelPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.startsWith('/') || p.includes('\\')) return false;
  const parts = p.split('/');
  return parts.length <= 8 && parts.every((x) => x !== '.' && x !== '..' && PATH_PART_RE.test(x));
}

export function isDeviceName(s: unknown): s is string {
  return typeof s === 'string' && DEVICE_RE.test(s) && !s.includes('=');
}

/** The Guildwise app's own data for Apple builds (per person, no admin needed). */
export function dataPaths(dataDir: string) {
  const root = join(dataDir, 'apple');
  return {
    root,
    profile: join(root, 'profile.sb'),
    lock: join(root, 'run.lock'),
    brokerLock: join(root, 'broker.lock'),
    queue: join(root, 'queue'),
    history: join(root, 'history.jsonl'),
    active: join(root, 'active.json'),
    runs: join(root, 'runs'),
  };
}

/** A run id: local time plus 4 random hex digits. */
export function newRunId(now: Date, rand: string): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const id = `${p(now.getFullYear(), 4)}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${rand}`;
  if (!RUN_ID_RE.test(id)) throw new Error('could not make a run id');
  return id;
}
