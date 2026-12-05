import { describe, expect, it } from 'vitest';
import { pdfStatusText } from '../src/storage/pdf.ts';

describe('what doctor and `pdf-renderer status` say about the PDF renderer', () => {
  it('ready names the shared verified copy', () => {
    expect(
      pdfStatusText({
        ready: true,
        executablePath: '/tc/playwright-browsers/x',
        browsersPath: '/tc/playwright-browsers',
        browserVersion: '158.0.8127.18',
      }),
    ).toBe('ready (Chrome Headless Shell 158.0.8127.18, shared verified copy in /tc/playwright-browsers)');
  });

  it('unpinned says there is no verified Chromium and that PDF copies stay off', () => {
    const t = pdfStatusText({
      ready: false,
      reason: 'unpinned',
      detail: 'no verified Chromium for this platform (linux-x64)',
    });
    expect(t).toContain('no verified Chromium for this platform (linux-x64)');
    expect(t).toContain('PDF copies of form answers stay off');
  });

  it('missing points at pdf-renderer install, never at playwright install', () => {
    const t = pdfStatusText({ ready: false, reason: 'missing', detail: 'x' });
    expect(t).toContain('pdf-renderer install');
    expect(t).not.toContain('playwright install');
  });
});
