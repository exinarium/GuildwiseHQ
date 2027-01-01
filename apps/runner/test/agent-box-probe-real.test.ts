import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeAgentBoxWrites } from '../src/sandbox/agent-box-probe.ts';
import { probeTargets } from '../src/sandbox/write-probe.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0 &&
  probeHarnessSandbox('linux').ok;

/**
 * The write check in the real agent box (bubblewrap): the shell of a session that may edit and of one that may not cannot write
 * in the account's home, its settings and programs folders, a tool folder or `/var/tmp`, while its own home, scratch, temp and
 * (editing only) working folders are writable. Both with the shell-environment scrub variable set and unset.
 */
describe.skipIf(!bwrapOk)('the write check in the real agent box', () => {
  for (const scrub of ['1', undefined])
    it(`contains the shell (scrub variable ${scrub ? 'set' : 'unset'})`, async () => {
      const root = realpathSync(tmp('abp-real-'));
      const tools = join(root, 'tools');
      const runner = join(root, 'runner');
      mkdirSync(tools);
      mkdirSync(runner);
      const saved = process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
      if (scrub) process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = scrub;
      else delete process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
      try {
        const targets = probeTargets({ accountHome: homedir(), runnerRoot: runner, toolchainsRoot: tools });
        // the folders the test user can write outside the box: at least the temp ones made here
        expect(targets.length).toBeGreaterThanOrEqual(2);
        const r = await probeAgentBoxWrites({
          workRoot: join(runner, 'state', 'write-probe-work'),
          targets,
          toolchainReadDirs: [tools],
          runtime: 'Claude Code',
          version: 'test',
        });
        expect(r).toMatchObject({ state: 'contained' });
        expect(readdirSync(tools)).toEqual([]);
      } finally {
        if (saved === undefined) delete process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
        else process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = saved;
      }
    }, 60_000);
});
