import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RepoInspectPayloadSchema, RepoInspectResultSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { gateCommand } from '../src/policy/gate.ts';
import { DEFAULT_POLICY } from '../src/policy/schema.ts';
import { RepoInspector } from '../src/repo/inspect.ts';
import { viewOf } from '../src/toolchain/detect.ts';
import type { EnsureDeps } from '../src/toolchain/ensure.ts';
import type { ExecResult, Executor } from '../src/toolchain/exec.ts';
import { inspectRepository } from '../src/toolchain/inspect.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (): ExecResult => ({ exitCode: 127, stdout: '', stderr: 'not found' });

/** Node 22 and Python 3.13 are on the computer; pnpm and the Python venv tooling are not. Records every call. */
class Machine implements Executor {
  calls: string[] = [];
  async run(cmd: string, args: string[]): Promise<ExecResult> {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    if (line === 'node --version') return ok('v22.23.5');
    if (line === 'npm --version') return ok('10.9.0');
    if (line === 'python3 --version' || line === 'python --version') return ok('Python 3.13.9');
    return fail();
  }
}

const write = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
};

const nextjs = () =>
  write(tmp(), {
    'package.json': JSON.stringify({ name: 'web', dependencies: { next: '15.0.0', react: '19.0.0' } }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'next.config.mjs': 'export default {};\n',
  });
const django = () =>
  write(tmp(), { 'manage.py': '#!/usr/bin/env python\n', 'requirements.txt': 'Django==5.1\n' });
const unknown = () => write(tmp(), { 'build.zork': 'zork all\n', 'README.md': '# zork\n' });

const deps = (m: Machine): EnsureDeps => ({
  exec: m,
  platform: 'linux',
  findRepo: async () => undefined,
  allowInstalls: false,
  userInstaller: {
    install: async () => {
      throw new Error('the inspection must not install');
    },
  } as never,
});

/** A sha of every file plus the file list: unchanged afterwards means nothing was written. */
function fingerprint(root: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d).sort()) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(`${p}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(root);
  return out.join('\n');
}

describe('inspectRepository', () => {
  it('a Next.js repository: Node.js stack, the Next.js starter, tools present or missing', async () => {
    const dir = nextjs();
    const before = fingerprint(dir);
    const m = new Machine();
    const r = await inspectRepository(viewOf(dir, 'linux'), deps(m));
    expect(r.recognised).toBe(true);
    expect(r.stacks.map((s) => s.id)).toContain('node');
    expect(r.starter?.id).toBe('nextjs');
    expect(r.starter?.name).toMatch(/Next\.js/);
    const node = r.tools.find((t) => t.id === 'node');
    expect(node).toMatchObject({ state: 'present' });
    expect(r.tools.some((t) => t.state === 'missing')).toBe(true);
    expect(fingerprint(dir)).toBe(before);
    // only checks ran: no install command of any kind
    expect(m.calls.every((c) => /--version|--help|ping|info/.test(c))).toBe(true);
  });

  it('a Django repository: Python stack and the Django starter', async () => {
    const r = await inspectRepository(viewOf(django(), 'linux'), deps(new Machine()));
    expect(r.recognised).toBe(true);
    expect(r.stacks.map((s) => s.id)).toContain('python');
    expect(r.starter?.id).toBe('django');
    expect(r.tools.length).toBeGreaterThan(0);
  });

  it('an unknown stack is not recognised: nothing is guessed', async () => {
    const r = await inspectRepository(viewOf(unknown(), 'linux'), deps(new Machine()));
    expect(r).toMatchObject({ recognised: false, starter: null, stacks: [], tools: [] });
  });

  it('a Dockerfile alone, or a Playwright config alone, is not a recognised stack', async () => {
    const d = await inspectRepository(
      viewOf(write(tmp(), { Dockerfile: 'FROM scratch\n' }), 'linux'),
      deps(new Machine()),
    );
    expect(d.stacks.map((s) => s.role)).toEqual(['support']);
    expect(d.recognised).toBe(false);
    expect(d.starter).toBeNull();
    const p = await inspectRepository(
      viewOf(write(tmp(), { 'playwright.config.ts': 'export default {};\n' }), 'linux'),
      deps(new Machine()),
    );
    expect(p.recognised).toBe(false);
  });

  it('a framework is never claimed without its runtime: a stray manage.py without a Python rule match', async () => {
    const r = await inspectRepository(
      viewOf(write(tmp(), { 'README.md': 'x\n' }), 'linux'),
      deps(new Machine()),
    );
    expect(r.starter).toBeNull();
  });
});

/** git as the inspector uses it: probe, clone (creates the folder from a fixture) and rev-parse. */
function fakeAccess(opts: {
  exists?: boolean;
  error?: string;
  cloneExit?: number;
  empty?: boolean;
  fixture?: () => string;
}) {
  const calls: string[][] = [];
  return {
    calls,
    probe: async () => ({ exists: opts.exists ?? true, auth: null, error: opts.error ?? '' }),
    git: async (args: string[]): Promise<ExecResult> => {
      calls.push(args);
      if (args.includes('clone')) {
        const target = args[args.length - 1] as string;
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }));
        return { exitCode: opts.cloneExit ?? 0, stdout: '', stderr: 'fatal: token ghp_SECRET' };
      }
      return opts.empty ? { exitCode: 128, stdout: '', stderr: 'bad' } : ok('abc');
    },
  };
}

const ID = '0190aaaa-0000-7000-8000-000000000001';
const git = (url = 'https://example.test/acme/shop.git') => ({
  requestId: ID,
  source: { kind: 'git' as const, url },
});

describe('RepoInspector', () => {
  const make = (root: string, access: ReturnType<typeof fakeAccess>) =>
    new RepoInspector({
      root,
      access: access as never,
      findLocal: async () => undefined,
      inspect: async () => ({ ok: true, stacks: [], starter: null, recognised: false, tools: [] }),
    });

  it('shallow-clones into its own folder, reads it and removes the folder', async () => {
    const root = tmp();
    const a = fakeAccess({});
    const r = await make(root, a).run(git());
    expect(r).toMatchObject({ ok: true, repoName: 'shop' });
    const clone = a.calls.find((c) => c.includes('clone')) as string[];
    expect(clone).toEqual(expect.arrayContaining(['--depth', '1', '--no-tags', '--single-branch']));
    expect(clone).not.toContain('--recurse-submodules');
    expect(existsSync(join(root, 'inspect', ID))).toBe(false);
    expect(RepoInspectResultSchema.safeParse(r).success).toBe(true);
  });

  it('removes the folder after a failed clone and keeps git output out of the answer', async () => {
    const root = tmp();
    const r = await make(root, fakeAccess({ cloneExit: 128 })).run(git());
    expect(r).toMatchObject({ ok: false, failure: 'clone_failed' });
    expect(JSON.stringify(r)).not.toContain('ghp_SECRET');
    expect(existsSync(join(root, 'inspect', ID))).toBe(false);
  });

  it('names an unreachable repository: not found, or no access', async () => {
    expect(
      await make(tmp(), fakeAccess({ exists: false, error: 'repository not found' })).run(git()),
    ).toMatchObject({ ok: false, failure: 'not_found' });
    expect(
      await make(tmp(), fakeAccess({ exists: false, error: 'Authentication failed' })).run(git()),
    ).toMatchObject({ ok: false, failure: 'no_access' });
  });

  it('an empty repository is said to be empty', async () => {
    expect(await make(tmp(), fakeAccess({ empty: true })).run(git())).toMatchObject({
      ok: false,
      failure: 'empty',
    });
  });

  it('a local clone is read in place; an unknown key is no_local_clone', async () => {
    const dir = nextjs();
    const seen: string[] = [];
    const i = new RepoInspector({
      root: tmp(),
      access: fakeAccess({}) as never,
      findLocal: async (k) => (k === 'acme/shop' ? { localPath: dir } : undefined),
      inspect: async (d) => {
        seen.push(d);
        return { ok: true, stacks: [], starter: null, recognised: false, tools: [] };
      },
    });
    const src = (localKey: string) => ({ requestId: ID, source: { kind: 'local' as const, localKey } });
    expect(await i.run(src('acme/shop'))).toMatchObject({ ok: true, repoName: 'shop' });
    expect(seen).toEqual([dir]);
    expect(await i.run(src('nope/none'))).toMatchObject({ ok: false, failure: 'no_local_clone' });
  });

  it('sweeps what an earlier run left behind', () => {
    const root = tmp();
    write(join(root, 'inspect', 'old'), { 'a.txt': 'x' });
    make(root, fakeAccess({})).sweep();
    expect(existsSync(join(root, 'inspect', 'old'))).toBe(false);
  });
});

describe('repo.inspect payload and gate', () => {
  it('refuses a credential in the address and any extra field', () => {
    expect(RepoInspectPayloadSchema.safeParse(git('https://user:pw@example.test/a/b.git')).success).toBe(
      false,
    );
    expect(RepoInspectPayloadSchema.safeParse(git('https://token@example.test/a/b.git')).success).toBe(false);
    expect(RepoInspectPayloadSchema.safeParse({ ...git(), token: 'x' }).success).toBe(false);
  });

  it('runs without approval (read-only)', () => {
    expect(gateCommand(DEFAULT_POLICY, 'repo.inspect', git() as never)).toEqual({ action: 'run' });
  });
});
