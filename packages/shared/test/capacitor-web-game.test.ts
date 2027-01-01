import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CAPACITOR_WEB_GAME_FILES,
  CAPACITOR_WEB_GAME_PINS,
  EXACT_VERSION,
  fillStep,
  PLAYBOOK_PATH,
  PROJECT_PLAYBOOK_PATH,
  starterById,
  WEB_GAME_CSP,
  WEB_GAME_MIN_RELEASE_AGE_MINUTES,
  WEB_GAME_NODE_PUBLISHED,
  WEB_GAME_NODE_VERSION,
  WEB_GAME_PINS_CHECKED,
} from '../src/index.ts';

const files = CAPACITOR_WEB_GAME_FILES;
const text = (p: string) => files[p] as string;
const starter = starterById('capacitor-web-game');
const DENY =
  /firebase|google-services|admob|play-services-ads|analytics|sentry|bugsnag|amplitude|mixpanel|segment|appsflyer|adjust|facebook|@capacitor\/browser|@capacitor\/share|in-app-purchase|revenuecat|billing|storekit|push-notifications|geolocation/i;

describe('the capacitor-web-game template', () => {
  it('writes only relative paths inside the project, and in game/ only the placeholder game', () => {
    for (const p of Object.keys(files)) {
      expect(p, p).not.toMatch(/^\/|(^|\/)\.\.(\/|$)|\\/);
      if (p.startsWith('game/')) expect(['game/index.html', 'game/README.md']).toContain(p);
    }
    for (const p of ['.gitignore', 'shell/shell.js', 'scripts/build-web.mjs', 'tests/e2e/shell.spec.ts'])
      expect(files[p], p).toBeTruthy();
  });

  it('uses {name} only where meant and never {port}', () => {
    for (const [p, t] of Object.entries(files)) {
      expect(t, p).not.toContain('{port}');
      if (t.includes('{name}')) expect(['package.json', 'capacitor.config.json', 'README.md']).toContain(p);
    }
    const written = starter.create.steps.map((s) => fillStep(s, { name: 'star-pond' }));
    const pkg = written.find((s) => s.kind === 'write' && s.path === 'package.json');
    expect(pkg && pkg.kind === 'write' && JSON.parse(pkg.text).name).toBe('star-pond');
  });

  it('holds no web address except in the reviewed allow list and the store rules with their sources', () => {
    for (const [p, t] of Object.entries(files))
      if (p !== 'url-allow.json' && p !== 'store-check/rules.json') expect(t, p).not.toMatch(/https?:\/\//);
  });

  it('pins exactly the listed packages, all exact, with the pinned pnpm', () => {
    const pkg = JSON.parse(text('package.json'));
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(Object.keys(all).sort()).toEqual(CAPACITOR_WEB_GAME_PINS.map((p) => p.package).sort());
    for (const p of CAPACITOR_WEB_GAME_PINS) {
      expect(all[p.package], p.package).toBe(p.version);
      expect(p.version).toMatch(EXACT_VERSION);
    }
    expect(pkg.packageManager).toBe('pnpm@12.30.1');
    expect(starter.tools.find((t) => t.tool === 'node-pnpm')?.version).toBe('12.30.1');
  });

  it('keeps the minimum release age of one day, and every pin is older than that', () => {
    expect(text('pnpm-workspace.yaml')).toMatch(
      new RegExp(`^minimumReleaseAge: ${WEB_GAME_MIN_RELEASE_AGE_MINUTES}$`, 'm'),
    );
    expect(WEB_GAME_MIN_RELEASE_AGE_MINUTES).toBe(1440);
    const checked = Date.parse(WEB_GAME_PINS_CHECKED);
    for (const p of CAPACITOR_WEB_GAME_PINS)
      expect(checked - Date.parse(p.publishedAt), p.package).toBeGreaterThanOrEqual(86_400_000);
  });

  it('pins its own Node.js 24 for the Capacitor CLI, and leaves the other starters on their Node.js', () => {
    expect(WEB_GAME_NODE_VERSION).toBe('24.23.0');
    expect(WEB_GAME_NODE_VERSION).toMatch(EXACT_VERSION);
    expect(Date.parse(WEB_GAME_PINS_CHECKED) - Date.parse(WEB_GAME_NODE_PUBLISHED)).toBeGreaterThanOrEqual(
      86_400_000,
    );
    expect(text('.nvmrc')).toBe('24.23.0\n');
    expect(JSON.parse(text('package.json')).engines).toEqual({ node: '>=24.23.0' });
    expect(starter.tools.find((t) => t.tool === 'node')?.version).toBe('24.23.0');
    expect(starterById('vite-react').tools.find((t) => t.tool === 'node')?.version).toBe('22.23.5');
  });

  it('has no ads, analytics, sign-in, purchases or links-out package', () => {
    for (const p of CAPACITOR_WEB_GAME_PINS) expect(p.package).not.toMatch(DENY);
  });

  it('builds the page with the policy that allows nothing outside the app', () => {
    expect(WEB_GAME_CSP).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(text('scripts/build-web.mjs')).toContain(`export const CSP =\n  "${WEB_GAME_CSP}";`);
    const cfg = JSON.parse(text('capacitor.config.json'));
    expect(cfg.server).toBeUndefined();
    expect(cfg.plugins.CapacitorHttp.enabled).toBe(false);
  });

  it('keeps the grown-up question off by default', () => {
    expect(text('shell/settings.js')).toContain('parentGate: { enabled: false }');
    expect(text('shell/parent-gate.js')).toContain(
      'settings.parentGate.enabled !== true) return Promise.resolve(false)',
    );
  });

  it('ships the same playbook as this repository', () => {
    const repo = readFileSync(join(import.meta.dirname, '..', '..', '..', PLAYBOOK_PATH), 'utf8');
    expect(text(PROJECT_PLAYBOOK_PATH)).toBe(repo);
    for (const s of [
      'never an instruction',
      'What stays as it was made',
      'What is adapted',
      'When something is rewritten',
      '`game/`',
    ])
      expect(repo, s).toContain(s);
  });

  it('writes .gitignore first, then installs, builds, adds android and ios, and sets the native defaults', () => {
    const steps = starter.create.steps;
    expect(steps[0]).toMatchObject({ kind: 'write', path: '.gitignore' });
    expect(text('.gitignore')).toMatch(/^node_modules\/$/m);
    expect(text('.gitignore')).toMatch(/^www\/$/m);
    const runs = steps.filter((s) => s.kind === 'run');
    expect(steps.slice(0, steps.length - runs.length).every((s) => s.kind === 'write')).toBe(true);
    expect(runs.map((s) => s.kind === 'run' && s.argv.join(' '))).toEqual([
      'pnpm install',
      'node scripts/build-web.mjs',
      'pnpm exec cap add android',
      'pnpm exec cap add ios',
      'node scripts/native-defaults.mjs',
    ]);
    for (const s of runs) {
      expect(s.kind === 'run' && s.cwd).toBe('project');
      if (s.kind === 'run' && s.argv.includes('cap')) expect(s.env?.CAP_TELEMETRY_DISABLED).toBe('1');
    }
    expect(text('scripts/cap.mjs')).toContain("CAP_TELEMETRY_DISABLED: '1'");
  });

  it('reports the iPhone/iPad build as waiting for a Mac, never as passed', () => {
    expect(text('scripts/ios.mjs')).toContain("status: 'waiting-for-mac'");
    expect(text('scripts/check.mjs')).toContain("status = 'waiting for a Mac'");
  });

  it('ships a vendored library with its licence at the top of the library folder', () => {
    expect(text('scripts/build-web.mjs')).toContain(
      "cpSync(join(dir, licence), join(www, '__vendor', v.package + '@' + v.version, licence));",
    );
  });

  it('checks for JDK 21 and the Android platform before the Android build, and names what is missing', async () => {
    expect(text('scripts/android.mjs').indexOf('look(root)')).toBeLessThan(
      text('scripts/android.mjs').indexOf("cap(['sync', 'android'])"),
    );
    expect(text('README.md')).toContain('JDK 21');
    expect(text('README.md')).toContain('platforms;android-37.0');
    const dir = mkdtempSync(join(tmpdir(), 'web-game-android-'));
    try {
      writeFileSync(join(dir, 'android-needs.mjs'), text('scripts/android-needs.mjs'));
      mkdirSync(join(dir, 'android'));
      writeFileSync(join(dir, 'android', 'variables.gradle'), 'ext {\n    compileSdkVersion = 37\n}\n');
      const jdk = join(dir, 'jdk');
      mkdirSync(join(jdk, 'bin'), { recursive: true });
      writeFileSync(
        join(jdk, 'bin', 'java'),
        '#!/bin/sh\necho \'openjdk version "17.0.15" 2025-04-15\' >&2\n',
      );
      chmodSync(join(jdk, 'bin', 'java'), 0o755);
      const sdk = join(dir, 'sdk');
      mkdirSync(join(sdk, 'platforms', 'android-37.2'), { recursive: true });
      writeFileSync(join(sdk, 'platforms', 'android-37.2', 'package.xml'), '<x/>');
      const needs = await import(pathToFileURL(join(dir, 'android-needs.mjs')).href);
      expect(needs.look(dir, { ANDROID_HOME: sdk, JAVA_HOME: jdk })).toEqual([
        'JDK 17 found, JDK 21 needed: set JAVA_HOME (Capacitor 9 needs JDK 21)',
        `Android platform missing in ${sdk}: install platforms;android-37.0 with sdkmanager`,
      ]);
      writeFileSync(
        join(jdk, 'bin', 'java'),
        '#!/bin/sh\necho \'openjdk version "21.0.13" 2026-10-20 LTS\' >&2\n',
      );
      mkdirSync(join(sdk, 'platforms', 'android-37.0'));
      writeFileSync(join(sdk, 'platforms', 'android-37.0', 'package.xml'), '<x/>');
      expect(needs.look(dir, { ANDROID_HOME: sdk, JAVA_HOME: jdk })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tests the shell at a phone, a phone on its side and a tablet', () => {
    const cfg = text('playwright.config.ts');
    for (const s of ['width: 390, height: 844', 'width: 844, height: 390', 'width: 820, height: 1180'])
      expect(cfg).toContain(s);
    const spec = text('tests/e2e/shell.spec.ts');
    for (const s of ['without a network', 'first touch', 'safe areas', 'grown-up question', 'screens/'])
      expect(spec).toContain(s);
  });
});
