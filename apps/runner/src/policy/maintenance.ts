import type { Logger } from '../log.ts';
import { audit } from '../window/audit.ts';
import { maintenanceOff, maintenanceOn, UUID_RE } from './grants.ts';
import type { Policy } from './schema.ts';
import type { PolicyRead, PolicyStore } from './store.ts';

/**
 * The maintenance permission on this computer (GW2-07 follow-up 5): per organization, off by default, switched only on
 * this computer (setup at the keyboard, the approvals page with the approval passkey, the CLI). The one check below is
 * what every maintenance action calls first; it reads the policy on every call, so switching off is seen by the very
 * next check without a restart.
 */

/** Every action the permission may cover. Nothing else is ever allowed under it. */
export const MAINTENANCE_KINDS = [
  'vault.document.write',
  'delivery.file.write',
  'test.container.cleanup',
  'ci.rerun',
  'review.benchmark.main_signin',
  'tool.folder.restore',
  /** Ada runs a named repair of a card branch or worktree when DevOps is stuck, offline or the problem (Card 71). */
  'repair.ada',
] as const;
export type MaintenanceKind = (typeof MAINTENANCE_KINDS)[number];

export const isMaintenanceKind = (k: string): k is MaintenanceKind =>
  (MAINTENANCE_KINDS as readonly string[]).includes(k);

/** The plain words of the permission (setup, the approvals page, the CLI). THE place to change them. */
export const MAINTENANCE_WORDS = {
  title: 'Maintenance permission',
  line: (org: string) =>
    `Lets DevOps do routine upkeep for ${org} on this computer without asking you each time: save documents to the vault and delivery files, clean up leftover test containers, re-run CI, run the review benchmark with your main sign-in, and put back a tool folder it changed. It also lets your CEO run a named repair of a card branch or worktree (restore the branch, reattach the worktree, remove a stale lock, or undo one of its own repairs), with a backup, only when DevOps is stuck, offline or itself the problem.`,
  bounds: (org: string) =>
    `Only for ${org}, only on this computer. It never removes your data, reads your secrets or changes your live sites. Every action is written to the DevOps log.`,
  off: 'You can switch it off at any time. It stops at once.',
  valueOff: 'Off',
  valueOn: (date: string) => `On since ${date}`,
  turnOn: 'Turn on',
  turnOff: 'Turn off',
  setupDefault:
    'Maintenance permission: Off. You can turn it on later in Settings on this computer, with your approval passkey.',
  terminalNo: 'No (you can change it here or in Settings)',
  logOn: 'Maintenance permission switched on',
  logOff: 'Maintenance permission switched off',
  refusedVault:
    'The maintenance permission is off on this computer, so DevOps cannot write vault documents. The owner can switch it on in Settings.',
  refusedDelivery:
    'The maintenance permission is off on this computer, so DevOps cannot write delivery files. The owner can switch it on in Settings.',
  how: {
    setup: ' (in setup)',
    cli: ' (in the terminal)',
    'setup-passkey': ' (in Settings, with the approval passkey)',
    'paired-browser': ' (in Settings)',
  },
} as const;

/** One plain line per kind. */
export const MAINTENANCE_DESCRIPTION: Readonly<Record<MaintenanceKind, string>> = {
  'vault.document.write': 'Save documents to the vault',
  'delivery.file.write': 'Save delivery files',
  'test.container.cleanup': 'Clean up leftover test containers',
  'ci.rerun': 'Re-run CI',
  'review.benchmark.main_signin': 'Run the review benchmark with your main sign-in',
  'tool.folder.restore': 'Put back a tool folder it changed',
  'repair.ada':
    'Your CEO runs a named repair of a card branch or worktree when DevOps is stuck, offline or itself the problem',
};

/** Pure: is the permission on for exactly this organization in this policy. */
export const maintenanceOnFor = (p: Policy, orgId: string): boolean =>
  !!orgId && Object.hasOwn(p.devops.maintenance ?? {}, orgId.toLowerCase());

/** Since when the permission is on for this organization (null: off). */
export const maintenanceSince = (p: Policy, orgId: string): string | null =>
  maintenanceOnFor(p, orgId) ? (p.devops.maintenance?.[orgId.toLowerCase()]?.at ?? null) : null;

function refusalOf(read: PolicyRead | null, orgId: string, kind: string): string | null {
  if (!isMaintenanceKind(kind)) return `"${kind}" is not an action the maintenance permission covers`;
  if (!orgId || !UUID_RE.test(orgId)) return 'no organization was named';
  if (!read || read.error)
    return 'the policy on this computer cannot be read, so the maintenance permission counts as off';
  if (read.missing || !read.policy.setupDone) return 'setup is not finished on this computer';
  if (!maintenanceOnFor(read.policy, orgId))
    return 'the maintenance permission is off for this organization on this computer';
  return null;
}

function readSafely(store: Pick<PolicyStore, 'read'>): PolicyRead | null {
  try {
    return store.read();
  } catch {
    return null;
  }
}

/**
 * Why a maintenance action is refused (null: allowed). Reads the store on every call (never a kept Policy).
 */
export function maintenanceRefusal(
  store: Pick<PolicyStore, 'read'>,
  orgId: string,
  kind: string,
): string | null {
  return refusalOf(readSafely(store), orgId, kind);
}

/**
 * THE check, called before every maintenance action. Allowed only when the policy reads without error, setup is done,
 * the kind is one of `MAINTENANCE_KINDS` and the permission is on for exactly this organization. Every other case
 * (off, another organization, no setting, unreadable setting) is not allowed.
 */
export function maintenanceAllowed(store: Pick<PolicyStore, 'read'>, orgId: string, kind: string): boolean {
  return maintenanceRefusal(store, orgId, kind) === null;
}

export type MaintenanceMethod = 'setup' | 'setup-passkey' | 'paired-browser' | 'cli';

/** The log line's text for a switch. No device key, no path, no secret. */
export function maintenanceLogText(on: boolean, method: string | undefined): string {
  const how =
    method && method in MAINTENANCE_WORDS.how ? MAINTENANCE_WORDS.how[method as MaintenanceMethod] : '';
  return `${on ? MAINTENANCE_WORDS.logOn : MAINTENANCE_WORDS.logOff}${how}`;
}

/**
 * The one local log line of a switch (`window/audit.log`, beside the policy), from which the runner forwards the entry to
 * the workstation's and the organization's DevOps log. Setup calls it after writing the policy itself.
 */
export function auditMaintenance(
  policyRoot: string,
  orgId: string,
  on: boolean,
  who: { device?: string; method: MaintenanceMethod },
  log: Logger | null,
  now: () => number = Date.now,
): void {
  audit(
    policyRoot,
    log,
    {
      action: on ? 'maintenance.on' : 'maintenance.off',
      target: orgId.toLowerCase(),
      ...(who.device ? { device: who.device } : {}),
      method: who.method === 'setup' ? 'cli' : who.method,
      before: { on: !on },
      after: { on, how: who.method },
    },
    now,
  );
}

/**
 * Switches the permission for one organization (every path: setup, the approvals page, the CLI). Writes exactly one
 * line to the approvals page's `audit.log` (`maintenance.on` / `maintenance.off`), only when the value changed.
 */
export function switchMaintenance(
  store: PolicyStore,
  orgId: string,
  on: boolean,
  who: { device?: string; method: MaintenanceMethod },
  log: Logger | null,
  now: () => number = Date.now,
): { changed: boolean } {
  if (!UUID_RE.test(orgId)) throw new Error('an organization id is a UUID');
  const id = orgId.toLowerCase();
  const before = maintenanceOnFor(store.get(), id);
  if (before === on) return { changed: false };
  store.update((p) => (on ? maintenanceOn(p, id, now()) : maintenanceOff(p, id)));
  auditMaintenance(store.dir, id, on, who, log, now);
  return { changed: true };
}
