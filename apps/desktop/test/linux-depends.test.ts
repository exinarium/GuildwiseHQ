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

/** The block-style depends: list of a top-level section, or null when the section sets none. */
function depends(yml: string, name: string): string[] | null {
  const body = section(yml, name) as string[];
  const at = body.findIndex((l) => /^\s+depends:\s*$/.test(l));
  if (at < 0) return null;
  const indent = /^(\s+)/.exec(body[at])![1].length;
  const out: string[] = [];
  for (const l of body.slice(at + 1)) {
    const item = /^(\s+)-\s+(.+?)(\s+#.*)?$/.exec(l);
    if (!item || item[1].length <= indent) break;
    out.push(item[2].replace(/^(['"])(.*)\1$/, '$2'));
  }
  return out;
}

/** What the deb and rpm depends lists lack: a default entry or the ALSA library. */
function problems(yml: string): string[] {
  const out: string[] = [];
  for (const [name, wanted] of [
    ['deb', [...DEB_DEFAULTS, DEB_ALSA]],
    ['rpm', [...RPM_DEFAULTS, RPM_ALSA]],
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
    const head = /^([A-Za-z]\w*):/.exec(l);
    if (head) top = head[1];
    const item = /^\s+-\s+(.+?)(\s+#.*)?$/.exec(l);
    return !(top === name && item && item[1].replace(/^(['"])(.*)\1$/, '$2') === entry);
  });
  expect(kept.length).toBe(lines.length - 1);
  return kept.join('\n');
}

describe('the Linux package depends', () => {
  it('keeps every electron-builder default and declares ALSA, for the deb and the rpm', () => {
    expect(problems(YML)).toEqual([]);
    expect(depends(YML, 'deb')).toEqual([...DEB_DEFAULTS, DEB_ALSA]);
    expect(depends(YML, 'rpm')).toEqual([...RPM_DEFAULTS, RPM_ALSA]);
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
