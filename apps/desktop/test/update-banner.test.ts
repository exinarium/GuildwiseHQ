import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { UpdateView } from '../src/core/update/updater.ts';
import { updateWords, WORDS } from '../src/core/words.ts';
import { appliedDate, type Bridge, UpdateBanner } from '../src/renderer/App.tsx';

const bridge = (): Bridge & { update: ReturnType<typeof vi.fn> } =>
  ({ update: vi.fn(async () => undefined) }) as unknown as Bridge & { update: ReturnType<typeof vi.fn> };

const html = (view: UpdateView, os: 'win32' | 'darwin' | 'linux' = 'win32', b: Bridge = bridge()) =>
  renderToStaticMarkup(createElement(UpdateBanner, { view, os, current: '2.0.0', bridge: b }));

/** The banner's one button, found in the element tree (the banner has no hooks, so it can be called directly). */
function button(
  view: UpdateView,
  os: 'win32' | 'darwin' | 'linux',
  b: Bridge,
): ReactElement<{ onClick: () => void }> {
  const find = (n: ReactNode): ReactElement<{ onClick: () => void }> | null => {
    if (!isValidElement(n)) return Array.isArray(n) ? (n.map(find).find(Boolean) ?? null) : null;
    if (n.type === 'button') return n as ReactElement<{ onClick: () => void }>;
    return find((n.props as { children?: ReactNode }).children);
  };
  const found = find(UpdateBanner({ view, os, current: '2.0.0', bridge: b }));
  if (!found) throw new Error('no button');
  return found;
}

describe('the update banner', () => {
  it('shows that an update is ready, with the restart button that applies it', () => {
    const out = html({ state: 'ready', version: '2.1.0' });
    expect(out).toContain('role="status"');
    expect(out).toContain(WORDS.updateReadyTitle);
    expect(out).toContain(updateWords.ready('win32', '2.1.0'));
    expect(out).toContain(WORDS.restartNow);
    const b = bridge();
    button({ state: 'ready', version: '2.1.0' }, 'win32', b).props.onClick();
    expect(b.update).toHaveBeenCalledWith('restart');
  });
  it('on Linux the ready button says Install now (one system prompt)', () => {
    expect(html({ state: 'ready', version: '2.1.0' }, 'linux')).toContain(WORDS.installNow);
  });
  it('shows a refused update as an alert and says the app keeps its version', () => {
    const out = html({ state: 'refused', version: '2.1.0', reason: 'changed' });
    expect(out).toContain('role="alert"');
    expect(out).toContain(WORDS.updateRefusedTitle);
    expect(out).toContain(updateWords.refused('2.0.0'));
    expect(out).not.toContain(WORDS.restartNow);
    const b = bridge();
    button({ state: 'refused', version: '2.1.0', reason: 'changed' }, 'win32', b).props.onClick();
    expect(b.update).toHaveBeenCalledWith('check');
  });
  it('shows a failed update with Try again', () => {
    const out = html({ state: 'failed', version: '2.1.0', reason: 'network' });
    expect(out).toContain('role="alert"');
    expect(out).toContain(WORDS.updateFailedTitle);
    expect(out).toContain(WORDS.tryAgain);
    const b = bridge();
    button({ state: 'failed', version: '2.1.0', reason: 'network' }, 'darwin', b).props.onClick();
    expect(b.update).toHaveBeenCalledWith('check');
  });
  it('says when updates are paused, and shows nothing otherwise', () => {
    expect(html({ state: 'idle', paused: true })).toContain(WORDS.updatesPaused);
    for (const view of [
      { state: 'idle', paused: false },
      { state: 'checking' },
      { state: 'downloading', version: '2.1.0' },
      { state: 'unmanaged' },
    ] as UpdateView[])
      expect(html(view)).toBe('');
  });
  it('says which version the app updated itself to, and when', () => {
    const applied = { version: '2.1.0', at: '2026-12-17T10:00:00Z' };
    const out = html({ state: 'idle', paused: false, applied });
    expect(out).toContain('role="status"');
    expect(out).toContain(updateWords.applied('2.1.0', appliedDate(applied.at)));
    expect(appliedDate(applied.at)).toContain('2026');
    const paused = html({ state: 'idle', paused: true, applied });
    expect(paused).toContain(updateWords.applied('2.1.0', appliedDate(applied.at)));
    expect(paused).toContain(WORDS.updatesPaused);
  });
});
