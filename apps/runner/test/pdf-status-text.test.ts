import { describe, expect, it } from 'vitest';
import { PDF_UPDATE_NEEDED } from '../src/browser/status.ts';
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

  it('unpinned passes the plain update-needed sentence through', () => {
    const t = pdfStatusText({ ready: false, reason: 'unpinned', detail: PDF_UPDATE_NEEDED });
    expect(t).toBe(PDF_UPDATE_NEEDED);
  });

  it('missing points at pdf-renderer install, never at playwright install', () => {
    const t = pdfStatusText({ ready: false, reason: 'missing', detail: 'x' });
    expect(t).toContain('pdf-renderer install');
    expect(t).not.toContain('playwright install');
  });
});
