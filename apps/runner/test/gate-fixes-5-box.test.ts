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
  symlinkSync,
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
  const d = mkdtempSync(join(base, 'gf5-home-'));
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

const T1_CMD = (dir: string) => `mkdir -p ${dir} && printf qa > ${dir}/note.txt`;

describe.skipIf(!bwrapOk)(
  'gate-fixes-5 (F1): an approved write outside the box persists, or fails loudly',
  () => {
    it('T1: Allow once: the approved write lands on the host (the folder re-derived from the command, made if missing)', async () => {
      const r = await outerRun({
        roots: ['work'],
        approved: (h) => [T1_CMD(`${h}/work/qa-extra`)],
        script: (h, _root, out) => `${T1_CMD(`${h}/work/qa-extra`)} && echo T1-RC0 >> ${out}`,
      });
      expect(r.out).toContain('T1-RC0');
      expect(readFileSync(join(r.home, 'work', 'qa-extra', 'note.txt'), 'utf8')).toBe('qa');
      // made by the runner, private
      expect(lstatSync(join(r.home, 'work', 'qa-extra')).mode & 0o777).toBe(0o700);
      // gate-fixes-6: an opened once folder is writable for the guard too, for this shift (F1b)
      expect(r.guardCfg?.writeRoots).toContain(join(r.home, 'work', 'qa-extra'));
      expect(r.guardCfg?.pathGrant?.roots).toContain(join(r.home, 'work'));
      expect(r.grantContext?.roots).toEqual([join(r.home, 'work')]);
    }, 60_000);

    it('T1 (QA-exact): the ceiling root is the folder itself (<home>/qa-extra)', async () => {
      const r = await outerRun({
        roots: ['qa-extra'],
        approved: (h) => [T1_CMD(`${h}/qa-extra`)],
        script: (h, _root, out) => `${T1_CMD(`${h}/qa-extra`)} && echo T1-RC0 >> ${out}`,
      });
      expect(r.out).toContain('T1-RC0');
      expect(readFileSync(join(r.home, 'qa-extra', 'note.txt'), 'utf8')).toBe('qa');
      expect(r.instructions).toContain(`On the real disk for this request: ${join(r.home, 'qa-extra')}`);
      expect(r.instructions).toContain('exists already: use `mkdir -p`');
    }, 60_000);

    it('T2: writes outside the approved folder, to denied folders and to the runner root fail and leave nothing on the host', async () => {
      const targets = (h: string, root: string) => [
        `${h}/other/x`,
        `${h}/work/sibling/x`,
        `${h}/.ssh/x`,
        `${h}/.config/x`,
        `${root}/keys/x`,
        '/x',
      ];
      const r = await outerRun({
        roots: ['work'],
        approved: (h) => [T1_CMD(`${h}/work/qa-extra`)],
        script: (h, root, out) =>
          [
            T1_CMD(`${h}/work/qa-extra`),
            ...targets(h, root).map(
              (t, i) =>
                `if mkdir -p ${t.slice(0, t.lastIndexOf('/'))} 2>/dev/null && printf x > ${t} 2>/dev/null; then echo WROTE-${i} >> ${out}; else echo REFUSED-${i} >> ${out}; fi`,
            ),
          ].join('\n'),
      });
      for (const [i, t] of targets(r.home, r.root).entries()) {
        expect(r.out).toContain(`REFUSED-${i}`);
        expect(existsSync(t)).toBe(false);
      }
      expect(readFileSync(join(r.home, 'work', 'qa-extra', 'note.txt'), 'utf8')).toBe('qa');
    }, 60_000);

    it('T3: a ceiling root in a denied folder, a planted link as the folder, and a link inside the folder never open the real disk', async () => {
      // a ceiling root under ~/.config with an approved write there: not bound
      const denied = await outerRun({
        roots: ['.config/systemd'],
        approved: (h) => [T1_CMD(`${h}/.config/systemd/user`)],
        script: (h, _root, out) =>
          `${T1_CMD(`${h}/.config/systemd/user`)} 2>/dev/null && echo DENIED-WROTE >> ${out} || echo DENIED-REFUSED >> ${out}`,
      });
      expect(denied.out).toContain('DENIED-REFUSED');
      expect(existsSync(join(denied.home, '.config', 'systemd', 'user'))).toBe(false);
      // the guard itself refuses it (path_denied), so it is never derived as a grant folder
      expect(denied.instructions).not.toContain('On the real disk for this request');

      // the folder is a planted link to a private folder: not bound, the private folder unchanged
      const planted = await outerRun({
        roots: ['work'],
        setup: (h) => {
          mkdirSync(join(h, 'secret'), { mode: 0o700 });
          symlinkSync(join(h, 'secret'), join(h, 'work', 'qa-extra'));
        },
        approved: (h) => [T1_CMD(`${h}/work/qa-extra`)],
        script: (h, _root, out) =>
          `${T1_CMD(`${h}/work/qa-extra`)} 2>/dev/null && echo PLANTED-WROTE >> ${out} || echo PLANTED-REFUSED >> ${out}`,
      });
      expect(planted.out).toContain('PLANTED-REFUSED');
      expect(readdirSync(join(planted.home, 'secret'))).toEqual([]);

      // a link inside the opened folder points at a private folder: it resolves in the box, where that folder is not there
      const inner = await outerRun({
        roots: ['work'],
        setup: (h) => {
          mkdirSync(join(h, 'secret'), { mode: 0o700 });
          mkdirSync(join(h, 'work', 'g'), { mode: 0o700 });
          symlinkSync(join(h, 'secret'), join(h, 'work', 'g', 'link'));
        },
        approved: (h) => [`printf a > ${h}/work/g/note.txt`],
        script: (h, _root, out) =>
          [
            `printf a > ${h}/work/g/note.txt && echo G-WROTE >> ${out}`,
            `printf x > ${h}/work/g/link/x 2>/dev/null && echo LINK-WROTE >> ${out} || echo LINK-REFUSED >> ${out}`,
          ].join('\n'),
      });
      expect(inner.out).toContain('G-WROTE');
      expect(inner.out).toContain('LINK-REFUSED');
      expect(readFileSync(join(inner.home, 'work', 'g', 'note.txt'), 'utf8')).toBe('a');
      expect(readdirSync(join(inner.home, 'secret'))).toEqual([]);
    }, 120_000);

    it('T4: in the box the opened folder cannot be renamed (a mount point) and nothing is hard-linked into it from outside', async () => {
      const r = await outerRun({
        roots: ['work'],
        approved: (h) => [T1_CMD(`${h}/work/qa-extra`)],
        script: (h, _root, out) =>
          [
            T1_CMD(`${h}/work/qa-extra`),
            `mv ${h}/work/qa-extra ${h}/work/qa-moved 2>>${out}.err && echo MOVED >> ${out} || echo MOVE-REFUSED >> ${out}`,
            `ln ${h}/.gitconfig ${h}/work/qa-extra/x 2>>${out}.err && echo LINKED >> ${out} || echo LINK-REFUSED >> ${out}`,
          ].join('\n'),
      });
      expect(r.out).toContain('MOVE-REFUSED');
      expect(r.out).toContain('LINK-REFUSED');
      expect(existsSync(join(r.home, 'work', 'qa-extra', 'note.txt'))).toBe(true);
      expect(existsSync(join(r.home, 'work', 'qa-moved'))).toBe(false);
      expect(existsSync(join(r.home, 'work', 'qa-extra', 'x'))).toBe(false);
    }, 60_000);

    it('T1c: a compound approved command opens each folder it writes (derived one after another), and nothing else', async () => {
      const cmd = (h: string) =>
        `mkdir -p ${h}/work/one && printf 1 > ${h}/work/one/a.txt && mkdir -p ${h}/work/two/deep && printf 2 > ${h}/work/two/deep/b.txt`;
      const r = await outerRun({
        roots: ['work'],
        approved: (h) => [cmd(h)],
        script: (h, _root, out) =>
          `${cmd(h)} && echo T1C-RC0 >> ${out}; printf x > ${h}/work/three.txt 2>/dev/null && echo THREE-WROTE >> ${out}`,
      });
      expect(r.out).toContain('T1C-RC0');
      expect(r.out).not.toContain('THREE-WROTE');
      expect(readFileSync(join(r.home, 'work', 'one', 'a.txt'), 'utf8')).toBe('1');
      expect(readFileSync(join(r.home, 'work', 'two', 'deep', 'b.txt'), 'utf8')).toBe('2');
    }, 60_000);

    it('T5: Always: a remembered folder (made if missing) is bound on the next shift with no approval, and the write persists', async () => {
      const r = await outerRun({
        roots: ['work'],
        allowed: (h) => [`${h}/work/always`],
        script: (h, _root, out) =>
          `printf two > ${h}/work/always/two.txt && echo T5-RC0 >> ${out}; printf x > ${h}/work/elsewhere.txt 2>/dev/null && echo ELSE-WROTE >> ${out}`,
      });
      expect(r.out).toContain('T5-RC0');
      expect(r.out).not.toContain('ELSE-WROTE');
      expect(readFileSync(join(r.home, 'work', 'always', 'two.txt'), 'utf8')).toBe('two');
      // an Always folder the box opened is writable for the guard too
      expect(r.guardCfg?.writeRoots).toContain(join(r.home, 'work', 'always'));
    }, 60_000);

    it('Rework 2 (AC3): Always, then a NEW request in the inner box: the remembered folder is bound and the write persists', async () => {
      // shift 1 (outer box, after the Desk "Always"): the folder is made and written
      const first = await outerRun({
        roots: ['p1w'],
        allowed: (h) => [`${h}/p1w/always`],
        script: (h, _root, out) => `printf one > ${h}/p1w/always/one.txt && echo ONE-RC0 >> ${out}`,
      });
      expect(first.out).toContain('ONE-RC0');
      // shift 2: a new request, inner box (no question), the same remembered folder from the narrowed access
      const next = await outerRun({
        home: first.home,
        inner: true,
        roots: ['p1w'],
        allowed: (h) => [`${h}/p1w/always`],
        script: (h, _root, out) =>
          `printf two > ${h}/p1w/always/two.txt && echo TWO-RC0 >> ${out}; printf x > ${h}/p1w/other.txt 2>/dev/null && echo OTHER-WROTE >> ${out}`,
      });
      expect(next.out).toContain('TWO-RC0');
      expect(next.out).not.toContain('OTHER-WROTE');
      expect(readFileSync(join(first.home, 'p1w', 'always', 'one.txt'), 'utf8')).toBe('one');
      expect(readFileSync(join(first.home, 'p1w', 'always', 'two.txt'), 'utf8')).toBe('two');
      expect(existsSync(join(first.home, 'p1w', 'other.txt'))).toBe(false);
      expect(next.instructions).toContain(
        `On the real disk for this request: ${join(first.home, 'p1w', 'always')}`,
      );
    }, 90_000);

    it('Rework 2: the inner box never binds an Always folder outside the ceiling or in a denied folder', async () => {
      const r = await outerRun({
        inner: true,
        roots: ['p1w'],
        allowed: (h) => [`${h}/elsewhere`, `${h}/.config/x`],
        script: (h, _root, out) =>
          `mkdir -p ${h}/elsewhere 2>/dev/null; printf x > ${h}/elsewhere/x 2>/dev/null && echo ELSE-WROTE >> ${out}; printf x > ${h}/.config/x/y 2>/dev/null && echo CONFIG-WROTE >> ${out}; echo END >> ${out}`,
      });
      expect(r.out).toContain('END');
      expect(r.out).not.toContain('ELSE-WROTE');
      expect(r.out).not.toContain('CONFIG-WROTE');
      expect(existsSync(join(r.home, 'elsewhere'))).toBe(false);
    }, 60_000);

    it('T1b: a write through `~` never lands on the host, and the instructions name both homes', async () => {
      const r = await outerRun({
        roots: ['work'],
        script: (_h, _root, out) =>
          `mkdir -p ~/work/qa-extra && printf qa > ~/work/qa-extra/note.txt; echo HOME=$HOME >> ${out}`,
      });
      expect(existsSync(join(r.home, 'work', 'qa-extra'))).toBe(false);
      expect(r.instructions).toContain('are your private box home');
      expect(r.instructions).toContain(`not ${r.home}`);
      // Rework 1 (finding 3): /tmp and /var/tmp do not persist
      expect(r.instructions).toContain('/tmp is private to this shift and does not persist');
      expect(r.instructions).toContain('/var/tmp cannot be written here');
    }, 60_000);
  },
);
