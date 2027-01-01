import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPACITOR_WEB_GAME_FILES, STORE_RULES } from '../src/index.ts';

const files = CAPACITOR_WEB_GAME_FILES;
const text = (p: string) => files[p] as string;

const A_GL = 'https://developer.apple.com/app-store/review/guidelines/';
const A_KIDS = 'https://developer.apple.com/app-store/kids-apps/';
const G_FAM = 'https://support.google.com/googleplay/android-developer/answer/9893335';
const A_RR =
  'https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api';
const A_PM = 'https://developer.apple.com/documentation/bundleresources/privacy-manifest-files';

/** The rules of section 7.3 of the APP-4 report cite only its sources; the privacy file rules cite Apple's pages on it. */
const SOURCES: Record<string, string[]> = {
  'internet-address': [A_GL, G_FAM],
  'ads-library': [A_GL, G_FAM],
  'analytics-library': [A_GL, G_FAM],
  'advertising-id': [A_GL, G_FAM],
  'location-permission': [A_GL, G_FAM],
  'link-out-without-gate': [A_GL, A_KIDS],
  'purchase-library': [A_GL, G_FAM],
  'privacy-manifest-missing': [A_RR, A_PM],
  'privacy-manifest-wrong': [A_PM, A_GL, A_RR],
};

describe('the store check of the capacitor-web-game template', () => {
  it('passes its own tests in a project, on Linux and without a network', () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-game-store-check-'));
    try {
      for (const [p, t] of Object.entries(files))
        if (p === 'README.md' || p === 'scripts/store-check.mjs' || p.startsWith('store-check/')) {
          mkdirSync(dirname(join(dir, p)), { recursive: true });
          writeFileSync(join(dir, p), t);
        }
      const r = spawnSync(process.execPath, ['--test', 'store-check/test/*.test.mjs'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/^# fail 0$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);

  it('writes the rules file from the rules data', () => {
    expect(text('store-check/rules.json')).toBe(`${JSON.stringify(STORE_RULES, null, 2)}\n`);
    expect(JSON.parse(text('store-check/rules.json'))).toEqual(STORE_RULES);
  });

  it('holds the nine rules, each with its store rules, sources and read dates', () => {
    expect(STORE_RULES.rules.map((r) => r.id)).toEqual(Object.keys(SOURCES));
    for (const r of STORE_RULES.rules) {
      expect(r.touches.length, r.id).toBeGreaterThan(0);
      expect(new Set(r.touches.map((t) => t.source)), r.id).toEqual(new Set(SOURCES[r.id]));
      for (const t of r.touches) {
        expect(t.read, r.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(Number.isNaN(Date.parse(t.read)), r.id).toBe(false);
        for (const k of ['store', 'section', 'name'] as const) expect(t[k], r.id).toBeTruthy();
      }
    }
    for (const d of [STORE_RULES.drafts.apple, STORE_RULES.drafts.google]) {
      expect(d.source).toMatch(/^https:\/\//);
      expect(d.read).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('keeps every rule text out of the script', () => {
    const script = text('scripts/store-check.mjs');
    for (const r of STORE_RULES.rules) {
      expect(script).not.toContain(r.message);
      expect(script).not.toContain(r.whatToDo);
    }
    expect(script).not.toContain(STORE_RULES.report.notice);
    expect(script).not.toContain(STORE_RULES.drafts.heading);
    for (const bad of ['node:http', 'node:https', 'node:net', 'fetch(', 'child_process'])
      expect(script).not.toContain(bad);
  });

  it('runs as part of the project check, after the Android build, and has its own command', () => {
    const pkg = JSON.parse(text('package.json'));
    expect(pkg.scripts['check:store']).toBe('node scripts/build-web.mjs && node scripts/store-check.mjs');
    expect(pkg.scripts['test:unit']).toContain('store-check/test/*.test.mjs');
    expect(pkg.scripts.lint).toContain('store-check/test');
    expect(JSON.parse(text('biome.json')).files.includes).toContain('store-check/test/**');
    expect(JSON.parse(text('biome.json')).files.includes).not.toContain('store-check/**');
    const check = text('scripts/check.mjs');
    const at = (s: string) => check.indexOf(s);
    expect(at("['Store check', node, ['scripts/store-check.mjs']]")).toBeGreaterThan(at("['Android', node"));
    expect(at("['Store check', node")).toBeLessThan(at("['iOS in step', node"));
    expect(check).toContain("'store-check/test/*.test.mjs'");
  });

  it('says on every page that the stores decide and the check is no promise', () => {
    for (const p of ['store-check/README.md', 'README.md', 'docs/PLAYBOOK.md'])
      expect(text(p).replace(/\s+/g, ' '), p).toContain(STORE_RULES.report.notice);
    expect(text('store-check/README.md')).toContain('pnpm run check:store');
  });
});
