import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { probeDevopsBoxStart, probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { OpencodeAdapter } from '../src/adapters/opencode.ts';
import { probeDevopsBoxWrites } from '../src/box/devops-write-check.ts';
import { GeminiRuntimeConfigSchema, OpencodeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { WriteCheckQueue } from '../src/sandbox/box-write-check.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0 &&
  probeHarnessSandbox('linux').ok;

/** A runner root and an account home of the test's own (the targets are folders the test may write outside the box). */
function place() {
  const base = realpathSync(tmp('bwc-real-'));
  const root = join(base, 'runner');
  const home = join(base, 'home');
  const tools = join(home, '.local', 'share', 'guildwise', 'toolchains');
  for (const d of [root, home, join(home, '.config'), tools]) mkdirSync(d, { recursive: true });
  return { base, root, home, tools };
}

/**
 * The write check in the real session box of each runtime (bubblewrap): the probe runs `/bin/sh` in the box the runtime's own
 * session builder makes, once for a session that may edit and once for one that may not. Each expects `contained`.
 */
describe.skipIf(!bwrapOk)('the write check in the real runtime boxes', () => {
  const make = {
    codex: (p: ReturnType<typeof place>, queue: WriteCheckQueue) =>
      new CodexAdapter(
        { enabled: true, bin: '/bin/sh', authMode: 'login', toolchainPaths: [], sandbox: 'harness' } as never,
        runnerPaths(p.root),
        { home: p.home, platform: 'linux', writeCheckQueue: queue } as never,
      ),
    gemini: (p: ReturnType<typeof place>, queue: WriteCheckQueue) =>
      new GeminiAdapter(
        GeminiRuntimeConfigSchema.parse({ bin: '/bin/sh' }) as never,
        runnerPaths(p.root),
        undefined,
        { home: p.home, platform: 'linux', writeCheckQueue: queue } as never,
      ),
    opencode: (p: ReturnType<typeof place>, queue: WriteCheckQueue) =>
      new OpencodeAdapter(
        OpencodeRuntimeConfigSchema.parse({ bin: '/bin/sh' }) as never,
        runnerPaths(p.root),
        undefined,
        { home: p.home, platform: 'linux', writeCheckQueue: queue } as never,
      ),
  };
  for (const id of ['codex', 'gemini', 'opencode'] as const)
    it(`contains the shell of a ${id} session`, async () => {
      const p = place();
      const queue = new WriteCheckQueue();
      queue.open();
      const check = make[id](p, queue).writeCheck;
      expect(check).toBeDefined();
      check?.note('test');
      await check?.idle(60_000);
      expect(check?.last()).toMatchObject({ state: 'contained' });
      expect(readdirSync(p.tools)).toEqual([]);
    }, 90_000);
});

describe.skipIf(!bwrapOk || !probeDevopsBoxStart('linux').ok)(
  'the write check in the real DevOps box',
  () => {
    it('contains the shell at both levels; an approved folder is not reported', async () => {
      const p = place();
      const approved = join(p.base, 'approved');
      mkdirSync(approved);
      const r = await probeDevopsBoxWrites({
        runnerRoot: p.root,
        accountHome: p.home,
        approvedFolders: [approved],
        version: 'test',
      });
      expect(r).toMatchObject({ state: 'contained' });
    }, 90_000);
  },
);
