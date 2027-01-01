import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appleCheck,
  appleRemove,
  appleRun,
  appleSetup,
  appleStart,
  appleStop,
  brokerArgv,
  EXIT,
  resetBuildUser,
} from '../../src/apple/commands.ts';
import { markCheck } from '../../src/apple/mark.ts';
import { MACHINE_STOPPED, slotPaths } from '../../src/apple/names.ts';
import { TAR_END, tarEntry } from '../../src/apple/tar-read.ts';
import { BUILD_UID, fakeMac, goodResult, RECIPE, RUNNER, SHA } from './fake-mac.ts';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function mac(o: Parameters<typeof fakeMac>[0] = {}) {
  const m = fakeMac(o);
  roots.push(m.root);
  return m;
}
const resets = (m: ReturnType<typeof fakeMac>) => m.events.filter((e) => e === 'broker:reset').length;
const killsOrResets = (m: ReturnType<typeof fakeMac>) =>
  m.brokerCalls().filter((c) => c.args.some((a) => a === 'reset' || a === 'stop'));

describe('not a Mac (T13): every command stops with a plain message and calls nothing', () => {
  it.each(['setup', 'check', 'run', 'stop', 'start', 'remove'])('%s', async (cmd) => {
    const m = mac({ platform: 'linux' });
    const code = await (
      {
        setup: () => appleSetup(m.ctx),
        check: () => appleCheck(m.ctx),
        run: () => appleRun(m.ctx, '/x', { commit: 'HEAD', kind: 'build' }),
        stop: () => appleStop(m.ctx),
        start: () => appleStart(m.ctx),
        remove: () => appleRemove(m.ctx),
      }[cmd] as () => Promise<number>
    )();
    expect(code).toBe(EXIT.refused);
    expect(m.err.join('\n')).toMatch(/run only on a Mac/);
    expect(m.calls).toEqual([]);
    expect(m.starts).toEqual([]);
    expect(existsSync(join(m.dataDir, 'apple'))).toBe(false);
  });
});

describe('the mark (T9): a user setup did not make is never touched', () => {
  const refused = (mutate: (m: ReturnType<typeof fakeMac>) => void, reason: RegExp) => async () => {
    const m = mac();
    m.installed();
    mutate(m);
    const c = markCheck(m.sys, 1, (abs) => readFileSync(m.ctx.sysPath(abs), 'utf8'));
    expect(c.ok).toBe(false);
    expect(c.ok ? '' : c.reason).toMatch(reason);
    // reset and stop refuse: no broker call at all
    expect(await resetBuildUser(m.ctx)).toBe(false);
    expect(await appleStop(m.ctx)).not.toBe(EXIT.ok);
    expect(killsOrResets(m)).toEqual([]);
  };
  it('a good mark is accepted', () => {
    const m = mac();
    m.installed();
    expect(markCheck(m.sys, 1, (abs) => readFileSync(m.ctx.sysPath(abs), 'utf8')).ok).toBe(true);
  });
  it(
    'a wrong user id',
    refused((m) => m.users.set(m.p.buildUser, { ...m.users.get(m.p.buildUser)!, uid: 999 }), /user id 999/),
  );
  it(
    'a user that was there before (another GeneratedUID)',
    refused(
      (m) => m.users.set(m.p.buildUser, { ...m.users.get(m.p.buildUser)!, generatedUid: 'OTHER' }),
      /GeneratedUID/,
    ),
  );
  it(
    'a missing mark',
    refused((m) => m.stats.delete(m.p.mark), /no mark/),
  );
  it(
    'a mark not owned by an administrator',
    refused(
      (m) => m.stats.set(m.p.mark, { ...m.stats.get(m.p.mark)!, uid: 501 }),
      /not owned by an administrator/,
    ),
  );
  it(
    'a mark others can change',
    refused(
      (m) => m.stats.set(m.p.mark, { ...m.stats.get(m.p.mark)!, mode: 0o666 }),
      /others than an administrator/,
    ),
  );
  it(
    'a mark that is a link',
    refused(
      (m) => m.stats.set(m.p.mark, { ...m.stats.get(m.p.mark)!, isLink: true, isFile: false }),
      /plain file/,
    ),
  );
  it(
    'a folder above the mark that others can change',
    refused(
      (m) =>
        m.stats.set('/Library/GuildwiseApple', { ...m.stats.get('/Library/GuildwiseApple')!, mode: 0o777 }),
      /only an administrator can change/,
    ),
  );
  it(
    'a build user that is an administrator',
    refused((m) => m.members.add(`${m.p.buildUser}:admin`), /administrator/),
  );
  it(
    'a mark with an extra setting',
    refused(
      (m) => m.put(m.p.mark, JSON.stringify({ ...m.mark(), extra: 1 }), m.stats.get(m.p.mark)!),
      /other settings/,
    ),
  );
  it(
    'a mark for another home folder',
    refused(
      (m) => m.put(m.p.mark, JSON.stringify(m.mark({ home: '/Users/bob' })), m.stats.get(m.p.mark)!),
      /another home/,
    ),
  );
});

describe('the sudo line and the broker command (T4)', () => {
  it('starts exactly the broker as exactly the build user, without a password prompt', () => {
    expect(brokerArgv('reset')).toEqual([
      '/usr/bin/sudo',
      '-n',
      '-u',
      '_gwapple1',
      '--',
      '/Library/GuildwiseApple/broker',
      'reset',
    ]);
    expect(brokerArgv('run', { id: '20270101-100000-ab12', kind: 'phone' })).toEqual([
      '/usr/bin/sudo',
      '-n',
      '-u',
      '_gwapple1',
      '--',
      '/Library/GuildwiseApple/broker',
      'run',
      '--run',
      '20270101-100000-ab12',
      '--kind',
      'phone',
    ]);
  });
});

describe('setup (T10)', () => {
  it('asks the administrator once: one sudo call of the admin tool, the password never read', async () => {
    const m = mac();
    expect(await appleSetup(m.ctx, { runnerHomes: ['/private/var/alice'] })).toBe(EXIT.ok);
    const sudo = m.calls.filter((c) => c.cmd === '/usr/bin/sudo');
    expect(sudo).toHaveLength(1);
    expect(sudo[0]?.args.slice(0, 5)).toEqual([
      '/usr/local/lib/guildwise/admin/guildwise-admin',
      'apple',
      'setup',
      '--for',
      'alice',
    ]);
    expect(sudo[0]?.input).toBeUndefined();
    const profile = readFileSync(join(m.dataDir, 'apple', 'profile.sb'), 'utf8');
    expect(profile).toContain('(allow default)');
  });
  it('without a terminal or admin rights it prints the command and changes nothing', async () => {
    const m = mac({ tty: false });
    expect(await appleSetup(m.ctx)).toBe(EXIT.admin);
    expect(m.calls).toEqual([]);
    expect(m.out.join('\n')).toMatch(/Nothing was changed/);
    const m2 = mac({ admin: false });
    expect(await appleSetup(m2.ctx)).toBe(EXIT.admin);
    expect(m2.calls).toEqual([]);
  });
});

describe('check (T12)', () => {
  it('reports problems and changes nothing', async () => {
    const m = mac();
    expect(await appleCheck(m.ctx)).toBe(EXIT.failed);
    expect(m.out.join('\n')).toMatch(/problem build user and mark/);
    expect(m.calls).toEqual([]);
    expect(existsSync(join(m.dataDir, 'apple'))).toBe(false);
  });
  it('is clean on a set-up Mac and only asks the broker hello', async () => {
    const m = mac();
    m.installed();
    mkProfile(m);
    expect(await appleCheck(m.ctx)).toBe(EXIT.ok);
    expect(m.brokerCalls().map((c) => c.args.at(-1))).toEqual(['hello']);
  });
  it('sees a changed sudo line', async () => {
    const m = mac();
    m.installed();
    mkProfile(m);
    m.put(m.p.sudoers, 'alice ALL=(ALL) NOPASSWD: ALL\n', m.stats.get(m.p.sudoers)!);
    expect(await appleCheck(m.ctx, true)).toBe(EXIT.failed);
    expect(m.out.join('\n')).toMatch(/"item":"sudo line","ok":false/);
  });
});
function mkProfile(m: ReturnType<typeof fakeMac>) {
  const { mkdirSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(join(m.dataDir, 'apple'), { recursive: true });
  writeFileSync(join(m.dataDir, 'apple', 'profile.sb'), 'PROFILE');
}

describe('run', () => {
  const run = (m: ReturnType<typeof fakeMac>, kind = 'phone', extra: object = {}) =>
    appleRun(m.ctx, join(m.root, 'work'), { commit: 'main', kind, out: join(m.root, 'out'), ...extra });

  it('refuses a bad kind and a recipe with unknown keys before anything runs (T1)', async () => {
    const m = mac();
    m.installed();
    expect(await run(m, 'tablet')).toBe(EXIT.refused);
    expect(await run(m, 'sign')).toBe(EXIT.refused);
    expect(m.calls).toEqual([]);
    const bad = mac({ recipe: { ...RECIPE, extraKey: 1 } });
    bad.installed();
    expect(await run(bad)).toBe(EXIT.refused);
    expect(bad.err.join('\n')).toMatch(/extraKey: not a recipe setting/);
    expect(bad.starts).toEqual([]);
    expect(killsOrResets(bad)).toEqual([]);
  });

  it('uses git on the commit only, with the exact commands (T3)', async () => {
    const m = mac();
    m.installed();
    expect(await run(m, 'phone')).toBe(EXIT.ok);
    const git = m.calls.filter((c) => c.cmd === 'git').map((c) => c.args);
    const G = ['-C', join(m.root, 'work'), '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
    expect(git).toEqual([
      [...G, 'rev-parse', '--verify', '--end-of-options', 'main^{commit}'],
      [...G, 'cat-file', 'blob', `${SHA}:.guildwise/apple-recipe.json`],
      [...G, 'ls-tree', '-d', SHA, '--', 'ios'],
      [...G, 'cat-file', '-e', `${SHA}:ios/Game.xcodeproj`],
      [...G, 'archive', '--format=tar', SHA, '--', 'ios'],
      [...G, 'ls-tree', '-r', '-z', '--name-only', SHA, '--', 'ios'],
    ]);
    // nothing reads the working folder: no call but git, sudo
    expect(m.calls.every((c) => ['git', '/usr/bin/sudo', 'broker-input'].includes(c.cmd))).toBe(true);
  });

  it('starts the broker as the build user and hands it the recipe header and the source', async () => {
    const m = mac();
    m.installed();
    await run(m, 'watch');
    expect(m.starts).toEqual([
      {
        cmd: '/usr/bin/sudo',
        args: [
          '-n',
          '-u',
          '_gwapple1',
          '--',
          '/Library/GuildwiseApple/broker',
          'run',
          '--run',
          '20270101-100000-ab12',
          '--kind',
          'watch',
        ],
      },
    ]);
    const input = m.calls.find((c) => c.cmd === 'broker-input')?.input ?? '';
    const header = JSON.parse(input.split('\n')[0] as string);
    expect(header).toMatchObject({ v: 1, kind: 'watch', commit: SHA, sourceBytes: expect.any(Number) });
    expect(header.recipe.kinds.watch.pairWith).toBe('phone');
  });

  it('writes a result folder with counts, a short log with errors first and no other file (T7)', async () => {
    const m = mac();
    m.installed();
    expect(await run(m)).toBe(EXIT.ok);
    const dir = join(m.root, 'out');
    expect(readdirSync(dir).sort()).toEqual(['log.txt', 'result.json']);
    const r = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    expect(r).toMatchObject({ state: 'passed', counts: { passed: 3, failed: 0, skipped: 1 }, reset: 'done' });
    const log = readFileSync(join(dir, 'log.txt'), 'utf8');
    expect(log.indexOf('error: boom')).toBeLessThan(log.indexOf('warning: x'));
  });

  describe('the reset runs after every end (T6)', () => {
    const cases: [string, Parameters<typeof fakeMac>[0], number][] = [
      ['success', {}, EXIT.ok],
      [
        'failure',
        {
          broker: (v) =>
            v === 'run'
              ? {
                  stdout: Buffer.concat([
                    tarEntry('counts.json', Buffer.from('{"passed":1,"failed":2,"skipped":0}')),
                    TAR_END,
                  ]),
                  code: 0,
                }
              : {},
        },
        EXIT.failed,
      ],
      ['timeout', { broker: (v) => (v === 'run' ? { code: 124 } : {}) }, EXIT.timeout],
      [
        'the broker killed',
        { broker: (v) => (v === 'run' ? { code: null, signal: 'SIGKILL' } : {}) },
        EXIT.error,
      ],
      ['a crash of the launcher', { broker: (v) => (v === 'run' ? { crash: true } : {}) }, EXIT.error],
      [
        'the broker refused',
        { broker: (v) => (v === 'run' ? { code: 75, stderr: '{"refused":"disk"}\n' } : {}) },
        EXIT.timeout,
      ],
    ];
    for (const [name, opts, code] of cases)
      it(name, async () => {
        const m = mac(opts);
        m.installed();
        expect(await run(m)).toBe(code);
        expect(resets(m)).toBe(1);
        expect(m.events.lastIndexOf('broker:reset')).toBeGreaterThan(m.events.indexOf('start'));
        expect(existsSync(join(m.root, 'out', 'result.json'))).toBe(true);
      });
    it('a failed reset is said plainly and gives its own exit code', async () => {
      const m = mac({
        broker: (v) =>
          v === 'reset'
            ? { stdout: Buffer.from('{"ok":false}\n'), code: 1 }
            : v === 'run'
              ? { stdout: goodResult() }
              : {},
      });
      m.installed();
      expect(await run(m)).toBe(EXIT.resetFailed);
      expect(JSON.parse(readFileSync(join(m.root, 'out', 'result.json'), 'utf8')).reset).toBe('failed');
      // the next run resets first and refuses while the user is not clean
      expect(
        await appleRun(m.ctx, join(m.root, 'work'), {
          commit: 'main',
          kind: 'phone',
          out: join(m.root, 'out2'),
        }),
      ).toBe(EXIT.resetFailed);
    });
  });

  it('a run stopped halfway ends at once and the reset still happens (T8)', async () => {
    const m = mac({ broker: (v) => (v === 'run' ? { hold: true } : {}) });
    m.installed();
    const ctrl = new AbortController();
    const p = run(m, 'phone', { signal: ctrl.signal });
    for (let i = 0; i < 50 && !m.starts.length; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 50));
    m.release();
    const code = await p;
    expect(code).toBe(EXIT.refused);
    expect(m.events).toContain('broker:stop');
    expect(resets(m)).toBe(1);
    expect(JSON.parse(readFileSync(join(m.root, 'out', 'result.json'), 'utf8')).state).toBe('stopped');
  });

  it('apple stop during a run: the stop and the resets never overlap and the stop ends before the reset (no lock race)', async () => {
    const m = mac({ broker: (v) => (v === 'run' ? { hold: true } : {}) });
    m.installed();
    const ctrl = new AbortController();
    const p = run(m, 'phone', { signal: ctrl.signal });
    for (let i = 0; i < 50 && !m.starts.length; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    const stopped = appleStop(m.ctx);
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 100));
    m.release();
    expect(await stopped).toBe(EXIT.ok);
    expect(await p).toBe(EXIT.refused);
    expect(m.verbs.max).toBe(1);
    expect(resets(m)).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(m.dataDir, 'apple', 'broker.lock'))).toBe(false);
    // a reset of the run comes only after its stop verb has ended
    const order = m.events.filter((e) => e === 'broker:stop' || e === 'broker:reset');
    expect(order.at(-1)).toBe('broker:reset');
  });

  describe('a run never reports passed without its end (false pass)', () => {
    const counts = tarEntry('counts.json', Buffer.from('{"passed":1,"failed":0,"skipped":0}'));
    const steps = (j: string) => tarEntry('steps.json', Buffer.from(j));
    const res = (...e: Buffer[]) => ({ stdout: Buffer.concat([...e, TAR_END]), code: 0 });
    it('the write limit (broker code 125) is a limit, with the reset run', async () => {
      const m = mac({ broker: (v) => (v === 'run' ? { ...res(counts), code: 125 } : {}) });
      m.installed();
      expect(await run(m)).toBe(EXIT.timeout);
      expect(JSON.parse(readFileSync(join(m.root, 'out', 'result.json'), 'utf8')).state).toBe('limit');
      expect(resets(m)).toBe(1);
    });
    it('an unexpected end (broker code 1, no failed step) is an error', async () => {
      const m = mac({ broker: (v) => (v === 'run' ? { ...res(counts), code: 1 } : {}) });
      m.installed();
      expect(await run(m)).toBe(EXIT.error);
    });
    it('a clean exit without the final results step is an error, not passed', async () => {
      const m = mac({
        broker: (v) =>
          v === 'run' ? res(counts, steps('[{"name":"build-for-testing","ok":true,"seconds":1}]')) : {},
      });
      m.installed();
      expect(await run(m)).toBe(EXIT.error);
      expect(JSON.parse(readFileSync(join(m.root, 'out', 'result.json'), 'utf8')).state).toBe('error');
    });
  });

  describe('the limits the Guildwise app holds (T5)', () => {
    it('a source over the size limit is refused before the broker starts', async () => {
      const big = Buffer.concat([tarEntry('ios/big.bin', Buffer.alloc(1024 * 1024 + 1024)), TAR_END]);
      const m = mac({ tar: big });
      m.installed();
      mkdirSync(dirname(join(m.root, m.p.limits)), { recursive: true });
      writeFileSync(join(m.root, m.p.limits), JSON.stringify({ sourceMaxBytes: 1024 * 1024 }));
      expect(await run(m)).toBe(EXIT.refused);
      expect(m.starts).toEqual([]);
      expect(m.err.join('\n')).toMatch(/more than allowed/);
    });
    it('the backstop timer stops a run the broker did not end, and the reset runs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const m = mac({ broker: (v) => (v === 'run' ? { hold: true } : {}) });
        m.installed();
        const p = run(m);
        await vi.advanceTimersByTimeAsync(100);
        expect(m.starts).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(30 * 60_000 + 2 * 60_000 + 1000);
        expect(m.events).toContain('broker:stop');
        m.release();
        await vi.advanceTimersByTimeAsync(1000);
        expect(await p).toBe(EXIT.timeout);
        expect(resets(m)).toBe(1);
        expect(JSON.parse(readFileSync(join(m.root, 'out', 'result.json'), 'utf8')).state).toBe('timeout');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('refuses while stopped, and after start it runs again', async () => {
    const m = mac();
    m.installed();
    expect(await appleStop(m.ctx)).toBe(EXIT.ok);
    expect(await run(m)).toBe(EXIT.refused);
    expect(m.starts).toEqual([]);
    expect(await appleStart(m.ctx)).toBe(EXIT.ok);
    expect(await run(m)).toBe(EXIT.ok);
  });
});

describe('stop and start (T8)', () => {
  it('stop kills by the broker, resets, and needs no network call', async () => {
    const m = mac();
    m.installed();
    expect(await appleStop(m.ctx)).toBe(EXIT.ok);
    expect(existsSync(m.ctx.sysPath(m.p.stopped))).toBe(true);
    expect(m.calls.map((c) => c.cmd)).toEqual(['/usr/bin/sudo', '/usr/bin/sudo']);
    expect(m.events).toEqual(['broker:stop', 'broker:reset']);
  });
  it('start refuses while the whole Mac is stopped by an administrator', async () => {
    const m = mac();
    m.installed();
    writeFileSync(m.ctx.sysPath(MACHINE_STOPPED), '');
    expect(await appleStart(m.ctx)).toBe(EXIT.refused);
  });
});

describe('remove (T11)', () => {
  it('runs the admin remove once and then drops only its own data', async () => {
    const m = mac();
    m.installed();
    mkProfile(m);
    // the admin tool removes the mark
    m.sys.run = ((orig) => async (cmd: string, args: readonly string[], o?: never) => {
      const r = await orig(cmd, args, o);
      if (cmd === '/usr/bin/sudo') {
        rmSync(m.ctx.sysPath(m.p.mark));
      }
      return r;
    })(m.sys.run.bind(m.sys));
    expect(await appleRemove(m.ctx)).toBe(EXIT.ok);
    const sudo = m.calls.filter((c) => c.cmd === '/usr/bin/sudo');
    expect(sudo).toHaveLength(1);
    expect(sudo[0]?.args.slice(1, 5)).toEqual(['apple', 'remove', '--slot', '1']);
    expect(existsSync(join(m.dataDir, 'apple'))).toBe(false);
  });
  it('keeps the data when the mark is still there', async () => {
    const m = mac();
    m.installed();
    mkProfile(m);
    expect(await appleRemove(m.ctx)).toBe(EXIT.failed);
    expect(existsSync(join(m.dataDir, 'apple'))).toBe(true);
  });
  it('prints the command for an administrator and touches nothing without a terminal', async () => {
    const m = mac({ tty: false });
    m.installed();
    expect(await appleRemove(m.ctx)).toBe(EXIT.admin);
    expect(m.calls).toEqual([]);
  });
});

it('the build user id in the fixtures is not the runner user id', () => {
  expect(BUILD_UID).not.toBe(RUNNER.uid);
  expect(slotPaths(1).buildUser).toBe('_gwapple1');
});

describe('the simulator service of the build user', () => {
  const hello = (svc: string) => (v: string) =>
    v === 'hello'
      ? { stdout: Buffer.from(`{"simulatorService":"${svc}"}\n`) }
      : v === 'run'
        ? { stdout: goodResult() }
        : {};
  for (const svc of ['other', 'none'])
    it(`a phone run is refused with a plain sentence when it is "${svc}", and nothing runs`, async () => {
      const m = mac({ broker: hello(svc) });
      m.installed();
      expect(
        await appleRun(m.ctx, join(m.root, 'work'), {
          commit: 'main',
          kind: 'phone',
          out: join(m.root, 'out'),
        }),
      ).toBe(EXIT.refused);
      expect(m.err.join('\n')).toMatch(/simulators do not start for the build user/);
      expect(m.starts).toEqual([]);
      expect(m.calls.filter((c) => c.cmd === 'git')).toEqual([]);
    });
  it('a build run does not need it', async () => {
    const m = mac({ broker: hello('none') });
    m.installed();
    expect(
      await appleRun(m.ctx, join(m.root, 'work'), {
        commit: 'main',
        kind: 'build',
        out: join(m.root, 'out'),
      }),
    ).toBe(EXIT.ok);
  });
});

describe('a left-over process of the build user (measured on a Mac)', () => {
  it('the stop verb and the reset are both called, so processes with parent 1 are ended by user id in the broker', async () => {
    const m = mac();
    m.installed();
    expect(await appleStop(m.ctx)).toBe(EXIT.ok);
    expect(m.events).toEqual(['broker:stop', 'broker:reset']);
  });
});
