import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Policy, parsePolicy } from '../src/policy/schema.ts';
import {
  applyEdit,
  type Choices,
  E2E_BROWSER_KEY,
  editableKeys,
  initialChoices,
} from '../src/setup/choices.ts';
import { installE2eBrowserNow } from '../src/setup/command.ts';
import { parseSetupOptions, type RawSetupFlags } from '../src/setup/options.ts';
import { policyPath } from '../src/setup/policy-file.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { editItem, renderScreen } from '../src/setup/screen.ts';
import { runSetup, type SetupDeps } from '../src/setup/setup.ts';
import type { Executor } from '../src/toolchain/exec.ts';

const opts = (raw: RawSetupFlags = {}, env: NodeJS.ProcessEnv = {}) => parseSetupOptions(raw, env);

const SUPPORTED = { supported: true, installed: false };

function choices(o: {
  raw?: RawSetupFlags;
  env?: NodeJS.ProcessEnv;
  e2e?: { supported: boolean; installed: boolean };
}): Choices {
  const current = parsePolicy('{}');
  return initialChoices({
    current,
    orgs: [],
    repos: [],
    opts: opts(o.raw, o.env),
    platform: 'linux',
    ...(o.e2e ? { e2eBrowser: o.e2e } : {}),
  });
}

const screenLine = (c: Choices) => renderScreen(c).find((l) => l.startsWith(' 11  '));

describe('item 11: the end-to-end test browser on the setup screen', () => {
  it('is opt-in: No by default, also under --yes', () => {
    expect(choices({ e2e: SUPPORTED }).e2eBrowser).toBe(false);
    expect(choices({ raw: { yes: true }, e2e: SUPPORTED }).e2eBrowser).toBe(false);
  });

  it.each([
    [{ withPlaywrightBrowser: true }, {}, true],
    [{ noPlaywrightBrowser: true }, {}, false],
    [{ playwrightBrowser: false }, {}, false],
    [{}, { GUILDWISE_WITH_PLAYWRIGHT_BROWSER: '1' }, true],
    [{}, { GUILDWISE_WITH_PLAYWRIGHT_BROWSER: 'yes' }, true],
    [{}, { GUILDWISE_WITH_PLAYWRIGHT_BROWSER: 'n' }, false],
    [{ playwrightBrowser: false }, { GUILDWISE_WITH_PLAYWRIGHT_BROWSER: '1' }, false],
  ] as const)('flags %j and env %j give %s', (raw, env, want) => {
    expect(choices({ raw, env, e2e: SUPPORTED }).e2eBrowser).toBe(want);
  });

  it('no flag and no variable leave the option unset', () => {
    expect(opts({}, {}).withPlaywrightBrowser).toBeUndefined();
  });

  it('renders No / Yes, with the size and the runner folder; the edit flips it', () => {
    const c = choices({ e2e: SUPPORTED });
    expect(screenLine(c)).toMatch(
      /Browser for end-to-end tests \(Playwright Chromium, about 100 MB, the Guildwise app's own folder\) \.+ No$/,
    );
    expect(editableKeys(c)).toContain(E2E_BROWSER_KEY);
    const yes = applyEdit(c, E2E_BROWSER_KEY, true);
    expect(yes.e2eBrowser).toBe(true);
    expect(screenLine(yes)).toMatch(/ Yes$/);
  });

  it('shows Installed and is not editable when the revision is in the shared cache', () => {
    const c = choices({ raw: { withPlaywrightBrowser: true }, e2e: { supported: true, installed: true } });
    expect(c.e2eBrowser).toBe(false);
    expect(screenLine(c)).toMatch(/ Installed$/);
    expect(editableKeys(c)).not.toContain(E2E_BROWSER_KEY);
    expect(() => applyEdit(c, E2E_BROWSER_KEY, true)).toThrow(/not an item/);
  });

  it('is hidden when this runner has no pinned build for the platform (or no status)', () => {
    for (const c of [
      choices({ raw: { withPlaywrightBrowser: true }, e2e: { supported: false, installed: false } }),
      choices({ raw: { withPlaywrightBrowser: true } }),
    ]) {
      expect(c.e2eBrowser).toBe(false);
      expect(screenLine(c)).toBeUndefined();
      expect(editableKeys(c)).not.toContain(E2E_BROWSER_KEY);
    }
  });

  it('the edit question explains the download and the later path', async () => {
    const asked: string[] = [];
    const p = {
      confirm: async (q: string) => {
        asked.push(q);
        return true;
      },
    } as unknown as Prompter;
    const c = await editItem(choices({ e2e: SUPPORTED }), E2E_BROWSER_KEY, p, () => {});
    expect(c.e2eBrowser).toBe(true);
    expect(asked[0]).toContain('about 100 MB');
    expect(asked[0]).toContain("the Guildwise app's own folder");
    expect(asked[0]).toContain('the environment check installs it later');
  });
});

// ------------------------------------------------------------------------------------------- runSetup

function machine() {
  const home = mkdtempSync(join(tmpdir(), 'gw-setup-e2e-'));
  const dataRoot = join(home, '.aom-runner');
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(
    join(dataRoot, 'pairings.json'),
    JSON.stringify({
      version: 1,
      pairings: [
        {
          id: 'hq-12345678',
          label: 'devbox',
          dir: '.',
          serverUrl: 'https://hq.example.com',
          workstationId: randomUUID(),
          addedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  writeFileSync(join(dataRoot, 'setup-offers.json'), JSON.stringify({ orgs: [] }));
  const out: string[] = [];
  const exec: Executor = {
    async run(cmd: string) {
      if (cmd === 'git') return { exitCode: 0, stdout: 'git version 2.53.0\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const deps = (over: Partial<SetupDeps> = {}): SetupDeps => ({
    home,
    uid: 990,
    username: 'guildwise-runner',
    platform: 'linux',
    dataRoot,
    prompter: null,
    out: (l) => out.push(l),
    exec,
    skipT12Check: true,
    e2eBrowserStatus: () => SUPPORTED,
    ...over,
  });
  return { home, out, deps, policyText: () => readFileSync(policyPath(home), 'utf8') };
}

const e2eLines = (out: string[]) => out.filter((l) => l.includes('E2E browser'));

describe('setup runs (or skips) the end-to-end test browser install', () => {
  it('accept: installs once through the shared path and prints the result', async () => {
    const m = machine();
    const install = vi.fn(async () => ({
      ok: true,
      detail: 'Playwright 1.65.0 Chromium (rev 1254) in /x/playwright-browsers',
      libs: null,
    }));
    const r = await runSetup(
      m.deps({ installE2eBrowser: install }),
      opts({ yes: true, withPlaywrightBrowser: true }),
    );
    expect(r.exitCode).toBe(0);
    expect(install).toHaveBeenCalledTimes(1);
    expect(e2eLines(m.out)).toEqual([
      '  E2E browser      Playwright 1.65.0 Chromium (rev 1254) in /x/playwright-browsers',
    ]);
  });

  it('decline: nothing is called and the later path is named', async () => {
    const m = machine();
    const install = vi.fn();
    const r = await runSetup(m.deps({ installE2eBrowser: install }), opts({ yes: true }));
    expect(r.exitCode).toBe(0);
    expect(install).not.toHaveBeenCalled();
    expect(e2eLines(m.out)).toEqual([
      '  E2E browser      not installed now (the environment check installs it when a project needs it)',
    ]);
  });

  it('missing libraries: one message with the owner command, exit 0, no package install', async () => {
    const m = machine();
    const install = vi.fn(async () => ({
      ok: true,
      detail: 'ok',
      libs: {
        detail: 'system libraries missing for Chromium: libnss3.so',
        fix: 'Ask the machine owner to run: sudo apt-get install -y libnss3 (Guildwise does not install system packages), then check again.',
      },
    }));
    const r = await runSetup(
      m.deps({ installE2eBrowser: install }),
      opts({ yes: true, withPlaywrightBrowser: true }),
    );
    expect(r.exitCode).toBe(0);
    const text = m.out.join('\n');
    expect(text.split('system libraries missing for Chromium').length - 1).toBe(1);
    expect(e2eLines(m.out)).toEqual([
      '  E2E browser      installed, but it cannot start yet: system libraries missing for Chromium: libnss3.so. Ask the machine owner to run: sudo apt-get install -y libnss3 (Guildwise does not install system packages), then check again.',
    ]);
  });

  it('failure (download, checksum, a throw): one line with the later path, exit 0', async () => {
    for (const install of [
      async () => ({ ok: false, detail: 'checksum mismatch: refused', libs: null }),
      async () => {
        throw new Error('network down');
      },
    ]) {
      const m = machine();
      const r = await runSetup(
        m.deps({ installE2eBrowser: install }),
        opts({ yes: true, withPlaywrightBrowser: true }),
      );
      expect(r.exitCode).toBe(0);
      const lines = e2eLines(m.out);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/E2E browser {6}not installed: (checksum mismatch: refused|network down)\. /);
      expect(lines[0]).toContain('setup --with-playwright-browser');
      expect(lines[0]).toContain('Check again');
    }
  });

  it('the choice is never written to the policy', async () => {
    const a = machine();
    await runSetup(
      a.deps({ installE2eBrowser: async () => ({ ok: true, detail: 'ok', libs: null }) }),
      opts({ yes: true, withPlaywrightBrowser: true }),
    );
    const b = machine();
    await runSetup(b.deps(), opts({ yes: true }));
    const strip = (t: string): Policy => {
      const p = parsePolicy(t) as Policy & Record<string, unknown>;
      return { ...p, runnerUser: { ...p.runnerUser, name: 'x' } } as Policy;
    };
    expect(a.policyText()).not.toMatch(/playwright|e2e/i);
    expect(Object.keys(strip(a.policyText())).sort()).toEqual(Object.keys(strip(b.policyText())).sort());
  });

  it('unsupported platform: no line, nothing installed', async () => {
    const m = machine();
    const install = vi.fn();
    await runSetup(
      m.deps({
        installE2eBrowser: install,
        e2eBrowserStatus: () => ({ supported: false, installed: false }),
      }),
      opts({ yes: true, withPlaywrightBrowser: true }),
    );
    expect(install).not.toHaveBeenCalled();
    expect(e2eLines(m.out)).toEqual([]);
  });

  it('a status probe that throws hides the line instead of failing setup', async () => {
    const m = machine();
    const r = await runSetup(
      m.deps({
        e2eBrowserStatus: () => {
          throw new Error('boom');
        },
      }),
      opts({ yes: true }),
    );
    expect(r.exitCode).toBe(0);
    expect(e2eLines(m.out)).toEqual([]);
  });
});

describe('installE2eBrowserNow (the install behind item 11)', () => {
  const status = () => ({
    supported: true as const,
    version: '1.65.0',
    revision: '1254',
    browserVersion: '158.0.8127.18',
    installed: true,
    browsersPath: '/tc/playwright-browsers',
    executablePath: '/tc/playwright-browsers/chromium_headless_shell-1254/x/chrome-headless-shell',
  });

  it('installs the runner own version (no version passed), then checks the libraries once', async () => {
    const install = vi.fn(async (_o: { version?: string; log: (l: string) => void }) => ({
      ok: true,
      detail: 'installed',
    }));
    const check = vi.fn(async (_o: { version: string }) => null);
    const r = await installE2eBrowserNow(() => {}, install, check as never, status);
    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0]?.[0]).not.toHaveProperty('version');
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]?.[0]).toMatchObject({ version: '1.65.0' });
    expect(r).toEqual({
      ok: true,
      detail: 'Playwright 1.65.0 Chromium (rev 1254) in /tc/playwright-browsers',
      libs: null,
    });
  });

  it('a failed install skips the library check', async () => {
    const check = vi.fn();
    const r = await installE2eBrowserNow(
      () => {},
      async () => ({ ok: false, detail: 'not managed' }),
      check,
      status,
    );
    expect(r).toEqual({ ok: false, detail: 'not managed', libs: null });
    expect(check).not.toHaveBeenCalled();
  });

  it('missing libraries come back as one report', async () => {
    const r = await installE2eBrowserNow(
      () => {},
      async () => ({ ok: true, detail: 'installed' }),
      async () => ({
        stack: 'playwright',
        tool: 'Chromium system libraries',
        status: 'needs_access',
        detail: 'system libraries missing for Chromium: libnss3.so',
        fix: 'Ask the machine owner to run: sudo apt-get install -y libnss3',
      }),
      status,
    );
    expect(r.libs).toEqual({
      detail: 'system libraries missing for Chromium: libnss3.so',
      fix: 'Ask the machine owner to run: sudo apt-get install -y libnss3',
    });
  });
});
