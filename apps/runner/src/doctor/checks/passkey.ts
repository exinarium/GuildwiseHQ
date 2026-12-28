import { cliHint } from '../../policy/local-command.ts';
import type { PasskeyOfferRecord } from '../../policy/passkey-store.ts';
import type { Policy } from '../../policy/schema.ts';
import { type Evaluated, single } from '../types.ts';

export const PASSKEY_TITLE = 'Approval passkey';

/** The passkeys trusted for this workstation (one without a workstation id is trusted everywhere). */
export function trustedPasskeysFor(policy: Pick<Policy, 'passkeys'>, workstationId: string | undefined) {
  return policy.passkeys.filter((k) => !k.workstationId || k.workstationId === workstationId);
}

export interface PasskeyInput {
  policy(): Pick<Policy, 'passkeys'>;
  offers(): PasskeyOfferRecord[];
  workstationId: string | undefined;
  /** How many approval passkeys made during setup (the local ones) this computer has. */
  localPasskeys?(): number;
}

/** Is an approval passkey registered for this computer? */
export function passkeyCheck(input: PasskeyInput): Evaluated {
  const ev = (
    state: 'ok' | 'needs_you' | 'failed',
    detail: string,
    fixId?: 'create-approval-passkey' | 'trust-approval-passkey',
  ) => single('approval-passkey', PASSKEY_TITLE, 'approval passkey', state, detail, fixId);
  let trusted: number;
  try {
    trusted = trustedPasskeysFor(input.policy(), input.workstationId).length;
  } catch {
    return ev('failed', 'The approval settings of this computer cannot be read.');
  }
  try {
    trusted += input.localPasskeys?.() ?? 0;
  } catch {
    // the local list is unreadable: it trusts nothing
  }
  if (trusted === 1) return ev('ok', 'Created on this computer.');
  if (trusted > 1) return ev('ok', `${trusted} approval passkeys work on this computer.`);
  let waiting = false;
  try {
    waiting = input
      .offers()
      .some((o) => !o.workstationId || !input.workstationId || o.workstationId === input.workstationId);
  } catch {
    // no readable offers: none waits
  }
  if (waiting)
    return ev(
      'needs_you',
      `A passkey was created and waits for your yes on this computer (${cliHint('passkey trust')}).`,
      'trust-approval-passkey',
    );
  return ev(
    'needs_you',
    'No approval passkey yet. Create one to approve held items on this computer.',
    'create-approval-passkey',
  );
}
