import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { badLogLine, pickTarget } from '../scripts/smoke-start.mjs';

describe('smoke start helpers', () => {
  it('flags deprecation and removed-API lines, not generic Chromium noise', () => {
    expect(badLogLine('(node:1) [DEP0] DeprecationWarning: x')).toBe(true);
    expect(badLogLine('(electron) safeStorage.encryptString is deprecated')).toBe(true);
    expect(badLogLine('TypeError: app.foo is not a function')).toBe(true);
    expect(badLogLine('[1:1:ERROR:bus.cc(407)] Failed to connect to the bus')).toBe(false);
  });

  it('picks the renderer page among the targets', () => {
    const page = { type: 'page', url: 'file:///opt/app.asar/dist/renderer/index.html' };
    expect(pickTarget([{ type: 'background_page', url: 'x' }, page])).toBe(page);
    expect(pickTarget([{ type: 'page', url: 'devtools://x' }])).toBeNull();
  });
});
