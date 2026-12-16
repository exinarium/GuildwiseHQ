import { ORIGIN } from './app.ts';
import { q } from './db.ts';
import { SoftAuthenticator } from './webauthn.ts';
import { ok, type World } from './world.ts';

/**
 * Approving a merge, an approval step or a release that needs a passkey: a software authenticator registers a passkey for
 * the person (through the real registration route), the server makes the challenge for the item, and the authenticator
 * signs it. Tests change only their approve call: `body: { resolution: 'approved', ...(await passkeyFor(w, id)) }`.
 */
const RP_ID = new URL(ORIGIN).hostname;
const authenticators = new WeakMap<World, Map<string, SoftAuthenticator>>();

/** The person's software authenticator, registered on the world's workstation the first time (owner by default). */
export async function approvalAuthenticator(
  w: World,
  cookie = w.owner.cookie,
  workstationId = w.workstationId,
): Promise<SoftAuthenticator> {
  const byCookie = authenticators.get(w) ?? new Map<string, SoftAuthenticator>();
  authenticators.set(w, byCookie);
  const have = byCookie.get(cookie);
  // a test may have wiped the projections since: the passkey is registered again when the server no longer has it
  if (have) {
    const mine = await ok<any>(w.t.req('GET', '/api/me/approval-passkeys', { cookie }));
    if (mine.passkeys.length > 0) return have;
  }
  const auth = have ?? new SoftAuthenticator(-7);
  const o = await ok<any>(w.t.req('POST', `/api/workstations/${workstationId}/passkeys/options`, { cookie }));
  await ok(
    w.t.req('POST', `/api/workstations/${workstationId}/passkeys`, {
      cookie,
      body: {
        name: 'Test key',
        registrationToken: o.registrationToken,
        response: auth.register({ challenge: o.options.challenge, origin: ORIGIN, rpId: RP_ID }),
      },
    }),
    201,
  );
  byCookie.set(cookie, auth);
  return auth;
}

export interface SignedApproval {
  passkey: {
    challengeId: string;
    credentialId: string;
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
  };
}

/** The challenge of an item, as the browser asks for it. */
export async function passkeyChallenge(
  w: World,
  itemId: string,
  opts: { cookie?: string; release?: unknown; workstationId?: string } = {},
) {
  const cookie = opts.cookie ?? w.owner.cookie;
  await approvalAuthenticator(w, cookie, opts.workstationId);
  return ok<any>(
    w.t.req('POST', `/api/desk/${itemId}/passkey/challenge`, {
      cookie,
      body: opts.release ? { release: opts.release } : {},
    }),
  );
}

/** A signed assertion for a challenge the server issued. */
export async function signChallenge(
  w: World,
  challenge: { challengeId: string; challenge: string },
  cookie = w.owner.cookie,
  workstationId?: string,
): Promise<SignedApproval> {
  const auth = await approvalAuthenticator(w, cookie, workstationId);
  const a = auth.assert({ challenge: challenge.challenge, origin: ORIGIN, rpId: RP_ID });
  return { passkey: { challengeId: challenge.challengeId, ...a } };
}

/** Challenge and signature in one go: spread it into the approve body. */
export async function passkeyFor(
  w: World,
  itemId: string,
  opts: { cookie?: string; release?: unknown; workstationId?: string } = {},
): Promise<SignedApproval> {
  return signChallenge(w, await passkeyChallenge(w, itemId, opts), opts.cookie, opts.workstationId);
}

/**
 * The body of an approval step approval: the person's passkey for the open approval of the card is added when they may
 * have one (someone who is not the approver, or who has no passkey, gets the body as it was).
 */
export async function approvalStepBody(
  w: World,
  cardId: string,
  cookie: string,
  body: Record<string, unknown> = {},
  workstationId?: string,
): Promise<Record<string, unknown>> {
  const item = (
    await q(`SELECT id FROM desk_items WHERE card_id=$1 AND subkind='approval_step' AND status='open'`, [
      cardId,
    ])
  )[0];
  if (!item) return body;
  try {
    return { ...body, ...(await passkeyFor(w, item.id, { cookie, workstationId })) };
  } catch {
    return body;
  }
}
