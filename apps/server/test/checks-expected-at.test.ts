import { PREFLIGHT_FIRST_DELAY_MS, PREFLIGHT_INTERVAL_MS } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { PREFLIGHT_CHECK_TIMEOUT_MS } from '../src/commands/preflight.ts';
import { checksExpectedAt } from '../src/queries/org-health.ts';

const t0 = new Date('2026-12-01T10:00:00.000Z');
const at = (ms: number) => new Date(t0.getTime() + ms).toISOString();
const base = { connected: true, connectedAt: t0, checkedAt: null, requestedAt: null };

describe('when the next checks are expected', () => {
  it('is unknown while the computer is not connected or its runner cannot report', () => {
    expect(checksExpectedAt({ ...base, connected: false }, 'yes', 'idle')).toBeNull();
    expect(checksExpectedAt(base, 'unsupported', 'idle')).toBeNull();
    expect(checksExpectedAt(base, 'unknown', 'idle')).toBeNull();
  });

  it('is a minute after it connected when no report has come yet', () => {
    expect(checksExpectedAt(base, 'yes', 'idle')).toBe(at(PREFLIGHT_FIRST_DELAY_MS));
    expect(checksExpectedAt({ ...base, connectedAt: null }, 'yes', 'idle')).toBeNull();
  });

  it('is a minute after a reconnect when the last report is older than that connection', () => {
    const old = new Date(t0.getTime() - 3_600_000);
    expect(checksExpectedAt({ ...base, checkedAt: old }, 'yes', 'idle')).toBe(at(PREFLIGHT_FIRST_DELAY_MS));
  });

  it('is six hours after the last report of this connection', () => {
    const checked = new Date(t0.getTime() + PREFLIGHT_FIRST_DELAY_MS);
    expect(checksExpectedAt({ ...base, checkedAt: checked }, 'yes', 'idle')).toBe(
      at(PREFLIGHT_FIRST_DELAY_MS + PREFLIGHT_INTERVAL_MS),
    );
  });

  it('is the end of an asked check while it runs', () => {
    const asked = new Date(t0.getTime() + 10 * 60_000);
    expect(checksExpectedAt({ ...base, requestedAt: asked }, 'yes', 'checking')).toBe(
      at(10 * 60_000 + PREFLIGHT_CHECK_TIMEOUT_MS),
    );
  });
});
