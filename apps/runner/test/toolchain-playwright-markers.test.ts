import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A pinned linux-x64 build whose digest is that of a tiny stored zip built here, so the real verified installer runs
// (checksum, unzip, markers, rename) without a network. The shipped digests are checked in toolchain-playwright-pins.test.ts.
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
import { realExecutor } from '../src/toolchain/exec.ts';
import { keepingToolPin } from '../src/toolchain/extras.ts';
import {
  chromiumMarkersIncomplete,
  completeChromiumMarkers,
  installPlaywrightChromium,
  PLAYWRIGHT_DEPS_MARKER,
  PLAYWRIGHT_MARKERS,
  playwrightBrowsersPath,
} from '../src/toolchain/playwright.ts';
import { createUserInstaller, toolchainsRoot, type UserInstaller } from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const VERSION = '1.65.0';
const REV = '1254';
const FOLDER = `chromium_headless_shell-${REV}`;

describe('Playwright browser markers', () => {
  it('names both files Playwright writes into the browser folder', () => {
    expect(PLAYWRIGHT_DEPS_MARKER).toBe('DEPENDENCIES_VALIDATED');
    expect([...PLAYWRIGHT_MARKERS]).toEqual(['INSTALLATION_COMPLETE', 'DEPENDENCIES_VALIDATED']);
  });

  it('fills in the missing marker of a complete install only', () => {
    const bp = tmp('aom-pwm-');
    const dir = join(bp, FOLDER);
    // no folder, and a folder without INSTALLATION_COMPLETE (half an install): nothing is written
    expect(completeChromiumMarkers(bp, REV)).toEqual([]);
    expect(chromiumMarkersIncomplete(bp, REV)).toBe(false);
    mkdirSync(dir, { recursive: true });
    expect(completeChromiumMarkers(bp, REV)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    // as runner 1.10.3 left it
    writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
    expect(chromiumMarkersIncomplete(bp, REV)).toBe(true);
    expect(completeChromiumMarkers(bp, REV)).toEqual(['DEPENDENCIES_VALIDATED']);
    expect(readFileSync(join(dir, 'DEPENDENCIES_VALIDATED'), 'utf8')).toBe('');
    expect(chromiumMarkersIncomplete(bp, REV)).toBe(false);
    // a second call writes nothing
    expect(completeChromiumMarkers(bp, REV)).toEqual([]);
  });

  it('never overwrites an existing marker, and leaves a link of that name alone', () => {
    const bp = tmp('aom-pwm-');
    const dir = join(bp, FOLDER);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
    writeFileSync(join(dir, 'DEPENDENCIES_VALIDATED'), 'kept');
    expect(completeChromiumMarkers(bp, REV)).toEqual([]);
    expect(readFileSync(join(dir, 'DEPENDENCIES_VALIDATED'), 'utf8')).toBe('kept');

    rmSync(join(dir, 'DEPENDENCIES_VALIDATED'));
    const outside = join(tmp('aom-pwm-out-'), 'target');
    symlinkSync(outside, join(dir, 'DEPENDENCIES_VALIDATED'));
    expect(chromiumMarkersIncomplete(bp, REV)).toBe(false);
    expect(completeChromiumMarkers(bp, REV)).toEqual([]);
    expect(existsSync(outside)).toBe(false);
  });

  it('writes the marker with the same mode as the installer does', () => {
    const bp = tmp('aom-pwm-');
    const dir = join(bp, FOLDER);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
    completeChromiumMarkers(bp, REV);
    expect(statSync(join(dir, 'DEPENDENCIES_VALIDATED')).mode).toBe(
      statSync(join(dir, 'INSTALLATION_COMPLETE')).mode,
    );
  });
});

describe.skipIf(process.platform !== 'linux')(
  'installing Playwright Chromium keeps the tool folder pin',
  () => {
    // the tool folder pin is written by the runner process, never from an agent session: these tests act as the runner
    beforeEach(() => {
      vi.stubEnv('AOM_SHIFT_TOKEN', '');
      vi.stubEnv('AOM_SHIFT_ID', '');
    });
    afterEach(() => vi.unstubAllEnvs());

    function world(download?: (url: string, dest: string) => Promise<void>) {
      const policyDir = tmp('aom-pwm-policy-');
      ensurePolicyKey(policyDir);
      const home = realpathSync(tmp('aom-pwm-home-'));
      const tc = toolchainsRoot(home);
      mkdirSync(join(tc, 'bin'), { recursive: true });
      writeFileSync(join(tc, 'bin', 'tool'), '#!/bin/sh\n', { mode: 0o755 });
      const downloads: string[] = [];
      const installer: UserInstaller = createUserInstaller({
        home: () => home,
        accountHome: () => home,
        uid: () => process.getuid?.() ?? 1000,
        platform: 'linux',
        arch: 'x64',
        exec: realExecutor,
        fetchText: async () => {
          throw new Error('no network');
        },
        download:
          download ??
          (async (url: string, dest: string) => {
            downloads.push(url);
            writeFileSync(dest, pinned.zip);
          }),
      });
      const pins = () =>
        new TreePins(policyDir, () => {}, { toolchainsRoot: tc, racyMs: 0, memoryCache: true });
      const log: string[] = [];
      const install = () =>
        keepingToolPin(
          policyDir,
          () =>
            installPlaywrightChromium({
              version: VERSION,
              installer,
              root: tc,
              platform: 'linux',
              arch: 'x64',
              log: (l) => log.push(l),
            }),
          tc,
          (l) => log.push(l),
        );
      const dir = join(playwrightBrowsersPath(tc), FOLDER);
      // the folder as the owner trusted it before the install
      pins().pin([tc]);
      return { policyDir, tc, dir, downloads, pins, install, log };
    }

    const verdict = (w: ReturnType<typeof world>) => {
      const p = w.pins();
      const now = p.fullHash(w.tc);
      const want = p.read().roots[w.tc];
      return now.kind === 'ok' && now.hash === want ? 'ok' : 'changed';
    };

    it('a fresh install writes both markers before the pin, and the pin covers the installed tree', async () => {
      const w = world();
      const before = w.pins().read().roots[w.tc];
      const r = await w.install();
      expect(r.ok).toBe(true);
      expect(w.downloads).toHaveLength(1);
      expect(existsSync(join(w.dir, 'INSTALLATION_COMPLETE'))).toBe(true);
      expect(existsSync(join(w.dir, 'DEPENDENCIES_VALIDATED'))).toBe(true);
      const after = w.pins().read().roots[w.tc];
      expect(after).not.toBe(before);
      expect(verdict(w)).toBe('ok');

      // Playwright's launch-time host check rewrites the marker (empty) and a month later again: the tree is unchanged
      writeFileSync(join(w.dir, 'DEPENDENCIES_VALIDATED'), '');
      const old = new Date(Date.now() - 31 * 24 * 3600_000);
      utimesSync(join(w.dir, 'DEPENDENCIES_VALIDATED'), old, old);
      expect(verdict(w)).toBe('ok');
    });

    it('an install made before the marker existed is filled in, with no download, and pinned', async () => {
      const w = world();
      mkdirSync(join(w.dir, 'chrome-headless-shell-linux64'), { recursive: true });
      writeFileSync(join(w.dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'), '#!shell', {
        mode: 0o755,
      });
      writeFileSync(join(w.dir, 'INSTALLATION_COMPLETE'), '');
      w.pins().pin([w.tc]);
      const before = w.pins().read().roots[w.tc];
      const r = await w.install();
      expect(r.ok).toBe(true);
      expect(w.downloads).toEqual([]);
      expect(existsSync(join(w.dir, 'DEPENDENCIES_VALIDATED'))).toBe(true);
      expect(w.pins().read().roots[w.tc]).not.toBe(before);
      expect(verdict(w)).toBe('ok');
    });

    it('a change nobody installed is still flagged after the install', async () => {
      const changes: Array<(dir: string) => void> = [
        (d) => writeFileSync(join(d, 'chrome-headless-shell-linux64', 'extra'), 'x'),
        (d) => rmSync(join(d, 'DEPENDENCIES_VALIDATED')),
        (d) => writeFileSync(join(d, 'DEPENDENCIES_VALIDATED'), 'x'),
        (d) => writeFileSync(join(d, 'INSTALLATION_COMPLETE'), 'x'),
        (d) => writeFileSync(join(d, 'SOMETHING_ELSE'), ''),
      ];
      for (const change of changes) {
        const w = world();
        expect((await w.install()).ok).toBe(true);
        expect(verdict(w)).toBe('ok');
        change(w.dir);
        expect(verdict(w)).toBe('changed');
        expect(w.pins().status(w.tc).state).toBe('changed');
      }
    });

    it('a folder that changed before the install is not pinned (unchanged behaviour)', async () => {
      const w = world();
      writeFileSync(join(w.tc, 'bin', 'foreign'), 'x');
      const before = w.pins().read().roots[w.tc];
      expect((await w.install()).ok).toBe(true);
      expect(w.pins().read().roots[w.tc]).toBe(before);
      expect(verdict(w)).toBe('changed');
      expect(w.log.join('\n')).toMatch(/changed before this install/);
    });

    it('a failed download or a digest mismatch leaves the folder and the pin as they were', async () => {
      const failing = [
        async () => {
          throw new Error('connection reset');
        },
        async (_url: string, dest: string) => writeFileSync(dest, Buffer.from('not the pinned zip')),
      ];
      for (const download of failing) {
        const w = world(download);
        const before = w.pins().read().roots[w.tc];
        const r = await w.install();
        expect(r.ok).toBe(false);
        expect(existsSync(w.dir)).toBe(false);
        expect(w.pins().read().roots[w.tc]).toBe(before);
        expect(verdict(w)).toBe('ok');
      }
    });
  },
);
