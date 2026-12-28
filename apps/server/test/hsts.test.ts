import { isLoopbackHost } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { HSTS_ONE_YEAR, strictTransportSecurity } from '../src/app.ts';

describe('strictTransportSecurity', () => {
  it('keeps the one-year value byte for byte', () => {
    expect(HSTS_ONE_YEAR).toBe('max-age=31536000; includeSubDomains');
  });

  it.each([
    'https://localhost:4443',
    'https://localhost',
    'https://LOCALHOST:4443',
    'https://localhost.:4443',
    'https://gw.localhost',
    'https://a.b.localhost',
    'https://127.0.0.1:4443',
    'https://127.1.2.3',
    'https://[::1]:4443',
  ])('clears the rule with max-age=0 for the local origin %s', (origin) => {
    expect(strictTransportSecurity(origin)).toBe('max-age=0');
  });

  it.each([
    'https://guildwise.example.com',
    'https://localhost.example.com',
    'https://notlocalhost.com',
    'https://mylocalhost.com',
    'https://127.0.0.1.example.com',
    'https://128.0.0.1',
    'https://10.0.0.1',
  ])('keeps the one-year rule for %s', (origin) => {
    expect(strictTransportSecurity(origin)).toBe('max-age=31536000; includeSubDomains');
  });

  it.each(['http://localhost:8026', 'http://guildwise.example.com', 'http://127.0.0.1:4600'])(
    'sends nothing for the plain http origin %s',
    (origin) => {
      expect(strictTransportSecurity(origin)).toBeUndefined();
    },
  );

  it('keeps the one-year rule for an https origin it cannot parse', () => {
    expect(strictTransportSecurity('https://')).toBe('max-age=31536000; includeSubDomains');
  });
});

describe('isLoopbackHost, as the HSTS value relies on it', () => {
  it.each([
    'localhost',
    'LOCALHOST',
    'localhost.',
    'gw.localhost',
    'a.b.localhost',
    '127.0.0.1',
    '127.1.2.3',
    '::1',
    '[::1]',
  ])('treats %s as this machine', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([
    'localhost.example.com',
    'notlocalhost',
    'mylocalhost.com',
    '127.0.0.1.example.com',
    '128.0.0.1',
    '10.0.0.1',
    'guildwise.example.com',
  ])('does not treat the look-alike %s as this machine', (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});
