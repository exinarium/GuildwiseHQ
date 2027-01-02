import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STARTERS, starterById } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { detectStacks, identifyStarters, viewOf } from '../src/toolchain/detect.ts';
import type { Executor } from '../src/toolchain/exec.ts';
import { PNPM_VERSION, UV_VERSION } from '../src/toolchain/pins.ts';
import { STACKS, TOOLS } from '../src/toolchain/stacks.ts';
import {
  createStarter,
  StarterError,
  startStarter,
  stopStarter,
  waitReady,
} from '../src/toolchain/starter-run.ts';
import type { Detection } from '../src/toolchain/types.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function put(root: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const pkg = (deps: string[]) =>
  JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])) });

const FIXTURES: Record<string, Record<string, string>> = {
  nextjs: { 'package.json': pkg(['next', 'react']), 'next.config.ts': '' },
  astro: { 'package.json': pkg(['astro']), 'astro.config.mjs': '' },
  'vite-react': { 'package.json': pkg(['react', 'vite', '@vitejs/plugin-react']) },
  sveltekit: { 'package.json': pkg(['@sveltejs/kit', 'vite']) },
  expo: { 'package.json': pkg(['expo', 'react-native']), 'app.json': '{}' },
  'capacitor-web-game': {
    'package.json': pkg(['@capacitor/core', '@capacitor/android']),
    'capacitor.config.json': '{}',
    'game/index.html': '<!doctype html>',
  },
  django: { 'manage.py': '', 'pyproject.toml': '[project]\nname="x"\ndependencies = ["django==6.1.4"]\n' },
  fastapi: {
    'main.py': '',
    'pyproject.toml': '[project]\nname="x"\ndependencies = ["fastapi[standard]==0.168.1"]\n',
  },
  rails: { Gemfile: 'gem "rails", "8.1.4.1"\n', 'config/application.rb': '' },
  laravel: { artisan: '', 'composer.json': JSON.stringify({ require: { 'laravel/framework': '12.0.0' } }) },
  'dotnet-webapi': { 'demo.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web" />' },
  go: { 'go.mod': 'module example.com/x\n\ngo 1.25\n', 'main.go': 'package main\n' },
};

describe('the catalogue and the runner toolchain', () => {
  it('names only runner tools and runner stacks', () => {
    for (const s of STARTERS) {
      for (const t of s.tools) expect(Object.keys(TOOLS), `${s.id}: ${t.tool}`).toContain(t.tool);
      if (s.identify.runtime)
        expect(
          STACKS.map((x) => x.id),
          s.id,
        ).toContain(s.identify.runtime);
    }
  });

  it('pins the same pnpm as the installer', () => {
    for (const s of STARTERS)
      for (const t of s.tools) if (t.tool === 'node-pnpm') expect(t.version, s.id).toBe(PNPM_VERSION);
  });

  it('pins the same uv as the installer', () => {
    for (const s of STARTERS)
      for (const t of s.tools) if (t.tool === 'python-uv') expect(t.version, s.id).toBe(UV_VERSION);
  });

  it.each(Object.entries(FIXTURES))('%s: identified as itself and detected as its runtime', (id, files) => {
    const dir = put(tmp('aom-starter-fx-'), files);
    const view = viewOf(dir);
    expect(identifyStarters(view)).toEqual([id]);
    const runtime = starterById(id as never).identify.runtime;
    expect(detectStacks(view).map((d) => d.id)).toContain(runtime);
  });
});

describe('Android versions of a Capacitor project', () => {
  const android = (files: Record<string, string>) =>
    detectStacks(viewOf(put(tmp('aom-cap-android-'), files))).find((d) => d.id === 'android');
  const APP =
    "apply plugin: 'com.android.application'\nandroid {\n    compileSdk = rootProject.ext.compileSdkVersion\n";

  it('reads the API level from variables.gradle and the build-tools from the app', () => {
    const d = android({
      'android/variables.gradle':
        'ext {\n    minSdkVersion = 26\n    compileSdkVersion = 37\n    targetSdkVersion = 37\n}\n',
      'android/app/build.gradle': `${APP}    buildToolsVersion "37.0.0"\n}\n`,
    });
    expect(d?.params).toEqual({ androidApi: '37', buildTools: '37.0.0' });
    const tools = toolsFor(d!);
    expect(tools['android-platform']).toContain('platforms;android-37');
    expect(tools['android-build-tools']).toContain('build-tools;37.0.0');
  });

  it('reads a minor API level and keeps build-tools at the major version', () => {
    const d = android({
      'app/build.gradle.kts':
        'plugins { id("com.android.application") }\nandroid {\n  compileSdk { version = release(37) { minorApiLevel = 2 } }\n}\n',
    });
    expect(d?.params).toEqual({ androidApi: '37.2' });
    const tools = toolsFor(d!);
    expect(tools['android-platform']).toContain('platforms;android-37.2');
    expect(tools['android-build-tools']).toContain('build-tools;37.0.0');
  });

  it('keeps API 34 when the project names no version', () => {
    const d = android({ 'app/build.gradle': `${APP}}\n` });
    expect(d?.params).toEqual({});
    expect(toolsFor(d!)['android-platform']).toContain('platforms;android-34');
    expect(toolsFor(d!)['android-build-tools']).toContain('build-tools;34.0.0');
  });
});

/** The manual install line of each Android SDK tool for a detected project. */
function toolsFor(d: Detection): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ['android-platform', 'android-build-tools'])
    out[id] = TOOLS[id]?.manual?.(d.params, 'linux') ?? '';
  return out;
}

describe('createStarter', () => {
  it('writes the web-game shell and runs its five commands in the project with telemetry off', async () => {
    const parent = tmp('aom-starter-webgame-');
    const calls: { cmd: string; args: string[]; cwd?: string; env?: Record<string, string> }[] = [];
    const exec: Executor = {
      run: async (cmd, args, o) => {
        calls.push({ cmd, args, cwd: o?.cwd, env: o?.env as Record<string, string> | undefined });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const project = await createStarter(starterById('capacitor-web-game'), parent, 'star-pond', exec);
    for (const f of ['.gitignore', 'game/index.html', 'shell/shell.js', 'docs/PLAYBOOK.md', 'vendor.json'])
      expect(existsSync(join(project, f)), f).toBe(true);
    expect(JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).name).toBe('star-pond');
    expect(calls.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
      'pnpm install',
      'node scripts/build-web.mjs',
      'pnpm exec cap add android',
      'pnpm exec cap add ios',
      'node scripts/native-defaults.mjs',
    ]);
    for (const c of calls) expect(c.cwd).toBe(project);
    for (const c of calls.filter((x) => x.args.includes('cap')))
      expect(c.env?.CAP_TELEMETRY_DISABLED).toBe('1');
    expect(identifyStarters(viewOf(project))).toEqual(['capacitor-web-game']);
  });

  const ok: Executor = { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) };

  it('writes the Go server and runs every step in the right folder', async () => {
    const parent = tmp('aom-starter-go-');
    const calls: { cmd: string; args: string[]; cwd?: string }[] = [];
    const exec: Executor = {
      run: async (cmd, args, o) => {
        calls.push({ cmd, args, cwd: o?.cwd });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const project = await createStarter(starterById('go'), parent, 'svc', exec);
    expect(calls).toEqual([
      { cmd: 'go', args: ['mod', 'init', 'example.com/svc'], cwd: join(parent, 'svc') },
    ]);
    expect(readFileSync(join(project, 'main.go'), 'utf8')).toContain('ListenAndServe');
  });

  it('runs the empty repository step in the parent folder', async () => {
    const parent = tmp('aom-starter-empty-');
    const seen: string[] = [];
    await createStarter(starterById('empty'), parent, 'e', {
      run: async (cmd, args, o) => {
        seen.push([cmd, ...args, o?.cwd].join(' '));
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(seen).toEqual([`git init --initial-branch=main e ${parent}`]);
    expect(ok).toBeDefined();
  });

  it('names the starter, the step and the output when a step fails or hangs', async () => {
    const parent = tmp('aom-starter-fail-');
    const bad: Executor = {
      run: async () => ({ exitCode: 1, stdout: 'out', stderr: 'boom', timedOut: true }),
    };
    const err = await createStarter(starterById('nextjs'), parent, 'x', bad).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StarterError);
    const m = (err as Error).message;
    expect(m).toContain('nextjs: create step 1 failed');
    expect(m).toContain('npx --yes create-next-app@16.5.2 x');
    expect(m).toContain('boom');
    expect(m).toContain('waited for input');
  });

  it('refuses a write that leaves the project', async () => {
    const parent = tmp('aom-starter-esc-');
    const s = {
      ...starterById('go'),
      create: { steps: [{ kind: 'write' as const, path: '../x', text: 'a' }], pins: [] },
    };
    await expect(createStarter(s, parent, 'p', ok)).rejects.toThrow(/leaves the project/);
    expect(existsSync(join(parent, 'x'))).toBe(false);
  });
});

describe('start and wait', () => {
  it('waits for an HTTP 200 and stops the process group', async () => {
    const dir = tmp('aom-starter-run-');
    const script =
      "require('http').createServer((q,r)=>{r.statusCode=q.url==='/ok'?200:404;r.end('x')}).listen(+process.env.PORT,'127.0.0.1')";
    const start = {
      kind: 'http' as const,
      argv: [process.execPath, '-e', script],
      env: { PORT: '{port}' },
      defaultPort: 3000,
      path: '/ok',
      status: 200 as const,
      readyWithinSec: 20,
    };
    const port = 43000 + Math.floor(Math.random() * 1000);
    const run = startStarter(start, dir, port);
    try {
      expect(await waitReady(start, run, port)).toMatchObject({ ok: true });
    } finally {
      await stopStarter(run);
    }
    expect(run.child.exitCode !== null || run.child.signalCode !== null).toBe(true);
  });

  it('reports a process that ends before it answers', async () => {
    const dir = tmp('aom-starter-dead-');
    const start = {
      kind: 'http' as const,
      argv: [process.execPath, '-e', 'process.exit(3)'],
      defaultPort: 3000,
      path: '/',
      status: 200 as const,
      readyWithinSec: 20,
    };
    const run = startStarter({ ...start, argv: [...start.argv, '{port}'] }, dir, 43999);
    const r = await waitReady(start, run, 43999);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('the process ended');
  });
});
