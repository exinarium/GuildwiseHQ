import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { devopsOfferApplies, type InvolvementLevel } from '@aom/shared';
import { assertNotAgentSession } from '../policy/integrity.ts';
import type { Policy } from '../policy/schema.ts';
import type { PolicyStore } from '../policy/store.ts';
import { readAllOffers, type SetupOffer } from './offers.ts';
import {
  hasOffers,
  policyForPreset,
  policyForSettings,
  SAFETY_PRESETS,
  type SafetyInputs,
  type SafetyPreset,
} from './safety-apply.ts';

/**
 * The first safety choice of a new computer (A6). There is no typed sentence and no passkey yet at that point, so the
 * choice is allowed once, under a ticket that root made when the app's link was first made
 * (`guildwise-admin app-link --first-choice`). The ticket ends when it is used, after 7 days, when any approval passkey
 * exists, or when the policy already holds a trust profile. After that only a passkey on this computer (or the
 * terminal) can change the safety settings.
 */
export const FIRST_CHOICE_FILE = 'safety-first-choice.json';
/**
 * The ticket's second use (GWP-526, GW2-07 8.1): after a Balanced choice on a computer whose organization still asks the
 * involvement question, the same root-made ticket is renamed to this file and allows ONE more answer: row 2 (DevOps
 * requests) to "Start without asking", or a decline. Same rules as the first choice, before any passkey exists.
 */
export const DEVOPS_OFFER_FILE = 'safety-first-choice.devops.json';
export const FIRST_CHOICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface FirstChoiceDeps {
  /** The runner's data root (next to app-link.json). */
  root: string;
  store: PolicyStore;
  inputs: () => SafetyInputs;
  /** How many approval passkeys exist: Desk passkeys in the policy plus this computer's local ones. */
  localPasskeys: () => number;
  now?: () => number;
  audit?: (event: string, detail: Record<string, unknown>) => void;
  /** The uid the ticket must belong to: root, always, outside tests. */
  ticketOwner?: number;
}

export type ChooseResult =
  | { ok: true; preset: SafetyPreset }
  | {
      ok: false;
      status: 400 | 409 | 500;
      reason: 'bad_preset' | 'closed' | 'not_paired' | 'write_failed';
      detail?: string;
    };

const ticketFile = (root: string) => join(root, FIRST_CHOICE_FILE);
const offerFile = (root: string) => join(root, DEVOPS_OFFER_FILE);

/** Root is uid 0 on Linux, macOS and inside the Windows app's WSL distribution. */
const ROOT_UID = 0;
const TICKET_MAX_BYTES = 4096;

/**
 * The ticket's content, only when root made it: a regular file (never a symlink), owned by root, one link, not writable
 * by group or others. The runner user owns the folder, so it can delete the ticket but cannot make one that passes.
 */
function readRootTicket(file: string, owner: number): string | null {
  let fd: number | undefined;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.uid !== owner || st.nlink !== 1 || (st.mode & 0o022) !== 0) return null;
    if (st.size > TICKET_MAX_BYTES) return null;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const at = fstatSync(fd);
    // the file read is the file checked (not swapped between the two calls)
    if (at.ino !== st.ino || at.dev !== st.dev || at.uid !== owner) return null;
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function ticketAge(text: string | null, now: number): number | null {
  if (text === null) return null;
  try {
    const t = JSON.parse(text) as { version?: unknown; createdAt?: unknown };
    if (t.version !== 1 || typeof t.createdAt !== 'string') return null;
    const at = Date.parse(t.createdAt);
    return Number.isFinite(at) ? now - at : null;
  } catch {
    return null;
  }
}

/** Whether the first choice may still be made. Deletes a ticket that has ended or that root did not make. */
export function firstChoiceOpen(d: FirstChoiceDeps, policy: Policy): boolean {
  const file = ticketFile(d.root);
  if (!lstatSync(file, { throwIfNoEntry: false })) return false;
  const age = ticketAge(readRootTicket(file, d.ticketOwner ?? ROOT_UID), (d.now ?? Date.now)());
  const live =
    age !== null &&
    age >= -60_000 &&
    age < FIRST_CHOICE_MAX_AGE_MS &&
    policy.trustProfile === undefined &&
    policy.passkeys.length === 0 &&
    d.localPasskeys() === 0;
  if (!live) {
    rmSync(file, { force: true });
    d.audit?.('safety.ticket.closed', {});
  }
  return live;
}

/** The click: Balanced writes today's Standard policy, Strict writes nothing. Never a default, never twice. */
export function chooseFirst(d: FirstChoiceDeps, body: unknown): ChooseResult {
  const preset = (body as { preset?: unknown } | null)?.preset;
  if (typeof preset !== 'string' || !(SAFETY_PRESETS as readonly string[]).includes(preset))
    return { ok: false, status: 400, reason: 'bad_preset' };
  const chosen = preset as SafetyPreset;
  if (!firstChoiceOpen(d, d.store.get())) return { ok: false, status: 409, reason: 'closed' };
  const inp = d.inputs();
  if (!hasOffers(inp)) return { ok: false, status: 409, reason: 'not_paired' };
  assertNotAgentSession();
  try {
    if (chosen === 'balanced') d.store.update((p) => policyForPreset(p, 'balanced', inp));
  } catch (err) {
    return {
      ok: false,
      status: 500,
      reason: 'write_failed',
      detail: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
    };
  }
  keepTicketForDevopsOffer(d, chosen);
  d.audit?.('safety.first', { preset: chosen, via: 'app' });
  return { ok: true, preset: chosen };
}

/**
 * A computer that joins organizations that already chose. The row-2 offer applies only when no organization still
 * asks the question (that is the first computer's path), and EVERY organization this computer works for has a stored
 * level from the server that allows it (Hands-off or Check-ins with switch 7 at "Ada decides"). Row 2 is one value
 * for the whole computer, so one organization that does not allow it closes it. A missing entry (a Member, an older
 * server) or a missing switch 7 closes it too: when in doubt, no offer.
 */
export function laterDevopsOffer(
  orgs: readonly SetupOffer[],
): { orgId: string; orgName: string; level: InvolvementLevel } | null {
  if (orgs.length === 0 || orgs.some((o) => o.involvement?.ask)) return null;
  for (const o of orgs) {
    const inv = o.involvement;
    if (!inv?.devopsOutside || !devopsOfferApplies(inv.level, { devops_outside: inv.devopsOutside }))
      return null;
  }
  const first = orgs[0]!;
  return { orgId: first.orgId, orgName: first.orgName, level: first.involvement!.level };
}

/**
 * After Balanced, when an organization still asks the involvement question, or on a later computer whose
 * organizations all allow it ({@link laterDevopsOffer}), the ticket becomes the row-2 offer file (a rename keeps root
 * as owner, the inode, the one link and `createdAt`). In every other case, or when the rename fails, both files go:
 * when in doubt, close.
 */
function keepTicketForDevopsOffer(d: FirstChoiceDeps, chosen: SafetyPreset): void {
  const from = ticketFile(d.root);
  const to = offerFile(d.root);
  const orgs = readAllOffers([...d.inputs().pairingDirs]).orgs;
  const asked = orgs.some((o) => o.involvement?.ask);
  const later = !asked && laterDevopsOffer(orgs) !== null;
  if (chosen === 'balanced' && (asked || later) && d.store.get().devopsRequests !== 'auto') {
    try {
      renameSync(from, to);
      d.audit?.('safety.devops_offer.open', later ? { later } : {});
      return;
    } catch {
      // fall through: close
    }
  }
  rmSync(from, { force: true });
  rmSync(to, { force: true });
}

/** Whether the row-2 offer may still be answered. Deletes an offer file that has ended or that root did not make. */
export function devopsOfferOpen(d: FirstChoiceDeps, policy: Policy): boolean {
  const file = offerFile(d.root);
  if (!lstatSync(file, { throwIfNoEntry: false })) return false;
  const age = ticketAge(readRootTicket(file, d.ticketOwner ?? ROOT_UID), (d.now ?? Date.now)());
  const live =
    age !== null &&
    age >= -60_000 &&
    age < FIRST_CHOICE_MAX_AGE_MS &&
    policy.trustProfile === 'standard' &&
    policy.devopsRequests !== 'auto' &&
    policy.passkeys.length === 0 &&
    d.localPasskeys() === 0;
  if (!live) {
    rmSync(file, { force: true });
    d.audit?.('safety.devops_offer.closed', {});
  }
  return live;
}

export type DevopsOfferResult =
  | { ok: true; devopsRequests: 'auto' | 'ask' }
  | { ok: false; status: 409 | 500; reason: 'closed' | 'write_failed'; detail?: string };

/** The one answer: accept sets row 2 to "Start without asking" on this computer only; a decline writes nothing. */
export function answerDevopsOffer(d: FirstChoiceDeps, accept: boolean): DevopsOfferResult {
  assertNotAgentSession();
  if (!devopsOfferOpen(d, d.store.get())) return { ok: false, status: 409, reason: 'closed' };
  try {
    if (accept) d.store.update((p) => policyForSettings(p, { devopsRequests: 'auto' }));
  } catch (err) {
    return {
      ok: false,
      status: 500,
      reason: 'write_failed',
      detail: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
    };
  }
  rmSync(offerFile(d.root), { force: true });
  d.audit?.('safety.devops_offer', { accept, via: 'app' });
  return { ok: true, devopsRequests: accept ? 'auto' : 'ask' };
}

/** The preset a policy holds now (Standard is Balanced). */
export const presetOf = (p: Policy): SafetyPreset => (p.trustProfile === 'standard' ? 'balanced' : 'strict');
