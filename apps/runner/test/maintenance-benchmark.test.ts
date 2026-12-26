import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DevopsAuditEntrySchema, MAINTENANCE_FEATURE } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeAccountRegistry } from '../src/adapters/claude-accounts.ts';
import { BenchmarkService, benchEnv, copyTree } from '../src/maintenance/benchmark.ts';
import { logMaintenance, type MaintenanceLogEvent } from '../src/maintenance/log.ts';
import { maskKnown, scanOutput, WITHHELD_TEXT } from '../src/maintenance/secret-scan.ts';
import { MAINTENANCE_DEVOPS_WORDS } from '../src/maintenance/words.ts';
import { registerSecret, unregisterSecret } from '../src/secrets/redact.ts';
import { tmp } from './helpers.ts';

/** The review benchmark with the main sign-in under the maintenance permission (fake launcher, real git). */

const ORG = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const OTHER = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c3';
const SECRET = 'sk-ant-oat01-FAKEFAKEFAKEFAKEFAKEFAKE1234567890';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });

/**
 * origin with `main` holding the benchmark, a `card` branch beyond it and a `development` branch one commit ahead of main
 * (origin HEAD stays `main`); a clone of it.
 */
function repos(root: string) {
  const origin = join(root, 'origin');
  mkdirSync(join(origin, 'benchmarks', 'review-defects'), { recursive: true });
  mkdirSync(join(origin, 'apps', 'runner', 'src'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main', origin);
  git(origin, 'config', 'user.email', 't@example.com');
  git(origin, 'config', 'user.name', 't');
  writeFileSync(join(origin, 'benchmarks', 'review-defects', 'manifest.json'), '{}');
  writeFileSync(join(origin, 'apps', 'runner', 'src', 'cli.ts'), '');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'base');
  const main = git(origin, 'rev-parse', 'HEAD').trim();
  git(origin, 'checkout', '-qb', 'card');
  writeFileSync(join(origin, 'x'), 'card');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'card');
  const card = git(origin, 'rev-parse', 'HEAD').trim();
  git(origin, 'checkout', '-q', 'main');
  git(origin, 'checkout', '-qb', 'development');
  writeFileSync(join(origin, 'dev'), 'development');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'development');
  const development = git(origin, 'rev-parse', 'HEAD').trim();
  git(origin, 'checkout', '-q', 'main');
  const clone = join(root, 'clone');
  git(root, 'clone', '-q', origin, clone);
  return { clone, main, card, development };
}

class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
}

function setup(
  o: {
    on?: boolean;
    workingBranch?: string | null;
    copyTree?: (from: string, to: string) => Promise<void>;
    secretValues?: () => string[];
  } = {},
) {
  const root = tmp();
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const r = repos(root);
  const state = {
    on: o.on ?? true,
    prepOk: true,
    preps: 0,
    cwdOf: new Map<number, string>(),
    requestDir: null as string | null,
  };
  const logs: MaintenanceLogEvent[] = [];
  const notes: string[] = [];
  const spawned: Array<{ argv: string[]; cwd: string; env: Record<string, string> }> = [];
  const kills: string[] = [];
  const children: FakeChild[] = [];
  const gitCalls: string[][] = [];
  const svc = new BenchmarkService({
    dataDir,
    allowed: (org) => state.on && org.toLowerCase() === ORG,
    log: (e) => logs.push(e),
    note: async (_s, t) => {
      notes.push(t);
    },
    repoOf: async (org) =>
      org === ORG ? { localPath: r.clone, name: 'acme/app' } : 'not served for this organization',
    git: async (cwd, args) => {
      gitCalls.push(args);
      try {
        return { code: 0, stdout: git(cwd, ...args) };
      } catch {
        return { code: 1, stdout: '' };
      }
    },
    prepare: async () => {
      state.preps++;
      return state.prepOk ? { ok: true, note: '' } : { ok: false, note: 'install failed' };
    },
    spawn: (argv, so) => {
      spawned.push({ argv, ...so });
      const c = new FakeChild();
      children.push(c);
      return c;
    },
    kill: (_pid, sig) => {
      kills.push(sig);
      children.at(-1)?.emit('exit', null, sig);
    },
    verifiedBins: () => ['/opt/verified/bin'],
    pnpm: () => '/opt/verified/bin/pnpm',
    secretValues: o.secretValues ?? (() => [SECRET]),
    home: '/home/runner',
    pidCwd: (pid) => state.cwdOf.get(pid) ?? null,
    setTimer: () => ({ unref: () => {} }),
    ...(o.copyTree ? { copyTree: o.copyTree } : {}),
  });
  const start = (params: Record<string, unknown>, orgId = ORG) =>
    svc.start({
      orgId,
      shiftId: SHIFT,
      requestId: 'req',
      remoteNormalized: 'example.com/acme/app',
      requestDir: state.requestDir,
      workingBranch: o.workingBranch === undefined ? 'main' : o.workingBranch,
      params,
    });
  return { root, dataDir, r, state, logs, notes, spawned, kills, children, gitCalls, svc, start };
}

describe('review benchmark with the main sign-in', () => {
  it('runs the real harness command on a working-branch commit, with an env built from nothing, and puts the path on the card', async () => {
    const t = setup();
    const before = process.env.CI;
    process.env.CI = '1';
    process.env.ANTHROPIC_API_KEY = SECRET;
    let res: Awaited<ReturnType<typeof t.start>>;
    try {
      res = await t.start({ model: ['sonnet'], samples: 1, cases: 'edge-01' });
    } finally {
      if (before === undefined) delete process.env.CI;
      else process.env.CI = before;
      delete process.env.ANTHROPIC_API_KEY;
    }
    expect(res.ok).toBe(true);
    const out = (res as { result: { out: string } }).result.out;
    const [run] = t.spawned;
    expect(run?.argv).toEqual([
      '/opt/verified/bin/pnpm',
      '--filter',
      '@aom/runner',
      'exec',
      'tsx',
      'src/cli.ts',
      'review-benchmark',
      'run',
      '--model',
      'sonnet',
      '--samples',
      '1',
      '--cases',
      'edge-01',
      '--yes',
      '--out',
      out,
      '--data-dir',
      t.dataDir,
    ]);
    expect(run?.cwd).toBe(join(t.dataDir, 'maintenance', 'benchmark', 'by-commit', t.r.main));
    expect(existsSync(join(run?.cwd ?? '', 'benchmarks', 'review-defects', 'manifest.json'))).toBe(true);
    expect(Object.keys(run?.env ?? {}).sort()).toEqual(['HOME', 'LANG', 'PATH', 'TMPDIR']);
    expect(run?.env.PATH).toBe('/opt/verified/bin:/usr/local/bin:/usr/bin:/bin');
    expect(JSON.stringify(run)).not.toContain(SECRET);
    expect(t.notes[0]).toContain(`Output folder: ${out}`);
    expect(t.notes[0]).toContain('Only merged code of the working branch runs here.');
    expect(t.logs[0]).toMatchObject({
      orgId: ORG,
      kind: 'review.benchmark.main_signin',
      decision: 'allowed',
    });
    expect(t.logs[0]?.text).toContain(
      `acme/app at ${t.r.main.slice(0, 12)}, model sonnet, 1 samples, edge-01, output ${out}`,
    );

    // one at a time
    const second = await t.start({ model: ['sonnet'] });
    expect(second.ok).toBe(false);
    expect(t.spawned).toHaveLength(1);

    // the child writes its output (one file with the secret) and ends well
    const child = t.children[0] as FakeChild;
    child.stdout.write(`plan line\nleaked ${SECRET}\n`);
    writeFileSync(join(out, 'result.json'), '{"meta":{}}');
    mkdirSync(join(out, 'samples', 'a'), { recursive: true });
    writeFileSync(join(out, 'samples', 'a', 'events.jsonl'), `{"t":"${SECRET}"}`);
    writeFileSync(join(out, 'report.md'), '# report');
    await new Promise((r) => setImmediate(r));
    child.emit('exit', 0, null);
    await t.svc.idle();
    const st = await t.svc.status({
      orgId: ORG,
      shiftId: SHIFT,
      params: { runId: (res as { result: { runId: string } }).result.runId },
    });
    expect(st).toMatchObject({ ok: true, result: { state: 'completed', exit: 0, withheld: 2, out } });
    expect(readFileSync(join(out, 'console.log.withheld.txt'), 'utf8')).toBe(WITHHELD_TEXT);
    expect(existsSync(join(out, 'samples', 'a', 'events.jsonl'))).toBe(false);
    expect(readFileSync(join(out, 'report.md'), 'utf8')).toBe('# report');
    const end = t.logs.at(-1);
    expect(end?.text).toContain(`output ${out}, result completed; 2 files withheld`);
    // the secret is nowhere: no log line, no note, no file under out/
    expect(JSON.stringify(t.logs)).not.toContain(SECRET);
    expect(JSON.stringify(t.notes)).not.toContain(SECRET);
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    for (const f of walk(out)) expect(readFileSync(f, 'utf8')).not.toContain(SECRET);
    // the status of another organization's shift does not show the run
    const otherSt = await t.svc.status({
      orgId: OTHER,
      shiftId: SHIFT,
      params: { runId: (res as { result: { runId: string } }).result.runId },
    });
    expect(otherSt.ok).toBe(false);
  });

  it('refuses a card-branch commit with the plain words, and logs the refusal', async () => {
    const t = setup();
    const res = await t.start({ model: ['sonnet'], commit: t.r.card });
    expect(res).toEqual({ ok: false, error: MAINTENANCE_DEVOPS_WORDS.notOnBranch });
    expect(t.spawned).toEqual([]);
    expect(t.logs.at(-1)).toMatchObject({ decision: 'refused' });
  });

  it('refuses a repository of another organization', async () => {
    const t = setup();
    const res = await t.start({ model: ['sonnet'] }, OTHER);
    expect(res.ok).toBe(false);
    expect(t.spawned).toEqual([]);
  });

  it('refuses invalid values before anything runs', async () => {
    const t = setup();
    for (const p of [
      {},
      { model: ['a b'] },
      { model: ['s'], samples: 21 },
      { model: ['s'], cases: 'x;rm' },
    ]) {
      expect((await t.start(p)).ok).toBe(false);
    }
    expect(t.spawned).toEqual([]);
  });

  it('a switch-off stops the running benchmark at the next tick', async () => {
    const t = setup();
    const res = await t.start({ model: ['sonnet'], samples: 1, cases: 'edge-01' });
    expect(res.ok).toBe(true);
    t.svc.enforceGrant();
    expect(t.kills).toEqual([]);
    t.state.on = false;
    t.svc.enforceGrant();
    expect(t.kills).toEqual(['SIGTERM']);
    await t.svc.idle();
    expect(t.logs.at(-1)?.text).toContain(`result ${MAINTENANCE_DEVOPS_WORDS.stoppedOff}`);
    // and no new start
    expect((await t.start({ model: ['sonnet'] })).ok).toBe(false);
  });

  it('a run left running by an earlier runner is marked stopped at start', async () => {
    const t = setup();
    await t.start({ model: ['sonnet'] });
    const again = new BenchmarkService({ ...(t.svc as unknown as { d: object }).d, kill: () => {} } as never);
    again.markStale();
    expect(again.jobs()[0]).toMatchObject({
      state: 'stopped',
      result: MAINTENANCE_DEVOPS_WORDS.stoppedRestart,
    });
  });

  it('at start, a saved pid now used by an unrelated process is never killed', async () => {
    const t = setup();
    await t.start({ model: ['sonnet'] });
    const killed: Array<[number, string]> = [];
    const d = (t.svc as unknown as { d: object }).d;
    // the pid now belongs to a process in another folder
    t.state.cwdOf.set(4242, '/home/someone/project');
    new BenchmarkService({ ...d, kill: (p: number, s: string) => killed.push([p, s]) } as never).markStale();
    expect(killed).toEqual([]);
    // no process with that pid at all
    const t2 = setup();
    await t2.start({ model: ['sonnet'] });
    const d2 = (t2.svc as unknown as { d: object }).d;
    new BenchmarkService({ ...d2, kill: (p: number, s: string) => killed.push([p, s]) } as never).markStale();
    expect(killed).toEqual([]);
    expect(new BenchmarkService({ ...d2, kill: () => {} } as never).jobs()[0]?.state).toBe('stopped');
  });

  it('at start, a harness still running in its worktree is killed with its process group', async () => {
    const t = setup();
    await t.start({ model: ['sonnet'] });
    const killed: Array<[number, string]> = [];
    t.state.cwdOf.set(4242, join(t.dataDir, 'maintenance', 'benchmark', 'by-commit', t.r.main));
    const d = (t.svc as unknown as { d: object }).d;
    const again = new BenchmarkService({
      ...d,
      kill: (p: number, s: string) => killed.push([p, s]),
    } as never);
    again.markStale();
    expect(killed).toEqual([[4242, 'SIGKILL']]);
    expect(again.jobs()[0]?.state).toBe('stopped');
  });

  it('a worktree whose install failed is removed, and the next start makes and installs it again', async () => {
    const t = setup();
    const wt = join(t.dataDir, 'maintenance', 'benchmark', 'by-commit', t.r.main);
    t.state.prepOk = false;
    const res = await t.start({ model: ['sonnet'] });
    expect(res).toEqual({ ok: false, error: 'the dependencies could not be installed: install failed' });
    expect(t.spawned).toEqual([]);
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(`${wt}.ready`)).toBe(false);
    expect(git(t.r.clone, 'worktree', 'list')).not.toContain(wt);
    t.state.prepOk = true;
    expect((await t.start({ model: ['sonnet'] })).ok).toBe(true);
    expect(t.state.preps).toBe(2);
    expect(existsSync(`${wt}.ready`)).toBe(true);
    expect(t.spawned[0]?.cwd).toBe(wt);
  });

  it('a worktree left without its ready mark (the runner stopped during the install) is installed again', async () => {
    const t = setup();
    const wt = join(t.dataDir, 'maintenance', 'benchmark', 'by-commit', t.r.main);
    mkdirSync(join(t.dataDir, 'maintenance', 'benchmark', 'by-commit'), { recursive: true });
    git(t.r.clone, 'worktree', 'add', '--detach', wt, t.r.main);
    expect((await t.start({ model: ['sonnet'] })).ok).toBe(true);
    expect(t.state.preps).toBe(1);
    expect(existsSync(`${wt}.ready`)).toBe(true);
    // a ready worktree is reused without a new install
    const child = t.children[0] as FakeChild;
    child.emit('exit', 0, null);
    await t.svc.idle();
    expect((await t.start({ model: ['sonnet'] })).ok).toBe(true);
    expect(t.state.preps).toBe(1);
  });

  it('copies the scanned output into the request folder and names it on the card', async () => {
    const t = setup();
    const reqDir = join(t.root, 'sandbox', 'devops', 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    const res = await t.start({ model: ['sonnet'], samples: 1, cases: 'edge-01' });
    const { out, runId } = (res as { result: { out: string; runId: string } }).result;
    writeFileSync(join(out, 'report.md'), '# report');
    writeFileSync(join(out, 'result.json'), '{"meta":{}}');
    mkdirSync(join(out, 'samples', 'a'), { recursive: true });
    writeFileSync(join(out, 'samples', 'a', 'events.jsonl'), `{"t":"${SECRET}"}`);
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    const copy = join(reqDir, `benchmark-${runId}`);
    expect(readFileSync(join(copy, 'report.md'), 'utf8')).toBe('# report');
    expect(existsSync(join(copy, 'result.json'))).toBe(true);
    expect(existsSync(join(copy, 'samples', 'a', 'events.jsonl'))).toBe(false);
    expect(readFileSync(join(copy, 'samples', 'a', 'events.jsonl.withheld.txt'), 'utf8')).toBe(WITHHELD_TEXT);
    // the original stays in the data dir; the staging folder is gone
    expect(readFileSync(join(out, 'report.md'), 'utf8')).toBe('# report');
    expect(existsSync(join(t.dataDir, 'maintenance', 'benchmark', runId, 'share'))).toBe(false);
    expect(t.notes.at(-1)).toContain(
      `A copy of the output (report, result, run log, samples, staged files) is in your request folder: ${copy}.`,
    );
    expect(t.logs.at(-1)?.text).toContain(`copied to ${copy}`);
    const st = await t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    expect(st).toMatchObject({ ok: true, result: { copiedTo: copy } });
  });

  it('without a request folder, the end note says the output stays in the data folder', async () => {
    const t = setup();
    t.state.requestDir = join(t.root, 'gone');
    const res = await t.start({ model: ['sonnet'] });
    const { out } = (res as { result: { out: string } }).result;
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    expect(t.notes.at(-1)).toContain(`Output folder: ${out}.`);
    expect(t.notes.at(-1)).toContain('The output stays in the runner data folder only');
    expect(existsSync(join(t.root, 'gone'))).toBe(false);
    // the missing folder is named in the log, and the run still ends with its end line
    expect(t.logs.map((l) => l.text)).toContainEqual(
      expect.stringContaining(
        `the request folder ${join(t.root, 'gone')} is missing; the output stays in ${out}`,
      ),
    );
    expect(t.logs.at(-1)?.text).toContain('Review benchmark finished under the maintenance permission');
  });

  it('without a request folder of the shift at all, no missing-folder line is written', async () => {
    const t = setup();
    await t.start({ model: ['sonnet'] });
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    expect(t.logs.some((l) => l.text.includes('is missing'))).toBe(false);
  });

  it('a missing output folder is named in the log; the run ends with no copy', async () => {
    const t = setup();
    const reqDir = join(t.root, 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    const res = await t.start({ model: ['sonnet'] });
    const { out, runId } = (res as { result: { out: string; runId: string } }).result;
    rmSync(out, { recursive: true, force: true });
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    expect(t.logs.map((l) => l.text)).toContainEqual(
      expect.stringContaining(`the output folder ${out} is missing; nothing was scanned or copied`),
    );
    const end = t.logs.at(-1)?.text ?? '';
    expect(end).toContain('result completed; 0 files withheld');
    expect(end).not.toContain('copied to');
    expect(existsSync(join(reqDir, `benchmark-${runId}`))).toBe(false);
    expect(t.notes.at(-1)).toContain('Review benchmark ended under the maintenance permission: completed.');
  });

  it('a missing staged folder is named in the log; the run goes on', async () => {
    const t = setup();
    const res = await t.start({ model: ['sonnet'] });
    const { out } = (res as { result: { out: string } }).result;
    const sum = 'abcdef0123456789abcdef0123456789';
    writeFileSync(join(out, 'result.json'), JSON.stringify({ meta: { setChecksum: sum } }));
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    const folder = join(t.dataDir, 'benchmarks', 'review', sum.slice(0, 16));
    expect(t.logs.map((l) => l.text)).toContainEqual(
      expect.stringContaining(`the staged folder ${folder} is missing; no staged index was copied`),
    );
    expect(t.logs.at(-1)?.text).toContain('result completed');
  });

  it('copies the staged index next to the output when it is there', async () => {
    const t = setup();
    const res = await t.start({ model: ['sonnet'] });
    const { out } = (res as { result: { out: string } }).result;
    const sum = 'abcdef0123456789abcdef0123456789';
    const folder = join(t.dataDir, 'benchmarks', 'review', sum.slice(0, 16));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'staged.json'), '{"staged":true}');
    writeFileSync(join(out, 'result.json'), JSON.stringify({ meta: { setChecksum: sum } }));
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    expect(readFileSync(join(out, 'staged', 'staged.json'), 'utf8')).toBe('{"staged":true}');
    expect(t.logs.some((l) => l.text.includes('is missing'))).toBe(false);
  });

  it('keeps and flags a sample that only looks like a secret, and names it in the result, the log and the note', async () => {
    const t = setup();
    const reqDir = join(t.root, 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    const res = await t.start({ model: ['sonnet'] });
    const { out, runId } = (res as { result: { out: string; runId: string } }).result;
    mkdirSync(join(out, 'samples', 'b'), { recursive: true });
    const sample = 'authorization: Bearer placeholder-token-value';
    writeFileSync(join(out, 'samples', 'b', 'diff.txt'), sample);
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await t.svc.idle();
    const copy = join(reqDir, `benchmark-${runId}`);
    expect(readFileSync(join(copy, 'samples', 'b', 'diff.txt'), 'utf8')).toBe(sample);
    expect(readFileSync(join(out, 'samples', 'b', 'diff.txt'), 'utf8')).toBe(sample);
    const st = await t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    expect(st).toMatchObject({
      ok: true,
      result: { withheld: 0, flagged: [join('samples', 'b', 'diff.txt')] },
    });
    expect(t.logs.at(-1)?.text).toContain('0 files withheld; 1 files flagged (secret shape only, kept)');
    expect(t.notes.at(-1)).toContain(
      '1 files hold text shaped like a secret but no sign-in; they were kept and are listed in secret-scan.txt.',
    );
    expect(readFileSync(join(out, 'secret-scan.txt'), 'utf8')).toContain(
      `Files flagged (secret shape only, kept): 1\n- ${join('samples', 'b', 'diff.txt')}\n`,
    );
  });
});

describe('review benchmark: the output copy runs off the event loop', () => {
  it('copyTree lets timers and immediates run while it copies', async () => {
    const src = tmp();
    const dst = join(tmp(), 'copy');
    for (let i = 0; i < 50; i++) {
      mkdirSync(join(src, `d${i % 5}`), { recursive: true });
      writeFileSync(join(src, `d${i % 5}`, `f${i}.txt`), `file ${i}\n`.repeat(200));
    }
    let ticks = 0;
    let going = true;
    const tick = (): void => {
      ticks++;
      if (going) setImmediate(tick);
    };
    setImmediate(tick);
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 0);
    await copyTree(src, dst);
    going = false;
    expect(ticks).toBeGreaterThan(0);
    expect(timerFired).toBe(true);
    for (let i = 0; i < 50; i++)
      expect(readFileSync(join(dst, `d${i % 5}`, `f${i}.txt`), 'utf8')).toBe(`file ${i}\n`.repeat(200));
  });

  it('the end copy is asynchronous: the loop runs during it, and a switch-off tick then neither kills nor changes the result', async () => {
    let ticks = 0;
    let going = true;
    const tick = (): void => {
      ticks++;
      if (going) setImmediate(tick);
    };
    let before = -1;
    let after = -1;
    let onCopy: () => void = () => {};
    const t = setup({
      copyTree: async (from, to) => {
        before = ticks;
        onCopy();
        await copyTree(from, to);
        after = ticks;
      },
    });
    const reqDir = join(t.root, 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    const res = await t.start({ model: ['sonnet'] });
    const { out, runId } = (res as { result: { out: string; runId: string } }).result;
    for (let i = 0; i < 30; i++) writeFileSync(join(out, `f${i}.txt`), `x${i}`);
    // the permission is switched off while the copy runs: the ended process is never signalled
    onCopy = () => {
      t.state.on = false;
      t.svc.enforceGrant();
    };
    setImmediate(tick);
    (t.children[0] as FakeChild).emit('exit', 0, null);
    const copy = join(reqDir, `benchmark-${runId}`);
    expect(existsSync(copy)).toBe(false);
    await t.svc.idle();
    going = false;
    expect(after).toBeGreaterThan(before);
    expect(existsSync(join(copy, 'f29.txt'))).toBe(true);
    expect(t.kills).toEqual([]);
    const st = await t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    expect(st).toMatchObject({ ok: true, result: { state: 'completed', result: 'completed' } });
  });

  it('a new start during the end copy is refused as busy', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = setup({
      copyTree: async (from, to) => {
        await gate;
        await copyTree(from, to);
      },
    });
    const reqDir = join(t.root, 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    await t.start({ model: ['sonnet'] });
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await new Promise((r) => setImmediate(r));
    const second = await t.start({ model: ['sonnet'] });
    expect(second.ok).toBe(false);
    release();
    await t.svc.idle();
    expect(t.spawned).toHaveLength(1);
  });

  it('status says ended: false while the run or its end steps still run, and ended: true with the final values after', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = setup({
      copyTree: async (from, to) => {
        await gate;
        await copyTree(from, to);
      },
    });
    const reqDir = join(t.root, 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    const res = await t.start({ model: ['sonnet'] });
    const { runId } = (res as { result: { runId: string } }).result;
    const status = () => t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    expect(await status()).toMatchObject({ ok: true, result: { state: 'running', ended: false } });
    (t.children[0] as FakeChild).emit('exit', 0, null);
    await new Promise((r) => setImmediate(r));
    // completed already, but the copy is still running: not ended, no copy named yet
    expect(await status()).toMatchObject({
      ok: true,
      result: { state: 'completed', ended: false, copiedTo: null },
    });
    release();
    await t.svc.idle();
    const last = await status();
    expect(last).toMatchObject({ ok: true, result: { state: 'completed', ended: true, exit: 0 } });
    expect((last as { result: { copiedTo: string | null } }).result.copiedTo).toContain(`benchmark-${runId}`);
  });

  it('a stopped run is not ended until its process has exited and its end steps ran', async () => {
    const t = setup();
    const res = await t.start({ model: ['sonnet'] });
    const { runId } = (res as { result: { runId: string } }).result;
    const status = () => t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    t.state.on = false;
    t.svc.enforceGrant();
    expect(await status()).toMatchObject({ ok: true, result: { state: 'stopped', ended: false } });
    await t.svc.idle();
    expect(await status()).toMatchObject({ ok: true, result: { state: 'stopped', ended: true } });
  });
});

describe('review benchmark: the working branch', () => {
  it('runs on the tip of a working branch other than the default branch', async () => {
    const t = setup({ workingBranch: 'development' });
    const res = await t.start({ model: ['sonnet'] });
    expect(res).toMatchObject({ ok: true, result: { commit: t.r.development } });
    expect(t.spawned[0]?.cwd).toBe(join(t.dataDir, 'maintenance', 'benchmark', 'by-commit', t.r.development));
    expect(t.gitCalls.some((a) => a.includes('refs/remotes/origin/development^{commit}'))).toBe(true);
    expect(t.gitCalls.some((a) => a[0] === 'symbolic-ref')).toBe(false);
  });

  it('accepts a commit of the working branch, and refuses it when the working branch is the default one', async () => {
    const dev = setup({ workingBranch: 'development' });
    expect((await dev.start({ model: ['sonnet'], commit: dev.r.development })).ok).toBe(true);
    const main = setup({ workingBranch: 'main' });
    expect(await main.start({ model: ['sonnet'], commit: main.r.development })).toEqual({
      ok: false,
      error: MAINTENANCE_DEVOPS_WORDS.notOnBranch,
    });
    expect(main.spawned).toEqual([]);
  });

  it('refuses when the request carries no working branch, before anything is fetched or started', async () => {
    const t = setup({ workingBranch: null });
    expect(await t.start({ model: ['sonnet'] })).toEqual({
      ok: false,
      error: MAINTENANCE_DEVOPS_WORDS.noWorkingBranch,
    });
    expect(t.gitCalls).toEqual([]);
    expect(t.spawned).toEqual([]);
    expect(t.logs.at(-1)).toMatchObject({ decision: 'refused' });
  });

  it('refuses a working branch that is not a safe branch name', async () => {
    const t = setup({ workingBranch: '-x' });
    expect(await t.start({ model: ['sonnet'] })).toEqual({
      ok: false,
      error: MAINTENANCE_DEVOPS_WORDS.noWorkingBranch,
    });
    expect(t.gitCalls).toEqual([]);
  });

  it('refuses a working branch the repository does not have, naming it', async () => {
    const t = setup({ workingBranch: 'release' });
    expect(await t.start({ model: ['sonnet'] })).toEqual({
      ok: false,
      error: 'the working branch release was not found in the repository',
    });
    expect(t.spawned).toEqual([]);
  });
});

describe('benchEnv', () => {
  it('holds only PATH, HOME, LANG and TMPDIR', () => {
    expect(benchEnv(['/b'], '/h', '/t')).toEqual({
      PATH: '/b:/usr/local/bin:/usr/bin:/bin',
      HOME: '/h',
      LANG: 'C.UTF-8',
      TMPDIR: '/t',
    });
  });
});

describe('secret scan', () => {
  it('withholds files with the value or its base64 form, removes links, and writes names only', () => {
    const d = tmp();
    writeFileSync(join(d, 'a.txt'), `x ${Buffer.from(SECRET).toString('base64')} y`);
    writeFileSync(join(d, 'b.txt'), 'clean');
    const r = scanOutput(d, [SECRET]);
    expect(r.withheld).toEqual(['a.txt']);
    expect(readFileSync(join(d, 'secret-scan.txt'), 'utf8')).not.toContain(SECRET);
    expect(readFileSync(join(d, 'b.txt'), 'utf8')).toBe('clean');
    expect(r.flagged).toEqual([]);
  });

  it('withholds a file holding a secret registered in this process', () => {
    const d = tmp();
    const registered = 'registered-value-0123456789';
    registerSecret(registered);
    try {
      writeFileSync(join(d, 'a.txt'), `x ${registered} y`);
      const r = scanOutput(d, []);
      expect(r.withheld).toEqual(['a.txt']);
      expect(r.flagged).toEqual([]);
      expect(readFileSync(join(d, 'a.txt.withheld.txt'), 'utf8')).toBe(WITHHELD_TEXT);
      expect(readFileSync(join(d, 'secret-scan.txt'), 'utf8')).not.toContain(registered);
    } finally {
      unregisterSecret(registered);
    }
  });

  it('keeps files that only match a secret shape, byte for byte, and lists them as flagged', () => {
    const d = tmp();
    const a = 'authorization: `Bearer ${this.apiKey}`';
    const b = 'password = "changeme"';
    const c = `id ${'AK'}${'IA'}${'X'.repeat(16)}`;
    writeFileSync(join(d, 'a.txt'), a);
    writeFileSync(join(d, 'b.txt'), b);
    mkdirSync(join(d, 'sub'));
    writeFileSync(join(d, 'sub', 'c.txt'), c);
    const r = scanOutput(d, [SECRET]);
    expect(r.withheld).toEqual([]);
    expect([...r.flagged].sort()).toEqual(['a.txt', 'b.txt', join('sub', 'c.txt')]);
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe(a);
    expect(readFileSync(join(d, 'b.txt'), 'utf8')).toBe(b);
    expect(readFileSync(join(d, 'sub', 'c.txt'), 'utf8')).toBe(c);
    const summary = readFileSync(join(d, 'secret-scan.txt'), 'utf8');
    expect(summary).toContain('Files withheld: 0\n');
    expect(summary).toContain('Files flagged (secret shape only, kept): 3\n');
    for (const n of ['a.txt', 'b.txt', join('sub', 'c.txt')]) expect(summary).toContain(`- ${n}\n`);
    expect(summary).not.toContain('changeme');
  });

  it('a file holding a sign-in value and a secret shape is withheld, not flagged', () => {
    const d = tmp();
    writeFileSync(join(d, 'a.txt'), `password = "${SECRET}"`);
    const r = scanOutput(d, [SECRET]);
    expect(r.withheld).toEqual(['a.txt']);
    expect(r.flagged).toEqual([]);
  });

  it('a missing output folder is reported as missing, with no throw and no summary', () => {
    const d = join(tmp(), 'gone');
    expect(scanOutput(d, [SECRET])).toEqual({ files: 0, withheld: [], flagged: [], missing: true });
    expect(existsSync(d)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'withholds a file it cannot read instead of throwing (fail closed)',
    () => {
      const d = tmp();
      writeFileSync(join(d, 'locked.txt'), 'unknown');
      writeFileSync(join(d, 'open.txt'), 'clean');
      chmodSync(join(d, 'locked.txt'), 0o000);
      const r = scanOutput(d, [SECRET]);
      expect(r.withheld).toEqual(['locked.txt']);
      expect(existsSync(join(d, 'locked.txt'))).toBe(false);
      expect(readFileSync(join(d, 'locked.txt.withheld.txt'), 'utf8')).toBe(WITHHELD_TEXT);
      expect(readFileSync(join(d, 'open.txt'), 'utf8')).toBe('clean');
    },
  );
});

describe('review benchmark: the Claude sign-in tokens on disk', () => {
  // Shaped like no secret, so a withhold proves the known-value path, not the shape rule.
  const ACCESS = ['fix', 'acc', 'Q7m2Lx9Vw4Zp8Rt'].join('-');
  const REFRESH = ['fix', 'ref', 'H3k8Nt5Yb1Cq6Ws'].join('-');
  const NEW_ACCESS = ['fix', 'acc', 'N4w9Rq2Tz7Kd3Hm'].join('-');
  const NEW_REFRESH = ['fix', 'ref', 'J6p1Vx8Gc5Bn2Lf'].join('-');
  const MCP_ACCESS = ['fix', 'mca', 'W5t8Kp3Rd6Zn1Qv'].join('-');
  const MCP_REFRESH = ['fix', 'mcr', 'B2y7Hs4Lm9Xc6Fj'].join('-');
  const forms = (v: string) => [
    v,
    Buffer.from(v, 'utf8').toString('base64'),
    Buffer.from(v, 'utf8').toString('base64url'),
  ];
  const ALL = [ACCESS, REFRESH, NEW_ACCESS, NEW_REFRESH, MCP_ACCESS, MCP_REFRESH].flatMap(forms);

  function signIn(creds: string | null) {
    const home = tmp();
    const file = join(home, '.claude', '.credentials.json');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const write = (body: string) => writeFileSync(file, body);
    if (creds !== null) write(creds);
    const reg = new ClaudeAccountRegistry({
      home,
      root: tmp(),
      accounts: () => [],
      mainCredential: () => ({ authMode: 'default' }),
    });
    return { write, reg };
  }
  const doc = (accessToken: string, refreshToken: string) =>
    JSON.stringify({ claudeAiOauth: { accessToken, refreshToken, expiresAt: 1 } });
  /** The login tokens plus one MCP sign-in, keyed as Claude Code keys a plugin's server. */
  const mcpDoc = JSON.stringify({
    claudeAiOauth: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 1 },
    mcpOAuth: { 'plugin:x:y|abc': { accessToken: MCP_ACCESS, refreshToken: MCP_REFRESH, expiresAt: 1 } },
  });

  const walk = (d: string): string[] =>
    existsSync(d)
      ? readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
      : [];

  /** Runs one benchmark whose child prints `stdout` and writes `sample` to samples/a/events.jsonl. */
  async function run(o: { creds: string | null; sample: string; stdout?: string; rotate?: string }) {
    const s = signIn(o.creds);
    const t = setup({ secretValues: () => s.reg.signInValues() });
    const reqDir = join(t.root, 'req');
    mkdirSync(reqDir, { recursive: true });
    t.state.requestDir = reqDir;
    const res = await t.start({ model: ['sonnet'] });
    const { out, runId } = (res as { result: { out: string; runId: string } }).result;
    const child = t.children[0] as FakeChild;
    if (o.stdout) child.stdout.write(o.stdout);
    writeFileSync(join(out, 'report.md'), '# report');
    mkdirSync(join(out, 'samples', 'a'), { recursive: true });
    writeFileSync(join(out, 'samples', 'a', 'events.jsonl'), o.sample);
    await new Promise((r) => setImmediate(r));
    const liveStatus = await t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    if (o.rotate !== undefined) s.write(o.rotate);
    child.emit('exit', 0, null);
    await t.svc.idle();
    const endStatus = await t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    const copy = join(reqDir, `benchmark-${runId}`);
    /** No fixture token (or its base64 forms) in logs, notes, status, saved jobs, output or the copy. */
    const assertNoLeak = () => {
      const texts = [
        JSON.stringify(t.logs),
        JSON.stringify(t.notes),
        JSON.stringify(liveStatus),
        JSON.stringify(endStatus),
        readFileSync(join(t.dataDir, 'maintenance', 'benchmark-jobs.json'), 'utf8'),
        ...walk(out).map((f) => readFileSync(f, 'utf8')),
        ...walk(copy).map((f) => readFileSync(f, 'utf8')),
      ];
      for (const text of texts) for (const v of ALL) expect(text).not.toContain(v);
    };
    return { t, out, copy, liveStatus, endStatus, assertNoLeak };
  }

  it('the fixture tokens match no secret shape (the test goes through the known values)', () => {
    const d = tmp();
    writeFileSync(
      join(d, 'a.txt'),
      `{"t":"${ACCESS}","u":"${REFRESH}","m":"${MCP_ACCESS}","n":"${MCP_REFRESH}"}`,
    );
    expect(scanOutput(d, [])).toMatchObject({ withheld: [], flagged: [] });
  });

  it('withholds a sample holding the access token and does not copy it; the tail hides it', async () => {
    const r = await run({
      creds: doc(ACCESS, REFRESH),
      sample: `{"t":"${ACCESS}"}`,
      stdout: `plan line\nleaked ${ACCESS}\n`,
    });
    expect(r.endStatus).toMatchObject({ ok: true, result: { state: 'completed', withheld: 2 } });
    expect(existsSync(join(r.copy, 'samples', 'a', 'events.jsonl'))).toBe(false);
    expect(readFileSync(join(r.copy, 'samples', 'a', 'events.jsonl.withheld.txt'), 'utf8')).toBe(
      WITHHELD_TEXT,
    );
    expect(readFileSync(join(r.copy, 'report.md'), 'utf8')).toBe('# report');
    expect((r.liveStatus as { result: { tail: string[] } }).result.tail).toEqual(['plan line', 'leaked ***']);
    r.assertNoLeak();
  });

  it('withholds a sample holding the refresh token, or its base64 form', async () => {
    for (const sample of [`refresh ${REFRESH}`, `b64 ${Buffer.from(REFRESH, 'utf8').toString('base64')}`]) {
      const r = await run({ creds: doc(ACCESS, REFRESH), sample, stdout: `leaked ${REFRESH}\n` });
      expect(r.endStatus).toMatchObject({ ok: true, result: { state: 'completed', withheld: 2 } });
      expect(existsSync(join(r.copy, 'samples', 'a', 'events.jsonl'))).toBe(false);
      expect(existsSync(join(r.copy, 'samples', 'a', 'events.jsonl.withheld.txt'))).toBe(true);
      r.assertNoLeak();
    }
  });

  it('withholds a sample holding an MCP sign-in token, or its base64 form; the tail hides it', async () => {
    for (const [sample, leaked] of [
      [`{"t":"${MCP_ACCESS}"}`, MCP_ACCESS],
      [`b64 ${Buffer.from(MCP_REFRESH, 'utf8').toString('base64')}`, MCP_REFRESH],
    ] as const) {
      const r = await run({ creds: mcpDoc, sample, stdout: `plan line\nleaked ${leaked}\n` });
      expect(r.endStatus).toMatchObject({ ok: true, result: { state: 'completed', withheld: 2 } });
      expect(existsSync(join(r.copy, 'samples', 'a', 'events.jsonl'))).toBe(false);
      expect(readFileSync(join(r.copy, 'samples', 'a', 'events.jsonl.withheld.txt'), 'utf8')).toBe(
        WITHHELD_TEXT,
      );
      expect((r.liveStatus as { result: { tail: string[] } }).result.tail).toEqual([
        'plan line',
        'leaked ***',
      ]);
      expect(JSON.stringify(r.t.logs)).not.toContain('mcpOAuth');
      r.assertNoLeak();
    }
  });

  it('with the model login only (no MCP sign-in), an MCP-shaped value is not a known value, as before', async () => {
    const sample = `{"t":"${MCP_ACCESS}"}`;
    const r = await run({ creds: doc(ACCESS, REFRESH), sample });
    expect(r.endStatus).toMatchObject({ ok: true, result: { state: 'completed', withheld: 0, flagged: [] } });
    expect(readFileSync(join(r.copy, 'samples', 'a', 'events.jsonl'), 'utf8')).toBe(sample);
  });

  it('a token rotated during the run is still withheld (the values at start are kept in memory)', async () => {
    const r = await run({
      creds: doc(ACCESS, REFRESH),
      sample: `{"t":"${ACCESS}"}`,
      stdout: `leaked ${ACCESS}\n`,
      rotate: doc(NEW_ACCESS, NEW_REFRESH),
    });
    expect(r.endStatus).toMatchObject({ ok: true, result: { state: 'completed', withheld: 2 } });
    expect(existsSync(join(r.copy, 'samples', 'a', 'events.jsonl'))).toBe(false);
    r.assertNoLeak();
  });

  it('with no credentials file or a malformed one, the run completes and the scan is pattern-only as before', async () => {
    for (const creds of [null, '{"claudeAiOauth":', '{"mcpOAuth":{"k":"x"}}']) {
      const sample = 'authorization: Bearer placeholder-token-value';
      const r = await run({ creds, sample });
      expect(r.endStatus).toMatchObject({
        ok: true,
        result: { state: 'completed', withheld: 0, flagged: [join('samples', 'a', 'events.jsonl')] },
      });
      expect(readFileSync(join(r.copy, 'samples', 'a', 'events.jsonl'), 'utf8')).toBe(sample);
      expect(JSON.stringify(r.t.logs)).not.toContain('claudeAiOauth');
    }
  });

  it('a sign-in reader that throws neither fails the start nor the live status', async () => {
    const t = setup({
      secretValues: () => {
        throw new Error('unreadable');
      },
    });
    const res = await t.start({ model: ['sonnet'] });
    expect(res.ok).toBe(true);
    const { runId } = (res as { result: { runId: string } }).result;
    (t.children[0] as FakeChild).stdout.write('plan line\n');
    await new Promise((r) => setImmediate(r));
    const st = await t.svc.status({ orgId: ORG, shiftId: SHIFT, params: { runId } });
    expect(st).toMatchObject({ ok: true, result: { tail: ['plan line'] } });
  });
});

describe('maskKnown', () => {
  it('replaces a known value and its base64 forms, and leaves values under 8 characters alone', () => {
    const v = 'fix-acc-Q7m2Lx9Vw4Zp8Rt';
    const b64 = Buffer.from(v, 'utf8').toString('base64');
    const b64url = Buffer.from(v, 'utf8').toString('base64url');
    expect(maskKnown(`a ${v} b ${b64} c ${b64url}`, [v, 'short'])).toBe('a *** b *** c ***');
    expect(maskKnown('a short b', ['short'])).toBe('a short b');
    expect(maskKnown('nothing here', [])).toBe('nothing here');
  });
});

describe('logMaintenance', () => {
  const e: MaintenanceLogEvent = {
    shiftId: SHIFT,
    orgId: ORG,
    kind: 'tool.folder.restore',
    decision: 'allowed',
    text: `done ${SECRET}`,
  };
  it('writes the local line and sends a valid maintenance entry only to a server that takes it', () => {
    const d = tmp();
    const file = join(d, 'logs', 'devops-audit.jsonl');
    const sent: unknown[] = [];
    logMaintenance({ logFile: file, send: (x) => sent.push(...x), features: () => new Set() }, e);
    expect(sent).toEqual([]);
    logMaintenance(
      { logFile: file, send: (x) => sent.push(...x), features: () => new Set([MAINTENANCE_FEATURE]) },
      e,
    );
    expect(sent).toHaveLength(1);
    expect(DevopsAuditEntrySchema.safeParse(sent[0]).success).toBe(true);
    expect(sent[0]).toMatchObject({
      kind: 'maintenance',
      orgId: ORG,
      rule: 'tool.folder.restore',
      decision: 'allowed',
    });
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(readFileSync(file, 'utf8')).not.toContain(SECRET);
    expect((statSync(file).mode & 0o777).toString(8)).toBe('600');
  });
});
