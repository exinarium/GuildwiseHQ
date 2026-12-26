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
