import { describe, expect, it, vi } from 'vitest';
import { TEST_PUBKEY } from '../../server/test/helpers/signed-release.ts';
import { buildDefines, serverConfig, updateServer } from '../src/core/build-config.ts';
import type { Command } from '../src/core/elevate.ts';
import { detectLinuxPackage, linuxPackageQuery } from '../src/core/update/apply.ts';
import { emptyUpdateState, staleUpdateEntries, type UpdateState } from '../src/core/update/state.ts';
import { recentlyApplied, Updater } from '../src/core/update/updater.ts';

const NOW = new Date('2026-12-17T10:00:00Z');

function linuxUpdater(o: {
  detect?: () => Promise<'deb' | 'rpm' | null>;
  state?: UpdateState;
  os?: 'linux';
}) {
  const fetch = vi.fn(async () => ({ status: 404, text: async () => '' }));
  const u = new Updater({
    server: () => 'https://guildwise.example',
    pubkey: TEST_PUBKEY,
    current: '2.0.0',
    os: o.os ?? 'linux',
    arch: 'x64',
    ...(o.detect ? { detectPackage: o.detect } : {}),
    fetch: fetch as never,
    download: async () => ({ ok: false, reason: 'network' }) as never,
    gate: async () => ({ ok: true }),
    remove: async () => {},
    load: async () => o.state ?? emptyUpdateState(),
    save: async () => {},
    now: () => NOW,
  });
  return { u, fetch };
}

describe('how the Linux app was installed', () => {
  const runWith =
    (answers: Partial<Record<'deb' | 'rpm', { code: number; stdout: string } | 'missing'>>) =>
    async (cmd: Command) => {
      const kind = cmd.file === linuxPackageQuery.deb.file ? 'deb' : 'rpm';
      const a = answers[kind];
      if (!a || a === 'missing') throw new Error('ENOENT');
      return a;
    };

  it('finds a deb install by dpkg-query and an rpm install by rpm -q', async () => {
    expect(await detectLinuxPackage(runWith({ deb: { code: 0, stdout: 'install ok installed' } }))).toBe(
      'deb',
    );
    expect(
      await detectLinuxPackage(
        runWith({ deb: 'missing', rpm: { code: 0, stdout: 'guildwise-2.0.0-1.x86_64' } }),
      ),
    ).toBe('rpm');
  });
  it('is not a package when neither knows it (a removed deb is not installed)', async () => {
    expect(
      await detectLinuxPackage(
        runWith({ deb: { code: 0, stdout: 'deinstall ok config-files' }, rpm: { code: 1, stdout: '' } }),
      ),
    ).toBeNull();
    expect(await detectLinuxPackage(runWith({}))).toBeNull();
  });
  it('an rpm-installed app updates with rpm; detection runs once', async () => {
    const detect = vi.fn(async () => 'rpm' as const);
    const { u } = linuxUpdater({ detect });
    await u.restore();
    await u.check();
    expect(u.linuxPackage).toBe('rpm');
    expect(detect).toHaveBeenCalledTimes(1);
  });
  it('an app not installed by a package does not update itself and never asks the server', async () => {
    for (const detect of [async () => null, async () => Promise.reject(new Error('x')), undefined]) {
      const { u, fetch } = linuxUpdater({ detect });
      expect(await u.restore()).toEqual({ state: 'unmanaged' });
      expect(await u.check()).toEqual({ state: 'unmanaged' });
      expect(fetch).not.toHaveBeenCalled();
    }
  });
});

describe('the applied update', () => {
  const applied = (at: string): UpdateState => ({
    ...emptyUpdateState(),
    appliedAt: { version: '2.0.0', at },
  });
  it('is shown for 7 days after it was applied', async () => {
    const { u } = linuxUpdater({ detect: async () => 'deb', state: applied('2026-12-16T10:00:00Z') });
    expect(await u.restore()).toEqual({
      state: 'idle',
      paused: false,
      applied: { version: '2.0.0', at: '2026-12-16T10:00:00Z' },
    });
    // a check that finds nothing keeps the line
    expect(await u.check()).toMatchObject({ state: 'idle', applied: { version: '2.0.0' } });
  });
  it('is not shown after a week', async () => {
    const { u } = linuxUpdater({ detect: async () => 'deb', state: applied('2026-12-09T10:00:00Z') });
    expect(await u.restore()).toEqual({ state: 'idle', paused: false });
    expect(recentlyApplied({ at: '2026-12-10T10:00:01Z' }, NOW)).toBe(true);
    expect(recentlyApplied({ at: '2026-12-10T10:00:00Z' }, NOW)).toBe(false);
  });
});

describe('cleaning the updates folder after start', () => {
  const entries = ['2.0.0', '2.1.0', 'app-abc', 'backup.app'];
  it('removes old versions, extracted bundles and the backup, but keeps a ready update', () => {
    expect(staleUpdateEntries(entries, emptyUpdateState())).toEqual(entries);
    const ready: UpdateState = {
      ...emptyUpdateState(),
      ready: { version: '2.1.0', path: '/u/updates/2.1.0/g.exe', sha256: 'x', since: NOW.toISOString() },
    };
    expect(staleUpdateEntries(entries, ready)).toEqual(['2.0.0', 'app-abc', 'backup.app']);
  });
  it('removes nothing while an update is being applied', () => {
    expect(
      staleUpdateEntries(entries, { ...emptyUpdateState(), applying: { from: '2.0.0', to: '2.1.0' } }),
    ).toEqual([]);
  });
});

describe('the update server', () => {
  it('is compiled into the build, because an app opened from the menu has no environment', async () => {
    expect(buildDefines({ GUILDWISE_DEFAULT_SERVER: ' https://g.example ' })).toEqual({
      __GUILDWISE_DEFAULT_SERVER__: '"https://g.example"',
      __GUILDWISE_TRUSTED_SERVERS__: '""',
    });
    vi.stubEnv('GUILDWISE_DEFAULT_SERVER', 'https://release.example');
    vi.stubEnv('GUILDWISE_TRUSTED_SERVERS', 'https://b.example');
    try {
      vi.resetModules();
      const config = (await import('../tsup.config.ts')).default as { define?: Record<string, string> };
      expect(config.define).toMatchObject({
        __GUILDWISE_DEFAULT_SERVER__: '"https://release.example"',
        __GUILDWISE_TRUSTED_SERVERS__: '"https://b.example"',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('the packaged app uses the built-in server; the environment only fills in for a build without one', () => {
    const built = { GUILDWISE_DEFAULT_SERVER: 'https://g.example/', GUILDWISE_TRUSTED_SERVERS: '' };
    const packaged = serverConfig({}, built);
    expect(updateServer(packaged)).toBe('https://g.example');
    expect(
      serverConfig({ GUILDWISE_DEFAULT_SERVER: 'https://dev.example' }, built).GUILDWISE_DEFAULT_SERVER,
    ).toBe('https://g.example/');
    expect(updateServer(serverConfig({ GUILDWISE_DEFAULT_SERVER: 'https://dev.example' }, {}))).toBe(
      'https://dev.example',
    );
    expect(updateServer(serverConfig({}, {}))).toBeNull();
  });
});
