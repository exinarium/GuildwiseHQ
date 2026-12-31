import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without types
import { iconPaths, missingIcons, platformsWithoutIcon } from '../scripts/check-icons.mjs';
// @ts-expect-error: a plain .mjs script without types
import { padForMac } from '../scripts/make-icons.mjs';
import { TRAY_ICON, WINDOW_ICON } from '../src/core/icons.ts';

const DESKTOP = resolve(import.meta.dirname, '..');
const ROOT = resolve(DESKTOP, '../..');
const readText = (p: string): string => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const YML = readText(join(DESKTOP, 'electron-builder.yml'));
type IconPath = { path: string; where: string };

/** Width and height from a PNG's IHDR. */
function pngSize(file: string): [number, number] {
  const b = readFileSync(file);
  expect(b.subarray(1, 4).toString('latin1')).toBe('PNG');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

describe('the icon configuration', () => {
  it('sets an icon for mac, win and linux, and every configured file exists', () => {
    expect(platformsWithoutIcon(YML)).toEqual([]);
    expect(missingIcons(DESKTOP)).toEqual([]);
    const where = (iconPaths(YML) as IconPath[]).map((p) => `${p.where} ${p.path}`);
    expect(where).toEqual(
      expect.arrayContaining([
        'mac.icon build/icon.icns',
        'win.icon build/icon.ico',
        'linux.icon build/icons',
      ]),
    );
  });

  it('reports a platform whose section has no icon', () => {
    const yml = YML.replace(/^ {2}icon: build\/icon\.ico.*\n/m, '');
    expect(platformsWithoutIcon(yml)).toEqual(['win']);
    expect(platformsWithoutIcon(yml.replace(/\n/g, '\r\n'))).toEqual(['win']);
  });

  it('reports every icon file as missing in a folder holding only the config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'icons-'));
    copyFileSync(join(DESKTOP, 'electron-builder.yml'), join(dir, 'electron-builder.yml'));
    expect((missingIcons(dir) as IconPath[]).map((p) => p.path).sort()).toEqual(
      (iconPaths(YML) as IconPath[]).map((p) => p.path).sort(),
    );
  });

  it('reports an icon folder without any NxN.png', () => {
    const dir = mkdtempSync(join(tmpdir(), 'icons-'));
    mkdirSync(join(dir, 'build/icons'), { recursive: true });
    const yml = 'linux:\n  icon: build/icons\n';
    expect(missingIcons(dir, yml)).toEqual([{ path: 'build/icons', where: 'linux.icon' }]);
  });
});

describe('the icon files', () => {
  it('holds the Linux PNG set in every size', () => {
    const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
    expect(readdirSync(join(DESKTOP, 'build/icons')).sort()).toEqual(
      sizes.map((n) => `${n}x${n}.png`).sort(),
    );
    for (const n of sizes) expect(pngSize(join(DESKTOP, `build/icons/${n}x${n}.png`))).toEqual([n, n]);
  });

  it('has a 16 px tray icon and its 32 px @2x file', () => {
    expect(pngSize(join(DESKTOP, 'build/tray.png'))).toEqual([16, 16]);
    expect(pngSize(join(DESKTOP, 'build/tray@2x.png'))).toEqual([32, 32]);
  });

  it('has an icns with the 1024 px entry and an ico with a 256 px entry', () => {
    const icns = readFileSync(join(DESKTOP, 'build/icon.icns'));
    expect(icns.subarray(0, 4).toString('latin1')).toBe('icns');
    expect(icns.includes(Buffer.from('ic10'))).toBe(true);

    const ico = readFileSync(join(DESKTOP, 'build/icon.ico'));
    expect([...ico.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
    const count = ico.readUInt16LE(4);
    const widths = Array.from({ length: count }, (_, i) => ico[6 + i * 16]);
    expect(widths).toContain(0); // 0 means 256
  });

  it('pads only the viewBox of the mark for macOS', () => {
    const svg = readText(join(ROOT, 'apps/web/public/brand/logo-mark.svg'));
    const padded = padForMac(svg);
    expect(padded).toContain('viewBox="-7.767 -7.767 79.534 79.534"');
    expect(padded.replace('viewBox="-7.767 -7.767 79.534 79.534"', 'viewBox="0 0 64 64"')).toBe(svg);
    expect(() => padForMac('<svg viewBox="0 0 32 32"/>')).toThrow(/viewBox/);
  });
});

describe('the runtime icons', () => {
  it('exist and are packed into the app', () => {
    const files = (iconPaths(YML) as IconPath[]).filter((p) => p.where === 'files').map((p) => p.path);
    const tray2x = TRAY_ICON.replace(/\.png$/, '@2x.png');
    for (const p of [WINDOW_ICON, TRAY_ICON, tray2x]) {
      expect(files).toContain(p);
      expect(pngSize(join(DESKTOP, p))[0]).toBeGreaterThan(0);
    }
  });

  it('are what the main process loads for the window and the tray', () => {
    const main = readText(join(DESKTOP, 'src/main/index.ts'));
    expect(main).toContain('icon: appFile(WINDOW_ICON)');
    expect(main).toContain('nativeImage.createFromPath(appFile(TRAY_ICON))');
    expect(main).toContain("join(__dirname, '../..', p)");
    expect(main).not.toContain('../../build/tray.png');
  });
});

describe('the Linux window and its desktop entry', () => {
  it('share one class, so the dock shows the entry icon for the window', () => {
    // Electron takes the window's WM_CLASS / Wayland app_id from package.json desktopName (without .desktop);
    // electron-builder writes the same value as StartupWMClass and names the entry after linux.executableName.
    const pkg = JSON.parse(readText(join(DESKTOP, 'package.json'))) as { desktopName?: string };
    const executable = YML.match(/^linux:\n(?: {2}.*\n)*? {2}executableName: (\S+)/m)?.[1];
    expect(executable).toBe('guildwise');
    expect(pkg.desktopName).toBe(`${executable}.desktop`);
  });
});

describe('the CI desktop packaging step', () => {
  it('checks the icon files and fails on the missing-icon warning', () => {
    const ci = readText(join(ROOT, '.github/workflows/ci.yml'));
    const start = ci.indexOf('- name: Build and package (unsigned)');
    expect(start).toBeGreaterThan(0);
    const step = ci.slice(start, ci.indexOf('- name:', start + 10));
    expect(step).toContain('shell: bash');
    expect(step).toContain('set -euo pipefail');
    expect(step).toContain('node apps/desktop/scripts/check-icons.mjs');
    expect(step).toMatch(/package 2>&1 \| tee /);
    expect(step).toContain("grep -Eq 'application icon is not set|default Electron icon'");
  });
});
