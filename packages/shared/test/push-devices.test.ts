import { describe, expect, it } from 'vitest';
import { PushDevicesSchema } from '../src/index.ts';

const device = {
  id: '0192f3a0-0000-7000-8000-0000000000a1',
  label: 'Android',
  endpoint: 'https://push.example.com/abc',
  createdAt: '2026-10-01T10:00:00.000Z',
  lastSuccessAt: null,
  lastFailureAt: null,
  failureCount: 0,
};

describe('PushDevicesSchema', () => {
  it('reads an old list without the new fields, with defaults', () => {
    const r = PushDevicesSchema.parse({ devices: [device] });
    expect(r.signInPasskeys).toEqual([]);
    expect(r.devices[0]).toMatchObject({
      kind: 'computer',
      passkey: false,
      mayDecide: 'routine',
      watch: null,
    });
  });

  it('reads sign-in passkeys that no device carries', () => {
    const k = {
      id: '0192f3a0-0000-7000-8000-0000000000b1',
      name: 'iPhone',
      createdAt: '2026-10-01T10:00:00.000Z',
      lastUsedAt: null,
    };
    expect(PushDevicesSchema.parse({ devices: [], signInPasskeys: [k] }).signInPasskeys).toEqual([k]);
  });
});
