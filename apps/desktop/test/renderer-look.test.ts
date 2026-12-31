import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { StepLine } from '../src/core/setup-steps.ts';
import { Step } from '../src/renderer/App.tsx';

const DESKTOP = resolve(import.meta.dirname, '..');
const RENDERER = resolve(DESKTOP, 'src/renderer');
const read = (p: string): string => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const CSS = read(resolve(RENDERER, 'app.css'));
const HTML = read(resolve(RENDERER, 'index.html'));
/** The CSS without comments, so a word in a comment never counts as a rule. */
const RULES = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

describe('the setup window styles', () => {
  it('use the shared tokens: no colour literal and no system-ui', () => {
    expect(RULES).toContain('@import "../../../web/src/tokens.css";');
    expect(RULES).not.toMatch(/system-ui/);
    expect(RULES).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(RULES).not.toMatch(/\b(rgba?|hsla?)\(/i);
    for (const old of ['#555', '#ddd', '#b00020']) expect(RULES).not.toContain(old);
    expect(RULES).not.toMatch(/:\s*(white|black|red|green|grey|gray)\b/i);
  });

  it('set Geist as the font and draw the 24 px state marks', () => {
    expect(RULES).toMatch(/--font-sans:\s*"Geist Variable"/);
    expect(RULES).toContain('--mark: 24px;');
    expect(RULES).toMatch(
      /\.icon\s*\{[^}]*width: var\(--mark\);[^}]*height: var\(--mark\);[^}]*border-radius: 50%/,
    );
  });

  it('stop the running ring under reduced motion', () => {
    expect(RULES).toMatch(/\.line-running > \.icon[^{]*\{[^}]*animation: gw-spin/);
    expect(RULES).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.icon\s*\{\s*animation: none/);
  });

  it('show a focus ring on every control', () => {
    expect(RULES).toMatch(/:focus-visible\s*\{\s*outline: 2px solid var\(--ring\)/);
  });
});

describe('the renderer page', () => {
  it('keeps the content security policy exactly as strict as before', () => {
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(HTML)?.[1];
    expect(csp).toBe("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'");
  });

  it('loads theme-init.js as a plain script in the head, with no inline script', () => {
    const head = HTML.slice(0, HTML.indexOf('</head>'));
    expect(head).toContain('<script src="./theme-init.js"></script>');
    expect(HTML).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it('packs every font and image as a file (the CSP blocks data: URLs)', () => {
    expect(read(resolve(DESKTOP, 'vite.config.ts'))).toMatch(/assetsInlineLimit:\s*0\b/);
  });

  it('imports Geist after the zod config', () => {
    const lines = read(resolve(RENDERER, 'main.tsx')).split('\n');
    expect(lines[0]).toBe("import './zod-config.ts';");
    expect(lines).toContain("import '@fontsource-variable/geist/wght.css';");
  });
});

describe('theme-init.js', () => {
  const SCRIPT = read(resolve(RENDERER, 'public/theme-init.js'));
  const run = (dark: boolean) => {
    const listeners: Array<() => void> = [];
    const mq = {
      matches: dark,
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
    };
    const root = { dataset: {} as Record<string, string> };
    runInNewContext(SCRIPT, {
      document: { documentElement: root },
      window: { matchMedia: (q: string) => (q === '(prefers-color-scheme: dark)' ? mq : null) },
    });
    return { root, mq, listeners };
  };

  it('sets data-theme from the computer setting', () => {
    expect(run(true).root.dataset.theme).toBe('dark');
    expect(run(false).root.dataset.theme).toBe('light');
  });

  it('follows a change of the setting', () => {
    const r = run(false);
    r.mq.matches = true;
    for (const fn of r.listeners) fn();
    expect(r.root.dataset.theme).toBe('dark');
  });

  it('falls back to light without matchMedia', () => {
    const root = { dataset: {} as Record<string, string> };
    runInNewContext(SCRIPT, { document: { documentElement: root }, window: {} });
    expect(root.dataset.theme).toBe('light');
  });
});

describe('the step markup the styles rely on', () => {
  const step = (state: StepLine['state']): StepLine =>
    ({
      id: 'computer',
      step: 'computer',
      title: 'Check this computer',
      detail: 'A sentence under the title',
      state,
      stateLabel: `label ${state}`,
      open: false,
      checks: [],
    }) as unknown as StepLine;

  it('keeps exactly one spoken mark per step, its label unchanged, before the title and the sentence', () => {
    for (const state of ['waiting', 'running', 'ok', 'warning', 'failed'] as const) {
      const out = renderToStaticMarkup(createElement(Step, { step: step(state), onFix: () => {} }));
      expect(out.match(/role="img"/g)).toHaveLength(1);
      expect(out).toContain(`<li class="step line-${state}">`);
      expect(out).toMatch(
        new RegExp(
          `<summary><span class="icon" role="img" aria-label="label ${state}">[^<]*</span><span class="title">Check this computer</span><span class="detail">A sentence under the title</span></summary>`,
        ),
      );
    }
  });
});
