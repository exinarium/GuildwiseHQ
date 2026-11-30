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
  const d = mkdtempSync(join(base, 'p3w-home-'));
  homes.push(d);
  return d;
}
afterAll(() => {
  for (const d of homes.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

/**
 * gate-fixes-5 (F1) with the real bubblewrap through ClaudeCodeAdapter: an approved write outside the box lands on the real
 * disk (Allow once: the folder re-derived from the approved command; Always: an `allowedPaths` folder), exactly that
 * folder and nothing else; the box root is read-only, so an unbound write fails loudly instead of vanishing.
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
  /** p3 card 8: the `--write` folders a LOCAL yes passed (`onceWriteFolders`). */
  once?: (home: string) => string[];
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
      ...(o.once ? { onceWriteFolders: o.once(home) } : {}),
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

/**
 * p3 card 8, T8a (the box part) with the real bubblewrap: the `--write` folders a LOCAL yes passed open as Allow once
 * folders through the same `openGrantFolder` (ceiling, deny lists): the write lands; a folder above the ceiling or in a
 * denied folder is never opened, even when it reaches the box; without `onceWriteFolders` (passkey, auto, an R2 replay)
 * nothing is opened.
 */
describe.skipIf(!bwrapOk)(
  'p3 card 8: --write folders open after a local yes, inside the ceiling only',
  () => {
    const W = (dir: string) => `mkdir -p ${dir} && printf w > ${dir}/note.txt`;
    it('a --write folder under the ceiling is opened for this request and the write lands', async () => {
      const r = await outerRun({
        roots: ['work'],
        once: (h) => [`${h}/work/site`],
        script: (h, _root, out) => `${W(`${h}/work/site`)} && echo W-RC0 >> ${out}`,
      });
      expect(r.out).toContain('W-RC0');
      expect(readFileSync(join(r.home, 'work', 'site', 'note.txt'), 'utf8')).toBe('w');
      expect(r.guardCfg?.writeRoots).toContain(join(r.home, 'work', 'site'));
      expect(r.instructions).toContain(`On the real disk for this request: ${join(r.home, 'work', 'site')}`);
    }, 60_000);

    it('without onceWriteFolders (no local yes) the same write fails and leaves nothing', async () => {
      const r = await outerRun({
        roots: ['work'],
        script: (h, _root, out) =>
          `${W(`${h}/work/site`)} 2>/dev/null && echo W-WROTE >> ${out} || echo W-REFUSED >> ${out}`,
      });
      expect(r.out).toContain('W-REFUSED');
      expect(existsSync(join(r.home, 'work', 'site'))).toBe(false);
    }, 60_000);

    it('a --write folder above the ceiling or in a denied folder is re-checked and never opened', async () => {
      const r = await outerRun({
        roots: ['work'],
        setup: (h) => mkdirSync(join(h, 'other'), { recursive: true }),
        once: (h) => [`${h}/other/site`, `${h}/.ssh/keys`],
        script: (h, _root, out) =>
          [
            `${W(`${h}/other/site`)} 2>/dev/null && echo A-WROTE >> ${out} || echo A-REFUSED >> ${out}`,
            `${W(`${h}/.ssh/keys`)} 2>/dev/null && echo S-WROTE >> ${out} || echo S-REFUSED >> ${out}`,
          ].join('\n'),
      });
      expect(r.out).toContain('A-REFUSED');
      expect(r.out).toContain('S-REFUSED');
      expect(existsSync(join(r.home, 'other', 'site'))).toBe(false);
      expect(existsSync(join(r.home, '.ssh', 'keys'))).toBe(false);
      expect(r.instructions).toContain('Not opened:');
    }, 60_000);
  },
);
