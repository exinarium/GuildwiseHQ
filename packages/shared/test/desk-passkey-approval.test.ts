import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DESK_APPROVAL_CHALLENGE_PREFIX,
  DESK_APPROVAL_CHALLENGE_VECTORS,
  DeskPasskeyAssertionSchema,
  deskApprovalPreimage,
  PASSKEY_BOUND_SUBKINDS,
} from '../src/desk/passkey-approval.ts';

const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64url');

describe('desk approval challenge', () => {
  it('hashes the fixed vectors to the same challenge on every side', () => {
    for (const v of DESK_APPROVAL_CHALLENGE_VECTORS)
      expect(hash(deskApprovalPreimage(v.binding))).toBe(v.challenge);
  });

  it('names the user, item, kind, version, nonce and expiry', () => {
    const b = DESK_APPROVAL_CHALLENGE_VECTORS[0]!.binding;
    const lines = deskApprovalPreimage(b).split('\n');
    expect(lines[0]).toBe(DESK_APPROVAL_CHALLENGE_PREFIX);
    expect(lines.slice(1).map((l) => l.split('=')[0])).toEqual([
      'user',
      'item',
      'kind',
      'version',
      'nonce',
      'expires',
    ]);
  });

  it('changes with any field, so a signature for one version is useless for another', () => {
    const b = DESK_APPROVAL_CHALLENGE_VECTORS[0]!.binding;
    const base = hash(deskApprovalPreimage(b));
    expect(hash(deskApprovalPreimage({ ...b, versionHash: 'b'.repeat(64) }))).not.toBe(base);
    expect(hash(deskApprovalPreimage({ ...b, itemId: '0190a000-0000-7000-8000-0000000000cc' }))).not.toBe(
      base,
    );
    expect(hash(deskApprovalPreimage({ ...b, userId: '0190a000-0000-7000-8000-0000000000cc' }))).not.toBe(
      base,
    );
  });

  it('refuses a field that could carry a line break or the wrong shape', () => {
    const b = DESK_APPROVAL_CHALLENGE_VECTORS[0]!.binding;
    expect(() => deskApprovalPreimage({ ...b, kind: 'large_merge\nversion=x' })).toThrow();
    expect(() => deskApprovalPreimage({ ...b, versionHash: 'xyz' })).toThrow();
    expect(() => deskApprovalPreimage({ ...b, expiresAt: 'tomorrow' })).toThrow();
  });

  it('binds only a merge, an approval step and a release', () => {
    expect([...PASSKEY_BOUND_SUBKINDS].sort()).toEqual(['approval_step', 'large_merge', 'ship_release']);
  });

  it('reads an assertion only with base64url fields and a challenge id', () => {
    const ok = {
      challengeId: '0190a000-0000-7000-8000-0000000000aa',
      credentialId: 'abc',
      authenticatorData: 'abc',
      clientDataJSON: 'abc',
      signature: 'abc',
    };
    expect(DeskPasskeyAssertionSchema.safeParse(ok).success).toBe(true);
    expect(DeskPasskeyAssertionSchema.safeParse({ ...ok, signature: 'a b' }).success).toBe(false);
    expect(DeskPasskeyAssertionSchema.safeParse({ ...ok, challengeId: 'x' }).success).toBe(false);
  });
});
