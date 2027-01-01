import { describe, expect, it } from 'vitest';
import {
  type CreateStep,
  commandText,
  EXACT_VERSION,
  fillStep,
  matchStarters,
  STARTER_IDS,
  STARTERS,
  type StarterId,
  starterById,
  starterSchema,
  starterToolSchema,
} from '../src/index.ts';

const view = (files: Record<string, string>) => ({
  files: Object.keys(files).sort(),
  read: (rel: string) => files[rel] ?? null,
});

const pkg = (deps: string[]) =>
  JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])) });

/** The dependency versions of a package.json the create steps write (a pin may be met there). */
function writtenPackageVersions(steps: readonly CreateStep[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const st of steps) {
    if (st.kind !== 'write' || st.path !== 'package.json') continue;
    const j = JSON.parse(st.text) as Record<string, Record<string, string> | undefined>;
    Object.assign(out, j.dependencies ?? {}, j.devDependencies ?? {});
  }
  return out;
}

const FIXTURES: Record<StarterId, Record<string, string>> = {
  nextjs: { 'package.json': pkg(['next', 'react']), 'next.config.ts': 'export default {}' },
  astro: { 'package.json': pkg(['astro']), 'astro.config.mjs': '' },
  'vite-react': { 'package.json': pkg(['react', 'vite', '@vitejs/plugin-react']) },
  sveltekit: { 'package.json': pkg(['@sveltejs/kit', 'vite', 'svelte']), 'vite.config.ts': '' },
  expo: { 'package.json': pkg(['expo', 'react', 'react-native']), 'app.json': '{}' },
  'capacitor-web-game': {
    'package.json': pkg(['@capacitor/core', '@capacitor/android']),
    'capacitor.config.json': '{}',
    'game/index.html': '',
  },
  django: {
    'manage.py': '',
    'pyproject.toml': '[project]\nname = "x"\ndependencies = [\n  "Django==6.1.4",\n]\n',
  },
  fastapi: {
    'main.py': '',
    'pyproject.toml': '[project]\nname = "x"\ndependencies = ["fastapi[standard]==0.168.1"]\n',
  },
  rails: { Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.1"\n', 'config/application.rb': '' },
  laravel: { artisan: '', 'composer.json': JSON.stringify({ require: { 'laravel/framework': '^12.0' } }) },
  'dotnet-webapi': { 'Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>' },
  go: { 'go.mod': 'module example.com/x\n\ngo 1.25\n', 'main.go': 'package main' },
  empty: {},
};

describe('stack catalogue', () => {
  it('has the thirteen starters in the required order with unique ids', () => {
    expect(STARTERS.map((s) => s.id)).toEqual([...STARTER_IDS]);
    expect(STARTER_IDS).toHaveLength(13);
    expect(new Set(STARTERS.map((s) => s.id)).size).toBe(13);
    expect(STARTER_IDS.join(',')).toBe(
      'nextjs,astro,vite-react,sveltekit,expo,capacitor-web-game,django,fastapi,rails,laravel,dotnet-webapi,go,empty',
    );
  });

  it.each(STARTERS.map((s) => [s.id, s] as const))(
    '%s passes the schema with all fields filled',
    (_id, s) => {
      expect(starterSchema.safeParse(s).success).toBe(true);
      for (const t of [s.name, s.tag, s.why, s.whenNot, ...s.parts]) expect(t.trim()).not.toBe('');
      expect(s.create.steps.length).toBeGreaterThan(0);
      expect(s.identify.allOf.length).toBeGreaterThan(0);
      if (s.id === 'empty') expect(s.tools).toEqual([]);
      else expect(s.tools.length).toBeGreaterThan(0);
    },
  );

  it('keeps every tool and package version an exact pin', () => {
    for (const s of STARTERS) {
      for (const t of s.tools) expect(t.version, `${s.id} ${t.tool}`).toMatch(EXACT_VERSION);
      for (const p of s.create.pins) expect(p.version, `${s.id} ${p.package}`).toMatch(EXACT_VERSION);
    }
  });

  it.each(['^1.2.3', '~1.2', '1.x', '1.2.x', '*', 'latest', '>=1.2.3', '22', '', '1.2.3-beta', 'next'])(
    'rejects the version %j',
    (v) => {
      expect(starterToolSchema.safeParse({ tool: 'node', name: 'Node.js', version: v }).success).toBe(false);
    },
  );

  it('rejects an unpinned entry', () => {
    const bad = { ...starterById('nextjs'), tools: [{ tool: 'node', name: 'Node.js', version: 'latest' }] };
    expect(starterSchema.safeParse(bad).success).toBe(false);
  });

  it('pins every package in the create command and has no floating tag', () => {
    for (const s of STARTERS) {
      const args = s.create.steps.flatMap((x) => (x.kind === 'run' ? x.argv : []));
      for (const a of args) expect(a, `${s.id}: ${a}`).not.toMatch(/@latest|@next|\^|~|>=/);
      const written = writtenPackageVersions(s.create.steps);
      for (const v of Object.values(written)) expect(v, s.id).toMatch(EXACT_VERSION);
      for (const p of s.create.pins) {
        const found =
          args.some((a) =>
            [`${p.package}@${p.version}`, `${p.package}==${p.version}`, `${p.package}=${p.version}`].includes(
              a,
            ),
          ) ||
          args.some((a, i) => a === p.version && args[i - 1] === '-v') ||
          written[p.package] === p.version;
        expect(found, `${s.id}: ${p.package} ${p.version} not in the command`).toBe(true);
      }
    }
  });

  it('answers every prompt by flags: npx and npm create run with --yes', () => {
    for (const s of STARTERS) {
      for (const st of s.create.steps) {
        if (st.kind !== 'run') continue;
        if (st.argv[0] === 'npx') expect(st.argv[1], s.id).toBe('--yes');
        if (st.argv[0] === 'npm' && st.argv[1] === 'create') expect(st.argv[2], s.id).toBe('--yes');
      }
    }
  });

  it('uses {port} in every http start, and the empty repository has nothing to start', () => {
    for (const s of STARTERS) {
      if (s.start.kind === 'http') expect(JSON.stringify([s.start.argv, s.start.env])).toContain('{port}');
    }
    expect(starterById('empty').start.kind).toBe('none');
  });

  it('writes the command as text and fills the placeholders', () => {
    expect(commandText(starterById('empty').create.steps, { name: 'demo' })).toBe(
      'git init --initial-branch=main demo',
    );
    expect(commandText(starterById('nextjs').create.steps, { name: 'shop' })).toContain(
      'npx --yes create-next-app@16.5.2 shop --yes',
    );
    const step = fillStep(starterById('go').create.steps[0]!, { name: 'svc' });
    expect(step).toMatchObject({ argv: ['go', 'mod', 'init', 'example.com/svc'] });
  });
});

describe('matchStarters', () => {
  it.each(STARTER_IDS.map((id) => [id] as const))('identifies %s and nothing else', (id) => {
    expect(matchStarters(view(FIXTURES[id]))).toEqual([id]);
  });

  it('reads pyproject dependencies after one with extras', () => {
    const files = {
      'manage.py': '',
      'pyproject.toml': '[project]\ndependencies = [\n  "uvicorn[standard]>=0.3",\n  "Django==6.1.4",\n]\n',
    };
    expect(matchStarters(view(files))).toEqual(['django']);
  });

  it('does not identify a repository with only a readme', () => {
    expect(matchStarters(view({ 'README.md': '# hi' }))).toEqual([]);
  });

  it('does not match an empty folder as anything but the empty repository', () => {
    expect(matchStarters(view({}))).toEqual(['empty']);
  });

  it('finds config files one folder down but not deeper than three', () => {
    const files = { 'package.json': pkg(['next']), 'web/next.config.js': '' };
    expect(matchStarters(view(files))).toEqual(['nextjs']);
    expect(matchStarters(view({ 'package.json': pkg(['next']), 'a/b/c/d/next.config.js': '' }))).toEqual([]);
  });
});
