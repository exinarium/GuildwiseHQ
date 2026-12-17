import type { HeldRecord } from './held.ts';

/**
 * The only held kinds a passkey assertion may approve (R18-S2, Q12), hard-coded here and nowhere configurable: a deploy
 * whose whole-command pin equals an approved pin except the commit (its target in `deployPinCommitTargets`), a recipe write, internet for one
 * exact test recipe and one granted CI secret for one job.
 *
 * Never: DevOps grants, DevOps tasks, new or changed deploys, reseals, `vault.configure`,
 * `installScripts`, `acceptRootEquivalent`, owner turns, release signing. Those need the workstation
 * itself, because the server serves the approval page. On top of these kinds, decided per item (owner decision
 * 2026-12-02): an environment setup within the Standard profile and a group made only of eligible items
 * (`passkeyMayApproveRecord`, `passkeyMayApproveGroup`).
 */
export const PASSKEY_KINDS: readonly string[] = Object.freeze([
  'deploy.commit_redeploy',
  'recipe.write',
  // quiet-approvals D9: internet for one exact test-services recipe; held only when the local ceiling allows container egress
  'test.recipe_egress',
  // CI runs: one granted secret for one job of exactly one CI checks version (sha256)
  'ci.secret_release',
  // a tool the trusted list does not hold, asked for on a Strict computer: the Desk answer needs the passkey (or a local yes)
  'tool.approve',
]);

export const passkeyMayApprove = (kind: string): boolean => PASSKEY_KINDS.includes(kind);

/**
 * A single held record a passkey may approve: one of `PASSKEY_KINDS`, or an environment setup within the owner's rule
 * below; never one that asks for write folders (those need a local yes).
 */
export function passkeyMayApproveRecord(r: HeldRecord): boolean {
  if (r.replay.writes?.length) return false;
  if (PASSKEY_KINDS.includes(r.kind)) return true;
  return envEnsureWithinStandard(r);
}

/** Every entry `<file> sha256:<hex>`: `none` and `<file> not a plain file` both fail. */
const PINNED_LOCKFILE = /^(\S+ sha256:[0-9a-f]{64})( \S+ sha256:[0-9a-f]{64})*$/;

/**
 * Owner decision 2026-12-02: an environment setup (`env.ensure`) whose every listed step is one the Standard profile
 * would allow anyway: a checksum-verified tool download, or a dependency install with a pinned lockfile and no install
 * scripts. A folder to write (`path.write`), a tool without a checksum, DevOps runs outside the box and a plan-less hold
 * stay local.
 */
function envEnsureWithinStandard(r: HeldRecord): boolean {
  if (r.kind !== 'env.ensure' || !r.actions?.length) return false;
  return r.actions.every(
    (a) =>
      (a.kind === 'tool.install' && !!a.fields.checksum && !a.fields.commands) ||
      (a.kind === 'deps.install' &&
        PINNED_LOCKFILE.test(a.fields.lockfile ?? '') &&
        a.fields.scripts === 'script-free'),
  );
}

/** A group (two or more members) a passkey may approve: every member eligible on its own. */
export const passkeyMayApproveGroup = (members: readonly HeldRecord[]): boolean =>
  members.length >= 2 && members.every(passkeyMayApproveRecord);
