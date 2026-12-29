import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_CHALLENGE_VECTORS,
  approvalChallengePreimage,
  approvalRequestCode,
  PASSKEY_APPROVABLE_KINDS,
} from '../src/index.ts';

const h = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64url');

describe('the v2 passkey approval challenge', () => {
  it('hashes the fixed vectors to their recorded challenges', () => {
    for (const v of APPROVAL_CHALLENGE_VECTORS)
      expect(h(approvalChallengePreimage(v.binding))).toBe(v.challenge);
  });

  it('names every field on its own line, prefixed', () => {
    const p = approvalChallengePreimage(APPROVAL_CHALLENGE_VECTORS[0]!.binding);
    expect(p.split('\n')).toEqual([
      'guildwise.held-approval.v2',
      'workstation=0190a000-0000-7000-8000-0000000000aa',
      'item=h1a2b3c4d5',
      'kind=recipe.write',
      `request=${'a'.repeat(64)}`,
      'nonce=bm9uY2Utbm9uY2Utbm9uY2Ut',
      'expires=2026-12-02T10:05:00.000Z',
    ]);
  });

  it('any changed field gives another challenge', () => {
    const b = APPROVAL_CHALLENGE_VECTORS[0]!.binding;
    const base = h(approvalChallengePreimage(b));
    for (const patch of [
      { workstationId: '0190a000-0000-7000-8000-0000000000ab' },
      { itemId: 'h1a2b3c4d6' },
      { kind: 'env.ensure' },
      { requestHash: 'b'.repeat(64) },
      { nonce: 'bm9uY2Utbm9uY2Utbm9uY2Uu' },
      { expiresAt: '2026-12-02T10:05:01.000Z' },
    ])
      expect(h(approvalChallengePreimage({ ...b, ...patch }))).not.toBe(base);
  });

  it('refuses a field that could smuggle a line or is malformed', () => {
    const b = APPROVAL_CHALLENGE_VECTORS[0]!.binding;
    for (const patch of [
      { workstationId: 'ws\nitem=x' },
      { itemId: '' },
      { kind: 'Recipe Write' },
      { requestHash: 'A'.repeat(64) },
      { nonce: 'short' },
      { expiresAt: '2026-12-02 10:05:00' },
    ])
      expect(() => approvalChallengePreimage({ ...b, ...patch })).toThrow(/bad approval binding field/);
  });

  it('env.ensure and group may be passkey-approvable (the runner decides per item)', () => {
    expect(PASSKEY_APPROVABLE_KINDS).toEqual(expect.arrayContaining(['env.ensure', 'group']));
  });

  it('a tool off the trusted list may be passkey-approvable, as the runner allows', () => {
    expect(PASSKEY_APPROVABLE_KINDS).toContain('tool.approve');
  });

  it('the request code is the first 12 characters of the request hash, and null without one', () => {
    expect(approvalRequestCode('0123456789abcdef'.repeat(4))).toBe('0123456789ab');
    expect(approvalRequestCode(undefined)).toBeNull();
    expect(approvalRequestCode('')).toBeNull();
  });
});
