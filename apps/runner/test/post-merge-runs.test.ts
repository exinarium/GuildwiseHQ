import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntegrationSuite, PostMergeRunPayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type PostMergeLaunchInput, PostMergeRuns } from '../src/checks/post-merge.ts';
import type { DockerCli } from '../src/checks/post-merge-images.ts';
import { relatedScopeNote } from '../src/checks/related-scope.ts';
import { failingTests, postMergeRunId } from '../src/checks/units.ts';

const REPO = '11111111-1111-4111-8111-111111111111';
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

const suite = (name: string, script: string, extra: Partial<IntegrationSuite> = {}): IntegrationSuite =>
  ({
    name,
    repoId: REPO,
    cwd: '.',
    cmd: ['sh', '-c', script],
    kind: 'unit',
    timeoutMin: 3,
    destructive: false,
    confirmed: true,
    handoffCmd: ['sh', '-c', 'echo narrowed; exit 9', '{files}'],
    ...extra,
  }) as IntegrationSuite;

const payload = (runId: string, suites: IntegrationSuite[]): PostMergeRunPayload => ({
  runId,
  projectId: '22222222-2222-4222-8222-222222222222',
  projectKey: 'GWP',
  repo: { id: REPO, name: 'core', remoteUrlNormalized: 'github.com/x/core' },
  branch: 'development',
  commit: SHA,
  suites,
  testServices: [],
});

function harness(
  o: {
    busy?: () => boolean;
    docker?: DockerCli;
    events?: string[];
    progressSteps?: () => boolean;
    /** Also records the progress messages in `events`, in order. */
    trace?: true;
  } = {},
) {
  const root = tmp('aom-pm-root-');
  const sent: string[] = [];
  const launches: PostMergeLaunchInput[] = [];
  const events: string[] = o.events ?? [];
  let sleeps = 0;
  const runs = new PostMergeRuns({
    root,
    logsDir: join(root, 'logs'),
    findRepo: async () => ({ localPath: root }),
    checkout: async (c) => {
      events.push('checkout');
      mkdirSync(c.dest, { recursive: true });
      return { path: c.dest, commit: SHA, cleanup: async () => void events.push('cleanup') };
    },
    prepare: async () => {
      events.push('prepare');
      return { ok: true };
    },
    checkLaunch: async (l) => {
      launches.push(l);
      events.push(`launch:${l.argv.join(' ')}`);
      return {
        cmd: l.argv[0] as string,
        args: l.argv.slice(1),
        env: { ...process.env } as Record<string, string>,
      };
    },
    services: (d) => d,
    ...(o.docker ? { docker: o.docker, changedPaths: () => ['Dockerfile'] } : {}),
    busy: o.busy ?? (() => false),
    send: (_type, payload) => {
      sent.push(payload.phase);
      if (o.trace) events.push(`progress:${payload.phase}`);
    },
    ...(o.progressSteps ? { progressSteps: o.progressSteps } : {}),
    sleep: async () => {
      sleeps++;
    },
  });
  return { runs, launches, events, sent, sleeps: () => sleeps };
}

const RUN1 = '33333333-3333-4333-8333-333333333333';
const RUN2 = '44444444-4444-4444-8444-444444444444';

describe('the post-merge unit run on the runner', () => {
  it('runs every suite whole with its cmd (never handoffCmd) and a distinct p-prefixed run id per launch', async () => {
    const h = harness();
    const r = await h.runs.run(
      payload(RUN1, [
        suite('server', 'echo "Tests  4 passed (4)"; exit 0'),
        suite('runner', 'echo "Tests  2 passed (2)"; exit 0'),
      ]),
    );
    expect(r).toMatchObject({ runId: RUN1, status: 'done', commit: SHA });
    expect(r.suites.map((s) => [s.name, s.outcome, s.passed])).toEqual([
      ['server', 'passed', 4],
      ['runner', 'passed', 2],
    ]);
    const unitLaunches = h.launches.filter((l) => l.runId);
    expect(unitLaunches.map((l) => l.argv)).toEqual([
      ['sh', '-c', 'echo "Tests  4 passed (4)"; exit 0'],
      ['sh', '-c', 'echo "Tests  2 passed (2)"; exit 0'],
    ]);
    expect(unitLaunches.every((l) => !l.argv.includes('{files}'))).toBe(true);
    const ids = unitLaunches.map((l) => l.runId as string);
    expect(ids.every((id) => /^p[a-z0-9]{20}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(unitLaunches.every((l) => l.network === 'none' && l.testRoot === true)).toBe(true);
    expect(h.events.at(-1)).toBe('cleanup');
  });

  it('a failing suite names its failing tests; a missing tool could not run', async () => {
    const h = harness();
    const r = await h.runs.run(
      payload(RUN2, [
        suite(
          'server',
          'echo " FAIL  test/a.test.ts > group > breaks"; echo "Tests  1 failed | 3 passed (4)"; exit 1',
          { cwd: '.' },
        ),
        suite('tools', 'echo "sh: 1: nope: not found"; exit 127'),
      ]),
    );
    const [server, tools] = r.suites;
    expect(server).toMatchObject({ outcome: 'failed', failed: 1, passed: 3 });
    expect(server?.failing).toEqual([{ file: 'test/a.test.ts', name: 'group > breaks' }]);
    expect(tools?.outcome).toBe('could_not_run');
    expect(tools?.reason).toBeTruthy();
  });

  it('builds the images on the fresh checkout, before dependencies are prepared and before any suite runs', async () => {
    const events: string[] = [];
    const docker: DockerCli = {
      run: async (argv) => {
        events.push(`docker:${argv[0]}`);
        return { output: '', capped: false, exitCode: 1, timedOut: false, aborted: false };
      },
    };
    const h = harness({ docker, events });
    const p = {
      ...payload('77777777-7777-4777-8777-777777777777', [suite('s', 'exit 0')]),
      allowDocker: true,
      images: [
        {
          name: 'app image',
          repoId: REPO,
          source: { from: 'dockerfile', dockerfile: 'Dockerfile', context: '.' },
          sinceSha: 'abc',
        },
      ],
    } as unknown as PostMergeRunPayload;
    await h.runs.run(p);
    const all = h.events;
    const firstDocker = all.findIndex((e) => e.startsWith('docker:'));
    expect(firstDocker).toBeGreaterThanOrEqual(0);
    expect(all.indexOf('prepare')).toBeGreaterThan(firstDocker);
    expect(all.findIndex((e) => e.startsWith('launch:'))).toBeGreaterThan(firstDocker);
  });

  it('waits while the workstation is busy before it checks out or launches anything', async () => {
    let busyFor = 3;
    const h = harness({ busy: () => busyFor-- > 0 });
    await h.runs.run(payload('55555555-5555-4555-8555-555555555555', [suite('s', 'exit 0')]));
    expect(h.sleeps()).toBe(3);
    expect(h.events[0]).toBe('checkout');
  });

  it('the first wait (before started) sends no waiting/resumed', async () => {
    let busyFor = 3;
    const h = harness({ busy: () => busyFor-- > 0, progressSteps: () => true });
    await h.runs.run(payload('88888888-8888-4888-8888-888888888881', [suite('s', 'exit 0')]));
    expect(h.sleeps()).toBe(3);
    expect(h.sent).toEqual(['started']);
  });

  /** Busy for `polls` busy() calls once the first suite has launched. */
  const busyAfterFirstSuite = (events: string[], polls: number) => () => {
    if (!events.some((e) => e.startsWith('launch:sh -c echo one')) || polls <= 0) return false;
    polls--;
    return true;
  };
  const twoSuites = (runId: string) =>
    payload(runId, [
      suite('one', 'echo one; echo "Tests  1 passed (1)"'),
      suite('two', 'echo two; echo "Tests  1 passed (1)"'),
    ]);

  it('reports waiting and resumed around an idle wait between suites when the server understands it', async () => {
    const events: string[] = [];
    const h = harness({
      events,
      busy: busyAfterFirstSuite(events, 4),
      progressSteps: () => true,
      trace: true,
    });
    const r = await h.runs.run(twoSuites('88888888-8888-4888-8888-888888888882'));
    expect(r.suites.map((s) => s.outcome)).toEqual(['passed', 'passed']);
    expect(h.sent).toEqual(['started', 'waiting', 'resumed']);
    expect(h.sleeps()).toBe(3);
    const order = events.filter((e) => e.startsWith('progress:') || e.startsWith('launch:sh -c echo'));
    expect(order).toEqual([
      'progress:started',
      'launch:sh -c echo one; echo "Tests  1 passed (1)"',
      'progress:waiting',
      'progress:resumed',
      'launch:sh -c echo two; echo "Tests  1 passed (1)"',
    ]);
  });

  it('still waits between suites but sends only started to a server without the feature', async () => {
    for (const [i, progressSteps] of [undefined, () => false].entries()) {
      const events: string[] = [];
      const h = harness({
        events,
        busy: busyAfterFirstSuite(events, 4),
        ...(progressSteps ? { progressSteps } : {}),
      });
      const r = await h.runs.run(twoSuites(`88888888-8888-4888-8888-88888888889${i}`));
      expect(r.suites).toHaveLength(2);
      expect(h.sent).toEqual(['started']);
      expect(h.sleeps()).toBe(3);
    }
  });

  it('sends nothing more than started on an idle workstation', async () => {
    const h = harness({ progressSteps: () => true });
    await h.runs.run(twoSuites('88888888-8888-4888-8888-888888888884'));
    expect(h.sent).toEqual(['started']);
    expect(h.sleeps()).toBe(0);
  });

  it('reports waiting and resumed around an idle wait before an image build', async () => {
    const events: string[] = [];
    const docker: DockerCli = {
      run: async (argv) => {
        events.push(`docker:${argv[0]}`);
        return { output: '', capped: false, exitCode: 1, timedOut: false, aborted: false };
      },
    };
    let polls = 2;
    const busy = () => {
      if (!events.includes('checkout') || events.includes('prepare') || polls <= 0) return false;
      polls--;
      return true;
    };
    const h = harness({ docker, events, busy, progressSteps: () => true, trace: true });
    const p = {
      ...payload('88888888-8888-4888-8888-888888888885', [suite('s', 'exit 0')]),
      allowDocker: true,
      images: [
        {
          name: 'app image',
          repoId: REPO,
          source: { from: 'dockerfile', dockerfile: 'Dockerfile', context: '.' },
          sinceSha: 'abc',
        },
      ],
    } as unknown as PostMergeRunPayload;
    await h.runs.run(p);
    expect(h.sent).toEqual(['started', 'waiting', 'resumed']);
    const firstDocker = events.findIndex((e) => e.startsWith('docker:'));
    expect(firstDocker).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('progress:waiting')).toBeGreaterThan(events.indexOf('checkout'));
    expect(events.indexOf('progress:resumed')).toBeLessThan(firstDocker);
  });

  it('is idempotent per run id: a redelivery gets the same answer and runs nothing again', async () => {
    const h = harness();
    const p = payload('66666666-6666-4666-8666-666666666666', [suite('s', 'echo "Tests  1 passed (1)"')]);
    const a = await h.runs.run(p);
    const n = h.launches.length;
    const b = await h.runs.run(p);
    expect(b).toEqual(a);
    expect(h.launches.length).toBe(n);
  });
});

describe('post-merge helpers', () => {
  it('postMergeRunId is p + 20 lowercase characters and differs per call', () => {
    const a = postMergeRunId(RUN1, SHA);
    expect(a).toMatch(/^p33333333abcdef01[0-9a-f]{4}$/);
    expect(postMergeRunId(RUN1, SHA)).not.toBe(a);
  });

  it('failingTests reads vitest, jest and file-only failures', () => {
    expect(failingTests(' FAIL  test/x.test.ts > a > b\n FAIL  test/x.test.ts > c')).toEqual([
      { file: 'test/x.test.ts', name: 'a > b' },
      { file: 'test/x.test.ts', name: 'c' },
    ]);
    expect(failingTests('FAIL src/y.test.js\n  ● suite › does it\n\n  ● suite › other')).toEqual([
      { file: 'src/y.test.js', name: 'suite > does it' },
      { file: 'src/y.test.js', name: 'suite > other' },
    ]);
    expect(failingTests(' FAIL  test/z.test.ts [ test/z.test.ts ]')).toEqual([
      { file: 'test/z.test.ts', name: '' },
    ]);
  });

  it('failingTests keeps the assertion output of each test, capped', () => {
    const vitest = [
      ' FAIL  |server| test/a.test.ts > adds > two',
      'AssertionError: expected 2 to be 3',
      '',
      '- Expected',
      '+ Received',
      ' ❯ test/a.test.ts:12:5',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
      ' FAIL  |server| test/a.test.ts > reads',
      'Error: boom',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯',
      ' FAIL  test/b.test.ts [ test/b.test.ts ]',
      "Error: Cannot find module './gone'",
    ].join('\n');
    const got = failingTests(vitest);
    expect(got.map((t) => [t.file, t.name])).toEqual([
      ['test/a.test.ts', 'adds > two'],
      ['test/a.test.ts', 'reads'],
      ['test/b.test.ts', ''],
    ]);
    expect(got[0]?.message).toBe(
      'AssertionError: expected 2 to be 3\n\n- Expected\n+ Received\n ❯ test/a.test.ts:12:5',
    );
    expect(got[1]?.message).toBe('Error: boom');
    expect(got[2]?.message).toBe("Error: Cannot find module './gone'");
    const jest =
      'FAIL src/y.test.js\n  ● suite › does it\n\n    expect(x).toBe(1)\n\n  ● suite › other\n    nope';
    expect(failingTests(jest).map((t) => t.message?.trim())).toEqual(['expect(x).toBe(1)', 'nope']);
    const long = failingTests(` FAIL  t.test.ts > x\n${'y'.repeat(3000)}`);
    expect(long[0]?.message?.length).toBe(1500);
    const many = failingTests(
      ` FAIL  t.test.ts > x\n${Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n')}`,
    );
    expect(many[0]?.message?.split('\n')).toHaveLength(40);
  });

  it('the narrowed-run note names the post-merge run only when the setting is on', () => {
    expect(relatedScopeNote(true)).toBe(
      "related scope too wide: ran the package's own tests; the full unit suites run after the merge",
    );
    expect(relatedScopeNote(false)).toBe("related scope too wide: ran the package's own tests");
  });
});

describe('the checkout a restart left behind', () => {
  const gitIn = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const listed = (src: string) => gitIn(src, 'worktree', 'list', '--porcelain');
  const REMOTE = 'github.com/x/core';

  function setup(
    o: {
      git?: (cwd: string, args: string[]) => Promise<{ exitCode: number; stderr: string }>;
      rm?: (p: string) => Promise<void>;
      cleanupWaitMs?: number;
      checkout?: ConstructorParameters<typeof PostMergeRuns>[0]['checkout'];
    } = {},
  ) {
    const root = realpathSync(tmp('aom-pm-left-'));
    const src = join(root, 'src');
    mkdirSync(src);
    gitIn(src, 'init', '-q');
    gitIn(src, 'commit', '-q', '--allow-empty', '-m', 'init');
    const warns: string[] = [];
    const launches: PostMergeLaunchInput[] = [];
    const runs = new PostMergeRuns({
      root,
      logsDir: join(root, 'logs'),
      findRepo: async (n) => (n === REMOTE ? { localPath: src } : undefined),
      checkLaunch: async (l) => {
        launches.push(l);
        return { cmd: 'true', args: [], env: {} };
      },
      prepare: async () => ({ ok: true }),
      services: (d) => d,
      busy: () => false,
      sleep: async () => {},
      log: { info() {}, warn: (m: string) => void warns.push(m), error() {} },
      ...(o.git ? { git: o.git } : {}),
      ...(o.rm ? { rm: o.rm } : {}),
      ...(o.cleanupWaitMs !== undefined ? { cleanupWaitMs: o.cleanupWaitMs } : {}),
      ...(o.checkout ? { checkout: o.checkout } : {}),
    });
    const runDir = (id: string) => join(root, 'post-merge', id);
    /** A run cut by a restart: started.json and (unless `noCheckout`) a registered worktree. */
    const cut = (id: string, extra: { noCheckout?: true; result?: true } = {}) => {
      mkdirSync(runDir(id), { recursive: true });
      writeFileSync(join(runDir(id), 'started.json'), JSON.stringify({ at: 1, remote: REMOTE }));
      if (!extra.noCheckout)
        gitIn(src, 'worktree', 'add', '-q', '--detach', join(runDir(id), 'checkout'), 'HEAD');
      if (extra.result) writeFileSync(join(runDir(id), 'result.json'), JSON.stringify({ runId: id }));
    };
    return { root, src, runs, warns, launches, runDir, cut };
  }
  const CUT = 'aaaaaaaa-1111-4111-8111-111111111111';
  const OTHER = 'bbbbbbbb-2222-4222-8222-222222222222';

  it('answers interrupted, removes the checkout and its worktree entry, and keeps everything else', async () => {
    const s = setup();
    s.cut(CUT);
    const log = join(s.root, 'logs', 'post-merge', CUT);
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, 'unit-x.log'), 'x');
    mkdirSync(join(s.runDir(OTHER), 'checkout'), { recursive: true });
    writeFileSync(join(s.runDir(OTHER), 'checkout', 'f'), 'f');
    expect(listed(s.src)).toContain(join(s.runDir(CUT), 'checkout'));

    const r = await s.runs.run(payload(CUT, [suite('s', 'exit 0')]));
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'interrupted', suites: [] });
    expect(existsSync(join(s.runDir(CUT), 'checkout'))).toBe(false);
    expect(listed(s.src)).not.toContain(join(s.runDir(CUT), 'checkout'));
    expect(existsSync(join(s.runDir(CUT), 'started.json'))).toBe(true);
    expect(existsSync(join(log, 'unit-x.log'))).toBe(true);
    expect(existsSync(join(s.runDir(OTHER), 'checkout', 'f'))).toBe(true);
    expect(s.launches).toHaveLength(0);
    expect(s.warns).toEqual([]);
  });

  it('a checkout already gone still answers interrupted, without a warning', async () => {
    const s = setup();
    s.cut(CUT, { noCheckout: true });
    const r = await s.runs.run(payload(CUT, [suite('s', 'exit 0')]));
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'interrupted' });
    expect(s.warns).toEqual([]);
  });

  it('a failing git and a failing removal are logged; the answer stays interrupted', async () => {
    const s = setup({
      git: async () => ({ exitCode: 128, stderr: 'boom' }),
      rm: async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
    });
    s.cut(CUT);
    const r = await s.runs.run(payload(CUT, [suite('s', 'exit 0')]));
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'interrupted' });
    expect(s.warns.some((w) => w.includes('git worktree remove failed: boom'))).toBe(true);
    expect(s.warns.some((w) => w.includes('EACCES'))).toBe(true);
    expect(existsSync(join(s.runDir(CUT), 'checkout'))).toBe(true);
  });

  it('a hanging cleanup does not hold the answer past the wait', async () => {
    const s = setup({ git: () => new Promise(() => {}), cleanupWaitMs: 20 });
    s.cut(CUT);
    const r = await s.runs.run(payload(CUT, [suite('s', 'exit 0')]));
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'interrupted' });
  });

  it('started.json records the remote of the run', async () => {
    const s = setup({
      checkout: async (c) => {
        mkdirSync(c.dest, { recursive: true });
        return { path: c.dest, commit: SHA, cleanup: async () => {} };
      },
    });
    await s.runs.run(payload(OTHER, [suite('s', 'exit 0')]));
    expect(JSON.parse(readFileSync(join(s.runDir(OTHER), 'started.json'), 'utf8'))).toMatchObject({
      remote: REMOTE,
    });
  });

  it('the start-up sweep removes a cut run checkout and keeps finished and running ones', async () => {
    const ACTIVE = 'cccccccc-3333-4333-8333-333333333333';
    const FINISHED = 'dddddddd-4444-4444-8444-444444444444';
    let release: () => void = () => {};
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    let checkedOut: () => void = () => {};
    const reached = new Promise<void>((r) => {
      checkedOut = r;
    });
    const s = setup({
      checkout: async (c) => {
        mkdirSync(c.dest, { recursive: true });
        checkedOut();
        await blocked;
        return { path: c.dest, commit: SHA, cleanup: async () => {} };
      },
    });
    s.cut(CUT);
    s.cut(FINISHED, { result: true });
    mkdirSync(join(s.root, 'post-merge', 'not-a-run', 'checkout'), { recursive: true });
    writeFileSync(join(s.root, 'post-merge', 'not-a-run', 'started.json'), '{}');
    const active = s.runs.run(payload(ACTIVE, [suite('s', 'exit 0')]));
    await reached;
    expect(existsSync(join(s.runDir(ACTIVE), 'started.json'))).toBe(true);

    expect(await s.runs.sweepLeftCheckouts()).toBe(1);
    expect(existsSync(join(s.runDir(CUT), 'checkout'))).toBe(false);
    expect(listed(s.src)).not.toContain(join(s.runDir(CUT), 'checkout'));
    expect(existsSync(join(s.runDir(FINISHED), 'checkout'))).toBe(true);
    expect(existsSync(join(s.runDir(ACTIVE), 'checkout'))).toBe(true);
    expect(existsSync(join(s.root, 'post-merge', 'not-a-run', 'checkout'))).toBe(true);
    release();
    expect((await active).status).toBe('done');
  });

  it('the sweep with no post-merge folder does nothing', async () => {
    const s = setup();
    expect(await s.runs.sweepLeftCheckouts()).toBe(0);
  });
});
