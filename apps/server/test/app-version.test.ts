import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appVersion,
  appVersionInfo,
  describeAppVersion,
  resetAppVersionWarnings,
} from '../src/app-version.ts';
import { useReleaseSource } from '../src/blog/releases.ts';

const CHANGELOG = `# Changelog

## [Unreleased]

## [1.10.1] - 2026-12-01

### Fixed

- A fix.

## [1.10.0] - 2026-11-20

### Added

- A feature.
`;

describe('appVersion', () => {
  let dir: string;
  const saved = process.env.APP_VERSION;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'app-version-'));
    mkdirSync(join(dir, 'entries'));
    writeFileSync(join(dir, 'CHANGELOG.md'), CHANGELOG);
    useReleaseSource({ changelogPath: join(dir, 'CHANGELOG.md'), entriesDir: join(dir, 'entries') });
    delete process.env.APP_VERSION;
  });

  afterEach(() => {
    useReleaseSource(null);
    if (saved === undefined) delete process.env.APP_VERSION;
    else process.env.APP_VERSION = saved;
    resetAppVersionWarnings();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prefers the build version over the CHANGELOG', () => {
    process.env.APP_VERSION = '1.10.2';
    expect(appVersion()).toBe('1.10.2');
    expect(appVersionInfo()).toEqual({ version: '1.10.2', source: 'build' });
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('falls back to the CHANGELOG when APP_VERSION is %s', (_label, value) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (value !== undefined) process.env.APP_VERSION = value;
    expect(appVersion()).toBe('1.10.1');
    expect(appVersionInfo()).toEqual({ version: '1.10.1', source: 'changelog' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('trims the build version', () => {
    process.env.APP_VERSION = ' 1.10.2 ';
    expect(appVersionInfo()).toEqual({ version: '1.10.2', source: 'build' });
  });

  it('accepts a pre-release unchanged', () => {
    process.env.APP_VERSION = '1.10.3-rc.1';
    expect(appVersion()).toBe('1.10.3-rc.1');
    expect(appVersionInfo().source).toBe('build');
  });

  it.each(['latest', '1.10', 'abc', 'v1.10.2', '1.10.2+build.5', `1.10.2-${'a'.repeat(60)}`])(
    'ignores the invalid APP_VERSION %s and warns once',
    (value) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.APP_VERSION = value;
      expect(appVersion()).toBe('1.10.1');
      expect(appVersion()).toBe('1.10.1');
      expect(appVersionInfo()).toEqual({ version: '1.10.1', source: 'changelog' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(`"${value}"`);
    },
  );

  it('reads an explicit environment', () => {
    expect(appVersionInfo({ APP_VERSION: '2.0.0' })).toEqual({ version: '2.0.0', source: 'build' });
    expect(appVersionInfo({})).toEqual({ version: '1.10.1', source: 'changelog' });
  });

  it('describes the version and its source', () => {
    process.env.APP_VERSION = '1.10.2';
    expect(describeAppVersion()).toBe('app version 1.10.2 (from build)');
    delete process.env.APP_VERSION;
    expect(describeAppVersion()).toBe('app version 1.10.1 (from CHANGELOG)');
    expect(describeAppVersion({ version: null, source: 'changelog' })).toBe(
      'app version (none) (from CHANGELOG)',
    );
  });
});
