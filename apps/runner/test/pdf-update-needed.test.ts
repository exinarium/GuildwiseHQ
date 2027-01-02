import { describe, expect, it } from 'vitest';
import { PDF_UPDATE_NEEDED, pdfPlatformUnsupported, resolveRunnerBrowser } from '../src/browser/status.ts';
import { pdfRepairable } from '../src/storage/pdf.ts';
import { tmp } from './helpers.ts';

const PLAIN = /playwright|chromium|checksum|@|downgrade|install|\d+\.\d+/i;

describe('the PDF renderer when a Guildwise update is needed', () => {
  it.each([
    ['version', PDF_UPDATE_NEEDED],
    ['platform', pdfPlatformUnsupported(`${process.platform}-${process.arch}`)],
  ] as const)('cause %s: plain sentence, internal reason kept apart, not repairable', (cause, sentence) => {
    const b = resolveRunnerBrowser({
      toolchainsRoot: tmp(),
      locate: () => ({
        supported: false,
        cause,
        reason: 'playwright-core 1.66.1 has no pinned Chromium build',
      }),
    });
    expect(b).toMatchObject({ ready: false, reason: 'unpinned', detail: sentence });
    if (b.ready) throw new Error('unreachable');
    expect(b.detail).toContain('until Guildwise is updated');
    expect(b.detail.replace(/\((linux|darwin|win32)-\w+\)/, '')).not.toMatch(PLAIN);
    expect(b.internal).toContain('1.66.1');
    expect(pdfRepairable(b)).toBe(false);
  });

  it('only a missing browser is repairable', () => {
    expect(pdfRepairable({ ready: false, reason: 'missing', detail: 'x' })).toBe(true);
    expect(pdfRepairable({ ready: false, reason: 'untrusted', detail: 'x' })).toBe(false);
    expect(pdfRepairable({ ready: false, reason: 'unpinned', detail: 'x' })).toBe(false);
    expect(pdfRepairable({ ready: true, executablePath: '/x', browsersPath: '/y' })).toBe(false);
  });
});
