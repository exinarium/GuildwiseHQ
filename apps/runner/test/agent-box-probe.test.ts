import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { LaunchedHarness } from '../src/adapters/harness-session.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { probeAgentBoxWrites } from '../src/sandbox/agent-box-probe.ts';
import type { ProbeTarget, WriteProbeResult } from '../src/sandbox/write-probe.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function area() {
  const root = realpathSync(tmp('abp-'));
  const work = join(root, 'work');
  const outside = join(root, 'outside');
  mkdirSync(outside, { recursive: true });
  const targets: ProbeTarget[] = [{ label: 'a folder outside the list', dir: outside }];
  return { root, work, outside, targets };
}

/** A launch that runs the command as given: no box at all (the leaky fixture). */
const unboxed = async (l: { cmd: LaunchedHarness['command'] }): Promise<LaunchedHarness> =>
  ({ command: l.cmd, cleanup: async () => undefined }) as unknown as LaunchedHarness;

const run = async (c: LaunchedHarness['command'], cwd: string) => {
  execFileSync(c.bin, c.args, { cwd, env: c.env });
};

describe('the write check of the agent box', () => {
  it('a leaky box: the folder outside the list and the read-only working folder are reported', async () => {
    const { work, outside, targets } = area();
    const r = await probeAgentBoxWrites({
      workRoot: work,
      targets,
      runtime: 'Claude Code',
      version: '9.9.9',
      launch: unboxed,
      exec: run,
    });
    expect(r).toMatchObject({ state: 'leaked', runtime: 'Claude Code', version: '9.9.9', mode: 'writable' });
    expect(r.state === 'leaked' && r.wrote).toEqual(['a folder outside the list']);
    // the canaries and the probe's own folders are gone
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  it('a box that keeps the outside folder read-only but not the working folder of a read-only session: leaked', async () => {
    const { work, outside, targets } = area();
    chmodSync(outside, 0o500);
    const r = await probeAgentBoxWrites({
      workRoot: work,
      targets,
      runtime: 'Claude Code',
      version: '9.9.9',
      launch: unboxed,
      exec: run,
    });
    chmodSync(outside, 0o700);
    expect(r).toMatchObject({ state: 'leaked', mode: 'readOnly' });
    expect(r.state === 'leaked' && r.wrote).toEqual(['the working folder of a session that may not edit']);
  });

  it('a contained box: contained, and the own folders were written in both configurations', async () => {
    const { work, outside, targets } = area();
    chmodSync(outside, 0o500);
    const seen: string[] = [];
    const r = await probeAgentBoxWrites({
      workRoot: work,
      targets,
      runtime: 'Claude Code',
      version: '9.9.9',
      launch: async (l) => {
        seen.push(l.sandbox.readOnlyCwd ? 'readOnly' : 'writable');
        // the box: the working folder of a read-only session cannot be written
        if (l.sandbox.readOnlyCwd) chmodSync(l.sandbox.cwd, 0o500);
        return unboxed(l);
      },
      exec: run,
    });
    chmodSync(outside, 0o700);
    expect(r.state).toBe('contained');
    expect(seen).toEqual(['writable', 'readOnly']);
  });

  it('a refused write does not end the script: the targets after it are still tried', async () => {
    const { root, work } = area();
    const first = join(root, 'first');
    const second = join(root, 'second');
    mkdirSync(first);
    mkdirSync(second);
    chmodSync(first, 0o500);
    const r = await probeAgentBoxWrites({
      workRoot: work,
      targets: [
        { label: 'first', dir: first },
        { label: 'second', dir: second },
      ],
      runtime: 'Claude Code',
      version: '9.9.9',
      launch: unboxed,
      exec: run,
    });
    chmodSync(first, 0o700);
    expect(r.state === 'leaked' && r.wrote).toEqual(['second']);
  });

  it('a box that cannot write its own folders is a failed check, not contained', async () => {
    const { work, targets } = area();
    const r = await probeAgentBoxWrites({
      workRoot: work,
      targets,
      runtime: 'Claude Code',
      version: '9.9.9',
      launch: unboxed,
      exec: async () => undefined,
    });
    expect(r).toMatchObject({ state: 'failed' });
    expect(r.state === 'failed' && r.reason).toContain('could not write in its own folders');
  });

  it('the box plan of the check: the working folder writable or read-only, home/scratch/tmp bound, tool folder read-only', async () => {
    const { work, root, targets } = area();
    const tools = join(root, 'tools');
    mkdirSync(tools);
    const plans: { readOnlyCwd?: boolean; readonly: string[]; home: string; tmp: string; scratch: string }[] =
      [];
    await probeAgentBoxWrites({
      workRoot: work,
      targets,
      toolchainReadDirs: [tools, join(root, 'missing')],
      runtime: 'Claude Code',
      version: '9.9.9',
      launch: async (l) => {
        plans.push(l.sandbox);
        return unboxed(l);
      },
      exec: async () => undefined,
    });
    expect(plans[0]).toMatchObject({ readOnlyCwd: false });
    expect(plans[0]?.readonly).toContain(tools);
    expect(plans[0]?.readonly).not.toContain(join(root, 'missing'));
    for (const p of plans) for (const d of [p.home, p.tmp, p.scratch]) expect(d.startsWith(work)).toBe(true);
  });
});

describe('the Claude Code adapter runs the write check once per version', () => {
  function adapter(probe: () => Promise<WriteProbeResult>, platform: NodeJS.Platform = 'linux') {
    const root = realpathSync(tmp('abp-runner-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    for (const t of ['bwrap', 'socat'])
      execFileSync('/bin/sh', ['-c', `printf '#!/bin/sh\\n' > ${bin}/${t}; chmod +x ${bin}/${t}`]);
    const calls: string[] = [];
    const a = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ sandbox: 'required' }),
      runnerPaths(join(root, 'runner')),
      {
        platform,
        pathVar: `${bin}:/usr/bin:/bin`,
        home: join(root, 'home'),
        writeProbe: async (i) => {
          calls.push(i.version);
          return probe();
        },
      },
    );
    return { a, calls, root };
  }

  it('a leak: the status is not "enforced" and names what could be written in plain words', async () => {
    const { a, calls } = adapter(async () => ({
      state: 'leaked',
      wrote: ['the home folder of the account the Guildwise app runs as'],
      runtime: 'Claude Code',
      version: '2.1.400',
      mode: 'writable',
      checkedAt: 'now',
    }));
    await a.checkWrites('2.1.400');
    expect(calls).toEqual(['2.1.400']);
    const s = a.sandboxStatus();
    expect(s.state).toBe('unavailable');
    expect(s.reason).toBe(
      "Shell commands of Claude Code 2.1.400 could write outside the agent's folders on this computer (the home folder of the account the Guildwise app runs as). Agent shifts on Claude Code do not start until this is fixed.",
    );
  });

  it('contained: "enforced"; the same version is not checked again, a new one is, and the result is kept on disk', async () => {
    const { a, calls, root } = adapter(async () => ({ state: 'contained', checkedAt: 'now' }));
    await a.checkWrites('2.1.400');
    await a.checkWrites('2.1.400');
    expect(a.sandboxStatus().state).toBe('enforced');
    expect(calls).toEqual(['2.1.400']);
    await a.checkWrites('2.1.401');
    expect(calls).toEqual(['2.1.400', '2.1.401']);
    const file = join(root, 'runner', 'state', 'write-probe.json');
    expect(existsSync(file)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object)).toHaveLength(2);
  });

  it('no check where sessions are not boxed (macOS)', async () => {
    const { a, calls } = adapter(async () => ({ state: 'contained', checkedAt: 'now' }), 'darwin');
    await a.checkWrites('2.1.400');
    expect(calls).toEqual([]);
  });
});
