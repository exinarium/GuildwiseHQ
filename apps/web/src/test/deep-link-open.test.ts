import { describe, expect, it } from 'vitest';
import { deepLinkMode } from '../lib/useDeepLinkOpen.ts';

describe('deepLinkMode', () => {
  it('connect in the link opens the connect flow at once, loaded or not', () => {
    expect(deepLinkMode(true, false, false)).toBe('connect');
    expect(deepLinkMode(true, false, true)).toBe('connect');
  });

  it('waits while the state is still loading', () => {
    expect(deepLinkMode(false, true, false)).toBeUndefined();
    expect(deepLinkMode(false, false, false)).toBeUndefined();
  });

  it('once loaded: Connect for a service not set up, Manage for one that is', () => {
    expect(deepLinkMode(false, true, true)).toBe('connect');
    expect(deepLinkMode(false, false, true)).toBe('manage');
  });
});
