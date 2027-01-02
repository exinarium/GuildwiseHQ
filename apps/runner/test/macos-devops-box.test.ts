import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAdapters } from '../src/adapters/registry.ts';
import {
  MAC_CLT_DIR,
  MAC_DEVOPS_PROBE_SCRIPT,
  macDeveloperDir,
  probeMacDevopsBox,
  SANDBOX_EXEC,
  withDeveloperDir,
} from '../src/box/macos-launch.ts';
import {
  MAC_DEVOPS_SHELL_SELECT,
  type MacProfileInput,
  macDevopsProfile,
  macParentFolders,
} from '../src/box/macos-profile.ts';
import { RunnerConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-934 (Mac test, 1 Jan): the DevOps Seatbelt profile started nothing on a real Mac. Three rules were missing: reading
 * `/` itself, the metadata of every parent folder (and `/etc`), and the developer tools for git. The box is also probed by a
 * real start before a shift. Text and hooks only here; the real start is in macos-devops-box-real.test.ts (Mac only).
 */
const probe = vi.hoisted(() => ({ missing: null as string | null, calls: 0 }));
vi.mock('../src/box/macos-launch.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/macos-launch.ts')>()),
  macBoxMissing: () => null,
  macDevopsBoxMissing: () => {
    probe.calls++;
    return probe.missing;
  },
}));

const HOME = '/Users/o';
const base: MacProfileInput = {
  level: 'inner',
  home: HOME,
  readPaths: ['/data/runner/agents/a1/ro'],
  writePaths: ['/data/runner/worktrees/req-1', '/data/runner/agents/a1/tmp'],
  proxyPort: 4000,
};
const lines = (p: string): string[] => p.trim().split('\n');

describe('macDevopsProfile: the rules a real Mac needs to start anything', () => {
  for (const level of ['inner', 'outer'] as const) {
    it(`${level}: reads "/" itself (literal only), after the read allow`, () => {
      const ls = lines(macDevopsProfile({ ...base, level }));
      const i = ls.indexOf('(allow file-read* (literal "/"))');
      expect(i).toBeGreaterThan(ls.findIndex((l) => l.startsWith('(allow file-read* (subpath "/usr")')));
      expect(ls.join('\n')).not.toContain('(allow file-read* (subpath "/"))');
    });

    it(`${level}: metadata of every parent of every read and write path and /etc, as literals`, () => {
      const p = macDevopsProfile({ ...base, level });
      const meta = lines(p).filter((l) => l.startsWith('(allow file-read-metadata'));
      expect(meta).toHaveLength(2);
      const parents = meta[1] as string;
      for (const d of ['/data', '/data/runner', '/data/runner/worktrees', '/data/runner/agents/a1', '/etc'])
        expect(parents).toContain(`(literal ${JSON.stringify(d)})`);
      // the system read paths' parents too (/Library for /Library/Apple, /private/var/db for the time zones)
      expect(parents).toContain('(literal "/Library")');
      expect(parents).toContain('(literal "/private/var/db")');
      expect(parents).not.toContain('subpath');
      // nothing inside these folders beyond the folder itself: no subpath read of a parent
      expect(p).not.toContain('(subpath "/data/runner")');
      if (level === 'outer') expect(parents).toContain(`(literal ${JSON.stringify(HOME)})`);
    });
  }

  it('macParentFolders: parents only, no "/" nor the fixed ones, sorted, no duplicates, /etc always', () => {
    expect(macParentFolders(['/a/b/c', '/a/b/d', '/private/tmp/x'])).toEqual([
      '/a',
      '/a/b',
      '/etc',
      '/private/tmp',
    ]);
    expect(macParentFolders([])).toEqual(['/etc']);
  });

  it('the developer tools folder is readable and startable when given, not otherwise', () => {
    const p = macDevopsProfile({ ...base, developerDir: MAC_CLT_DIR });
    expect(p).toContain(`(allow process-exec (subpath ${JSON.stringify(MAC_CLT_DIR)}))`);
    const read = lines(p).find((l) => l.startsWith('(allow file-read* (subpath "/usr")')) as string;
    expect(read).toContain(`(subpath ${JSON.stringify(MAC_CLT_DIR)})`);
    expect(macDevopsProfile(base)).not.toContain('CommandLineTools');
  });

  for (const level of ['inner', 'outer'] as const) {
    it(`${level}: the write paths are readable and startable, and the shell select folder is readable`, () => {
      const p = macDevopsProfile({ ...base, level });
      const read = lines(p).find((l) => l.startsWith('(allow file-read* (subpath "/usr")')) as string;
      for (const w of base.writePaths) {
        expect(read).toContain(`(subpath ${JSON.stringify(w)})`);
        expect(p).toContain(`(allow process-exec (subpath ${JSON.stringify(w)}))`);
      }
      expect(read).toContain(`(subpath ${JSON.stringify(MAC_DEVOPS_SHELL_SELECT)})`);
      expect(MAC_DEVOPS_SHELL_SELECT).toBe('/private/var/select');
      // starting programs stays limited: no start from the select folder, nor from the whole of /private or /data
      expect(p).not.toContain(`(allow process-exec (subpath ${JSON.stringify(MAC_DEVOPS_SHELL_SELECT)}))`);
      expect(p).not.toContain('(subpath "/data")');
      expect(p).not.toContain('(subpath "/private")');
    });
  }

  it('a hidden path inside a write path stays hidden (the deny comes after the new read and start allows)', () => {
    const hidden = '/data/runner/worktrees/req-1/.secret';
    const ls = lines(macDevopsProfile({ ...base, hiddenReads: [hidden] }));
    const deny = ls.findIndex((l) => l.startsWith('(deny file-read*') && l.includes(hidden));
    expect(deny).toBeGreaterThan(ls.findIndex((l) => l.startsWith('(allow file-read* (subpath "/usr")')));
    expect(deny).toBeGreaterThan(ls.findLastIndex((l) => l.startsWith('(allow process-exec')));
  });

  it('the hidden reads still win over the new allows (they come later)', () => {
    const p = macDevopsProfile({ ...base, hiddenReads: [`${HOME}/.aws`] });
    const ls = lines(p);
    const deny = ls.findIndex((l) => l.startsWith('(deny file-read*') && l.includes('.aws'));
    expect(deny).toBeGreaterThan(ls.indexOf('(allow file-read* (literal "/"))'));
    expect(deny).toBeGreaterThan(ls.findLastIndex((l) => l.startsWith('(allow file-read-metadata')));
  });
});

describe('the developer tools folder and the box env', () => {
  it('macDeveloperDir: none off macOS; the Command Line Tools first; else the xcode-select folder; else none', () => {
    expect(
      macDeveloperDir(
        'linux',
        () => true,
        () => '/X',
      ),
    ).toBeUndefined();
    expect(
      macDeveloperDir(
        'darwin',
        (p) => p === `${MAC_CLT_DIR}/usr/bin`,
        () => '/X',
      ),
    ).toBe(MAC_CLT_DIR);
    const xcode = '/Applications/Xcode.app/Contents/Developer';
    expect(
      macDeveloperDir(
        'darwin',
        (p) => p === xcode,
        () => xcode,
      ),
    ).toBe(xcode);
    expect(
      macDeveloperDir(
        'darwin',
        () => false,
        () => xcode,
      ),
    ).toBeUndefined();
    expect(
      macDeveloperDir(
        'darwin',
        (p) => p !== `${MAC_CLT_DIR}/usr/bin`,
        () => '',
      ),
    ).toBeUndefined();
  });

  it('withDeveloperDir: its usr/bin leads the PATH once, DEVELOPER_DIR set; no folder, no change', () => {
    const env = { PATH: `/usr/bin:${MAC_CLT_DIR}/usr/bin:/bin`, X: '1' };
    expect(withDeveloperDir(env, MAC_CLT_DIR)).toEqual({
      X: '1',
      DEVELOPER_DIR: MAC_CLT_DIR,
      PATH: `${MAC_CLT_DIR}/usr/bin:/usr/bin:/bin`,
    });
    expect(withDeveloperDir({}, MAC_CLT_DIR).PATH).toBe(
      `${MAC_CLT_DIR}/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    );
    expect(withDeveloperDir(env, undefined)).toBe(env);
  });
});

describe('probeMacDevopsBox: a real start of both levels (hooks)', () => {
  const okRun = () => ({ status: 0, stderr: '' });

  it('not macOS, or no sandbox-exec: not available, without starting anything', () => {
    const run = vi.fn(okRun);
    expect(probeMacDevopsBox('linux', Date.now, run)).toEqual({
      ok: false,
      reason: 'the Seatbelt box runs on macOS only',
    });
    expect(probeMacDevopsBox('darwin', Date.now, run, () => false).reason).toMatch(/sandbox-exec is missing/);
    expect(run).not.toHaveBeenCalled();
  });

  it('starts the probe script once per level, in a folder below a root, with the developer tools in the profile', () => {
    const seen: Array<{ bin: string; args: string[]; cwd: string }> = [];
    const r = probeMacDevopsBox(
      'darwin',
      Date.now,
      (bin, args, cwd) => {
        seen.push({ bin, args, cwd });
        return { status: 0, stderr: '' };
      },
      () => true,
      () => MAC_CLT_DIR,
    );
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.bin).toBe(SANDBOX_EXEC);
      expect(s.args.slice(2)).toEqual(['/bin/sh', '-c', MAC_DEVOPS_PROBE_SCRIPT]);
      expect(s.cwd).toMatch(/\/root\/req$/);
    }
    expect(seen[0]?.args[1]).toMatch(/inner\.sb$/);
    expect(seen[1]?.args[1]).toMatch(/outer\.sb$/);
  });

  it('a level that cannot start a program makes the box unavailable, naming the level and the reason', () => {
    let n = 0;
    const r = probeMacDevopsBox(
      'darwin',
      Date.now,
      () => (n++ === 0 ? { status: 0, stderr: '' } : { status: 134, stderr: 'Abort trap: 6\nmore' }),
      () => true,
      () => undefined,
    );
    expect(r).toEqual({
      ok: false,
      reason: 'the DevOps Seatbelt box (outer) cannot start a program: Abort trap: 6',
    });
    const silent = probeMacDevopsBox(
      'darwin',
      Date.now,
      () => ({ status: 1, stderr: '' }),
      () => true,
      () => undefined,
    );
    expect(silent.reason).toMatch(/\(inner\) does not start programs or keep writes inside \(exit 1\)/);
  });
});

describe('ClaudeCodeAdapter.boxMissing on a Mac asks the real start (adapters built as the app builds them)', () => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  afterEach(() => {
    Object.defineProperty(process, 'platform', real);
    probe.missing = null;
    probe.calls = 0;
  });
  const claude = () => {
    const cfg = RunnerConfigSchema.parse({ serverUrl: 'http://x', workstationId: 'w', runnerToken: 't' });
    const a = buildAdapters(cfg, runnerPaths(tmp('aom-mac-dprobe-'))).get('claude-code');
    return a as unknown as { boxMissing(): string | null };
  };

  it('a Mac whose box cannot start a program says so, and never begins a shift', () => {
    Object.defineProperty(process, 'platform', { ...real, value: 'darwin' });
    probe.missing = 'the DevOps Seatbelt box (inner) cannot start a program: Abort trap: 6';
    expect(claude().boxMissing()).toBe(probe.missing);
    expect(probe.calls).toBe(1);
  });

  it('Linux never runs the Seatbelt start', () => {
    Object.defineProperty(process, 'platform', { ...real, value: 'linux' });
    claude().boxMissing();
    expect(probe.calls).toBe(0);
  });
});
