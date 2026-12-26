import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STARTERS, starterById } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { detectStacks, identifyStarters, viewOf } from '../src/toolchain/detect.ts';
import type { Executor } from '../src/toolchain/exec.ts';
import { UV_VERSION } from '../src/toolchain/pins.ts';
import { STACKS, TOOLS } from '../src/toolchain/stacks.ts';
import {
  createStarter,
  StarterError,
  startStarter,
  stopStarter,
  waitReady,
} from '../src/toolchain/starter-run.ts';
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

describe('createStarter', () => {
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
