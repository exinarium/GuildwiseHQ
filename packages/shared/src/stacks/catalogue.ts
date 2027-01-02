/**
 * The stack catalogue: the starters Guildwise offers for a new project (docs/STACK-CATALOGUE.md). One list, imported by
 * the server, the web app and the runner. It holds facts and words only: no credentials, nothing that runs here. The
 * runner creates and starts a starter on the user's computer.
 */
import { z } from 'zod';
import {
  CAP_ENV,
  CAPACITOR_WEB_GAME_PINS,
  WEB_GAME_NODE_VERSION,
  webGameWriteSteps,
} from './starters/capacitor-web-game/files.ts';

/** Exact versions only: 1.2.3 or 1.2.3.4 (Rails). No ranges, `^`, `~`, `x`, `*`, `latest`, tags. */
export const EXACT_VERSION = /^\d+\.\d+\.\d+(\.\d+)?$/;
export const exactVersion = z.string().regex(EXACT_VERSION, 'exact version (x.y.z) required');

export const STARTER_IDS = [
  'nextjs',
  'astro',
  'vite-react',
  'sveltekit',
  'expo',
  'capacitor-web-game',
  'django',
  'fastapi',
  'rails',
  'laravel',
  'dotnet-webapi',
  'go',
  'empty',
] as const;
export const starterIdSchema = z.enum(STARTER_IDS);
export type StarterId = z.infer<typeof starterIdSchema>;

/** A tool the starter needs. `tool` is a runner tool id (a key of the runner's `TOOLS`, checked by a runner test). */
export const starterToolSchema = z.object({
  tool: z.string().min(1),
  name: z.string().min(1),
  version: exactVersion,
});

const argv = z.array(z.string().min(1)).min(1);
const envSchema = z.record(z.string(), z.string()).optional();

/**
 * Placeholders in argv, env, paths and text: `{name}` the project folder name, `{port}` the port the caller chose.
 * `cwd`: `parent` is the folder that will contain `{name}`; `project` is the project folder (made first).
 */
export const createStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), argv, cwd: z.enum(['parent', 'project']), env: envSchema }),
  z.object({ kind: z.literal('write'), path: z.string().min(1), text: z.string().min(1) }),
]);
export type CreateStep = z.infer<typeof createStepSchema>;

/** A package version the create steps pin; a test checks it appears in the argv. */
export const pinnedPackageSchema = z.object({ package: z.string().min(1), version: exactVersion });

export const identifyRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), pattern: z.string().min(1) }),
  z.object({ kind: z.literal('contains'), pattern: z.string().min(1), text: z.string().min(1) }),
  z.object({
    kind: z.literal('dependency'),
    manifest: z.enum(['package.json', 'pyproject.toml', 'Gemfile', 'composer.json', 'go.mod']),
    name: z.string().min(1),
  }),
  z.object({ kind: z.literal('empty') }),
]);
export type IdentifyRule = z.infer<typeof identifyRuleSchema>;

export const startSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('http'),
    argv,
    env: envSchema,
    defaultPort: z.number().int().min(1024).max(65535),
    path: z.string().startsWith('/'),
    status: z.literal(200),
    readyWithinSec: z.number().int().positive(),
  }),
  z.object({ kind: z.literal('process'), argv, env: envSchema, aliveSec: z.number().int().positive() }),
  z.object({ kind: z.literal('none'), reason: z.string().min(1) }),
]);
export type StarterStart = z.infer<typeof startSchema>;

const repoFolder = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,60}$/i, 'one top-level folder name');
const repoFile = z
  .string()
  .regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0]{1,200}$/, 'a relative file path inside the repository');

/**
 * A starter that may be added to a repository that already exists (`aom starter add`, docs/STACK-CATALOGUE.md).
 * `personal`: top-level folders that belong to that repository; the starter never writes into them when added later.
 * `keepExisting`: starter files written only when the repository has none; an existing one is kept as it is.
 */
export const addLaterSchema = z.strictObject({
  personal: z.array(repoFolder).min(1),
  keepExisting: z.array(repoFile).default([]),
});
export type StarterAddLater = z.infer<typeof addLaterSchema>;

export const starterSchema = z
  .object({
    id: starterIdSchema,
    name: z.string().trim().min(1),
    tag: z.string().trim().min(1),
    why: z.string().trim().min(1),
    whenNot: z.string().trim().min(1),
    parts: z.array(z.string().trim().min(1)).min(1),
    tools: z.array(starterToolSchema),
    create: z.object({ steps: z.array(createStepSchema).min(1), pins: z.array(pinnedPackageSchema) }),
    /** `runtime`: the runner `STACKS` id the project is detected as (null for the empty repository). */
    identify: z.object({ runtime: z.string().min(1).nullable(), allOf: z.array(identifyRuleSchema).min(1) }),
    start: startSchema,
    addLater: addLaterSchema.optional(),
  })
  .superRefine((s, ctx) => {
    const empty = s.id === 'empty';
    if (s.addLater) {
      if (empty)
        ctx.addIssue({
          code: 'custom',
          path: ['addLater'],
          message: 'the empty repository cannot be added later',
        });
      const written = new Set(s.create.steps.flatMap((st) => (st.kind === 'write' ? [st.path] : [])));
      for (const [i, p] of s.addLater.keepExisting.entries())
        if (!written.has(p))
          ctx.addIssue({
            code: 'custom',
            path: ['addLater', 'keepExisting', i],
            message: `${p} is not written by a write step`,
          });
    }
    if (empty !== (s.tools.length === 0))
      ctx.addIssue({
        code: 'custom',
        path: ['tools'],
        message: 'tools are empty only for the empty repository',
      });
    if (empty !== (s.start.kind === 'none'))
      ctx.addIssue({
        code: 'custom',
        path: ['start'],
        message: 'start is "none" only for the empty repository',
      });
    if (s.start.kind === 'http') {
      const text = JSON.stringify([s.start.argv, s.start.env ?? {}]);
      if (!text.includes('{port}'))
        ctx.addIssue({ code: 'custom', path: ['start'], message: 'an http start must use {port}' });
    }
  });
export type Starter = z.infer<typeof starterSchema>;

const NODE = { tool: 'node', name: 'Node.js', version: '22.23.5' } as const;
const PNPM = { tool: 'node-pnpm', name: 'pnpm', version: '12.30.1' } as const;
/** The Capacitor 9 CLI needs Node.js 24; only the web-game starter uses it. */
const NODE_24 = { tool: 'node', name: 'Node.js', version: WEB_GAME_NODE_VERSION } as const;
const PY = { tool: 'python', name: 'Python', version: '3.13.9' } as const;
const UV = { tool: 'python-uv', name: 'uv', version: '0.13.9' } as const;
const npmCreate = (pkg: string, version: string, rest: string[]): CreateStep => ({
  kind: 'run',
  cwd: 'parent',
  argv: ['npm', 'create', '--yes', `${pkg}@${version}`, '--', '{name}', ...rest],
});
const npx = (pkg: string, version: string, rest: string[]): CreateStep => ({
  kind: 'run',
  cwd: 'parent',
  argv: ['npx', '--yes', `${pkg}@${version}`, ...rest],
});
const pkgDep = (name: string): IdentifyRule => ({ kind: 'dependency', manifest: 'package.json', name });
const file = (pattern: string): IdentifyRule => ({ kind: 'file', pattern });

const GO_MAIN = `package main

import (
\t"fmt"
\t"net/http"
\t"os"
)

func main() {
\thttp.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
\t\tfmt.Fprintln(w, "ok")
\t})
\taddr := "127.0.0.1:" + os.Getenv("PORT")
\tif err := http.ListenAndServe(addr, nil); err != nil {
\t\tfmt.Fprintln(os.Stderr, err)
\t\tos.Exit(1)
\t}
}
`;

/** The thirteen starters, in the order the picker shows them. Add one by adding an object and its id to STARTER_IDS. */
export const STARTERS: readonly Starter[] = z.array(starterSchema).parse([
  {
    id: 'nextjs',
    name: 'Next.js web app',
    tag: 'Website with accounts, payments and a database',
    why: 'Pages, sign-in, payments and a database in one app. This is the most common way to build that, so your agents make fewer mistakes with it.',
    whenNot: 'A site that is mostly pages needs less than this.',
    parts: ['Next.js 16 · TypeScript', 'Web pages and server in one app', 'No database yet'],
    tools: [NODE],
    create: {
      steps: [
        npx('create-next-app', '16.5.2', [
          '{name}',
          '--yes',
          '--ts',
          '--eslint',
          '--tailwind',
          '--app',
          '--src-dir',
          '--no-turbopack',
          '--import-alias',
          '@/*',
          '--use-npm',
          '--skip-install',
          '--disable-git',
        ]),
      ],
      pins: [{ package: 'create-next-app', version: '16.5.2' }],
    },
    identify: { runtime: 'node', allOf: [pkgDep('next'), file('next.config.*')] },
    start: {
      kind: 'http',
      argv: ['npx', 'next', 'dev', '-p', '{port}', '-H', '127.0.0.1'],
      defaultPort: 3000,
      path: '/',
      status: 200,
      readyWithinSec: 120,
    },
  },
  {
    id: 'astro',
    name: 'Astro site',
    tag: 'Fast content site, little logic',
    why: 'Best when the site is mostly pages and a contact form.',
    whenNot: 'Sites with sign-in, bookings or payments outgrow it.',
    parts: ['Astro 7', 'Markdown content', 'No database'],
    tools: [NODE],
    create: {
      steps: [
        npmCreate('astro', '5.3.3', [
          '--template',
          'minimal',
          '--no-install',
          '--no-git',
          '--skip-houston',
          '--yes',
        ]),
      ],
      pins: [{ package: 'astro', version: '5.3.3' }],
    },
    identify: { runtime: 'node', allOf: [pkgDep('astro'), file('astro.config.*')] },
    start: {
      kind: 'http',
      argv: ['npx', 'astro', 'dev', '--port', '{port}', '--host', '127.0.0.1'],
      defaultPort: 4321,
      path: '/',
      status: 200,
      readyWithinSec: 120,
    },
  },
  {
    id: 'vite-react',
    name: 'Vite + React',
    tag: 'Web app that runs in the browser',
    why: 'Fast to start for an app that lives on one page and talks to an API you already have.',
    whenNot: 'You need pages that search engines find, or your own server and database.',
    parts: ['Vite 8 · React 19 · TypeScript', 'Browser app only', 'No database'],
    tools: [NODE],
    create: {
      steps: [npmCreate('vite', '9.4.1', ['--template', 'react-ts', '--no-interactive'])],
      pins: [{ package: 'vite', version: '9.4.1' }],
    },
    identify: { runtime: 'node', allOf: [pkgDep('vite'), pkgDep('@vitejs/plugin-react')] },
    start: {
      kind: 'http',
      argv: ['npx', 'vite', '--port', '{port}', '--strictPort', '--host', '127.0.0.1'],
      defaultPort: 5173,
      path: '/',
      status: 200,
      readyWithinSec: 120,
    },
  },
  {
    id: 'sveltekit',
    name: 'SvelteKit',
    tag: 'Web app with less code',
    why: 'Pages and server in one app, with less code to read than most.',
    whenNot: 'Your team already knows React, or you want the most common choice.',
    parts: ['SvelteKit 3 · TypeScript', 'Web pages and server in one app', 'No database yet'],
    tools: [NODE],
    create: {
      steps: [
        npx('sv', '1.10.0', [
          'create',
          '{name}',
          '--template',
          'minimal',
          '--types',
          'ts',
          '--no-add-ons',
          '--no-install',
        ]),
      ],
      pins: [{ package: 'sv', version: '1.10.0' }],
    },
    identify: { runtime: 'node', allOf: [pkgDep('@sveltejs/kit')] },
    start: {
      kind: 'http',
      argv: ['npx', 'vite', 'dev', '--port', '{port}', '--strictPort', '--host', '127.0.0.1'],
      defaultPort: 5173,
      path: '/',
      status: 200,
      readyWithinSec: 120,
    },
  },
  {
    id: 'expo',
    name: 'Phone app (Expo)',
    tag: 'iPhone and Android from one codebase',
    why: 'Choose this when customers should install an app.',
    whenNot: 'A website reaches people faster.',
    parts: ['Expo · React Native', 'TypeScript'],
    tools: [NODE],
    create: {
      steps: [npx('create-expo-app', '5.0.0', ['{name}', '--template', 'blank-typescript', '--no-install'])],
      pins: [{ package: 'create-expo-app', version: '5.0.0' }],
    },
    identify: { runtime: 'node', allOf: [pkgDep('expo'), file('app.json')] },
    start: {
      kind: 'http',
      argv: ['npx', 'expo', 'start', '--port', '{port}'],
      env: { CI: '1' },
      defaultPort: 8081,
      path: '/status',
      status: 200,
      readyWithinSec: 180,
    },
  },
  {
    id: 'capacitor-web-game',
    name: 'Web game as a phone app',
    tag: 'A game made as a web page, for iPhone, iPad and Android',
    why: 'Your game stays as you made it and becomes a real app that works without internet, safe for children.',
    whenNot: 'A game that needs accounts, a server or a fast 3D engine; or an app that is not a game.',
    parts: [
      'Your game files, kept as made',
      'Capacitor app shell · offline',
      'Android and iPhone/iPad projects',
    ],
    tools: [NODE_24, PNPM],
    create: {
      steps: [
        ...webGameWriteSteps(),
        { kind: 'run', cwd: 'project', argv: ['pnpm', 'install'], env: { CI: '1' } },
        { kind: 'run', cwd: 'project', argv: ['node', 'scripts/build-web.mjs'] },
        { kind: 'run', cwd: 'project', argv: ['pnpm', 'exec', 'cap', 'add', 'android'], env: { ...CAP_ENV } },
        { kind: 'run', cwd: 'project', argv: ['pnpm', 'exec', 'cap', 'add', 'ios'], env: { ...CAP_ENV } },
        { kind: 'run', cwd: 'project', argv: ['node', 'scripts/native-defaults.mjs'] },
      ],
      // written as exact versions into package.json (a write step), not in a command
      pins: CAPACITOR_WEB_GAME_PINS.map((p) => ({ package: p.package, version: p.version })),
    },
    identify: {
      runtime: 'node',
      allOf: [file('capacitor.config.json'), pkgDep('@capacitor/core'), file('game/index.html')],
    },
    start: {
      kind: 'http',
      argv: ['node', 'scripts/serve.mjs', '--build', '--port', '{port}'],
      defaultPort: 4173,
      path: '/',
      status: 200,
      readyWithinSec: 60,
    },
    addLater: { personal: ['game'], keepExisting: ['README.md'] },
  },
  {
    id: 'django',
    name: 'Django web app',
    tag: 'Python, built-in admin screens',
    why: 'A good fit if you or your team know Python. Comes with staff admin screens for free.',
    whenNot: 'You want one language for the pages and the server; a JavaScript stack does that.',
    parts: ['Django 6 · Python 3.13', 'SQLite database for a start'],
    tools: [PY, UV],
    create: {
      steps: [
        {
          kind: 'run',
          cwd: 'project',
          argv: [
            'uv',
            'init',
            '--bare',
            '--vcs',
            'none',
            '--python',
            '3.13',
            '--no-workspace',
            '--author-from',
            'none',
          ],
        },
        { kind: 'run', cwd: 'project', argv: ['uv', 'add', 'django==6.1.4'] },
        {
          kind: 'run',
          cwd: 'project',
          argv: ['uv', 'run', '--no-sync', 'django-admin', 'startproject', 'config', '.'],
        },
      ],
      pins: [{ package: 'django', version: '6.1.4' }],
    },
    identify: {
      runtime: 'python',
      allOf: [file('manage.py'), { kind: 'dependency', manifest: 'pyproject.toml', name: 'django' }],
    },
    start: {
      kind: 'http',
      argv: ['uv', 'run', 'python', 'manage.py', 'runserver', '127.0.0.1:{port}', '--noreload'],
      defaultPort: 8000,
      path: '/',
      status: 200,
      readyWithinSec: 60,
    },
  },
  {
    id: 'fastapi',
    name: 'FastAPI',
    tag: 'Python API, no pages',
    why: 'Best when other apps or a phone app call your service and you like Python.',
    whenNot: 'You need pages people visit; it has none.',
    parts: ['FastAPI · Python 3.13', 'API only', 'No database yet'],
    tools: [PY, UV],
    create: {
      steps: [
        { kind: 'run', cwd: 'parent', argv: ['uvx', 'fastapi-new@0.0.10', '{name}', '--python', '3.13'] },
        { kind: 'run', cwd: 'project', argv: ['uv', 'add', 'fastapi[standard]==0.168.1'] },
      ],
      pins: [
        { package: 'fastapi-new', version: '0.0.10' },
        { package: 'fastapi[standard]', version: '0.168.1' },
      ],
    },
    identify: {
      runtime: 'python',
      allOf: [file('main.py'), { kind: 'dependency', manifest: 'pyproject.toml', name: 'fastapi' }],
    },
    start: {
      kind: 'http',
      argv: ['uv', 'run', 'fastapi', 'dev', '--host', '127.0.0.1', '--port', '{port}'],
      defaultPort: 8000,
      path: '/',
      status: 200,
      readyWithinSec: 60,
    },
  },
  {
    id: 'rails',
    name: 'Rails',
    tag: 'Ruby web app, many choices made for you',
    why: 'A good fit if you or your team know Ruby. Pages, database and background jobs come with it.',
    whenNot: 'Nobody on your side knows Ruby.',
    parts: ['Rails 8 · Ruby', 'SQLite database for a start'],
    tools: [
      { tool: 'ruby', name: 'Ruby', version: '3.4.7' },
      { tool: 'bundler', name: 'Bundler', version: '2.6.9' },
    ],
    create: {
      steps: [
        {
          kind: 'run',
          cwd: 'parent',
          argv: [
            'gem',
            'exec',
            '-g',
            'rails',
            '-v',
            '8.1.4.1',
            'rails',
            'new',
            '{name}',
            '--skip-git',
            '--skip-docker',
            '--skip-kamal',
            '--skip-thruster',
            '--skip-ci',
            '--skip-test',
          ],
        },
      ],
      pins: [{ package: 'rails', version: '8.1.4.1' }],
    },
    identify: {
      runtime: 'ruby',
      allOf: [file('config/application.rb'), { kind: 'dependency', manifest: 'Gemfile', name: 'rails' }],
    },
    start: {
      kind: 'http',
      argv: ['bin/rails', 'server', '-b', '127.0.0.1', '-p', '{port}'],
      defaultPort: 3000,
      path: '/up',
      status: 200,
      readyWithinSec: 120,
    },
  },
  {
    id: 'laravel',
    name: 'Laravel',
    tag: 'PHP web app, many choices made for you',
    why: 'A good fit if you or your team know PHP, or your host only runs PHP.',
    whenNot: 'Nobody on your side knows PHP.',
    parts: ['Laravel 12 · PHP', 'SQLite database for a start'],
    tools: [
      { tool: 'php', name: 'PHP', version: '8.4.15' },
      { tool: 'composer', name: 'Composer', version: '2.9.2' },
    ],
    create: {
      steps: [
        {
          kind: 'run',
          cwd: 'parent',
          argv: [
            'composer',
            'create-project',
            'laravel/laravel=12.0.0',
            '{name}',
            '--no-interaction',
            '--prefer-dist',
          ],
        },
      ],
      pins: [{ package: 'laravel/laravel', version: '12.0.0' }],
    },
    identify: {
      runtime: 'php',
      allOf: [file('artisan'), { kind: 'dependency', manifest: 'composer.json', name: 'laravel/framework' }],
    },
    start: {
      kind: 'http',
      argv: ['php', 'artisan', 'serve', '--host=127.0.0.1', '--port={port}'],
      defaultPort: 8000,
      path: '/up',
      status: 200,
      readyWithinSec: 60,
    },
  },
  {
    id: 'dotnet-webapi',
    name: '.NET',
    tag: 'C# web API',
    why: 'A good fit if your company already uses Microsoft tools or C#.',
    whenNot: 'You need pages people visit; this starter is an API only.',
    parts: ['.NET 10 · C#', 'API only', 'No database yet'],
    tools: [{ tool: 'dotnet-sdk', name: '.NET SDK', version: '10.0.100' }],
    create: {
      steps: [
        {
          kind: 'run',
          cwd: 'parent',
          argv: ['dotnet', 'new', 'webapi', '-o', '{name}', '--framework', 'net10.0', '--no-restore'],
        },
      ],
      pins: [],
    },
    identify: {
      runtime: 'dotnet',
      allOf: [{ kind: 'contains', pattern: '*.csproj', text: 'Microsoft.NET.Sdk.Web' }],
    },
    start: {
      kind: 'http',
      argv: ['dotnet', 'run', '--urls', 'http://127.0.0.1:{port}'],
      defaultPort: 5000,
      path: '/weatherforecast',
      status: 200,
      readyWithinSec: 180,
    },
  },
  {
    id: 'go',
    name: 'Go',
    tag: 'Small, fast server',
    why: 'Best for a small service that must start fast and use little memory.',
    whenNot: 'You want pages, sign-in and admin screens ready-made.',
    parts: ['Go · one small server', 'No database'],
    tools: [{ tool: 'go', name: 'Go', version: '1.25.5' }],
    create: {
      steps: [
        { kind: 'run', cwd: 'project', argv: ['go', 'mod', 'init', 'example.com/{name}'] },
        { kind: 'write', path: 'main.go', text: GO_MAIN },
      ],
      pins: [],
    },
    identify: { runtime: 'go', allOf: [file('go.mod'), file('main.go')] },
    start: {
      kind: 'http',
      argv: ['go', 'run', '.'],
      env: { PORT: '{port}' },
      defaultPort: 8080,
      path: '/',
      status: 200,
      readyWithinSec: 120,
    },
  },
  {
    id: 'empty',
    name: 'Empty repository',
    tag: 'Start from nothing',
    why: 'You know what you want and will set it up yourself, or the team will.',
    whenNot: 'You want something running today; pick a starter instead.',
    parts: ['Nothing yet'],
    tools: [],
    create: {
      steps: [{ kind: 'run', cwd: 'parent', argv: ['git', 'init', '--initial-branch=main', '{name}'] }],
      pins: [],
    },
    identify: { runtime: null, allOf: [{ kind: 'empty' }] },
    start: { kind: 'none', reason: 'Nothing to start: the repository is empty.' },
  },
]);

export function starterById(id: StarterId): Starter {
  const s = STARTERS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown starter ${id}`);
  return s;
}

/** A starter the catalogue allows to be added to an existing repository, or why it may not be. */
export function addableStarter(id: string): Starter | { refused: string } {
  const s = STARTERS.find((x) => x.id === id);
  if (!s) return { refused: `'${id}' is not a starter in the stack catalogue` };
  if (!s.addLater) {
    const can = STARTERS.filter((x) => x.addLater).map((x) => x.id);
    return {
      refused: `'${id}' cannot be added to an existing repository: the stack catalogue does not allow it (starters that can: ${can.join(', ')})`,
    };
  }
  return s;
}
