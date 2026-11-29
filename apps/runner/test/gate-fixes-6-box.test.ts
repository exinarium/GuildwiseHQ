import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { probeDevopsBox, probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { binHome } from './bin-home.ts';

/**
 * The test homes live OUTSIDE /tmp: every box has a writable tmpfs at /tmp and the guard treats /tmp as the session's own,
 * so a home under /tmp would hide exactly what is tested here (a write that needs the real disk).
 */
const homes: string[] = [];
function nonTmpHome(): string {
  const base = join(userInfo().homedir, '.cache', 'aom-runner-tests');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const d = mkdtempSync(join(base, 'gf6-home-'));
  homes.push(d);
  return d;
}
afterAll(() => {
  for (const d of homes.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

/**
 * gate-fixes-6 (F1b) with the real bubblewrap through ClaudeCodeAdapter: an Allow once folder the outer box opened is a
 * guard write root for the shift, so the approved write passes whatever the agent appends (`; echo exit=$?`, a `cat`),
 * and its file lands on the host. Everything outside the folder, `~` spellings and `.git` inside it stay refused.
 */

const bwrapOk =
  process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok && probeDevopsBox().ok;

interface RunOpts {
  /** Folders (relative to the home) that are ceiling roots; made before the run unless `noMake`. */
  roots: string[];
  approved?: (home: string) => string[];
  allowed?: (home: string) => string[];
  /** Prepare the home before the run (links, files). */
  setup?: (home: string, root: string) => void;
  script: (home: string, root: string, out: string) => string;
  /** Rework 2: start the INNER box (a new request that did not leave the box) with these Always folders. */
  inner?: boolean;
  /** Reuse this home (a second shift on the same computer). */
  home?: string;
}

async function outerRun(o: RunOpts) {
  const { ClaudeCodeAdapter } = await import('../src/adapters/claude-code.ts');
  const { ClaudeRuntimeConfigSchema } = await import('../src/config.ts');
  const { runnerPaths } = await import('../src/paths.ts');
  const { ensureSandbox } = await import('../src/sandbox/sandbox.ts');
  const home = o.home ?? realpathSync(nonTmpHome());
  chmodSync(home, 0o755);
  const policy = join(home, '.config', 'aom-runner');
  mkdirSync(policy, { recursive: true });
  if (!existsSync(join(home, '.ssh'))) mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = t\n');
  const root = join(home, '.aom-runner');
  const paths = runnerPaths(root);
  for (const r of o.roots) {
    if (existsSync(join(home, r))) continue;
    mkdirSync(join(home, r), { recursive: true });
    chmodSync(join(home, r), 0o755);
  }
  o.setup?.(home, root);
  const sb = await ensureSandbox(paths, '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'Forge');
  const requestId = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
  const cwd = join(sb.root, 'devops', requestId);
  mkdirSync(cwd, { recursive: true });
  const out = join(cwd, 'out.txt');
  const bin = join(binHome(), 'claude');
  writeFileSync(bin, `#!/bin/bash\n${o.script(home, root, out)}\nsleep 1\nexit 0\n`, { mode: 0o755 });
  const savedPolicy = process.env.AOM_RUNNER_POLICY_DIR;
  process.env.AOM_RUNNER_POLICY_DIR = policy;
  process.env.AOM_CLAUDE_SMOKE = '1';
  let guardCfg: Record<string, any> | undefined;
  let grantContext: Record<string, any> | undefined;
  let grantFolders: string[] | undefined;
  let instructions = '';
  try {
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin,
        sandbox: 'required',
        authMode: 'api_key',
        apiKey: 'sk-ant-test-key',
      }),
      paths,
      { home } as never,
    );
    const perms = BUILTIN_ROLES.find((r) => r.key === 'devops')?.permissions;
    const allowed = o.allowed?.(home) ?? [];
    const s = await adapter.start({
      shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
      prompt: 'go',
      instructionsMarkdown: 'BASE',
      kind: 'devops',
      cwd,
      sandbox: sb,
      agent: {
        agentId: 'a',
        name: 'Forge',
        roleKey: 'devops',
        seniority: 'senior',
        runtime: 'claude-code',
        model: 'claude-opus-5-5',
        skills: [],
        permissions: perms,
        isDevops: true,
      },
      env: { PATH: '/usr/bin:/bin' },
      addDirs: [],
      readDirs: [],
      maxShiftMinutes: 5,
      boxRequestId: requestId,
      ceilingRoots: o.roots.map((r) => join(home, r)),
      ...(o.inner
        ? { devopsBox: true, alwaysWriteFolders: allowed }
        : {
            devopsGuard: {
              sessionRef: 's',
              shiftKind: 'devops',
              protectedBranches: [],
              approvedCommands: o.approved?.(home) ?? [],
              access: { allowInstall: false, allowDocker: false, allowedPaths: allowed },
            },
          }),
    } as never);
    guardCfg = (s as unknown as { guardConfig?: Record<string, any> }).guardConfig;
    grantContext = (s as unknown as { grantContext?: Record<string, any> }).grantContext;
    grantFolders = (s as unknown as { grantFolders?: string[] }).grantFolders;
    instructions = findInstructions(join(dirname2(sb.home), 'config', o.inner ? 'inner' : 'outer'));
    for await (const _e of s.events()) {
      // drain
    }
  } finally {
    delete process.env.AOM_CLAUDE_SMOKE;
    if (savedPolicy === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
    else process.env.AOM_RUNNER_POLICY_DIR = savedPolicy;
  }
  return {
    home,
    root,
    out: existsSync(out) ? readFileSync(out, 'utf8') : '',
    guardCfg,
    grantContext,
    grantFolders,
    instructions,
  };
}

const dirname2 = (p: string): string => p.slice(0, p.lastIndexOf('/'));

/** The CLAUDE.md the box config dir got (wherever the level's folder is), or ''. */
function findInstructions(dir: string): string {
  const walk = (d: string, depth: number): string => {
    if (depth > 4 || !existsSync(d)) return '';
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      try {
        if (lstatSync(p).isDirectory()) {
          const r = walk(p, depth + 1);
          if (r) return r;
        } else if (n === 'CLAUDE.md') {
          const t = readFileSync(p, 'utf8');
          if (t.includes('Writing on this computer')) return t;
        }
      } catch {}
    }
    return '';
  };
  return walk(dir, 0);
}

describe.skipIf(!bwrapOk)(
  'gate-fixes-6 (F1b): Allow once opens the folder for the shift, not one exact string',
  () => {
    it('U1: the approved command with `; echo exit=$?; cat` passes the guard and its file lands on the host; G outside, `~` and `.git` are refused', async () => {
      const F = (h: string) => `${h}/work/qa-extra`;
      const approved = (h: string) => `mkdir -p ${F(h)}/x && printf qa > ${F(h)}/x/n`;
      const suffixed = (h: string) => `${approved(h)}; echo exit=$?; cat ${F(h)}/x/n`;
      const r = await outerRun({
        roots: ['work'],
        approved: (h) => [approved(h)],
        script: (h, _root, out) => `{ ${suffixed(h)}; } >> ${out}`,
      });
      const { classifyCommand } = await import('../src/devops/guard.ts');
      const cfg = r.guardCfg as never;
      const cwd = '/nonexistent-cwd';
      const h = r.home;
      expect(classifyCommand(suffixed(h), cfg, cwd).decision).toBe('allowed');
      // a different command spelling inside the folder passes too (the folder is writable for the shift)
      expect(
        classifyCommand(`printf b > ${F(h)}/x/other.txt && cat ${F(h)}/x/other.txt`, cfg, cwd).decision,
      ).toBe('allowed');
      const outside = classifyCommand(`printf x > ${h}/other/y`, cfg, cwd);
      expect(outside.decision).toBe('refused');
      expect(['path_beyond_limit', 'paths']).toContain(outside.rule);
      expect(outside.reason).toContain(`Writable for this shift: ${F(h)}/x`);
      expect(classifyCommand('printf x > ~/work/qa-extra/z', cfg, cwd).rule).toBe('path_spelling');
      expect(classifyCommand(`printf x > ${F(h)}/x/.git/config`, cfg, cwd).rule).toBe('path_denied');
      // the box agrees: the suffixed line ran and the file is on the host
      expect(r.out).toContain('exit=0');
      expect(r.out).toContain('qa');
      expect(readFileSync(join(F(h), 'x', 'n'), 'utf8')).toBe('qa');
      // Claude's own Edit/Write tools and the runner's messages get the same folder
      // the folder the approved mkdir creates is the one opened (F/x), and only that one
      expect(r.guardCfg?.pathGrant?.granted).toContain(`${F(h)}/x`);
      expect(r.guardCfg?.writeRoots).toContain(`${F(h)}/x`);
      expect(r.grantFolders).toEqual([`${F(h)}/x`]);
      expect(classifyCommand(`printf x > ${F(h)}/beside.txt`, cfg, cwd).decision).toBe('refused');
    }, 60_000);

    it('U2: the inner box gets nothing new (no guard, no grant folders on the session); its Always folder still binds', async () => {
      const r = await outerRun({
        inner: true,
        roots: ['work'],
        allowed: (h) => [`${h}/work/always`],
        script: (h, _root, out) => `printf two > ${h}/work/always/two.txt && echo TWO-RC0 >> ${out}`,
      });
      expect(r.out).toContain('TWO-RC0');
      expect(r.guardCfg).toBeUndefined();
      expect(r.grantFolders).toBeUndefined();
    }, 60_000);
  },
);
