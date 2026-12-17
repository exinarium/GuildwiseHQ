import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertNotAgentSession } from '../policy/integrity.ts';
import type { Policy } from '../policy/schema.ts';
import type { PolicyStore } from '../policy/store.ts';
import {
  hasOffers,
  policyForPreset,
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
  rmSync(ticketFile(d.root), { force: true });
  d.audit?.('safety.first', { preset: chosen, via: 'app' });
  return { ok: true, preset: chosen };
}

/** The preset a policy holds now (Standard is Balanced). */
export const presetOf = (p: Policy): SafetyPreset => (p.trustProfile === 'standard' ? 'balanced' : 'strict');
