import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { CHECKOUTS_DIR } from '../src/review/benchmark/card-stage.ts';
import { leasesDir } from '../src/review/benchmark-lease.ts';
import { procStartTimeSync } from '../src/runs/proc.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, tmp, waitUntil } from './helpers.ts';

cleanupTmp();

const RUN_A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const RUN_B = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789d4';
const HEX_KEPT = '0123456789ab';
const HEX_LEFT = 'abcdef012345';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('Runner.start keeps the folders of a running review benchmark (its lease)', () => {
  let h: Harness | undefined;
  const children: ChildProcess[] = [];
  const pids: number[] = [];
  afterEach(async () => {
    await h?.stop();
    h = undefined;
    for (const c of children.splice(0)) c.kill('SIGKILL');
    for (const p of pids.splice(0))
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // already gone
      }
  });

  it('keeps the leased run, agent, checkout root and session; removes the leftovers and the dead lease', async () => {
    const dataDir = realpathSync(tmp('aom-data-'));
    const paths = runnerPaths(dataDir);
    const envFile = (runId: string) => join(paths.root, 'session-env', `${runId}.abcd1234`, 'env.json');
    // the running benchmark: a process whose own child is a session under this data dir (as a card-review sample's is)
    const sessionPidFile = join(dataDir, 'session.pid');
    const owner = spawn(
      process.execPath,
      [
        '-e',
        `const c = require('node:child_process').spawn('sleep', ['600'], { stdio: 'ignore' });
         require('node:fs').writeFileSync(${JSON.stringify(sessionPidFile)}, String(c.pid));
         setTimeout(() => {}, 600000);`,
      ],
      { stdio: 'ignore', env: { ...process.env, AOM_SHIFT_ENV_FILE: envFile(RUN_A) } },
    );
    children.push(owner);
    await waitUntil(
      () => existsSync(sessionPidFile) && readFileSync(sessionPidFile, 'utf8') !== '',
      10_000,
      'owner',
    );
    const sessionPid = Number(readFileSync(sessionPidFile, 'utf8'));
    pids.push(sessionPid);
    // an orphaned session of an earlier runner (no live lease above it): still killed
    const orphan = spawn('sleep', ['600'], {
      stdio: 'ignore',
      env: { ...process.env, AOM_SHIFT_ENV_FILE: envFile(RUN_B) },
    });
    children.push(orphan);

    // the live lease and what it names
    mkdirSync(leasesDir(paths), { recursive: true });
    const lease = (pid: number, startTime: string | null, runIds: string[], roots: string[]) =>
      JSON.stringify({
        schema: 1,
        pid,
        startTime,
        startedAt: new Date().toISOString(),
        target: 'card-review',
        runIds,
        agentIds: [AGENT],
        checkoutRoots: roots,
      });
    const liveLease = join(leasesDir(paths), `${owner.pid}-0123abcd.json`);
    writeFileSync(
      liveLease,
      lease(owner.pid as number, procStartTimeSync(owner.pid as number), [RUN_A], [HEX_KEPT]),
    );
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    const deadLease = join(leasesDir(paths), `${dead}-0123abcd.json`);
    writeFileSync(deadLease, lease(dead, '1', [RUN_B], [HEX_LEFT]));

    const made = (p: string) => {
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, 'f'), 'x');
      return p;
    };
    const keptDirs = [
      made(join(paths.reviews, RUN_A, 'checkout')),
      made(join(paths.agentDir(`pr-review-${RUN_A}`), 'claude')),
      made(join(paths.root, CHECKOUTS_DIR, HEX_KEPT)),
      made(join(paths.root, 'session-env', `${RUN_A}.abcd1234`)),
      made(join(paths.agentDir(AGENT), 'claude', 'session-settings', 'sess-1')),
    ];
    const goneDirs = [
      made(join(paths.reviews, RUN_B, 'checkout')),
      made(join(paths.agentDir(`pr-review-${RUN_B}`), 'claude')),
      made(join(paths.root, CHECKOUTS_DIR, HEX_LEFT)),
      made(join(paths.root, 'session-env', `${RUN_B}.abcd1234`)),
    ];

    h = await startHarness({}, { dataDir });

    for (const d of keptDirs) expect(existsSync(join(d, 'f')), d).toBe(true);
    for (const d of goneDirs) expect(existsSync(d), d).toBe(false);
    expect(existsSync(liveLease)).toBe(true);
    expect(existsSync(deadLease)).toBe(false);
    if (process.platform === 'linux') {
      expect(alive(owner.pid as number)).toBe(true);
      expect(alive(sessionPid)).toBe(true);
      await waitUntil(() => orphan.exitCode !== null || orphan.signalCode !== null, 10_000, 'orphan killed');
    }
  }, 60_000);
});
