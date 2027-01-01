import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { scopedClaudeSandbox } from '../src/adapters/claude-scoped-box.ts';
import { launchInHarnessSandbox, probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { DigestCache, rootTreeHash } from '../src/box/tree-hash.ts';
import { pycacheEnv } from '../src/sandbox/sandbox.ts';
import { toolchainsRoot } from '../src/toolchain/user-install.ts';
import { homeTemp } from './bin-home.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();

const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { stdio: 'ignore' }).status === 0 &&
  probeHarnessSandbox('linux').ok;

/** The DevOps Python toolchains of this computer (`<tool folder>/devops/python/<version>/bin/python3`). */
function devopsPythons(): string[] {
  const base = join(toolchainsRoot(homedir()), 'devops', 'python');
  try {
    return readdirSync(base)
      .map((v) => join(base, v, 'bin', 'python3'))
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
}

const hash = (root: string) =>
  rootTreeHash(root, { cache: new DigestCache(), budgetBytes: Number.POSITIVE_INFINITY, racyMs: 0 });

/** Runs `python3` in an agent box (the tool folder read-only) with the session's compiled-file folder in the box home. */
async function inBox(python: string, toolRoot: string, code: string, pythonPath?: string) {
  const area = realpathSync(homeTemp('aom-tpp-'));
  const dirs = {
    home: join(area, 'home'),
    scratch: join(area, 'scratch'),
    tmp: join(area, 'tmp'),
    configDir: join(area, 'config'),
  };
  const cwd = join(area, 'work');
  for (const d of [...Object.values(dirs), cwd]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const launch = await launchInHarnessSandbox({
    cliHosts: [],
    noShellHosts: true,
    sandbox: scopedClaudeSandbox({
      cwd,
      cwdMode: { kind: 'writable' },
      movesBranch: true,
      sandbox: dirs,
      claudeBin: '/bin/sh',
      aomReadPaths: [],
      toolchainReadDirs: [toolRoot],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
    }),
    cmd: {
      bin: python,
      args: ['-c', code],
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: dirs.home,
        TMPDIR: dirs.tmp,
        ...pycacheEnv(dirs.home),
        ...(pythonPath ? { PYTHONPATH: pythonPath } : {}),
      },
    },
  });
  try {
    const r = await execa(launch.command.bin, launch.command.args, {
      cwd,
      env: launch.command.env,
      extendEnv: false,
      reject: false,
      stdin: 'ignore',
      timeout: 120_000,
    });
    return { ...r, home: dirs.home };
  } finally {
    await launch.cleanup();
  }
}

/**
 * A Python toolchain run from an agent shell leaves the tool folder as it was: compiled files go into the agent's own home,
 * the folder is read-only in the box anyway, and the tree hash the pin check compares is unchanged.
 */
describe.skipIf(!bwrapOk)(
  'Python from the agent box does not change the tool folder (real bubblewrap)',
  () => {
    it('a module in a tool folder, imported by the system python3', async () => {
      const tools = realpathSync(homeTemp('aom-tpp-tools-'));
      mkdirSync(join(tools, 'lib'));
      writeFileSync(join(tools, 'lib', 'pinned_mod.py'), 'VALUE = 42\n');
      const before = hash(tools);
      expect(before.kind).toBe('ok');
      const r = await inBox(
        '/usr/bin/python3',
        tools,
        'import pinned_mod; print(pinned_mod.VALUE)',
        join(tools, 'lib'),
      );
      expect(r.exitCode, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe('42');
      expect(readdirSync(join(tools, 'lib')).sort()).toEqual(['pinned_mod.py']);
      expect(hash(tools)).toEqual(before);
      expect(existsSync(join(r.home, '.cache', 'python-pycache'))).toBe(true);
    }, 180_000);

    const pythons = devopsPythons();
    it.skipIf(!pythons.length)(
      "the DevOps Python toolchain of this computer: its folder's tree hash is unchanged",
      async () => {
        for (const py of pythons) {
          const root = realpathSync(join(py, '..', '..'));
          const before = hash(root);
          expect(before.kind, `${root}: ${JSON.stringify(before)}`).toBe('ok');
          const r = await inBox(
            py,
            root,
            'import json, email.mime.text, xml.dom.minidom, sqlite3; print(json.dumps({"ok": True}))',
          );
          expect(r.exitCode, r.stderr).toBe(0);
          expect(r.stdout.trim()).toBe('{"ok": true}');
          expect(hash(root), `the tree of ${root} changed`).toEqual(before);
        }
      },
      600_000,
    );
  },
);
