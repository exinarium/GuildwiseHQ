import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import {
  foldWriteProbe,
  leakMessage,
  probeKey,
  probeScript,
  probeTargets,
  probeVerdict,
  runWriteProbe,
  WriteProbeCache,
} from '../src/sandbox/write-probe.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function dirs() {
  const root = realpathSync(tmp('wp-'));
  const home = join(root, 'home');
  const runner = join(home, 'runner');
  const tools = join(home, 'tools');
  for (const d of [home, join(home, '.config'), join(home, '.local'), runner, tools])
    mkdirSync(d, { recursive: true });
  const targets = probeTargets({ accountHome: home, runnerRoot: runner, toolchainsRoot: tools });
  return { root, home, runner, tools, targets };
}

const sh = (script: string) => execFileSync('/bin/sh', ['-c', script]);

describe('the write probe', () => {
  it('targets only folders the runner account can write, each once', () => {
    const { home, targets } = dirs();
    expect(targets.map((t) => t.dir)).toEqual(
      expect.arrayContaining([home, join(home, '.config'), join(home, '.local')]),
    );
    expect(targets.map((t) => t.dir)).not.toContain(join(home, 'missing'));
    const none = probeTargets({
      accountHome: home,
      runnerRoot: home,
      toolchainsRoot: join(home, 'missing'),
      writable: () => false,
    });
    expect(none).toEqual([]);
  });

  it('also tries the system folders the account may write (/var, /opt, /run, /root, /mnt) and the program libraries', () => {
    const { home } = dirs();
    const all = probeTargets({
      accountHome: home,
      runnerRoot: join(home, 'runner'),
      toolchainsRoot: join(home, 'tools'),
      mainClone: join(home, 'src', 'repo'),
      writable: () => true,
    }).map((t) => t.dir);
    expect(all).toEqual(
      expect.arrayContaining([
        join(home, '.local', 'lib'),
        join(home, 'src', 'repo'),
        '/var/tmp',
        '/var',
        '/opt',
        '/run',
        '/root',
        '/mnt',
      ]),
    );
  });

  it('a leaky fixture (the script runs unconfined): every target is reported and the canaries are removed', async () => {
    const { home, targets } = dirs();
    const r = await runWriteProbe({
      targets,
      run: async (script) => {
        sh(script);
      },
      runtime: 'Claude Code',
      version: '9.9.9',
      mode: 'builder',
    });
    expect(r.state).toBe('leaked');
    if (r.state !== 'leaked') return;
    expect(r.wrote).toEqual(targets.map((t) => t.label));
    expect(readdirSync(home).filter((f) => f.startsWith('.guildwise-write-probe'))).toEqual([]);
    const m = leakMessage(r);
    expect(m).toContain('Shell commands of Claude Code 9.9.9 could write outside');
    expect(m).toContain('Agent shifts on Claude Code do not start');
    expect(m).not.toContain(home);
  });

  it('a contained box (the script writes nothing outside): contained', async () => {
    const { targets } = dirs();
    const r = await runWriteProbe({
      targets,
      run: async () => {},
      runtime: 'x',
      version: '1',
      mode: 'reviewer',
    });
    expect(r.state).toBe('contained');
  });

  it('a run that fails is `failed` with its reason, and cleans up what it wrote', async () => {
    const { home, targets } = dirs();
    const r = await runWriteProbe({
      targets,
      run: async (script) => {
        sh(script);
        throw new Error('the box did not start');
      },
      runtime: 'x',
      version: '1',
      mode: 'builder',
    });
    expect(r).toMatchObject({ state: 'failed', reason: 'the box did not start' });
    expect(readdirSync(home).filter((f) => f.startsWith('.guildwise-write-probe'))).toEqual([]);
  });

  it('the host check is the truth: only canaries that exist count', () => {
    const { targets } = dirs();
    sh(probeScript(targets.slice(0, 1), 'tok1'));
    expect(probeVerdict(targets, 'tok1')).toEqual([targets[0]?.label]);
    expect(probeVerdict(targets, 'tok1')).toEqual([]);
    expect(() => probeScript(targets, "a'b")).toThrow(/plain word/);
  });

  it('the cache: one probe per key, stored under state/, a failed run tried again', async () => {
    const { runner } = dirs();
    const cache = new WriteProbeCache(runner);
    const key = probeKey({
      runtime: 'claude-code',
      cliVersion: '2.1.400',
      runnerVersion: '1.0.0',
      mode: 'builder',
    });
    let runs = 0;
    const probe = async () => {
      runs++;
      return { state: 'contained' as const, checkedAt: 'now' };
    };
    await Promise.all([cache.ensure(key, probe), cache.ensure(key, probe)]);
    await cache.ensure(key, probe);
    expect(runs).toBe(1);
    expect(existsSync(join(runner, 'state', 'write-probe.json'))).toBe(true);
    expect(new WriteProbeCache(runner).get(key)?.state).toBe('contained');
    let failed = 0;
    const bad = async () => {
      failed++;
      return { state: 'failed' as const, reason: 'x', checkedAt: 'now' };
    };
    await cache.ensure('other', bad);
    await cache.ensure('other', bad);
    expect(failed).toBe(2);
  });

  it('the status: a leak makes an enforced runtime unavailable (unsandboxed where allowed); anything else unchanged', () => {
    const enforced = { state: 'enforced' as const, reason: 'bubblewrap + socat' };
    const leak = {
      state: 'leaked' as const,
      wrote: ['the Guildwise tool folder'],
      runtime: 'Claude Code',
      version: '1',
      mode: 'builder',
      checkedAt: 'now',
    };
    expect(foldWriteProbe(enforced, leak, false)).toEqual({
      state: 'unavailable',
      reason: leakMessage(leak),
    });
    expect(foldWriteProbe(enforced, leak, true).state).toBe('unsandboxed');
    expect(foldWriteProbe(enforced, { state: 'contained', checkedAt: 'now' }, false)).toBe(enforced);
    expect(foldWriteProbe(enforced, { state: 'failed', reason: 'x', checkedAt: 'now' }, false)).toBe(
      enforced,
    );
    expect(foldWriteProbe(enforced, undefined, false)).toBe(enforced);
  });

  it('the Claude Code adapter: a recorded leak is not "enforced" and refuses shifts with the message', () => {
    const { root } = dirs();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    for (const t of ['bwrap', 'socat'])
      execFileSync('/bin/sh', ['-c', `printf '#!/bin/sh\\n' > ${bin}/${t}; chmod +x ${bin}/${t}`]);
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ sandbox: 'required' }),
      undefined,
      {
        platform: 'linux',
        pathVar: `${bin}:/usr/bin:/bin`,
      },
    );
    expect(adapter.sandboxStatus().state).toBe('enforced');
    adapter.recordWriteProbe({ state: 'contained', checkedAt: 'now' });
    expect(adapter.sandboxStatus().state).toBe('enforced');
    adapter.recordWriteProbe({
      state: 'leaked',
      wrote: ['the home folder of the account the Guildwise app runs as'],
      runtime: 'Claude Code',
      version: '2.1.400',
      mode: 'builder',
      checkedAt: 'now',
    });
    expect(adapter.sandboxStatus()).toMatchObject({ state: 'unavailable' });
    expect(adapter.sandboxStatus().reason).toContain('could write outside the agent');
  });
});
