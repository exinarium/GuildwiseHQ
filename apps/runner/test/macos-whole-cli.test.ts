import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { harnessBoxFor, probeHarnessBox } from '../src/adapters/harness-box.ts';
import {
  launchMacScopedBox,
  macHiddenReadPatterns,
  macHiddenReads,
  SANDBOX_EXEC,
} from '../src/box/macos-launch.ts';
import { macScopedProfile } from '../src/box/macos-profile.ts';
import { HOME_SECRET_ENTRIES } from '../src/devops/home-secrets.ts';
import { harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { homeTemp } from './bin-home.ts';

const canListenUnix = await new Promise<boolean>((resolve) => {
  const s = createServer();
  s.once('error', () => resolve(false));
  s.listen(join(realpathSync(homeTemp('mwc-sock-')), 'p.sock'), () => s.close(() => resolve(true)));
});

function plan() {
  const t = realpathSync(homeTemp('mwc-'));
  for (const d of ['cwd', 'home', 'tmp', 'scratch', 'ghome']) mkdirSync(join(t, d));
  return {
    t,
    plan: {
      cwd: join(t, 'cwd'),
      readOnlyCwd: false,
      home: join(t, 'home'),
      scratch: join(t, 'scratch'),
      tmp: join(t, 'tmp'),
      writable: [join(t, 'ghome')],
      readonly: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
    },
  };
}

const base = {
  cliHosts: [],
  hiddenReads: ['/Users/o/.gemini'],
  home: '/Users/o',
  cmd: () => ({ bin: '/bin/true', args: [], env: {} }),
};

describe('launchMacScopedBox for a whole CLI', () => {
  it('refuses a scope-less launch without wholeCli, and says why when sandbox-exec is missing', async () => {
    const w = plan();
    await expect(launchMacScopedBox({ ...base, sandbox: w.plan, missing: () => null })).rejects.toThrow(
      /path-limited sessions only/,
    );
    await expect(
      launchMacScopedBox({
        ...base,
        wholeCli: true,
        sandbox: w.plan,
        missing: () => 'sandbox-exec is missing (macOS only)',
      }),
    ).rejects.toThrow(
      /^the Guildwise app's private space on macOS \(Seatbelt\) cannot start here \(sandbox-exec is missing/,
    );
  });

  it('still refuses anything hidden from the shell, also for a whole CLI', async () => {
    const w = plan();
    await expect(
      launchMacScopedBox({
        ...base,
        wholeCli: true,
        hiddenFromShell: ['/k'],
        sandbox: w.plan,
        missing: () => null,
      }),
    ).rejects.toThrow(/credential cannot be kept from the agent's commands in the macOS sandbox/);
  });

  it.skipIf(!canListenUnix)(
    'launches with no write scope; masked files are denied after their writable parent, in sandbox-exec',
    async () => {
      const w = plan();
      const masked = join(w.t, 'ghome', '.gemini', 'oauth_creds.json');
      const l = await launchMacScopedBox({
        ...base,
        wholeCli: true,
        masked: { files: [masked] },
        sandbox: w.plan,
        missing: () => null,
      });
      try {
        expect(l.command.bin).toBe(SANDBOX_EXEC);
        const profile = readFileSync(l.command.args[1] as string, 'utf8') as string;
        const ls = profile.trim().split('\n');
        const reopen = ls.findIndex(
          (x) => x.startsWith('(allow file-read*') && x.includes(join(w.t, 'ghome')),
        );
        const denyRead = ls.findIndex((x) => x === `(deny file-read* (literal ${JSON.stringify(masked)}))`);
        const allowWrite = ls.indexOf(`(allow file-write* (subpath ${JSON.stringify(join(w.t, 'ghome'))}))`);
        const denyWrite = ls.indexOf(`(deny file-write* (literal ${JSON.stringify(masked)}))`);
        expect(reopen).toBeGreaterThan(-1);
        expect(denyRead).toBeGreaterThan(reopen);
        expect(allowWrite).toBeGreaterThan(-1);
        expect(denyWrite).toBeGreaterThan(allowWrite);
        // the developer plan: workspace, tmp and the runtime home are writable, nothing else
        expect(profile).toContain(`(allow file-write* (subpath ${JSON.stringify(w.plan.cwd)}))`);
        expect(profile).toContain(`(subpath ${JSON.stringify('/Users/o/.gemini')}`);
        for (const tool of ['claude', 'gemini', 'codex'])
          expect(profile).toMatch(new RegExp(`\\(regex #"\\^/Users/o/\\\\\\.${tool}-gw-`));
      } finally {
        await l.cleanup();
      }
    },
  );
});

describe('macHiddenReads', () => {
  it('lists the runtime login folders, the environment ones and the extras', () => {
    const r = macHiddenReads(
      '/runner',
      '/Users/o',
      { GEMINI_CLI_HOME: '/g', CODEX_HOME: '/c', XDG_CONFIG_HOME: '/x/c', XDG_DATA_HOME: '/x/d' },
      ['/Users/o/.gemini-gw-a/.gemini'],
    );
    expect(r).toContain('/runner');
    for (const e of HOME_SECRET_ENTRIES.filter((x) => !x.includes('*')))
      expect(r).toContain(join('/Users/o', e));
    expect(r).toContain('/Users/o/.gemini');
    expect(r).toContain('/Users/o/Library/Application Support/opencode');
    for (const p of ['/g/.gemini', '/c', '/x/c/opencode', '/x/d/opencode', '/Users/o/.gemini-gw-a/.gemini'])
      expect(r).toContain(p);
    expect(r).toContain('/Users/o/.ssh');
    expect(new Set(r).size).toBe(r.length);
  });

  it('the account pattern escapes the home path and covers sibling account folders only', () => {
    const patterns = macHiddenReadPatterns('/Users/a b/o.k+x');
    expect(patterns).toContain('^/Users/a b/o\\.k\\+x/\\.gemini-gw-[^/]+(/|$)');
    const re = new RegExp(patterns.join('|'));
    expect(re.test('/Users/a b/o.k+x/.gemini-gw-work/.gemini/oauth_creds.json')).toBe(true);
    expect(re.test('/Users/a b/o.k+x/.codex-gw-x')).toBe(true);
    expect(re.test('/Users/a b/o.k+x/.claude-gw-acme/.credentials.json')).toBe(true);
    expect(re.test('/Users/a b/oXk+x/.gemini-gw-work')).toBe(false);
    expect(re.test('/Users/a b/o.k+x/.gemini-work')).toBe(false);
  });
});

describe('macScopedProfile: a developer plan with masked login copies', () => {
  it('writes only the workspace, tmp, scratch home and runtime home; masked files lose read and write last', () => {
    const w = plan();
    const masked = join(w.t, 'ghome', '.gemini', 'oauth_creds.json');
    const profile = macScopedProfile({
      mounts: [...harnessMounts(w.plan), { kind: 'ro-null', dest: masked }],
      hiddenReads: ['/Users/o/.gemini'],
      home: '/Users/o',
      proxyPort: 1,
    });
    const ls = profile.trim().split('\n');
    const writes = ls.filter((x) => x.startsWith('(allow file-write*'));
    expect(writes.some((x) => x.includes(JSON.stringify(w.plan.cwd)))).toBe(true);
    expect(writes.some((x) => x.includes(JSON.stringify(join(w.t, 'ghome'))))).toBe(true);
    expect(writes.some((x) => x.includes(JSON.stringify(w.plan.tmp)))).toBe(true);
    expect(profile).not.toContain('(allow default)');
    const reopen = ls.findIndex((x) => x.startsWith('(allow file-read*') && x.includes(join(w.t, 'ghome')));
    expect(ls.indexOf(`(deny file-read* (literal ${JSON.stringify(masked)}))`)).toBeGreaterThan(reopen);
    expect(ls.indexOf(`(deny file-write* (literal ${JSON.stringify(masked)}))`)).toBeGreaterThan(
      ls.indexOf(`(allow file-write* (subpath ${JSON.stringify(join(w.t, 'ghome'))}))`),
    );
    expect(ls.some((x) => x.startsWith('(deny file-read*') && x.includes('"/Users/o/.gemini"'))).toBe(true);
  });
});

describe('macScopedProfile: regex hides', () => {
  it('emits hiddenReadPatterns in the read deny line', () => {
    const p = macScopedProfile({
      mounts: [],
      hiddenReads: ['/a'],
      hiddenReadPatterns: ['^/h/\\.gemini-gw-[^/]+(/|$)'],
      home: '/h',
      proxyPort: 1,
    });
    expect(p).toContain('(deny file-read* (subpath "/a") (regex #"^/h/\\.gemini-gw-[^/]+(/|$)")');
  });
});

describe('harness box selection', () => {
  it('maps the platform to its box', () => {
    expect(harnessBoxFor('linux')).toBe('bwrap');
    expect(harnessBoxFor('darwin')).toBe('seatbelt');
    expect(harnessBoxFor('win32')).toBeNull();
  });
  it('refuses on Windows with the Windows text and on a Mac without the Seatbelt probe working', () => {
    const w = probeHarnessBox('win32');
    expect(w.ok).toBe(false);
    expect(w.reason).toMatch(/no Windows private space/);
    // off a Mac the macOS probe reports why; on a Mac it starts the real box, so it either works or reports the same text
    const m = probeHarnessBox('darwin');
    if (process.platform !== 'darwin') expect(m.ok).toBe(false);
    if (!m.ok)
      expect(m.reason).toMatch(
        /^the Guildwise app's private space on macOS \(Seatbelt\) cannot start here \(/,
      );
  });
});
