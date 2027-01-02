import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import '../src/renderer/zod-config.ts';

const dir = resolve(__dirname, '../src/renderer');

describe('renderer content security policy', () => {
  const html = readFileSync(resolve(dir, 'index.html'), 'utf8');
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? '';
  const directive = (name: string) =>
    csp
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith(`${name} `));

  it('sets script-src explicitly to self only', () => {
    expect(directive('script-src')).toBe("script-src 'self'");
  });

  it('allows no eval and no wildcard', () => {
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toContain('*');
  });

  it('runs zod without code generation', () => {
    expect(z.config().jitless).toBe(true);
  });

  it('loads the zod config before anything else in main.tsx', () => {
    const first = readFileSync(resolve(dir, 'main.tsx'), 'utf8').split(/\r?\n/)[0];
    expect(first).toBe("import './zod-config.ts';");
  });
});
