import { describe, expect, it } from 'vitest';
import {
  checkIp,
  checkLife,
  checkScope,
  lastUsedDue,
  newOrgKeySecret,
  ORG_KEY_PREFIX_LENGTH,
  parseBearer,
  safeEqualHex,
} from '../src/api-keys/core.ts';
import { sha256Hex } from '../src/crypto.ts';
import { HttpError } from '../src/errors.ts';

const NOW = new Date('2026-12-20T12:00:00Z');
const codeOf = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof HttpError ? e.code : 'other';
  }
  return undefined;
};

describe('org key secret', () => {
  it('is gwo_ plus 43 characters, with a short non-secret prefix and only a hash to store', () => {
    const k = newOrgKeySecret();
    expect(k.secret).toMatch(/^gwo_[A-Za-z0-9_-]{43}$/);
    expect(k.prefix).toBe(k.secret.slice(0, ORG_KEY_PREFIX_LENGTH));
    expect(k.prefix.length).toBeLessThan(k.secret.length);
    expect(k.hash).toBe(sha256Hex(k.secret));
    expect(k.hash).not.toContain(k.secret);
  });
  it('is different every time', () => {
    expect(newOrgKeySecret().secret).not.toBe(newOrgKeySecret().secret);
  });
});

describe('parseBearer', () => {
  it('reads an org key', () => {
    const { secret } = newOrgKeySecret();
    expect(parseBearer(`Bearer ${secret}`)).toEqual({ kind: 'org', secret });
  });
  it('tells a blog key apart', () => {
    expect(parseBearer(`Bearer gwk_${'a'.repeat(43)}`)).toEqual({ kind: 'blog' });
  });
  it('refuses anything else without echoing it', () => {
    for (const h of [undefined, '', 'Basic abc', 'Bearer', 'Bearer gwo_short', `Bearer ${'x'.repeat(50)}`])
      expect(parseBearer(h)).toEqual({ kind: 'none' });
  });
});

describe('safeEqualHex', () => {
  it('accepts equal digests and refuses others, also of other length', () => {
    const a = sha256Hex('one');
    expect(safeEqualHex(a, a)).toBe(true);
    expect(safeEqualHex(a, sha256Hex('two'))).toBe(false);
    expect(safeEqualHex(a, a.slice(0, 10))).toBe(false);
    expect(safeEqualHex('', '')).toBe(false);
  });
});

describe('key life', () => {
  it('accepts an unexpired, unrevoked key', () => {
    expect(
      codeOf(() => checkLife({ revokedAt: null, expiresAt: new Date('2027-01-01') }, NOW)),
    ).toBeUndefined();
  });
  it('refuses a revoked key, also when it has expired', () => {
    expect(codeOf(() => checkLife({ revokedAt: NOW, expiresAt: null }, NOW))).toBe('key_revoked');
    expect(codeOf(() => checkLife({ revokedAt: NOW, expiresAt: new Date('2020-01-01') }, NOW))).toBe(
      'key_revoked',
    );
  });
  it('refuses an expired key, at the expiry instant too', () => {
    expect(
      codeOf(() => checkLife({ revokedAt: null, expiresAt: new Date('2026-12-20T11:59:59Z') }, NOW)),
    ).toBe('key_expired');
    expect(codeOf(() => checkLife({ revokedAt: null, expiresAt: NOW }, NOW))).toBe('key_expired');
  });
});

describe('IP allow list', () => {
  it('allows any address when empty and only listed ones otherwise', () => {
    expect(codeOf(() => checkIp([], '1.2.3.4'))).toBeUndefined();
    expect(codeOf(() => checkIp(['1.2.3.4'], '1.2.3.4'))).toBeUndefined();
    expect(codeOf(() => checkIp(['1.2.3.4'], '5.6.7.8'))).toBe('ip_not_allowed');
  });
});

describe('scope check', () => {
  it('allows a held scope', () => {
    expect(codeOf(() => checkScope(['cards:write'], 'cards:write'))).toBeUndefined();
  });
  it('refuses a missing scope with 403 naming it', () => {
    try {
      checkScope(['board:read'], 'cards:write');
      expect.unreachable();
    } catch (e) {
      const err = e as HttpError;
      expect(err.status).toBe(403);
      expect(err.code).toBe('insufficient_scope');
      expect(err.message).toContain('cards:write');
      expect(err.details).toEqual({ required: 'cards:write' });
    }
  });
  it('desk:answer:all covers environment answers and nothing else', () => {
    expect(codeOf(() => checkScope(['desk:answer:all'], 'desk:answer:environment'))).toBeUndefined();
    expect(codeOf(() => checkScope(['desk:answer:all'], 'cards:write'))).toBe('insufficient_scope');
    expect(codeOf(() => checkScope(['desk:answer:environment'], 'desk:answer:all'))).toBe(
      'insufficient_scope',
    );
  });
});

describe('last-used throttle', () => {
  it('writes the first time and then at most once a minute', () => {
    expect(lastUsedDue(null, NOW, 60_000)).toBe(true);
    expect(lastUsedDue(new Date(NOW.getTime() - 30_000), NOW, 60_000)).toBe(false);
    expect(lastUsedDue(new Date(NOW.getTime() - 60_000), NOW, 60_000)).toBe(true);
  });
});
