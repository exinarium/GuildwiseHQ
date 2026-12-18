import assert from 'node:assert/strict';
import { test } from 'node:test';
import { can, requireShopAccess } from '../src/accounts/permissions.ts';
import { isLocked, recordSuccessfulSignIn, type User } from '../src/accounts/users.ts';
import { ForbiddenError, UnauthorizedError } from '../src/util/errors.ts';

function user(role: User['role'], shopId = 'shop-a'): User {
  return { id: `u-${role}`, shopId, email: `${role}@shop.example.test`, role, failedSignIns: 0 };
}

test('roles allow their actions', () => {
  assert.equal(can(user('owner'), 'exports:read'), true);
  assert.equal(can(user('staff'), 'orders:refund'), true);
  assert.equal(can(user('staff'), 'exports:read'), false);
  assert.equal(can(user('viewer'), 'orders:refund'), false);
});

test('shop access needs a signed-in member of the shop', () => {
  assert.equal(requireShopAccess(user('staff'), 'shop-a').id, 'u-staff');
  assert.throws(() => requireShopAccess(undefined, 'shop-a'), UnauthorizedError);
  assert.throws(() => requireShopAccess(user('owner', 'shop-b'), 'shop-a'), ForbiddenError);
});

test('an account is locked until the lock time', () => {
  const u = { ...user('staff'), lockedUntil: new Date('2026-05-01T10:15:00Z') };
  assert.equal(isLocked(u, new Date('2026-05-01T10:14:59Z')), true);
  assert.equal(isLocked(u, new Date('2026-05-01T10:15:00Z')), false);
});

test('a successful sign-in clears failures and the lock', () => {
  const u = { ...user('staff'), failedSignIns: 3, lockedUntil: new Date('2026-05-01T10:15:00Z') };
  recordSuccessfulSignIn(u);
  assert.equal(u.failedSignIns, 0);
  assert.equal(u.lockedUntil, undefined);
});
