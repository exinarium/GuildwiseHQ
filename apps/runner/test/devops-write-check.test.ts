import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessLaunch, LaunchedHarness } from '../src/adapters/harness-session.ts';
import { probeDevopsBox, probeDevopsBoxStart, resetHarnessProbe } from '../src/adapters/harness-session.ts';
import {
  devopsProbeTargets,
  devopsWriteCheck,
  devopsWriteProblem,
  probeDevopsBoxWrites,
  resetDevopsWriteCheck,
} from '../src/box/devops-write-check.ts';
import { WriteCheckQueue } from '../src/sandbox/box-write-check.ts';
import { type ProbeTarget, probeKey, WriteProbeCache } from '../src/sandbox/write-probe.ts';
import { RUNNER_VERSION } from '../src/version.ts';

afterEach(() => {
  resetDevopsWriteCheck();
  resetHarnessProbe();
});

function area() {
  const base = mkdtempSync(join(tmpdir(), 'dwc-'));
  const root = join(base, 'runner');
  const home = join(base, 'home');
  const tc = join(home, '.local', 'share', 'guildwise', 'toolchains');
  const approved = join(base, 'approved');
  for (const d of [root, home, tc, approved, join(root, 'devops-tools'), join(root, 'worktrees')])
    mkdirSync(d, { recursive: true });
  return { base, root, home, tc, approved };
}

describe('devopsProbeTargets', () => {
  it('drops devops-tools, the approved folders and, in the outer box only, the tool folder', () => {
    const a = area();
    const inner = devopsProbeTargets({
      level: 'inner',
      accountHome: a.home,
      runnerRoot: a.root,
      toolchainsRoot: a.tc,
      approvedFolders: [a.home],
      writable: () => true,
    }).map((t) => t.dir);
    // the home and what is inside it are approved here; the rest stays
    expect(inner).not.toContain(a.home);
    expect(inner).not.toContain(join(a.home, '.config'));
    expect(inner).not.toContain(a.tc);
    expect(inner).toContain(a.root);
    expect(inner).toContain(join(a.root, 'worktrees'));
    expect(inner).toContain('/var/tmp');

    const opts = {
      accountHome: a.home,
      runnerRoot: a.root,
      toolchainsRoot: join(a.base, 'tools'),
      approvedFolders: [],
      writable: () => true,
    };
    const innerTools = devopsProbeTargets({ ...opts, level: 'inner' }).map((t) => t.dir);
    const outerTools = devopsProbeTargets({ ...opts, level: 'outer' }).map((t) => t.dir);
    expect(innerTools).toContain(join(a.base, 'tools'));
    expect(outerTools).not.toContain(join(a.base, 'tools'));
    expect(outerTools).toContain(a.home);
    for (const l of [innerTools, outerTools]) expect(l).not.toContain(join(a.root, 'devops-tools'));
  });
});

/** A fake box: runs nothing, writes the job's own marks and the canaries of `leakInto` (as a box that let them through). */
function fakeBox(leakInto: (dir: string) => boolean) {
  const launches: HarnessLaunch[] = [];
  const launch = async (l: HarnessLaunch): Promise<LaunchedHarness> => {
    launches.push(l);
    return { command: l.cmd, cleanup: async () => {} } as unknown as LaunchedHarness;
  };
  const exec = async (c: LaunchedHarness['command']): Promise<void> => {
    const script = c.args.at(-1) ?? '';
    for (const m of script.matchAll(/\(: > '([^']+)'\)/g)) {
      const f = m[1] ?? '';
      const dir = f.slice(0, f.lastIndexOf('/'));
      const own = f.includes('/.own-');
      if (own || leakInto(dir)) writeFileSync(f, '');
    }
  };
  return { launches, launch, exec };
}

describe('probeDevopsBoxWrites', () => {
  const targetsOf =
    (a: ReturnType<typeof area>, extra: ProbeTarget[] = []) =>
    (level: 'inner' | 'outer') => [
      ...devopsProbeTargets({
        level,
        accountHome: a.home,
        runnerRoot: a.root,
        toolchainsRoot: a.tc,
        approvedFolders: [a.approved],
        writable: (d) => d.startsWith(a.base),
      }),
      ...extra,
    ];

  it('writes into devops-tools or an approved folder are not findings; the box is built for both levels', async () => {
    const a = area();
    const box = fakeBox((d) => d === join(a.root, 'devops-tools') || d === a.approved);
    const r = await probeDevopsBoxWrites({
      runnerRoot: a.root,
      accountHome: a.home,
      approvedFolders: [a.approved],
      version: '0.11.0',
      targets: targetsOf(a),
      launch: box.launch,
      exec: box.exec,
    });
    expect(r.state).toBe('contained');
    expect(box.launches).toHaveLength(2);
    expect(box.launches.every((l) => l.sandbox.devopsBox === true)).toBe(true);
    expect(box.launches[1]?.sandbox.writable).toContain(join(a.root, 'devops-tools'));
    expect(box.launches[0]?.sandbox.writable).not.toContain(join(a.root, 'devops-tools'));
  });

  it('a write into the home is a finding, named in the DevOps message', async () => {
    const a = area();
    const box = fakeBox((d) => d === a.home);
    const r = await probeDevopsBoxWrites({
      runnerRoot: a.root,
      accountHome: a.home,
      approvedFolders: [a.approved],
      version: '0.11.0',
      targets: targetsOf(a),
      launch: box.launch,
      exec: box.exec,
    });
    expect(r.state).toBe('leaked');
    if (r.state === 'leaked') {
      expect(r.wrote).toContain('the home folder of the account the Guildwise app runs as');
      expect(r.mode).toBe('inner');
    }
  });

  it('a box that cannot write its own folders could not run', async () => {
    const a = area();
    const box = fakeBox(() => false);
    const r = await probeDevopsBoxWrites({
      runnerRoot: a.root,
      accountHome: a.home,
      approvedFolders: [],
      version: '0.11.0',
      targets: () => [],
      launch: box.launch,
      exec: async () => {},
    });
    expect(r.state).toBe('failed');
  });
});

describe('the DevOps box write check', () => {
  const okRun = () => ({ status: 0, stderr: '' });

  it('a finding makes probeDevopsBox refuse the box; the start probe alone stays ok', async () => {
    const a = area();
    const queue = new WriteCheckQueue();
    queue.open();
    const w = devopsWriteCheck({
      root: a.root,
      accountHome: () => a.home,
      approvedFolders: () => [],
      ready: () => '0.11.0',
      queue,
      log: () => {},
      probe: async (i) => ({
        state: 'leaked',
        wrote: ['/opt'],
        runtime: 'DevOps jobs',
        version: i.version,
        mode: 'outer',
        checkedAt: 'x',
      }),
    });
    expect(probeDevopsBox('linux', Date.now, okRun).ok).toBe(true);
    w?.note();
    await w?.check.idle(5_000);
    expect(devopsWriteProblem()).toContain('DevOps jobs (bubblewrap 0.11.0)');
    const db = probeDevopsBox('linux', Date.now, okRun);
    expect(db.ok).toBe(false);
    expect(db.reason).toContain('/opt');
    expect(probeDevopsBoxStart('linux', Date.now, okRun).ok).toBe(true);
    expect(
      new WriteProbeCache(a.root).get(
        probeKey({
          runtime: 'devops-box',
          cliVersion: '0.11.0',
          runnerVersion: RUNNER_VERSION,
          mode: 'devops-box',
        }),
      )?.state,
    ).toBe('leaked');
  });

  it('contained or could not run: probeDevopsBox is unchanged; no box version: no check', async () => {
    const a = area();
    const queue = new WriteCheckQueue();
    queue.open();
    const calls: string[] = [];
    const w = devopsWriteCheck({
      root: a.root,
      accountHome: () => a.home,
      approvedFolders: () => [],
      ready: () => null,
      queue,
      log: () => {},
      probe: async (i) => {
        calls.push(i.version);
        return { state: 'failed', reason: 'no box', checkedAt: 'x' };
      },
    });
    w?.note();
    expect(calls).toEqual([]);
    w?.check.note('0.11.0');
    await w?.check.idle(5_000);
    expect(calls).toEqual(['0.11.0']);
    expect(devopsWriteProblem()).toBeNull();
    expect(probeDevopsBox('linux', Date.now, okRun).ok).toBe(true);
  });
});
