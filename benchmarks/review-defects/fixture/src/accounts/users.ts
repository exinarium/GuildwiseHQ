export type Role = 'owner' | 'staff' | 'viewer';

export interface User {
  id: string;
  shopId: string;
  email: string;
  role: Role;
  failedSignIns: number;
  lockedUntil?: Date;
}

export function isLocked(user: User, now: Date): boolean {
  return user.lockedUntil !== undefined && now < user.lockedUntil;
}

export function recordSuccessfulSignIn(user: User): void {
  user.failedSignIns = 0;
  user.lockedUntil = undefined;
}
