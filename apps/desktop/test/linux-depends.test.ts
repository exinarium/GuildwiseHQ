import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without types
import { section } from '../scripts/check-icons.mjs';

const DESKTOP = resolve(import.meta.dirname, '..');
const YML = readFileSync(join(DESKTOP, 'electron-builder.yml'), 'utf8');

// electron-builder's own lists (app-builder-lib FpmTarget.js); an own depends list replaces them, so each must stay.
const DEB_DEFAULTS = [
  'libgtk-3-0',
  'libnotify4',
  'libnss3',
  'libxss1',
  'libxtst6',
  'xdg-utils',
  'libatspi2.0-0',
  'libuuid1',
  'libsecret-1-0',
];
const RPM_DEFAULTS = [
  'gtk3',
  'libnotify',
  'nss',
  'libXScrnSaver',
  '(libXtst or libXtst6)',
  'xdg-utils',
  'at-spi2-core',
  '(libuuid or libuuid1)',
];
// Electron links libasound.so.2: without it a trimmed system installs the package and the app does not start.
const DEB_ALSA = 'libasound2t64 | libasound2';
const RPM_ALSA = 'libasound.so.2()(64bit)';
// Electron links libgbm.so.1 too, and no default pulls it in (ldd: not found on clean Ubuntu 22.04 and Debian 12).
const DEB_GBM = 'libgbm1';
const RPM_GBM = 'libgbm.so.1()(64bit)';
const DEB_WANTED = [...DEB_DEFAULTS, DEB_ALSA, DEB_GBM];
const RPM_WANTED = [...RPM_DEFAULTS, RPM_ALSA, RPM_GBM];

/** A list item line as [indent, value without quotes and trailing comment], or null. */
function listItem(line: string): [number, string] | null {
  const m = /^(\s+)-\s+(.+?)(\s+#.*)?$/.exec(line);
  return m?.[1] && m[2] ? [m[1].length, m[2].replace(/^(['"])(.*)\1$/, '$2')] : null;
}

/** The block-style depends: list of a top-level section, or null when the section sets none. */
function depends(yml: string, name: string): string[] | null {
  const body = section(yml, name) as string[];
  const at = body.findIndex((l) => /^\s+depends:\s*$/.test(l));
  if (at < 0) return null;
  const indent = (body[at] ?? '').search(/\S/);
  const out: string[] = [];
  for (const l of body.slice(at + 1)) {
    const item = listItem(l);
    if (!item || item[0] <= indent) break;
    out.push(item[1]);
  }
  return out;
}

/** What the deb and rpm depends lists lack: a default entry, the ALSA library or libgbm. */
function problems(yml: string): string[] {
  const out: string[] = [];
  for (const [name, wanted] of [
    ['deb', DEB_WANTED],
    ['rpm', RPM_WANTED],
  ] as const) {
    const list = depends(yml, name);
    if (!list) out.push(`${name} sets no depends`);
    else for (const w of wanted) if (!list.includes(w)) out.push(`${name} depends lacks ${w}`);
  }
  return out;
}

/** The configuration with one depends item of one section removed (exactly one line). */
function without(yml: string, name: string, entry: string): string {
  const lines = yml.split(/\r?\n/);
  let top = '';
  const kept = lines.filter((l) => {
    const head = /^([A-Za-z]\w*):/.exec(l)?.[1];
    if (head) top = head;
    return !(top === name && listItem(l)?.[1] === entry);
  });
  expect(kept.length).toBe(lines.length - 1);
  return kept.join('\n');
}

describe('the Linux package depends', () => {
  it('keeps every electron-builder default and declares ALSA and gbm, for the deb and the rpm', () => {
    expect(problems(YML)).toEqual([]);
    expect(depends(YML, 'deb')).toEqual(DEB_WANTED);
    expect(depends(YML, 'rpm')).toEqual(RPM_WANTED);
  });

  it('reads the list the same with Windows line endings', () => {
    expect(problems(YML.replace(/\r?\n/g, '\r\n'))).toEqual([]);
  });

  it('fails when the deb ALSA entry is removed', () => {
    expect(problems(without(YML, 'deb', DEB_ALSA))).toEqual([`deb depends lacks ${DEB_ALSA}`]);
  });

  it('fails when the rpm ALSA entry is removed', () => {
    expect(problems(without(YML, 'rpm', RPM_ALSA))).toEqual([`rpm depends lacks ${RPM_ALSA}`]);
  });

  it('fails when the deb gbm entry is removed', () => {
    expect(problems(without(YML, 'deb', DEB_GBM))).toEqual([`deb depends lacks ${DEB_GBM}`]);
  });

  it('fails when the rpm gbm entry is removed', () => {
    expect(problems(without(YML, 'rpm', RPM_GBM))).toEqual([`rpm depends lacks ${RPM_GBM}`]);
  });

  it.each(DEB_DEFAULTS)('fails when the deb default %s is dropped', (entry) => {
    expect(problems(without(YML, 'deb', entry))).toEqual([`deb depends lacks ${entry}`]);
  });

  it.each(RPM_DEFAULTS)('fails when the rpm default %s is dropped', (entry) => {
    expect(problems(without(YML, 'rpm', entry))).toEqual([`rpm depends lacks ${entry}`]);
  });

  it('fails when a section sets no depends', () => {
    expect(problems(YML.replace(/^deb:[\s\S]*?(?=^\S)/m, 'deb:\n  packageName: guildwise\n'))).toEqual([
      'deb sets no depends',
    ]);
  });
});
