import { describe, expect, it } from 'vitest';
import { PLAYWRIGHT_CHROMIUM } from '../src/toolchain/pins.ts';
import { chromiumBuildFor } from '../src/toolchain/playwright.ts';

// the table as the runner ships it (no mock): a pin must never be a placeholder
describe('the shipped Playwright Chromium pins', () => {
  const files = Object.entries(PLAYWRIGHT_CHROMIUM.builds).flatMap(([rev, b]) =>
    Object.entries(b.files).map(([platform, f]) => ({ rev, platform, ...f })),
  );

  it('every pinned file carries a 64-hex sha256', () => {
    for (const f of files) {
      expect(f.sha256, `${f.rev} ${f.platform}`).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('every pinned file names its zip and folder', () => {
    for (const f of files) {
      expect(f.path, `${f.rev} ${f.platform}`).toMatch(/\.zip$/);
      expect(f.dir, `${f.rev} ${f.platform}`).not.toBe('');
    }
  });

  it('every mapped version points at a known build', () => {
    for (const rev of Object.values(PLAYWRIGHT_CHROMIUM.versions)) {
      expect(PLAYWRIGHT_CHROMIUM.builds[rev]).toBeTruthy();
    }
  });

  it('a platform without a pinned file is reported as not managed and nothing is downloaded', () => {
    for (const [platform, arch] of [
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['darwin', 'x64'],
      ['darwin', 'arm64'],
    ] as const) {
      const pinned = files.some((f) => f.platform === `${platform}-${arch}`);
      const b = chromiumBuildFor('1.65.0', platform, arch);
      if (pinned) expect(b).toMatchObject({ ok: true });
      else expect(b).toMatchObject({ ok: false, reason: 'platform' });
    }
  });
});
