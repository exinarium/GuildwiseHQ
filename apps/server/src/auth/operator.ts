import { one, type Queryable } from '../db/sql.ts';
import { HttpError } from '../errors.ts';

/**
 * An API key's operator user is never a person (`users.kind = 'operator'`): it can sign in nowhere, hold no passkey or
 * second factor, pair no device and accept no invitation. Every such entry point refuses it with the same plain 403 and
 * never says why.
 */
export const refuseOperator = (): never => {
  throw new HttpError(403, 'forbidden', 'forbidden');
};

/** For a caller that already holds the user's `kind`. */
export function assertNotOperator(user: { kind?: string | null | undefined }): void {
  if (user.kind === 'operator') refuseOperator();
}

/** For a caller that has only the user's id. */
export async function assertNotOperatorId(db: Queryable, userId: string): Promise<void> {
  const u = await one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id=$1', [userId]);
  if (u?.kind === 'operator') refuseOperator();
}
