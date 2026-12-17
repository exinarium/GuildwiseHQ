import { describe, expect, it } from 'vitest';
import {
  COPY_WAITING_CAP_MS,
  copyAddressState,
  copyFailureText,
  copyLabel,
  copyTag,
  labelOfHost,
  safeCopyPath,
} from '../src/copy-address/index.ts';

const NOW = new Date('2026-12-17T12:00:00Z');
const base = { featureOn: true, runnerCapable: true, computerOnline: true, now: NOW };
const env = (
  state: Parameters<typeof copyAddressState>[0]['env'] extends infer E ? NonNullable<E>['state'] : never,
  over = {},
) => ({
  state,
  createdAt: new Date(NOW.getTime() - 60_000),
  lastError: null as string | null,
  hasWebPort: true,
  ...over,
});

describe('copyAddressState', () => {
  it('is empty without an environment and when it is stopped', () => {
    expect(copyAddressState({ ...base, env: null }).state).toBe('empty');
    expect(copyAddressState({ ...base, env: env('stopped') }).state).toBe('empty');
    // even with the feature off: nothing runs, nothing to say
    expect(copyAddressState({ ...base, featureOn: false, env: null }).state).toBe('empty');
  });

  it('fails with the first line of the error when the copy failed', () => {
    const r = copyAddressState({ ...base, env: env('failed', { lastError: 'port busy\nmore\nlines' }) });
    expect(r).toEqual({ state: 'failed', failure: { code: 'copy_failed', detail: 'port busy' } });
    expect(copyAddressState({ ...base, env: env('failed') }).failure).toEqual({
      code: 'copy_failed',
      detail: null,
    });
    const long = copyAddressState({ ...base, env: env('failed', { lastError: 'x'.repeat(500) }) });
    expect(long.failure?.detail).toHaveLength(300);
  });

  it('fails when the feature is off, the app is too old or the computer is offline', () => {
    expect(copyAddressState({ ...base, featureOn: false, env: env('healthy') }).failure?.code).toBe(
      'no_domain',
    );
    expect(copyAddressState({ ...base, runnerCapable: false, env: env('healthy') }).failure?.code).toBe(
      'runner_too_old',
    );
    expect(copyAddressState({ ...base, computerOnline: false, env: env('healthy') }).failure?.code).toBe(
      'computer_offline',
    );
  });

  it('waits while the copy starts, and fails after 20 minutes', () => {
    for (const s of ['requested', 'preparing', 'queued', 'starting', 'stopping'] as const)
      expect(copyAddressState({ ...base, env: env(s) }).state).toBe('waiting');
    const edge = env('starting', { createdAt: new Date(NOW.getTime() - COPY_WAITING_CAP_MS) });
    expect(copyAddressState({ ...base, env: edge }).state).toBe('waiting');
    const over = env('starting', { createdAt: new Date(NOW.getTime() - COPY_WAITING_CAP_MS - 1) });
    expect(copyAddressState({ ...base, env: over }).failure?.code).toBe('took_too_long');
  });

  it('runs with a web port and fails without one', () => {
    expect(copyAddressState({ ...base, env: env('healthy') })).toEqual({ state: 'running', failure: null });
    expect(copyAddressState({ ...base, env: env('degraded') }).state).toBe('running');
    expect(copyAddressState({ ...base, env: env('healthy', { hasWebPort: false }) }).failure?.code).toBe(
      'no_web_page',
    );
  });
});

describe('copyLabel and labelOfHost', () => {
  it('builds the starter and card labels', () => {
    expect(copyLabel({ kind: 'starter', projectKey: 'PAW', computerName: "Sam's PC", tag: 'k3f9' })).toBe(
      'paw-test-sam-s-pc-k3f9',
    );
    expect(
      copyLabel({ kind: 'card', projectKey: 'PAW', cardRef: 'PAW-12', computerName: 'sams-pc', tag: '7xq2' }),
    ).toBe('paw-12-sams-pc-7xq2');
  });

  it('cuts to 63 characters and keeps the tag', () => {
    const l = copyLabel({
      kind: 'card',
      projectKey: 'P',
      cardRef: 'VERYLONGPROJECTKEYTHATGOESON-1234567890',
      computerName: 'a-very-long-computer-name-indeed',
      tag: 'ab23',
    });
    expect(l.length).toBeLessThanOrEqual(63);
    expect(l.endsWith('-ab23')).toBe(true);
    expect(l).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
  });

  it('falls back when the computer name has no usable characters', () => {
    expect(copyLabel({ kind: 'starter', projectKey: 'PAW', computerName: '!!!', tag: 'aaaa' })).toBe(
      'paw-test-computer-aaaa',
    );
  });

  it('makes a four character tag from the base32 alphabet', () => {
    expect(copyTag(() => 0)).toBe('aaaa');
    expect(copyTag()).toMatch(/^[a-z2-7]{4}$/);
  });

  it('reads one label under the domain only', () => {
    expect(labelOfHost('paw-12-sams-pc-7xq2.guildwise.run', 'guildwise.run')).toBe('paw-12-sams-pc-7xq2');
    expect(labelOfHost('PAW.Guildwise.Run:4601', 'guildwise.run')).toBe('paw');
    expect(labelOfHost('a.b.guildwise.run', 'guildwise.run')).toBeNull();
    expect(labelOfHost('guildwise.run', 'guildwise.run')).toBeNull();
    expect(labelOfHost('evilguildwise.run', 'guildwise.run')).toBeNull();
    expect(labelOfHost('-x.guildwise.run', 'guildwise.run')).toBeNull();
  });
});

describe('words and paths', () => {
  it('says computer and Guildwise app, never workstation or runner', () => {
    const all = (
      [
        'copy_failed',
        'no_domain',
        'runner_too_old',
        'no_web_page',
        'computer_offline',
        'took_too_long',
      ] as const
    )
      .map((c) => copyFailureText(c, { computer: "Sam's PC", detail: 'port busy' }))
      .join(' ');
    expect(all).not.toMatch(/workstation|runner/i);
    expect(copyFailureText('copy_failed', { detail: 'port busy' })).toBe(
      'The test copy did not start. port busy',
    );
    expect(copyFailureText('computer_offline', { computer: "Sam's PC" })).toBe(
      "Sam's PC is offline, so the address cannot reach the test copy.",
    );
    expect(copyFailureText('runner_too_old', { computer: "Sam's PC" })).toContain('The Guildwise app on Sam');
  });

  it('only lands on a relative path of the copy itself', () => {
    expect(safeCopyPath('/a/b?c=1')).toBe('/a/b?c=1');
    for (const bad of [
      '//evil.test',
      'https://evil.test',
      '\\evil',
      '/\\evil',
      'evil',
      '',
      null,
      '/__guildwise/enter',
    ])
      expect(safeCopyPath(bad)).toBe('/');
  });
});
