import { passkeyRp, passkeyUserHandle } from '../commands/passkeys.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { checkAssertion } from './webauthn-assertion.ts';

/*
 * A fresh passkey proof of a signed-in person, shared by the watch and phone keys. Each caller spends its own challenge
 * row first and passes the spent challenge in; this checks the assertion against the person's own passkey (a sign-in
 * passkey of a paired phone, or an approval passkey of one of their computers).
 */

export interface PasskeyHit {
  id: string;
  kind: 'sign_in' | 'approval';
  publicKey: string;
  alg: number;
  signCount: number;
}

export interface PasskeyCredential {
  id: string;
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string | null | undefined;
  };
}

export const passkeyRefused = () =>
  new HttpError(400, 'passkey_invalid', 'that passkey could not confirm it is you');

/** The person's live passkeys of both kinds (sign-in and approval), by credential id. */
export async function passkeyCredentialsOf(db: Queryable, userId: string): Promise<string[]> {
  const list = await rows<{ credential_id: string }>(
    db,
    `SELECT credential_id FROM user_passkeys WHERE user_id=$1 AND removed_at IS NULL
     UNION ALL
     SELECT p.credential_id FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
      WHERE p.user_id=$1 AND w.user_id=$1 AND w.status='active' AND p.removed_at IS NULL`,
    [userId],
  );
  return list.map((c) => c.credential_id);
}

/** Checks the assertion against the person's own passkey for an already spent challenge; returns that passkey. */
export async function checkPersonPasskey(
  ctx: Ctx,
  userId: string,
  challenge: string,
  credential: PasskeyCredential,
  logLabel: string,
): Promise<PasskeyHit> {
  const now = ctx.clock.now();
  const handle = credential.response.userHandle;
  let hit: PasskeyHit | null = null;
  const signIn = await one(
    ctx.pool,
    `SELECT id, public_key, alg, sign_count FROM user_passkeys WHERE credential_id=$1 AND user_id=$2 AND removed_at IS NULL`,
    [credential.id, userId],
  );
  if (signIn) {
    if (handle && Buffer.from(handle, 'base64url').toString('utf8') !== userId) throw passkeyRefused();
    hit = {
      id: signIn.id,
      kind: 'sign_in',
      publicKey: signIn.public_key,
      alg: signIn.alg,
      signCount: Number(signIn.sign_count),
    };
  } else {
    const ap = await one(
      ctx.pool,
      `SELECT p.id, p.public_key, p.alg, p.sign_count, p.workstation_id
         FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
        WHERE p.credential_id=$1 AND p.user_id=$2 AND w.user_id=$2 AND w.status='active' AND p.removed_at IS NULL`,
      [credential.id, userId],
    );
    if (!ap) throw passkeyRefused();
    if (handle && handle !== Buffer.from(passkeyUserHandle(userId, ap.workstation_id)).toString('base64url'))
      throw passkeyRefused();
    hit = {
      id: ap.id,
      kind: 'approval',
      publicKey: ap.public_key,
      alg: ap.alg,
      signCount: Number(ap.sign_count),
    };
  }
  const { rpId, origin } = passkeyRp(ctx);
  const r = checkAssertion({
    spki: hit.publicKey,
    alg: hit.alg,
    rpId,
    origin,
    challenge,
    storedSignCount: hit.signCount,
    authenticatorData: credential.response.authenticatorData,
    clientDataJSON: credential.response.clientDataJSON,
    signature: credential.response.signature,
  });
  if (!r.ok) {
    ctx.log.info({ reason: r.reason }, logLabel);
    throw passkeyRefused();
  }
  if (hit.kind === 'sign_in')
    await exec(ctx.pool, 'UPDATE user_passkeys SET sign_count=$2, last_used_at=$3 WHERE id=$1', [
      hit.id,
      r.signCount,
      now,
    ]);
  else
    await exec(ctx.pool, 'UPDATE workstation_passkeys SET sign_count=$2 WHERE id=$1', [hit.id, r.signCount]);
  return hit;
}
