import { exec, type Queryable } from '../db/sql.ts';
import { revokePhoneKeysOf } from '../phone/keys.ts';
import { revokeWatchKeysOf } from '../watch/keys.ts';

/**
 * Ends every sign-in passkey of a person (the ones a phone made by scanning a code), except `keep`. Called wherever the
 * account is recovered or locked down (password reset, two-factor recovery, password change, deactivation, leaving the
 * last organization), next to deleting the sessions: a passkey that outlived the reset would let an intruder back in.
 */
export async function revokeUserPasskeys(db: Queryable, userId: string, keep?: string | null): Promise<void> {
  await exec(
    db,
    `UPDATE user_passkeys SET removed_at=now()
      WHERE user_id=$1 AND removed_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, keep ?? null],
  );
  // Every watch answer key of the person ends too, whatever `keep` says.
  await revokeWatchKeysOf(db, userId, {}, 'account_locked');
  // And every phone key of the person.
  await revokePhoneKeysOf(db, userId, {}, 'account_locked');
}
