import { RUNNER_TOKEN_PREFIX, SIGNED_RUNNER_CLOSE_CODE, UNPAIRED_CLOSE_REASON, WS_CLOSE } from '@aom/shared';
import { securitySetting } from '../auth/security-settings.ts';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { one } from '../db/sql.ts';
import { promoteRotatedToken } from './rotation.ts';

export type RunnerLookup =
  | { ok: true; ws: { id: string; user_id: string } }
  | { ok: false; code: number; reason: string };

/**
 * Whose runner a socket is: the bearer token of the upgrade must belong to an active workstation of an active account.
 * Shared by the runner socket and the leave socket, so both refuse with the same close code and reason.
 */
export async function lookupRunner(ctx: Ctx, authorization: string | undefined): Promise<RunnerLookup> {
  const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
  if (!token || !token.startsWith(RUNNER_TOKEN_PREFIX))
    return { ok: false, code: WS_CLOSE.unauthorized, reason: 'unauthorized' };
  const ws =
    (await one(ctx.pool, 'SELECT id, user_id, status FROM workstations WHERE token_hash=$1', [
      sha256Hex(token),
    ])) ?? (await promoteRotatedToken(ctx, token));
  if (!ws) {
    // While "Only signed runners" is on, an unknown token is an old runner of a replaced install (R21): it gets the
    // unpaired close, so it stops cleanly instead of retrying.
    if (await securitySetting(ctx, 'requireSignedRunners'))
      return { ok: false, code: SIGNED_RUNNER_CLOSE_CODE, reason: UNPAIRED_CLOSE_REASON };
    return { ok: false, code: WS_CLOSE.unauthorized, reason: 'unauthorized' };
  }
  if (ws.status !== 'active') return { ok: false, code: WS_CLOSE.forbidden, reason: UNPAIRED_CLOSE_REASON };
  // A deactivated account keeps no runner access (also covers workstations that predate the cut-off on deactivation).
  const owner = await one(ctx.pool, 'SELECT status FROM users WHERE id=$1', [ws.user_id]);
  if (owner?.status !== 'active')
    return { ok: false, code: WS_CLOSE.forbidden, reason: 'account deactivated' };
  return { ok: true, ws: { id: ws.id, user_id: ws.user_id } };
}
