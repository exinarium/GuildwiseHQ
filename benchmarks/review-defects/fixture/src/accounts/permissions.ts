import { ForbiddenError, UnauthorizedError } from '../util/errors.ts';
import type { Role, User } from './users.ts';

export type Action = 'orders:list' | 'orders:read' | 'orders:refund' | 'products:read' | 'exports:read';

const ALLOWED: Record<Role, readonly Action[]> = {
  owner: ['orders:list', 'orders:read', 'orders:refund', 'products:read', 'exports:read'],
  staff: ['orders:list', 'orders:read', 'orders:refund', 'products:read'],
  viewer: ['products:read'],
};

export function can(user: User, action: Action): boolean {
  return ALLOWED[user.role].includes(action);
}

export function requireSignedIn(user: User | undefined): User {
  if (!user) throw new UnauthorizedError('Sign in first');
  return user;
}

/** The signed-in user, when they belong to the shop. */
export function requireShopAccess(user: User | undefined, shopId: string): User {
  const signedIn = requireSignedIn(user);
  if (signedIn.shopId !== shopId) throw new ForbiddenError('Not a member of this shop');
  return signedIn;
}

export function requirePermission(user: User, action: Action): void {
  if (!can(user, action)) throw new ForbiddenError(`Not allowed: ${action}`);
}
