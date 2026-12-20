import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DevopsAuditEntrySchema, MAINTENANCE_FEATURE } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { BenchmarkService, benchEnv } from '../src/maintenance/benchmark.ts';
import { logMaintenance, type MaintenanceLogEvent } from '../src/maintenance/log.ts';
import { scanOutput, WITHHELD_TEXT } from '../src/maintenance/secret-scan.ts';
import { MAINTENANCE_DEVOPS_WORDS } from '../src/maintenance/words.ts';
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

/** origin with `main` holding the benchmark and a `card` branch beyond it; a clone of it. */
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
  const clone = join(root, 'clone');
  git(root, 'clone', '-q', origin, clone);
  return { clone, main, card };
}

class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
}

function setup(o: { on?: boolean } = {}) {
  const root = tmp();
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const r = repos(root);
  const state = { on: o.on ?? true };
  const logs: MaintenanceLogEvent[] = [];
  const notes: string[] = [];
  const spawned: Array<{ argv: string[]; cwd: string; env: Record<string, string> }> = [];
  const kills: string[] = [];
  const children: FakeChild[] = [];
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
      try {
        return { code: 0, stdout: git(cwd, ...args) };
      } catch {
        return { code: 1, stdout: '' };
      }
    },
    prepare: async () => ({ ok: true, note: '' }),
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
    secretValues: () => [SECRET],
    home: '/home/runner',
    requestDir: () => null,
    setTimer: () => ({ unref: () => {} }),
  });
  const start = (params: Record<string, unknown>, orgId = ORG) =>
    svc.start({ orgId, shiftId: SHIFT, requestId: 'req', remoteNormalized: 'example.com/acme/app', params });
  return { root, dataDir, r, state, logs, notes, spawned, kills, children, svc, start };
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
