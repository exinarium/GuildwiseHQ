import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import type { HarnessLaunch, LaunchedHarness } from '../src/adapters/harness-session.ts';
import { OpencodeAdapter } from '../src/adapters/opencode.ts';
import { GeminiRuntimeConfigSchema, OpencodeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import type { AgentBoxProbeInput, ProbeDirs } from '../src/sandbox/agent-box-probe.ts';
import { WriteCheckQueue } from '../src/sandbox/box-write-check.ts';
import { probeKey, WriteProbeCache, type WriteProbeResult } from '../src/sandbox/write-probe.ts';
import { RUNNER_VERSION } from '../src/version.ts';

const AT = '2027-01-02T00:00:00.000Z';
type Verdict = 'contained' | 'leaked' | 'failed' | 'throws';
type Id = 'codex' | 'gemini' | 'opencode';
const LABEL: Record<Id, string> = { codex: 'Codex', gemini: 'Gemini CLI', opencode: 'opencode' };

interface Rig {
  id: Id;
  root: string;
  calls: AgentBoxProbeInput[];
  launches: HarnessLaunch[];
  check: () => NonNullable<CodexAdapter['writeCheck']>;
  gate: () => Promise<{ ok: boolean; reason: string }>;
  adapter: CodexAdapter | GeminiAdapter | OpencodeAdapter;
}

function probeDirs(root: string, name: string): ProbeDirs {
  const area = join(root, 'probe-area', name);
  const dirs = {
    home: join(area, 'home'),
    scratch: join(area, 'scratch'),
    tmp: join(area, 'tmp'),
    configDir: join(area, 'config'),
    cwd: join(area, 'work'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  return dirs;
}

function rig(
  id: Id,
  verdict: (version: string) => Verdict,
  o: {
    queue: WriteCheckQueue;
    platform?: NodeJS.Platform;
    codexSandbox?: 'harness' | 'native';
    buildBox?: boolean;
  },
): Rig {
  const root = mkdtempSync(join(tmpdir(), `rbwc-${id}-`));
  const home = join(root, 'owner-home');
  mkdirSync(home, { recursive: true });
  const calls: AgentBoxProbeInput[] = [];
  const launches: HarnessLaunch[] = [];
  const writeProbe = async (i: AgentBoxProbeInput): Promise<WriteProbeResult> => {
    calls.push(i);
    if (o.buildBox) {
      for (const kind of ['writable', 'readOnly'] as const) {
        const l = await i.box?.(
          probeDirs(root, kind),
          { kind },
          { bin: '/bin/sh', args: ['-c', 'exit 0'], env: {} },
        );
        await l?.cleanup();
      }
    }
    const v = verdict(i.version);
    if (v === 'throws') throw new Error('bubblewrap is missing');
    if (v === 'failed') return { state: 'failed', reason: 'the box could not start', checkedAt: AT };
    if (v === 'leaked')
      return {
        state: 'leaked',
        wrote: ['/var/tmp'],
        runtime: i.runtime,
        version: i.version,
        mode: 'writable',
        checkedAt: AT,
      };
    return { state: 'contained', checkedAt: AT };
  };
  const launch = async (l: HarnessLaunch): Promise<LaunchedHarness> => {
    launches.push(l);
    return {
      command: { bin: l.cmd.bin, args: l.cmd.args, env: l.cmd.env },
      cleanup: async () => {},
    } as unknown as LaunchedHarness;
  };
  const platform = o.platform ?? 'linux';
  const common = {
    home,
    platform,
    writeProbe,
    writeCheckQueue: o.queue,
    launch,
    parent: { PATH: '/usr/bin:/bin' },
  };
  const ok = () => ({ ok: true, reason: 'test box' });
  let adapter: CodexAdapter | GeminiAdapter | OpencodeAdapter;
  let gate: Rig['gate'];
  if (id === 'codex') {
    const a = new CodexAdapter(
      {
        enabled: true,
        bin: '/bin/sh',
        authMode: 'login',
        toolchainPaths: [],
        sandbox: o.codexSandbox ?? 'harness',
      } as never,
      runnerPaths(root),
      { ...common, harnessProbe: ok } as never,
    );
    adapter = a;
    gate = () => a.probeSandbox();
  } else if (id === 'gemini') {
    const a = new GeminiAdapter(
      GeminiRuntimeConfigSchema.parse({ bin: '/bin/sh' }) as never,
      runnerPaths(root),
      undefined,
      { ...common, sandboxProbe: ok, listSystemPolicies: () => [] } as never,
    );
    adapter = a;
    gate = async () =>
      (a as unknown as { sandboxProblem: () => { ok: boolean; reason: string } }).sandboxProblem();
  } else {
    const a = new OpencodeAdapter(
      OpencodeRuntimeConfigSchema.parse({ bin: '/bin/sh' }) as never,
      runnerPaths(root),
      undefined,
      { ...common, sandboxProbe: ok } as never,
    );
    adapter = a;
    gate = async () =>
      (a as unknown as { sandboxProblem: () => { ok: boolean; reason: string } }).sandboxProblem();
  }
  return {
    id,
    root,
    calls,
    launches,
    adapter,
    gate,
    check: () => {
      const c = adapter.writeCheck;
      if (!c) throw new Error('no write check');
      return c;
    },
  };
}

const keyOf = (id: Id, version: string) =>
  probeKey({ runtime: id, cliVersion: version, runnerVersion: RUNNER_VERSION, mode: 'agent-box' });

describe.each(['codex', 'gemini', 'opencode'] as const)('the write check of the %s box', (id) => {
  it('contained: no finding, the gate is unchanged, the result is stored per runtime, CLI version and app version', async () => {
    const queue = new WriteCheckQueue();
    const r = rig(id, () => 'contained', { queue });
    r.check().note('1.0.0');
    // closed until the runner's first status report: nothing runs yet
    await Promise.resolve();
    expect(r.calls).toHaveLength(0);
    queue.open();
    await r.check().idle(5_000);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.runtime).toBe(LABEL[id]);
    expect(r.calls[0]?.version).toBe('1.0.0');
    expect(await r.gate()).toEqual({ ok: true, reason: 'test box' });
    expect(new WriteProbeCache(r.root).get(keyOf(id, '1.0.0'))?.state).toBe('contained');
  });

  it('a finding makes the runtime unavailable with a message naming the runtime and its version', async () => {
    const queue = new WriteCheckQueue();
    let changes = 0;
    queue.onChange(() => {
      changes += 1;
    });
    queue.open();
    const r = rig(id, () => 'leaked', { queue });
    r.check().note('2.1.0');
    await r.check().idle(5_000);
    const g = await r.gate();
    expect(g.ok).toBe(false);
    expect(g.reason).toContain(`${LABEL[id]} 2.1.0`);
    expect(g.reason).toContain('/var/tmp');
    expect(changes).toBe(1);
  });

  it('could not run: the gate is unchanged, nothing is stored and a retry is due', async () => {
    const queue = new WriteCheckQueue();
    queue.open();
    const r = rig(id, () => 'throws', { queue });
    r.check().note('3.0.0');
    await r.check().idle(5_000);
    expect(r.check().last()?.state).toBe('failed');
    expect((await r.gate()).ok).toBe(true);
    expect(new WriteProbeCache(r.root).get(keyOf(id, '3.0.0'))).toBeUndefined();
    // the same version right away: waits for the retry time
    r.check().note('3.0.0');
    await r.check().idle(5_000);
    expect(r.calls).toHaveLength(1);
  });

  it('a new CLI version is checked again, the same version is not; a stored result needs no box', async () => {
    const queue = new WriteCheckQueue();
    queue.open();
    const r = rig(id, (v) => (v === '2.0.0' ? 'leaked' : 'contained'), { queue });
    r.check().note('1.0.0');
    await r.check().idle(5_000);
    r.check().note('1.0.0');
    await r.check().idle(5_000);
    expect(r.calls.map((c) => c.version)).toEqual(['1.0.0']);
    r.check().note('2.0.0');
    await r.check().idle(5_000);
    expect(r.calls.map((c) => c.version)).toEqual(['1.0.0', '2.0.0']);
    expect((await r.gate()).ok).toBe(false);
    // a restart with the same versions: the stored result applies at once, no check runs
    const again = rig(id, () => 'contained', { queue });
    new WriteProbeCache(again.root).set(keyOf(id, '2.0.0'), {
      state: 'leaked',
      wrote: ['/opt'],
      runtime: LABEL[id],
      version: '2.0.0',
      mode: 'readOnly',
      checkedAt: AT,
    });
    again.check().note('2.0.0');
    expect(again.calls).toHaveLength(0);
    expect((await again.gate()).ok).toBe(false);
  });

  it('the probe box is the session box of the runtime: one that may edit and one that may not', async () => {
    const queue = new WriteCheckQueue();
    queue.open();
    const r = rig(id, () => 'contained', { queue, buildBox: true });
    r.check().note('1.0.0');
    await r.check().idle(5_000);
    expect(r.launches).toHaveLength(2);
    expect(r.launches.map((l) => l.sandbox.readOnlyCwd)).toEqual([false, true]);
    for (const l of r.launches) {
      expect(l.cliHosts).toEqual([]);
      expect(l.noShellHosts).toBe(true);
      expect(l.sandbox.mayCommit).toBe(false);
      expect(l.cmd.bin).toBe('/bin/sh');
    }
  });

  it('off Linux there is no check and no box', () => {
    const r = rig(id, () => 'contained', { queue: new WriteCheckQueue(), platform: 'darwin' });
    expect(r.adapter.writeCheck).toBeUndefined();
  });
});

describe('the box write checks together', () => {
  it('a finding of one runtime leaves another runtime unaffected', async () => {
    const queue = new WriteCheckQueue();
    queue.open();
    const codex = rig('codex', () => 'leaked', { queue });
    const gemini = rig('gemini', () => 'contained', { queue });
    const opencode = rig('opencode', () => 'contained', { queue });
    codex.check().note('0.130.0');
    gemini.check().note('0.9.0');
    opencode.check().note('1.2.0');
    await Promise.all([codex.check().idle(5_000), gemini.check().idle(5_000), opencode.check().idle(5_000)]);
    expect((await codex.gate()).ok).toBe(false);
    expect(await gemini.gate()).toEqual({ ok: true, reason: 'test box' });
    expect(await opencode.gate()).toEqual({ ok: true, reason: 'test box' });
  });

  it('Codex in its own sandbox has no check and starts no box', () => {
    const r = rig('codex', () => 'contained', { queue: new WriteCheckQueue(), codexSandbox: 'native' });
    expect(r.adapter.writeCheck).toBeUndefined();
  });
});
