import { describe, expect, it } from 'vitest';
import { InstallerProgressRequestSchema, InstallerStepSchema } from '../src/api/installer.ts';

describe('installer progress: needs_you with a reason', () => {
  it('accepts needs_you with why the Linux feature cannot run', () => {
    const r = InstallerProgressRequestSchema.parse({
      step: 'linux-feature',
      status: 'needs_you',
      detail: 'This PC is managed by someone else.',
      reason: 'no_admin',
    });
    expect(r.reason).toBe('no_admin');
  });

  it('keeps old reports (no reason) valid and refuses an unknown reason', () => {
    expect(InstallerProgressRequestSchema.safeParse({ step: 'installer', status: 'start' }).success).toBe(
      true,
    );
    expect(
      InstallerProgressRequestSchema.safeParse({
        step: 'linux-feature',
        status: 'needs_you',
        reason: 'other',
      }).success,
    ).toBe(false);
  });

  it('carries the reason on a reported step', () => {
    const s = InstallerStepSchema.parse({
      step: 'linux-feature',
      status: 'needs_you',
      detail: '',
      reason: 'virtualization_off',
      at: '2026-12-16T10:00:00.000Z',
    });
    expect(s.reason).toBe('virtualization_off');
  });
});

describe('installer progress: waiting, skipped and off', () => {
  it('accepts the new states; limitSeconds is a whole number of seconds, at most a day', () => {
    for (const status of ['waiting', 'skipped', 'off'] as const)
      expect(InstallerProgressRequestSchema.safeParse({ step: 'Connect your code', status }).success).toBe(
        true,
      );
    const r = InstallerProgressRequestSchema.parse({
      step: 'Connect your code',
      status: 'waiting',
      detail: "GitHub's sign-in code",
      limitSeconds: 30,
    });
    expect(r.limitSeconds).toBe(30);
    for (const limitSeconds of [0, 1.5, -1, 86_401])
      expect(
        InstallerProgressRequestSchema.safeParse({ step: 'X', status: 'waiting', limitSeconds }).success,
      ).toBe(false);
  });

  it('older reports still parse; the stored step carries the limit', () => {
    for (const status of ['start', 'ok', 'warn', 'fail', 'info', 'done', 'needs_you'] as const)
      expect(InstallerProgressRequestSchema.safeParse({ step: 'X', status }).success).toBe(true);
    const s = InstallerStepSchema.parse({
      step: 'Connect your code',
      status: 'waiting',
      detail: '',
      limitSeconds: 300,
      at: '2026-12-27T10:00:00.000Z',
    });
    expect(s.limitSeconds).toBe(300);
    expect(
      InstallerStepSchema.parse({ step: 'Checking Docker', status: 'off', detail: '--docker none', at: s.at })
        .status,
    ).toBe('off');
  });
});
