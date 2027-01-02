import { describe, expect, it } from 'vitest';
import { renderBash, renderPowerShell } from '../src/installer/render.ts';
import { shParams } from './helpers/installer-sh.ts';

/** The installers send people to the one Computers page (Settings > Computers), never to the old /workstations address. */
const scripts = {
  linux: renderBash('linux', shParams),
  macos: renderBash('macos', shParams),
  windows: renderPowerShell({
    ...shParams,
    scriptUrl: 'https://hq.example.com/install/windows.ps1',
    linuxScriptUrl: 'https://hq.example.com/install/linux.sh',
  }),
};

describe('installer links to the Computers page', () => {
  for (const [os, text] of Object.entries(scripts)) {
    it(`${os}: no page link to /workstations`, () => {
      expect(text).not.toMatch(/(ServerUrl|SERVER_URL\}?)\/workstations\b/);
    });
  }

  it('windows: the closing lines open Settings > Computers', () => {
    expect(scripts.windows).toContain(
      'Open $ServerUrl/settings/computers to see this PC, then hire an agent onto it.',
    );
    expect(scripts.windows).toContain('Open $ServerUrl/settings/computers and meet your office agent.');
    expect(scripts.windows).toContain('Add another computer or a server on $ServerUrl/settings/computers.');
  });
});
