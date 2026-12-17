import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  RunnerToServerSchema,
  SAFETY_SETTINGS,
  SafetyChangeSchema,
  SafetyStateSchema,
  safetySettingsValue,
} from '../src/index.ts';

const STATE = {
  preset: 'strict',
  choiceOpen: false,
  canChange: 'passkey',
  settings: [{ id: 'helpers', value: 'Yes for 0 of 1', items: [{ key: 'o', name: 'Acme', on: false }] }],
  switches: {
    devopsRequests: 'ask',
    deploy: 'ask',
    devopsInstall: false,
    toolInstall: false,
    hygiene: 'run',
    ceilingDocker: true,
    containerEgress: false,
  },
};

describe('A6 safety schemas', () => {
  it('lists the twelve settings, with Docker, yt-dlp and the test browser read only', () => {
    expect(SAFETY_SETTINGS).toHaveLength(12);
    expect(SAFETY_SETTINGS.filter((s) => !s.editable).map((s) => s.n)).toEqual(['3', '6', '11']);
    expect(safetySettingsValue('balanced')).toBe('Balanced · 12 settings');
  });

  it('carries safety.state from the runner', () => {
    const r = RunnerToServerSchema.safeParse({
      v: PROTOCOL_VERSION,
      id: 'x1',
      type: 'safety.state',
      ts: new Date().toISOString(),
      ...STATE,
    });
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
    expect(SafetyStateSchema.safeParse({ ...STATE, extra: 1 }).success).toBe(false);
  });

  it('accepts helpers, install scripts and the ceiling as a change, never an empty one', () => {
    expect(
      SafetyChangeSchema.safeParse({
        kind: 'settings',
        set: {
          helpers: { '11111111-1111-4111-8111-111111111111': true },
          installScripts: { 'github.com/a/b': false },
          containerEgress: true,
        },
      }).success,
    ).toBe(true);
    expect(
      SafetyChangeSchema.safeParse({ kind: 'settings', set: { helpers: { 'not-a-uuid': true } } }).success,
    ).toBe(false);
    expect(SafetyChangeSchema.safeParse({ kind: 'settings', set: {} }).success).toBe(false);
  });
});
