import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// The menu (sidebar, tablet rail, phone drawer) follows the mode: light in light mode, dark in dark mode, with the
// values of docs/design/v2/GW2-05-DESIGN-SYSTEM.md. The always-dark surfaces use the separate ink tokens.

const SRC = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');
const tokensCss = read('tokens.css');
const indexCss = read('index.css');
const design = readFileSync(join(SRC, '../../../docs/design/v2/GW2-05-DESIGN-SYSTEM.md'), 'utf8');

function block(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} block`).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

const light = block(tokensCss, ':root');
const darkOwn = block(tokensCss, ':root[data-theme="dark"]');
const dark = { ...light, ...darkOwn };

function designTable(heading: string): Record<string, string> {
  const start = design.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const next = design.indexOf('\n## ', start + heading.length);
  const section = design.slice(start, next < 0 ? undefined : next);
  const out: Record<string, string> = {};
  for (const m of section.matchAll(/\|\s*`--([a-z0-9-]+)`\s*\|\s*`([^`]+)`/g))
    out[m[1]!] = m[2]!.replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3').toLowerCase();
  return out;
}

type Rgba = [number, number, number, number];

function parse(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgb = /^rgb\((\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+))?\)$/.exec(value);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] ? Number(rgb[4]) : 1];
  throw new Error(`Cannot parse colour ${value}`);
}

/** Composites a (possibly translucent) colour on an opaque background. */
function over(value: string, background: string): Rgba {
  const [r, g, b, a] = parse(value);
  const [br, bg, bb] = parse(background);
  return [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1];
}

function luminance([r, g, b]: Rgba): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const MENU_TOKENS = [
  'side-bg',
  'side-fg',
  'side-fg-strong',
  'side-label',
  'side-hover',
  'side-active',
  'side-active-shadow',
  'side-field',
  'side-border',
  'side-ring',
  'side-indicator',
];

describe('menu tokens per mode', () => {
  it('declares every menu token in both the light and the dark block', () => {
    for (const t of MENU_TOKENS) {
      expect(light[t], `light --${t}`).toBeDefined();
      expect(darkOwn[t], `dark --${t}`).toBeDefined();
    }
  });

  it('uses the design values: light menu in light mode, dark menu in dark mode', () => {
    const dl = designTable('## Colour tokens, light');
    const dd = designTable('## Colour tokens, dark');
    expect(light['side-bg']).toBe('#e9ecf2');
    expect(light['side-fg']).toBe('#3b4252');
    for (const [mine, theirs] of [
      ['side-bg', 'side'],
      ['side-fg', 'side-fg'],
      ['side-label', 'side-label'],
    ] as const) {
      expect(light[mine], `light --${mine}`).toBe(dl[theirs]);
      expect(darkOwn[mine], `dark --${mine}`).toBe(dd[theirs]);
    }
    expect(light['side-bg']).not.toBe(darkOwn['side-bg']);
    // Selected item, search field and focus ring follow the design's surface and brand per mode.
    expect(light['side-active']).toBe(dl.surface);
    expect(darkOwn['side-active']).toBe(dd.surface);
    expect(light['side-ring']).toBe(dl.brand);
    expect(darkOwn['side-ring']).toBe(dd.brand);
    expect(light['side-fg-strong']).toBe(dl.fg);
    expect(darkOwn['side-fg-strong']).toBe(dd.fg);
  });

  describe.each([
    ['light', light],
    ['dark', dark],
  ] as const)('contrast in %s mode (WCAG 2.1 AA)', (_mode, t) => {
    const bg = t['side-bg']!;
    const menu = parse(bg);
    const hover = over(t['side-hover']!, bg);
    const selected = over(t['side-active']!, bg);
    const field = over(t['side-field']!, bg);
    const fg = (name: string, on: Rgba) => over(t[name]!, `rgb(${on.slice(0, 3).map(Math.round).join(' ')})`);

    it('text is at least 4.5:1 in every state', () => {
      expect(ratio(fg('side-fg', menu), menu)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(fg('side-fg', hover), hover)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(fg('side-fg', field), field)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(fg('side-fg-strong', hover), hover)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(fg('side-fg-strong', selected), selected)).toBeGreaterThanOrEqual(4.5);
      for (const on of [menu, hover, selected, field])
        expect(ratio(fg('side-label', on), on)).toBeGreaterThanOrEqual(4.5);
    });

    it('focus ring and selected bar are at least 3:1', () => {
      for (const on of [menu, hover, selected]) {
        expect(ratio(fg('side-ring', on), on)).toBeGreaterThanOrEqual(3);
        expect(ratio(fg('side-indicator', on), on)).toBeGreaterThanOrEqual(3);
      }
    });
  });
});

describe('ink tokens (always-dark surfaces outside the menu)', () => {
  it('keep their previous values in both modes', () => {
    expect(light).toMatchObject({
      ink: '#0d1220',
      'ink-fg': '#b4bdd0',
      'ink-fg-strong': '#ffffff',
      'ink-label': '#8d98b0',
      'ink-hover': 'rgb(255 255 255 / 0.06)',
      'ink-active': '#1e2740',
    });
    expect(darkOwn).toMatchObject({ ink: '#080b12', 'ink-active': '#171f36' });
  });

  it('are mapped to Tailwind colours, as are the new menu tokens', () => {
    for (const line of [
      '--color-side-field: var(--side-field);',
      '--color-side-ring: var(--side-ring);',
      '--color-side-indicator: var(--side-indicator);',
      '--shadow-side-active: var(--side-active-shadow);',
      '--color-ink: var(--ink);',
      '--color-ink-fg: var(--ink-fg);',
      '--color-ink-strong: var(--ink-fg-strong);',
      '--color-ink-label: var(--ink-label);',
      '--color-ink-hover: var(--ink-hover);',
      '--color-ink-active: var(--ink-active);',
    ])
      expect(indexCss).toContain(line);
  });
});

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return tsxFiles(p);
    return p.endsWith('.tsx') && !p.endsWith('.test.tsx') ? [p] : [];
  });
}

describe('menu components use the mode tokens', () => {
  const shellDir = join(SRC, 'components/shell');

  it('the menu focus ring is the menu ring token', () => {
    expect(indexCss).toMatch(/\.on-side :focus-visible \{\s*outline-color: var\(--side-ring\);/);
  });

  it('no shell file hard-codes a colour, uses the ink surface or the dark-only logo', () => {
    for (const f of tsxFiles(shellDir)) {
      const src = readFileSync(f, 'utf8');
      const name = relative(SRC, f);
      expect(src, name).not.toMatch(/#[0-9a-fA-F]{3,8}\b(?=['"\]); ])/);
      expect(src, name).not.toMatch(/\bbg-ink\b/);
      expect(src, name).not.toContain('variant="dark"');
    }
  });

  it('only the menu uses the menu utilities', () => {
    const outside = tsxFiles(SRC)
      .filter((f) => !f.startsWith(shellDir))
      .filter((f) => /\b(?:bg|text|border|shadow)-side(?:-[a-z]+)?\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));
    expect(outside).toEqual([]);
  });

  it('the expanded sidebar shows the logo that follows the mode', () => {
    expect(read('components/shell/Sidebar.tsx')).toContain('<Logo variant="auto"');
  });
});
