import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunnerConfigSchema } from '../src/config.ts';
import type { Logger } from '../src/log.ts';
import type { BoxForbidden } from '../src/merge-check/box.ts';
import { createMergeCheckService } from '../src/merge-check/main.ts';
import {
  boxChecks,
  type ProbeRun,
  probesLine,
  programHealth,
  runStartupProbes,
} from '../src/merge-check/probe.ts';
import type { ApprovedProgram } from '../src/merge-check/programs.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * The merge-check service's start-up probes: a program that is not installed, or whose folder the box may not show, is
 * left out with its name and reason; the others are available. No host program runs: the finder and the probe are fakes.
 */

cleanupTmp();

function fixture() {
  const t = tmp('aom-mc-probe-');
  const home = join(t, 'home');
  const dataDir = join(t, 'data');
  const programs: ApprovedProgram[] = [
    {
      id: 'claude',
      state: 'found',
      bin: join(home, '.codex/bin/claude'),
      dirs: [join(home, '.codex/bin')],
      links: [{ name: 'claude', target: join(home, '.codex/bin/claude') }],
    },
    { id: 'bwrap', state: 'found', bin: '/usr/bin/bwrap', dirs: [], links: [] },
    { id: 'nginx', state: 'missing', dirs: [], links: [] },
  ];
  const forbidden: BoxForbidden = { realHome: home, dataDir, allowedInData: [], extra: [] };
  return { t, home, dataDir, programs, forbidden };
}

describe('programHealth', () => {
  it('a missing program and one under a credential folder are left out; the others are available', () => {
    const f = fixture();
    const ph = programHealth(f.programs, f.forbidden);
    expect(ph[0]).toMatchObject({ id: 'claude', state: 'left_out' });
    expect(ph[0]?.reason).toContain(join(f.home, '.codex'));
    expect(ph[1]).toEqual({ id: 'bwrap', state: 'available' });
    expect(ph[2]).toEqual({ id: 'nginx', state: 'left_out', reason: 'not installed' });
  });
});

describe('runStartupProbes', () => {
  it('probes the version of the available programs only and lists the left-out ones', async () => {
    const f = fixture();
    const calls: string[] = [];
    const run: ProbeRun = async (bin, args) => {
      calls.push(`${bin} ${args.join(' ')}`);
      return { code: 0, out: 'bubblewrap 0.11.0\n' };
    };
    const p = await runStartupProbes({
      programs: f.programs,
      forbidden: f.forbidden,
      unavailable: null,
      run,
      bwrap: () => ({ ok: true, reason: 'ok', version: '0.11.0' }),
      now: () => 0,
    });
    expect(calls).toEqual(['/usr/bin/bwrap --version']);
    expect(p.programs.find((x) => x.id === 'bwrap')).toMatchObject({
      state: 'available',
      version: 'bubblewrap 0.11.0',
    });
    expect(p.leftOut).toHaveLength(2);
    expect(p.leftOut[0]).toMatch(/^claude \(the box would show the credential folder /);
    expect(p.leftOut[1]).toBe('nginx (not installed)');
    expect(p.probedAt).toBe(new Date(0).toISOString());
    expect(p.cgroup).toEqual({ ok: true, reason: null });
    expect(p.bwrap).toMatchObject({ ok: true });
  });

  it('a version probe that fails or throws is informational: the program stays available', async () => {
    const f = fixture();
    const programs: ApprovedProgram[] = [
      { id: 'bwrap', state: 'found', bin: '/usr/bin/bwrap', dirs: [], links: [] },
      { id: 'postgres', state: 'found', bin: '/usr/lib/postgresql/16/bin/postgres', dirs: [], links: [] },
    ];
    const p = await runStartupProbes({
      programs,
      forbidden: f.forbidden,
      unavailable: 'no delegated cgroup',
      run: async (bin) => {
        if (bin === '/usr/bin/bwrap') throw new Error('timed out');
        return { code: 1, out: '' };
      },
    });
    expect(p.programs).toEqual([
      { id: 'bwrap', state: 'available', versionProblem: 'timed out' },
      { id: 'postgres', state: 'available', versionProblem: 'exit 1' },
    ]);
    expect(p.leftOut).toEqual([]);
    expect(p.cgroup).toEqual({ ok: false, reason: 'no delegated cgroup' });
    expect(p.bwrap).toEqual({ ok: false, reason: 'not probed' });
  });
});

describe('the box capability probes', () => {
  it('runs each check when bubblewrap works and reports the failing one with its exit and first line', async () => {
    const f = fixture();
    const checks = boxChecks('/usr/bin/bwrap', '/opt/node');
    expect(checks.map((c) => c.name)).toEqual(['unshare-net', 'nested-bwrap', 'unix-socket']);
    for (const c of checks) {
      expect(c.bin).toBe('/usr/bin/bwrap');
      expect(c.args).toContain('--unshare-net');
    }
    expect(checks[1]?.args.slice(checks[1].args.indexOf('--') + 1)[0]).toBe('/usr/bin/bwrap');
    expect(checks[2]?.args).toContain('/opt/node');
    const p = await runStartupProbes({
      programs: [],
      forbidden: f.forbidden,
      unavailable: null,
      run: async (_bin, args) =>
        args.includes('/opt/node') ? { code: 1, out: 'EPERM listen\nmore' } : { code: 0, out: '' },
      bwrap: () => ({ ok: true, reason: 'ok' }),
      boxChecks: checks,
    });
    expect(p.box).toEqual({
      'unshare-net': { ok: true },
      'nested-bwrap': { ok: true },
      'unix-socket': { ok: false, reason: 'exit 1: EPERM listen' },
    });
    expect(probesLine(p)).toContain('box: unix-socket (exit 1: EPERM listen)');
  });

  it('does not run them when bubblewrap itself fails', async () => {
    const f = fixture();
    let runs = 0;
    const p = await runStartupProbes({
      programs: [],
      forbidden: f.forbidden,
      unavailable: null,
      run: async () => {
        runs++;
        return { code: 0, out: '' };
      },
      bwrap: () => ({ ok: false, reason: 'bubblewrap is not installed' }),
      boxChecks: boxChecks('/usr/bin/bwrap', '/opt/node'),
    });
    expect(runs).toBe(0);
    expect(p.box).toEqual({});
  });
});

describe('the merge-check service runs its start-up probes', () => {
  it('health lists the refused programs as left out with their names, the approved one as available, after the probes', async () => {
    const f = fixture();
    const lines: string[] = [];
    const log = {
      info: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
      debug: () => undefined,
    } as unknown as Logger;
    let probed = 0;
    const service = createMergeCheckService({
      dataDir: f.dataDir,
      config: RunnerConfigSchema.parse({ serverUrl: 'http://x', workstationId: 'w', runnerToken: 't' }),
      version: '1.0.0',
      packageDir: join(f.t, 'pkg'),
      log,
      platform: 'darwin',
      home: f.home,
      findPrograms: () => f.programs,
      probeRun: async () => {
        probed++;
        return { code: 0, out: 'v1\n' };
      },
      bwrapProbe: () => ({ ok: true, reason: 'ok', version: '0.11.0' }),
    });
    const before = service.healthView();
    expect(before.capabilities).toEqual({ claude: 'left_out', bwrap: 'available', nginx: 'left_out' });
    expect(before.probes?.probedAt).toBeNull();

    await service.runProbes();
    await service.runProbes();
    expect(probed).toBe(1);
    const h = service.healthView();
    expect(h.capabilities).toEqual({ claude: 'left_out', bwrap: 'available', nginx: 'left_out' });
    expect(h.probes?.probedAt).not.toBeNull();
    expect(h.probes?.leftOut.map((l) => l.split(' ')[0])).toEqual(['claude', 'nginx']);
    expect(h.programs?.find((p) => p.id === 'bwrap')?.version).toBe('v1');
    expect(lines).toContain(
      `merge-check probes: available bwrap; left out: ${h.probes?.leftOut.join(', ')}; job limits: the merge check runs on Linux with systemd only`,
    );
  });
});
