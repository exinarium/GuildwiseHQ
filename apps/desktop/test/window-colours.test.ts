import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canvasColours, windowBackground, windowColourDefines } from '../src/core/window-colours.ts';

const TOKENS = readFileSync(resolve(import.meta.dirname, '../../web/src/tokens.css'), 'utf8');

/** The --canvas value inside the block that starts at `selector`, read independently of the module. */
const canvasAfter = (selector: string): string => {
  const block = TOKENS.slice(TOKENS.indexOf(selector));
  return /--canvas:\s*([^;]+);/.exec(block.slice(0, block.indexOf('}')))?.[1]?.trim() ?? '';
};

describe('the window background colours', () => {
  it('reads the light and dark page colour (--canvas) from the shared tokens', () => {
    const c = canvasColours(TOKENS);
    expect(c.light).toMatch(/^#[0-9a-f]{6}$/i);
    expect(c.dark).toMatch(/^#[0-9a-f]{6}$/i);
    expect(c.light).not.toBe(c.dark);
    expect(c.light).toBe(canvasAfter(':root {'));
    expect(c.dark).toBe(canvasAfter(':root[data-theme="dark"] {'));
  });

  it('fails the build when the dark block or --canvas is missing', () => {
    expect(() => canvasColours(':root { --canvas: #fff; }')).toThrow(/--canvas/);
    expect(() => canvasColours(':root { --surface: #fff; } :root[data-theme="dark"] { --canvas: #000; }')).toThrow(
      /--canvas/,
    );
    expect(() => canvasColours('')).toThrow();
  });

  it('compiles both colours into one define', () => {
    const d = windowColourDefines(TOKENS);
    expect(JSON.parse(d.__GUILDWISE_WINDOW_BACKGROUND__ ?? '')).toEqual(canvasColours(TOKENS));
  });

  it('picks the colour of the active scheme, and none in an unbuilt run', () => {
    const built = { light: '#f5f6f8', dark: '#0b0e14' };
    expect(windowBackground(false, built)).toBe('#f5f6f8');
    expect(windowBackground(true, built)).toBe('#0b0e14');
    expect(windowBackground(true, undefined)).toBeUndefined();
    expect(windowBackground(false)).toBeUndefined();
  });
});
