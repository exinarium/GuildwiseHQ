import type { RuntimeInfo } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { signInKeyOf } from '../src/doctor/sign-in-key.ts';

const claude = (over: Partial<RuntimeInfo> = {}): RuntimeInfo => ({
  id: 'claude-code',
  version: '1.0.0',
  available: true,
  capabilities: [],
  auth: 'ok',
  ...over,
});

describe('signInKeyOf', () => {
  it('changes on a sign-out, a sign-in and an account change', () => {
    const base = signInKeyOf([claude()]);
    expect(signInKeyOf([claude({ auth: 'expired', available: false })])).not.toBe(base);
    expect(signInKeyOf([claude(), { ...claude(), id: 'codex' }])).not.toBe(base);
    expect(signInKeyOf([claude({ authVia: 'key' })])).not.toBe(base);
    expect(
      signInKeyOf([claude({ keys: [{ provider: 'anthropic', source: 'workstation' } as never] })]),
    ).not.toBe(base);
  });

  it('does not change on a usage limit, a version or the models', () => {
    const base = signInKeyOf([claude()]);
    expect(
      signInKeyOf([
        claude({ usage: 'limited', available: false, limitedUntil: '2026-12-28T18:00:00.000Z' }),
      ]),
    ).toBe(base);
    expect(signInKeyOf([claude({ version: '2.0.0', models: [] })])).toBe(base);
  });
});
