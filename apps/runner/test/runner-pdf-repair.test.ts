import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A pinned linux-x64 build whose digest is that of a tiny stored zip built here, so the real verified installer runs
// (checksum, unzip, marker, rename) without a network. The shipped digests are checked in toolchain-playwright-pins.test.ts.
const pinned = vi.hoisted(() => {
  const { crc32 } = process.getBuiltinModule('node:zlib') as typeof import('node:zlib');
  const { createHash } = process.getBuiltinModule('node:crypto') as typeof import('node:crypto');
  const name = Buffer.from('chrome-headless-shell-linux64/chrome-headless-shell');
  const data = Buffer.from('#!shell');
  const crc = crc32(data);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(0x21, 12);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(data.length, 18);
  lh.writeUInt32LE(data.length, 22);
  lh.writeUInt16LE(name.length, 26);
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(0x031e, 4);
  ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(0x21, 14);
  ch.writeUInt32LE(crc, 16);
  ch.writeUInt32LE(data.length, 20);
  ch.writeUInt32LE(data.length, 24);
  ch.writeUInt16LE(name.length, 28);
  ch.writeUInt32LE((0o100755 << 16) >>> 0, 38);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(ch.length + name.length, 12);
  end.writeUInt32LE(lh.length + name.length + data.length, 16);
  const zip = Buffer.concat([lh, name, data, ch, name, end]);
  return { zip, sha256: createHash('sha256').update(zip).digest('hex') };
});

vi.mock('../src/toolchain/pins.ts', async (orig) => {
  const real = await orig<typeof import('../src/toolchain/pins.ts')>();
  const files = {
    'linux-x64': {
      path: 'linux64/chrome-headless-shell-linux64.zip',
      dir: 'chrome-headless-shell-linux64',
      sha256: pinned.sha256,
    },
  };
  const builds = Object.fromEntries(
    Object.entries(real.PLAYWRIGHT_CHROMIUM.builds).map(([rev, b]) => [rev, { ...b, files }]),
  );
  return { ...real, PLAYWRIGHT_CHROMIUM: { ...real.PLAYWRIGHT_CHROMIUM, builds } };
});

import { TreePins } from '../src/box/tool-box.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import type { PdfRenderer, PdfStatus } from '../src/storage/pdf.ts';
import { resetEnsureLockForTests, withEnsureLock } from '../src/toolchain/ensure-lock.ts';
import { type ExecResult, type Executor, realExecutor } from '../src/toolchain/exec.ts';
import { runnerChromiumStatus } from '../src/toolchain/playwright.ts';
import { toolchainsRoot } from '../src/toolchain/user-install.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, tmp } from './helpers.ts';

cleanupTmp();

const NOT_READY: PdfStatus = { ready: false, reason: 'missing', detail: 'missing' };
const fake = (st: PdfStatus) => {
  const calls = { status: 0 };
  const pdf: PdfRenderer = {
    render: async () => Buffer.from('x'),
    status: async () => {
      calls.status++;
      return st;
    },
    close: async () => undefined,
  };
  return { pdf, calls };
};
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  resetEnsureLockForTests();
});

describe('PDF renderer repair at runner start (seams)', () => {
  it('makes no status or ensure call by default under tests', async () => {
    const { pdf, calls } = fake(NOT_READY);
    const ensure = vi.fn(async () => ({ status: 'installed' }));
    h = await startHarness({}, { pdfRenderer: pdf, pdfBrowserEnsure: ensure });
    expect(calls.status).toBe(0);
    expect(ensure).not.toHaveBeenCalled();
  });

  it('ensures the verified browser once when it is missing and pdfRepair is on', async () => {
    const { pdf } = fake(NOT_READY);
    const ensure = vi.fn(async () => ({ status: 'installed' }));
    h = await startHarness({}, { pdfRenderer: pdf, pdfRepair: true, pdfBrowserEnsure: ensure });
    await settle();
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the browser is ready', async () => {
    const { pdf, calls } = fake({ ready: true, executablePath: '/x', browsersPath: '/y' });
    const ensure = vi.fn(async () => ({ status: 'installed' }));
    h = await startHarness({}, { pdfRenderer: pdf, pdfRepair: true, pdfBrowserEnsure: ensure });
    await settle();
    expect(calls.status).toBe(1);
    expect(ensure).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux' || process.arch !== 'x64')(
    'a ready browser without DEPENDENCIES_VALIDATED is completed through the same ensure, once',
    async () => {
      const tc = tmp('aom-pdfrep-tc-');
      const c = runnerChromiumStatus({ root: tc });
      if (!c.supported) throw new Error(c.reason);
      const dir = join(c.browsersPath, `chromium_headless_shell-${c.revision}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
      const { pdf } = fake({ ready: true, executablePath: '/x', browsersPath: c.browsersPath });
      const ensure = vi.fn(async () => {
        writeFileSync(join(dir, 'DEPENDENCIES_VALIDATED'), '');
        return { status: 'ok' };
      });
      h = await startHarness(
        {},
        { pdfRenderer: pdf, pdfRepair: true, pdfBrowserEnsure: ensure, toolchainsRoot: tc },
      );
      await settle();
      expect(ensure).toHaveBeenCalledTimes(1);
      // complete now: a later start leaves it alone
      const runner = h.runner as unknown as {
        repairPdfRenderer(): void;
        pdfRepairRun?: { done: Promise<void> };
      };
      runner.repairPdfRenderer();
      await runner.pdfRepairRun?.done;
      expect(ensure).toHaveBeenCalledTimes(1);
    },
  );

  it('does nothing on an unpinned platform or while the tool folder is untrusted: no download', async () => {
    for (const reason of ['unpinned', 'untrusted'] as const) {
      const { pdf } = fake({ ready: false, reason, detail: 'no verified Chromium for this platform (x-y)' });
      const ensure = vi.fn(async () => ({ status: 'installed' }));
      h = await startHarness({}, { pdfRenderer: pdf, pdfRepair: true, pdfBrowserEnsure: ensure });
      await settle();
      expect(ensure).not.toHaveBeenCalled();
      await h.stop();
      h = undefined;
    }
  });

  it('stop returns within the grace while an install is still running, and starts none afterwards', async () => {
    const { pdf } = fake(NOT_READY);
    let release!: () => void;
    const ensure = vi.fn(
      () => new Promise<{ status: string }>((r) => (release = () => r({ status: 'installed' }))),
    );
    h = await startHarness(
      {},
      { pdfRenderer: pdf, pdfRepair: true, pdfBrowserEnsure: ensure, exitGraceMs: 100 },
    );
    for (let i = 0; i < 100 && ensure.mock.calls.length === 0; i++) await settle(10);
    const t0 = Date.now();
    await h.runner.stop();
    expect(Date.now() - t0).toBeLessThan(5_000);
    release();
    await h.server.close();
    h = undefined;
  });
});

type Hook = (cmd: string, args: string[]) => ExecResult | undefined;
/** git, test, tar and unzip run for real; the box is unwrapped; the rest is "not found". */
function machine(): Executor & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async run(cmd, args, o): Promise<ExecResult> {
      if (cmd === 'git') return realExecutor.run(cmd, args, o);
      let c = cmd;
      let a = args;
      if (cmd === 'bwrap') {
        const i = args.indexOf('--');
        c = args[i + 1] ?? '';
        a = args.slice(i + 2);
      }
      calls.push([c, ...a].join(' '));
      if (['/usr/bin/test', '/usr/bin/tar', '/usr/bin/unzip'].includes(c)) return realExecutor.run(c, a, o);
      return { exitCode: 127, stdout: '', stderr: 'not found' };
    },
  };
}

describe.skipIf(process.platform !== 'linux' || process.arch !== 'x64')(
  'PDF renderer repair through the ensure lock and the tool folder pin',
  () => {
    // the tool folder pin is written by the runner process, never from an agent session: these tests act as the runner
    beforeEach(() => {
      vi.stubEnv('AOM_SHIFT_TOKEN', '');
      vi.stubEnv('AOM_SHIFT_ID', '');
    });
    afterEach(() => vi.unstubAllEnvs());

    async function world(o: { failDownload?: boolean } = {}) {
      const policyDir = tmp('aom-pdfrep-policy-');
      ensurePolicyKey(policyDir);
      const home = tmp('aom-pdfrep-home-');
      const tc = toolchainsRoot(home);
      vi.stubEnv('HOME', home);
      mkdirSync(join(tc, 'bin'), { recursive: true });
      writeFileSync(join(tc, 'bin', 'tool'), '#!/bin/sh\n', { mode: 0o755 });
      const downloads: string[] = [];
      const m = machine();
      h = await startHarness(
        {},
        {
          executor: m,
          platform: 'linux',
          policyDir,
          toolchainsRoot: tc,
          userInstallDeps: {
            home: () => home,
            accountHome: () => home,
            download: async (url: string, dest: string) => {
              if (o.failDownload) throw new Error('connection reset');
              downloads.push(url);
              writeFileSync(dest, pinned.zip);
            },
          },
        },
        makeRepo(),
      );
      const until = Date.now() + 10_000;
      while (!new TreePins(policyDir).read().roots[tc] && Date.now() < until) await settle(20);
      const runner = h.runner as unknown as {
        repairPdfRenderer(): void;
        pdfRepairRun?: { done: Promise<void> };
      };
      const repair = async () => {
        runner.repairPdfRenderer();
        return runner.pdfRepairRun?.done as Promise<void>;
      };
      const marker = join(tc, 'playwright-browsers', 'chromium_headless_shell-1254', 'INSTALLATION_COMPLETE');
      const deps = join(dirname(marker), 'DEPENDENCIES_VALIDATED');
      /** The tool folder's verdict, as the runner's check computes it (TreePins with the runner's tool folder). */
      const status = () => {
        const p = new TreePins(policyDir, () => {}, { toolchainsRoot: tc, racyMs: 0, memoryCache: true });
        const now = p.fullHash(tc);
        return now.kind === 'ok' && now.hash === p.read().roots[tc] ? 'ok' : 'changed';
      };
      return { policyDir, tc, downloads, m, repair, marker, deps, status };
    }

    it('waits for the ensure lock, then downloads once into the shared cache and pins the folder', async () => {
      const w = await world();
      let release!: () => void;
      const busy = withEnsureLock(() => new Promise<void>((r) => (release = r)));
      const done = w.repair();
      await settle(300);
      expect(w.downloads).toEqual([]);
      expect(w.m.calls.filter((c) => c.includes('INSTALLATION_COMPLETE'))).toEqual([]);
      release();
      await busy;
      await done;
      expect(w.downloads).toHaveLength(1);
      expect(w.downloads[0]).toContain('cdn.playwright.dev');
      expect(existsSync(w.marker)).toBe(true);
      expect(new TreePins(w.policyDir).read().roots[w.tc]).toBeDefined();
    });

    it('after the repair the tool folder check is clean: both markers are pinned with the browser', async () => {
      const w = await world();
      const pinBefore = new TreePins(w.policyDir).read().roots[w.tc];
      await w.repair();
      expect(w.downloads).toHaveLength(1);
      expect(existsSync(w.marker)).toBe(true);
      expect(existsSync(w.deps)).toBe(true);
      expect(new TreePins(w.policyDir).read().roots[w.tc]).not.toBe(pinBefore);
      expect(w.status()).toBe('ok');
      // Playwright's launch-time host check rewrites its marker (empty), and again 30 days later: still clean
      writeFileSync(w.deps, '');
      const old = new Date(Date.now() - 31 * 24 * 3600_000);
      utimesSync(w.deps, old, old);
      expect(w.status()).toBe('ok');
    });

    it('a browser installed without DEPENDENCIES_VALIDATED is completed and pinned, with no download', async () => {
      const w = await world();
      const dir = dirname(w.marker);
      mkdirSync(join(dir, 'chrome-headless-shell-linux64'), { recursive: true });
      writeFileSync(join(dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'), '#!shell', {
        mode: 0o755,
      });
      writeFileSync(w.marker, '');
      new TreePins(w.policyDir, () => {}, { toolchainsRoot: w.tc }).pin([w.tc]);
      const pinBefore = new TreePins(w.policyDir).read().roots[w.tc];
      await w.repair();
      expect(w.downloads).toEqual([]);
      expect(existsSync(w.deps)).toBe(true);
      expect(new TreePins(w.policyDir).read().roots[w.tc]).not.toBe(pinBefore);
      expect(w.status()).toBe('ok');
    });

    it('a hand-made change in the browser folder is still flagged after the repair', async () => {
      const w = await world();
      await w.repair();
      expect(w.status()).toBe('ok');
      writeFileSync(join(dirname(w.marker), 'chrome-headless-shell-linux64', 'extra'), 'x');
      expect(w.status()).toBe('changed');
    });

    it('a failed download leaves the pin and the folder as they were', async () => {
      const w = await world({ failDownload: true });
      const pinBefore = new TreePins(w.policyDir).read().roots[w.tc];
      await w.repair();
      expect(existsSync(dirname(w.marker))).toBe(false);
      expect(new TreePins(w.policyDir).read().roots[w.tc]).toBe(pinBefore);
      expect(w.status()).toBe('ok');
    });

    it('two repairs at once download once', async () => {
      const w = await world();
      const a = w.repair();
      const b = w.repair();
      await Promise.all([a, b]);
      expect(w.downloads).toHaveLength(1);
      expect(existsSync(w.marker)).toBe(true);
      // and a later repair finds the verified copy and does nothing
      await w.repair();
      expect(w.downloads).toHaveLength(1);
    });
  },
);
