import { describe, expect, it, vi } from 'vitest';
import { sweepThenScan } from '../src/git/sandbox-leftovers.ts';
import { killOrphanSessions, macOrphanSessionPids, orphanSessionPids } from '../src/shifts/orphans.ts';
import { psEnvProcs, psEnvValue } from '../src/shifts/ps-procs.ts';

/**
 * GWP-748: on macOS the start-up sweep reads one `ps -E` listing (pid, ppid, uid, command with the environment) and
 * ends the sessions an earlier run of this runner left, by the same rules as on Linux. Fake listings and a fake kill.
 */

const ROOT = '/Users/u/.aom-runner';
const ME = 501;
const OTHER = 502;
const SELF = 500;
const file = (root: string, id = 'x') => `AOM_SHIFT_ENV_FILE=${root}/session-env/${id}/session.env`;
const line = (pid: number, ppid: number, uid: number, command: string) =>
  `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${String(uid).padStart(5)} ${command}`;

const listing = [
  line(1, 0, 0, '/sbin/launchd'),
  line(400, 1, ME, `/bin/zsh -l ${file(ROOT, 'me')}`),
  line(SELF, 400, ME, `node runner.js HOME=/Users/u ${file(ROOT, 'me')}`),
  // M1: our leftover session and its child
  line(10, 1, ME, `node claude -p x AOM_SHIFT_ID=s1 ${file(ROOT)} HOME=/Users/u`),
  line(11, 10, ME, '/bin/sh -c sleep 3600 PATH=/bin'),
  // M2: same env file, another user
  line(20, 1, OTHER, `node claude AOM_SHIFT_ID=s2 ${file(ROOT)}`),
  // M3: another runner's home, and a prefix trap
  line(30, 1, ME, `node claude ${file('/Users/u/.aom-runner-2')}`),
  line(31, 1, ME, `node claude ${file('/Users/u/.aom-runnerX')}`),
  // M4: a live benchmark's session (spared) and its child
  line(40, 1, ME, `node claude ${file(ROOT, 'bench')}`),
  line(41, 40, ME, '/bin/sleep 60'),
  // M6: unrelated, and one whose arguments name the key but whose environment points elsewhere
  line(50, 1, ME, '/usr/bin/vim notes.txt HOME=/Users/u'),
  line(51, 1, ME, `/bin/echo ${file(ROOT)} ${file('/elsewhere')}`),
].join('\n');

const sweep = (text: string | undefined, spare: number[] = [], root = ROOT) => {
  const kill = vi.fn();
  const warn = vi.fn();
  const n = killOrphanSessions(root, new Set(spare), {
    platform: 'darwin',
    psList: () => text,
    kill,
    warn,
    self: SELF,
    uid: ME,
  });
  return { n, killed: kill.mock.calls.map((c) => c[0] as number).sort((a, b) => a - b), kill, warn };
};

describe('macOS start-up sweep of leftover sessions', () => {
  it('ends only our own leftover session and its child; keeps other users, other runners, spared, self, unrelated', () => {
    const r = sweep(listing, [40]);
    expect(r.killed).toEqual([10, 11]);
    expect(r.n).toBe(2);
    expect(r.kill).toHaveBeenCalledWith(10, 'SIGKILL');
    expect(r.warn).not.toHaveBeenCalled();
  });

  it('without the spared lease, the benchmark session goes too', () => {
    expect(sweep(listing).killed).toEqual([10, 11, 40, 41]);
  });

  it('a data folder with a space in its path', () => {
    const root = '/Users/u v/.aom-runner';
    const text = [
      line(SELF, 1, ME, 'node runner.js'),
      line(10, 1, ME, `node claude ${file(root)} HOME=/Users/u v`),
      line(11, 1, ME, `node claude ${file('/Users/u')}`),
    ].join('\n');
    expect(sweep(text, [], root).killed).toEqual([10]);
    // the shorter root of the other runner does not take ours
    expect(sweep(text, [], '/Users/u').killed).toEqual([11]);
  });

  it.each([
    ['ps did not run', undefined],
    ['no line parsed', 'garbage\nmore garbage'],
    [
      'no line parsed (no uid column)',
      '  10     1 node claude AOM_SHIFT_ENV_FILE=/Users/u/.aom-runner/s/x.env',
    ],
    ['this process missing', [line(10, 1, ME, `node ${file(ROOT)}`)].join('\n')],
  ])('an unreadable list (%s): nothing is ended, one warning', (_why, text) => {
    const r = sweep(text);
    expect(r.kill).not.toHaveBeenCalled();
    expect(r.n).toBe(0);
    expect(r.warn).toHaveBeenCalledTimes(1);
    expect(r.warn.mock.calls[0]?.[0]).toMatch(/process list could not be read/);
  });

  it('an unknown uid of this process: nothing is proven ours', () => {
    expect(macOrphanSessionPids(ROOT, listing, new Set(), SELF, undefined)).toMatch(/uid/);
  });

  it('a kill that fails (already gone) is not counted', () => {
    const n = killOrphanSessions(ROOT, new Set([40]), {
      platform: 'darwin',
      psList: () => listing,
      kill: (pid) => {
        if (pid === 11) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
      self: SELF,
      uid: ME,
    });
    expect(n).toBe(1);
  });

  it('the start-up runs the sweep twice: a failing list gives one warning for that start', async () => {
    const warns: string[] = [];
    let warned = false;
    const deps = {
      platform: 'darwin' as const,
      psList: () => undefined,
      kill: vi.fn(),
      self: SELF,
      uid: ME,
      warn: (m: string) => {
        if (warned) return;
        warned = true;
        warns.push(m);
      },
    };
    const log = { info: vi.fn(), warn: (m: string) => warns.push(m) };
    await sweepThenScan({
      repoRoots: [],
      killOrphans: () => killOrphanSessions(ROOT, new Set(), deps),
      scan: async () => {},
      log,
    });
    expect(killOrphanSessions(ROOT, new Set(), deps)).toBe(0);
    expect(warns).toHaveLength(1);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it('other platforms: null, no listing', () => {
    const psList = vi.fn(() => listing);
    expect(killOrphanSessions(ROOT, new Set(), { platform: 'win32', psList })).toBeNull();
    expect(psList).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('Linux: reads /proc, never the ps listing', () => {
    const psList = vi.fn(() => listing);
    const kill = vi.fn();
    const n = killOrphanSessions('/nonexistent-runner-root-gwp-748', new Set(), {
      platform: 'linux',
      psList,
      kill,
    });
    expect(psList).not.toHaveBeenCalled();
    expect(n).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it('macOS uses the Linux rules: the same fixture through orphanSessionPids gives the same pids', () => {
    const procs = psEnvProcs(listing, { withUid: true });
    const envs = new Map<number, string[]>(
      procs.map((p) => [
        p.pid,
        p.uid === ME ? p.words.filter((w) => w.startsWith('AOM_SHIFT_ENV_FILE=')).slice(-1) : [],
      ]),
    );
    const linux = orphanSessionPids(ROOT, procs, (pid) => envs.get(pid) ?? [], new Set([40]), SELF).sort(
      (a, b) => a - b,
    );
    expect(linux).toEqual([10, 11]);
    expect(macOrphanSessionPids(ROOT, listing, new Set([40]), SELF, ME)).toEqual(linux);
  });
});

describe('the one ps -E parser', () => {
  it('reads pid, ppid and the command, with or without the uid column', () => {
    expect(psEnvProcs('  10     1 node a B=1\n  11    10 sh').map((p) => [p.pid, p.ppid, p.uid])).toEqual([
      [10, 1, undefined],
      [11, 10, undefined],
    ]);
    const [p] = psEnvProcs(line(10, 1, ME, 'node a B=1'), { withUid: true });
    expect(p).toMatchObject({
      pid: 10,
      ppid: 1,
      uid: ME,
      command: 'node a B=1',
      words: ['node', 'a', 'B=1'],
    });
  });

  it('psEnvValue: the last occurrence, up to the next variable, spaces kept', () => {
    expect(psEnvValue('echo K=arg X=1 K=/a b/c Y=2', 'K')).toBe('/a b/c');
    expect(psEnvValue('cmd K=/x/y', 'K')).toBe('/x/y');
    expect(psEnvValue('cmd XK=/x/y', 'K')).toBeUndefined();
    expect(psEnvValue('cmd', 'K')).toBeUndefined();
  });
});
