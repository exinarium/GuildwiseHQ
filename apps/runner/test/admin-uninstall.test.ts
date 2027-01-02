import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALICE, admin, type Call, type FakeSys, type FakeUser, fakeSystem } from './admin/fake-system.ts';

/*
 * `guildwise-admin uninstall`: everything one runner owns is shown, then removed after a typed confirmation, on the
 * fake system (temp root, recorded commands). Each block runs for the single runner and a named instance, on the Linux
 * and the macOS code paths. "Install" is the root half the installer runs, plus the tools, pairings and app link.
 */

const cleanups: string[] = [];
afterEach(() => {
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n';
type Platform = 'linux' | 'darwin';
type Handle = (c: Call, sys: FakeSys) => { code: number; stdout: string; stderr: string } | undefined;

function person(platform: Platform): FakeUser {
  return platform === 'darwin' ? { ...ALICE, home: '/Users/alice' } : ALICE;
}

/** A computer with only the person alice, her own files, and the shared system files a runner adds lines to. */
function machine(
  platform: Platform,
  opts: { handle?: Handle; answers?: string[]; env?: Record<string, string>; tty?: boolean } = {},
) {
  let handle: Handle | undefined = opts.handle;
  const f = fakeSystem({
    platform,
    users: [person(platform)],
    answers: opts.answers,
    env: opts.env,
    tty: opts.tty,
    handle: (c, sys) => handle?.(c, sys),
  });
  cleanups.push(f.root);
  const w = (p: string, text: string) => {
    mkdirSync(dirname(join(f.root, p)), { recursive: true });
    writeFileSync(join(f.root, p), text);
  };
  const home = person(platform).home;
  w(`${home}/notes.txt`, 'my own notes\n');
  w(`${home}/.claude/settings.json`, '{}\n');
  w('/ca.pem', PEM);
  if (platform === 'linux') {
    w('/etc/subuid', 'alice:100000:65536\n');
    w('/etc/subgid', 'alice:100000:65536\n');
    w('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', '1\n');
    w('/usr/bin/bwrap', 'bwrap');
  } else {
    w(`${home}/.docker/run/docker.sock`, '');
    mkdirSync(join(f.root, 'var'), { recursive: true });
  }
  w('/opt/homebrew/bin/brew', 'brew');
  return { ...f, setHandle: (h: Handle | undefined) => (handle = h) };
}
type Machine = ReturnType<typeof machine>;

/** Runs guildwise-admin as the instance's own copy would run: under that instance's bundled Node. */
async function adm(args: string[], sys: FakeSys, instance: string | null): Promise<number> {
  sys.execPath = admin.instanceLayout(instance).nodePath;
  return admin.main([...args, ...(instance ? ['--instance', instance] : [])], sys);
}

/** The installer's root half for one runner, its tools, two pairings, the readers group and alice's app link. */
async function install(m: Machine, instance: string | null) {
  const L = admin.instanceLayout(instance);
  const { sys, root } = m;
  const docker =
    sys.platform === 'darwin'
      ? [
          '--docker',
          'host',
          '--accept-root-equivalent',
          '--desktop-socket',
          '/Users/alice/.docker/run/docker.sock',
        ]
      : ['--docker', 'rootless'];
  expect(await adm(['apply', '--yes', '--ca-file', '/ca.pem', ...docker], sys, instance)).toBe(0);
  if (sys.platform === 'linux') expect(await adm(['fix', 'userns-bwrap'], sys, instance)).toBe(0);
  const home = sys.platform === 'darwin' ? L.macHome : `/home/${L.user}`;
  mkdirSync(join(root, home, 'src/app/.git'), { recursive: true });
  expect(await adm(['readers', 'add', 'alice'], sys, instance)).toBe(0);
  expect(await adm(['app-link', '--for-user', 'alice', '--port', '47712'], sys, instance)).toBe(0);
  const data = join(root, home, '.aom-runner');
  mkdirSync(join(data, 'pairings/b-example-w2'), { recursive: true });
  writeFileSync(
    join(data, 'pairings.json'),
    JSON.stringify({
      pairings: [
        {
          id: 'a-example-w1',
          label: 'primary',
          dir: '.',
          serverUrl: 'https://a.example',
          workstationId: 'w1',
        },
        {
          id: 'b-example-w2',
          label: 'second',
          dir: 'pairings/b-example-w2',
          serverUrl: 'https://b.example',
          workstationId: 'w2',
        },
      ],
    }),
  );
  for (const t of ['guildwise-admin', 'node/bin/node', 'docker/rootlesskit']) {
    mkdirSync(dirname(join(root, L.toolsDir, t)), { recursive: true });
    writeFileSync(join(root, L.toolsDir, t), 'tool');
  }
  return { L, home };
}

/** Every file and link under the fake root with its content: the computer as a person would find it. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const n of readdirSync(join(root, rel))) {
      const r = `${rel}/${n}`;
      const st = lstatSync(join(root, r));
      if (st.isSymbolicLink()) out[r] = `-> ${readlinkSync(join(root, r))}`;
      else if (st.isDirectory()) walk(r);
      else out[r] = readFileSync(join(root, r), 'utf8');
    }
  };
  walk('');
  return out;
}

function state(m: Machine) {
  return {
    tree: tree(m.root),
    users: [...m.users.keys()].sort(),
    groups: [...m.groups.keys()].sort(),
  };
}

const MUTATING = [
  'userdel',
  'groupdel',
  'usermod',
  'systemctl',
  'loginctl',
  'pkill',
  'apparmor_parser',
  'dseditgroup',
  'chmod',
  'launchctl',
];
function mutating(calls: Call[]) {
  return calls.filter(
    (c) =>
      MUTATING.includes(c.cmd) ||
      (c.cmd === 'dscl' && ['-delete', '-create'].includes(c.args[1] as string)) ||
      ((c.cmd === 'runuser' || c.cmd === 'sudo') && c.args.some((a) => a === 'rm' || a === '/bin/rm')) ||
      c.args.includes('unpair'),
  );
}

const out = (m: Machine) => m.out.join('\n');

describe.each([
  { instance: null, platform: 'linux' as Platform },
  { instance: 'uat', platform: 'linux' as Platform },
  { instance: null, platform: 'darwin' as Platform },
  { instance: 'uat', platform: 'darwin' as Platform },
])('uninstall (instance $instance, $platform)', ({ instance, platform }) => {
  const L = admin.instanceLayout(instance);
  const mac = platform === 'darwin';

  async function installed(opts: Parameters<typeof machine>[1] = {}) {
    const m = machine(platform, opts);
    const before = state(m);
    const handle = opts.handle;
    m.setHandle(undefined);
    await install(m, instance);
    m.setHandle(handle);
    m.calls.length = 0;
    m.out.length = 0;
    return { m, before };
  }

  it('--dry-run lists every owned item and what stays, and changes nothing', async () => {
    const { m } = await installed();
    const after = state(m);
    expect(await adm(['uninstall', '--dry-run'], m.sys, instance)).toBe(0);
    const text = out(m);
    expect(text).toContain('Will be removed');
    for (const want of [
      mac ? L.launchdPlist : L.systemdUnit,
      ...(mac ? [] : [L.mergeCheckUnit, L.apparmorProfile, `${L.user}-bwrap`, '/etc/subuid', 'lingering']),
      ...(mac ? ['Docker Desktop access'] : []),
      'https://a.example',
      'https://b.example',
      L.readersGroup,
      L.etcDir,
      `Home folder of ${L.user}`,
      `App user ${L.user}`,
      L.toolsDir,
      mac ? 'Library/Application Support/Guildwise' : '.config/guildwise',
    ])
      expect(text).toContain(want);
    expect(text).toContain('Stays on this computer');
    for (const p of ['Homebrew', 'Node.js', 'git', 'Claude Code', 'Docker Desktop'])
      expect(text).toContain(p);
    expect(text).toContain(
      'If that server cannot be told, retire primary in Guildwise under Settings > Computers (https://a.example/settings/computers) by hand after this.',
    );
    expect(text).toContain('Dry run: nothing was changed.');
    expect(state(m)).toEqual(after);
    expect(mutating(m.calls)).toEqual([]);
  });

  it('the stays list says in plain words how to remove the desktop app, never pointing to docs/RUNNER.md', async () => {
    const { m } = await installed();
    expect(await adm(['uninstall', '--dry-run'], m.sys, instance)).toBe(0);
    const text = out(m);
    expect(text).not.toContain('docs/RUNNER.md');
    if (mac) expect(text).toContain('move the Guildwise app from Applications to the Bin');
    else expect(text).not.toContain('The Guildwise desktop app');
  });

  if (!mac) {
    it('linux with the desktop app package installed: remove it with the package tool', async () => {
      const m0 = machine(platform, {});
      mkdirSync(join(m0.root, 'opt/Guildwise'), { recursive: true });
      m0.setHandle(undefined);
      await install(m0, instance);
      m0.out.length = 0;
      expect(await adm(['uninstall', '--dry-run'], m0.sys, instance)).toBe(0);
      expect(out(m0)).toContain('remove it with your package tool');
      expect(out(m0)).not.toContain('docs/RUNNER.md');
    });

    it('in WSL: remove it in Windows under Installed apps', async () => {
      const m0 = machine(platform, {});
      mkdirSync(join(m0.root, 'proc/sys/kernel'), { recursive: true });
      writeFileSync(join(m0.root, 'proc/sys/kernel/osrelease'), '5.15.0-microsoft-standard-WSL2\n');
      m0.setHandle(undefined);
      await install(m0, instance);
      m0.out.length = 0;
      expect(await adm(['uninstall', '--dry-run'], m0.sys, instance)).toBe(0);
      expect(out(m0)).toContain('Installed apps');
      expect(out(m0)).not.toContain('docs/RUNNER.md');
    });
  }

  it.each(['y', 'yes', '', 'uninstall'])('the answer %j leaves everything as it was', async (answer) => {
    const { m } = await installed({ answers: [answer] });
    const after = state(m);
    expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
    expect(out(m)).toContain('Nothing was changed.');
    expect(state(m)).toEqual(after);
    expect(mutating(m.calls)).toEqual([]);
  });

  it('removes everything the install created, forgets every pairing and leaves the general programs', async () => {
    const { m, before } = await installed({ answers: ['UNINSTALL'] });
    expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
    expect(state(m)).toEqual(before);
    const unpairs = m.calls.filter((c) => c.args.includes('unpair'));
    expect(unpairs.map((c) => c.args[c.args.indexOf('unpair') + 1])).toEqual([
      'a-example-w1',
      'b-example-w2',
    ]);
    for (const c of unpairs) expect(c.args).toContain(L.user);
    if (mac)
      expect(m.calls).toContainEqual({ cmd: 'launchctl', args: ['bootout', `system/${L.launchdLabel}`] });
    else {
      expect(m.calls).toContainEqual({ cmd: 'systemctl', args: ['disable', '--now', L.service] });
      expect(m.calls).toContainEqual({ cmd: 'systemctl', args: ['disable', '--now', L.mergeCheckService] });
      expect(m.calls).toContainEqual({ cmd: 'userdel', args: [L.user] });
    }
    const text = out(m);
    expect(text).toContain(`The Guildwise app ${L.user} is removed.`);
    expect(text).toContain(
      'Still to do: retire primary in Guildwise under Settings > Computers (https://a.example/settings/computers).',
    );
    expect(text).toContain(
      'Still to do: retire second in Guildwise under Settings > Computers (https://b.example/settings/computers).',
    );
    expect(text).toMatch(/Homebrew, Node\.js, git, gh, Claude Code, Docker Engine or Docker Desktop/);
    for (const c of m.calls) expect(c.cmd).not.toMatch(/brew|npm|apt|dpkg/);
    expect(existsSync(join(m.root, '/opt/homebrew/bin/brew'))).toBe(true);
    expect(readFileSync(join(m.root, person(platform).home, 'notes.txt'), 'utf8')).toBe('my own notes\n');
  });

  it('a server that cannot be reached: the removal finishes and says to retire the computer in Guildwise', async () => {
    const { m, before } = await installed({
      answers: ['UNINSTALL'],
      handle: (c) => (c.args.includes('unpair') ? { code: 1, stdout: '', stderr: 'unreachable' } : undefined),
    });
    expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
    expect(state(m)).toEqual(before);
    expect(out(m)).toContain(
      'Still to do: retire primary in Guildwise under Settings > Computers (https://a.example/settings/computers).',
    );
    expect(out(m)).toContain(
      'Still to do: retire second in Guildwise under Settings > Computers (https://b.example/settings/computers).',
    );
  });

  describe('telling each server that the computer leaves', () => {
    const leaveOf = (c: Call) => (c.args.includes('leave') ? c.args[c.args.indexOf('leave') + 1] : null);
    /** Server a unlinks it; server b answers the way `b` says. */
    const servers =
      (b: { code: number; stdout: string; stderr: string }): Handle =>
      (c) => {
        const id = leaveOf(c);
        if (id === 'a-example-w1')
          return {
            code: 0,
            stdout: `${JSON.stringify({ outcome: 'left', detail: 'ok', serverUrl: 'https://a.example' })}\n`,
            stderr: '',
          };
        if (id === 'b-example-w2') return b;
        return undefined;
      };

    it.each([
      [
        'unreachable',
        {
          code: 1,
          stdout: `${JSON.stringify({ outcome: 'unreachable', detail: 'connect ECONNREFUSED', serverUrl: 'https://b.example' })}\n`,
          stderr: '',
        },
        'connect ECONNREFUSED',
      ],
      [
        'an older installed runner without leave',
        { code: 1, stdout: '', stderr: "error: unknown command 'leave'" },
        'the Guildwise app on this computer could not ask the server (too old or it failed)',
      ],
    ])(
      'two servers, b %s: a is left, b gets the retire-by-hand line, both pairings are forgotten after their leave',
      async (_name, b, detail) => {
        const { m, before } = await installed({ answers: ['UNINSTALL'], handle: servers(b) });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        expect(state(m)).toEqual(before);
        const leaves = m.calls.filter((c) => leaveOf(c));
        expect(leaves.map(leaveOf)).toEqual(['a-example-w1', 'b-example-w2']);
        for (const c of leaves) {
          expect(c.args).toContain('--json');
          expect(c.args).toContain(L.user);
        }
        // order: leave a < unpair a < leave b < unpair b, all before the runner user is deleted
        const at = (pred: (c: Call) => boolean) => m.calls.findIndex(pred);
        const unpairOf = (id: string) => (c: Call) => c.args.includes('unpair') && c.args.includes(id);
        const iLeaveA = at((c) => leaveOf(c) === 'a-example-w1');
        const iUnpairA = at(unpairOf('a-example-w1'));
        const iLeaveB = at((c) => leaveOf(c) === 'b-example-w2');
        const iUnpairB = at(unpairOf('b-example-w2'));
        expect(iLeaveA).toBeLessThan(iUnpairA);
        expect(iUnpairA).toBeLessThan(iLeaveB);
        expect(iLeaveB).toBeLessThan(iUnpairB);
        if (!mac) expect(iUnpairB).toBeLessThan(at((c) => c.cmd === 'userdel'));
        const text = out(m);
        expect(text).toContain('Guildwise https://a.example unlinked primary.');
        expect(text).toContain(`Could not tell https://b.example that second leaves (${detail}`);
        expect(text).toContain(
          'retire it in Guildwise under Settings > Computers (https://b.example/settings/computers) by hand.',
        );
        expect(text).toContain('primary is unlinked on https://a.example.');
        expect(text).not.toContain('Still to do: retire primary');
        expect(text).toContain(
          'Still to do: retire second in Guildwise under Settings > Computers (https://b.example/settings/computers).',
        );
      },
    );

    it('the CA copy of the server is still there at every leave call, and removed after them', async () => {
      const seen: boolean[] = [];
      const handle: Handle = (c) => {
        const id = leaveOf(c);
        if (!id) return undefined;
        seen.push(existsSync(join(m.root, L.caFile)));
        return {
          code: 0,
          stdout: `${JSON.stringify({ outcome: 'left', detail: 'ok', serverUrl: 'https://a.example' })}\n`,
          stderr: '',
        };
      };
      const { m } = await installed({ answers: ['UNINSTALL'], handle });
      expect(existsSync(join(m.root, L.caFile))).toBe(true);
      expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
      expect(seen).toEqual([true, true]);
      expect(existsSync(join(m.root, L.caFile))).toBe(false);
      expect(out(m)).not.toContain('Still to do: retire');
    });

    it('the dry run tells no server', async () => {
      const { m } = await installed({
        handle: servers({ code: 0, stdout: '{"outcome":"left","detail":""}', stderr: '' }),
      });
      expect(await adm(['uninstall', '--dry-run'], m.sys, instance)).toBe(0);
      expect(m.calls.filter((c) => leaveOf(c))).toEqual([]);
      expect(out(m)).toContain('Guildwise is told that primary leaves https://a.example.');
    });

    if (!mac)
      it('a rerun after an interruption past the pairings step prints the retire line only for servers not left', async () => {
        const told = servers({ code: 1, stdout: '', stderr: 'boom' });
        const { m, before } = await installed({
          answers: ['UNINSTALL', 'UNINSTALL'],
          handle: (c, sys) =>
            c.cmd === 'userdel' ? { code: 1, stdout: '', stderr: 'interrupted' } : told(c, sys),
        });
        expect(await adm(['uninstall'], m.sys, instance)).not.toBe(0);
        const record = JSON.parse(
          readFileSync(
            join(m.root, `/var/lib/guildwise/uninstall${instance ? `-${instance}` : ''}.json`),
            'utf8',
          ),
        );
        expect(record.left).toEqual(['a-example-w1']);
        m.setHandle(undefined); // a rerun can no longer ask any server
        m.out.length = 0;
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        expect(state(m)).toEqual(before);
        const text = out(m);
        expect(text).toContain('primary is unlinked on https://a.example.');
        expect(text).toContain(
          'Still to do: retire second in Guildwise under Settings > Computers (https://b.example/settings/computers).',
        );
      });
  });

  describe('work that exists only on this computer', () => {
    const git: Handle = (c) => {
      if (!c.args.includes('git')) return undefined;
      const sub = c.args[c.args.indexOf('-c') + 4];
      if (sub === 'for-each-ref') return { code: 0, stdout: 'main\nfeature-x\n', stderr: '' };
      if (sub === 'rev-list')
        return { code: 0, stdout: c.args.some((a) => a.endsWith('feature-x')) ? '3\n' : '0\n', stderr: '' };
      if (sub === 'status') return { code: 0, stdout: ' M a.ts\0?? b.ts\0R  new.ts\0old.ts\0', stderr: '' };
      if (sub === 'stash')
        return { code: 0, stdout: 'stash@{0}: On main: saved work 2026-12-01T10:00:00Z\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const shift = (m: Machine, home: string) => {
      mkdirSync(join(m.root, home, '.aom-runner/active-shifts'), { recursive: true });
      writeFileSync(
        join(m.root, home, '.aom-runner/active-shifts/s-1.json'),
        JSON.stringify({ msg: { shiftId: 's-1', kind: 'build', cardRef: 'GWP-123' } }),
      );
    };

    it('names agents, unpushed commits and unsaved files, and stops without LOSE WORK', async () => {
      const { m } = await installed({ answers: ['UNINSTALL', 'yes'], handle: git });
      const home = mac ? L.macHome : `/home/${L.user}`;
      shift(m, home);
      const after = state(m);
      expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
      const text = out(m);
      expect(text).toContain('Agent working: GWP-123 (shift s-1)');
      expect(text).toContain(
        `${home}/src/app: branch feature-x has 3 commit(s) not pushed; 3 file(s) not saved`,
      );
      expect(text).toContain('1 saved-work stash(es)');
      expect(text).toContain('Nothing was changed.');
      expect(state(m)).toEqual(after);
      expect(mutating(m.calls)).toEqual([]);
      // git ran as the runner user, never as root, with hooks and fsmonitor off
      const gits = m.calls.filter((c) => c.args.includes('git'));
      expect(gits.length).toBeGreaterThan(0);
      for (const c of gits) {
        expect(c.cmd).toBe(mac ? 'sudo' : 'runuser');
        expect(c.args).toContain(L.user);
        expect(c.args).toContain('core.hooksPath=/dev/null');
        expect(c.args).toContain('core.fsmonitor=');
      }
    });

    it('with LOSE WORK the removal runs', async () => {
      const { m, before } = await installed({ answers: ['UNINSTALL', 'LOSE WORK'], handle: git });
      shift(m, mac ? L.macHome : `/home/${L.user}`);
      expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
      expect(state(m)).toEqual(before);
    });

    it('finds clones three levels down, in the repo roots of the config and in the card worktrees', async () => {
      // only these hold work; every other repository is clean
      const dirtyIn = ['/src/acme/shop', '/work/team/api', '/.aom-runner/worktrees/GWP-p1/GWP-9'];
      const { m } = await installed({
        answers: ['UNINSTALL', 'yes'],
        handle: (c) => {
          if (!c.args.includes('git')) return undefined;
          const repo = c.args[c.args.indexOf('-C') + 1] as string;
          const sub = c.args[c.args.indexOf('-c') + 4];
          if (sub === 'status' && dirtyIn.some((d) => repo.endsWith(d)))
            return { code: 0, stdout: ' M a.ts\0?? b.ts\0', stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      const home = mac ? L.macHome : `/home/${L.user}`;
      const alice = person(platform).home;
      rmSync(join(m.root, home, 'src/app'), { recursive: true });
      const dir = (p: string) => mkdirSync(join(m.root, p), { recursive: true });
      dir(`${home}/src/acme/shop/.git`);
      dir(`${home}/work/team/api/.git`);
      dir(`${home}/src/acme/node_modules/dep/.git`);
      dir(`${home}/src/.cache/x/.git`);
      dir(`${home}/src/a/b/c/too-deep/.git`);
      dir(`${alice}/elsewhere/repo/.git`);
      symlinkSync(join(m.root, alice, 'elsewhere'), join(m.root, home, 'src/linked'));
      dir(`${home}/.aom-runner/worktrees/GWP-p1`);
      dir(`${home}/.aom-runner/worktrees/GWP-p1/GWP-9`);
      writeFileSync(join(m.root, home, '.aom-runner/worktrees/GWP-p1/GWP-9/.git'), 'gitdir: x\n');
      writeFileSync(
        join(m.root, home, '.aom-runner/config.json'),
        JSON.stringify({ repoRoots: [`${home}/work`, `${alice}/elsewhere`] }),
      );
      const after = state(m);
      expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
      const text = out(m);
      expect(text).toContain(`${home}/src/acme/shop: 2 file(s) not saved`);
      expect(text).toContain(`${home}/work/team/api: 2 file(s) not saved`);
      expect(text).toContain(`${home}/.aom-runner/worktrees/GWP-p1/GWP-9: 2 file(s) not saved`);
      expect(text).toContain('Nothing was changed.');
      expect(state(m)).toEqual(after);
      expect(mutating(m.calls)).toEqual([]);
      // never a link, a dot or build folder, a fourth level, or a repo root outside the runner's home
      const scanned = m.calls
        .filter((c) => c.args.includes('git'))
        .map((c) => c.args[c.args.indexOf('-C') + 1] as string);
      for (const s of scanned) expect(s).not.toMatch(/node_modules|\.cache|too-deep|linked|elsewhere/);
    });

    it('a repository git cannot read counts as possible work', async () => {
      const { m } = await installed({
        answers: ['UNINSTALL', ''],
        handle: (c) => (c.args.includes('git') ? { code: 128, stdout: '', stderr: 'dubious' } : undefined),
      });
      expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
      expect(out(m)).toContain('Could not be checked (it may hold work):');
    });
  });

  describe('processes of the runner user', () => {
    const home = mac ? L.macHome : `/home/${L.user}`;
    const uidOf = (m: Machine) => m.users.get(L.user)?.uid as number;
    const idx = (m: Machine, pred: (c: Call) => boolean) => m.calls.findIndex(pred);
    const isBootout = (uid: number) => (c: Call) =>
      c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === `user/${uid}`;
    const SYSTEM_LINE = /macOS's own background programs/;
    const RESTART = 'Restart the computer, then run uninstall again.';

    if (mac) {
      it('ends the launchd domain of the runner uid before the first kill', async () => {
        const { m, before } = await installed({ answers: ['UNINSTALL'] });
        const uid = uidOf(m);
        expect(uid).toBeGreaterThan(0);
        m.procs.push({ pid: 500, uid, comm: '/usr/local/bin/node' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        const boot = idx(m, isBootout(uid));
        expect(boot).toBeGreaterThanOrEqual(0);
        expect(boot).toBeLessThan(idx(m, (c) => c.cmd === 'pkill'));
        expect(m.calls[boot]).toEqual({ cmd: 'launchctl', args: ['bootout', `user/${uid}`] });
        expect(state(m)).toEqual(before);
        expect(out(m)).not.toMatch(SYSTEM_LINE);
      });

      it('a bootout that fails (no such domain) never stops the uninstall', async () => {
        const { m, before } = await installed({
          answers: ['UNINSTALL'],
          handle: (c) =>
            c.cmd === 'launchctl' && String(c.args[1]).startsWith('user/')
              ? { code: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' }
              : undefined,
        });
        const uid = uidOf(m);
        m.procs.push({ pid: 500, uid, comm: '/usr/local/bin/node' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        expect(m.calls.some(isBootout(uid))).toBe(true);
        expect(state(m)).toEqual(before);
        expect(m.users.has(L.user)).toBe(false);
        expect(existsSync(join(m.root, home))).toBe(false);
        expect(out(m)).toContain(`The Guildwise app ${L.user} is removed.`);
      });

      it('a macOS agent that comes back after every kill: killed again, one plain line, user and home gone', async () => {
        const { m, before } = await installed({ answers: ['UNINSTALL'] });
        const uid = uidOf(m);
        m.procs.push({ pid: 57554, uid, comm: '/usr/sbin/distnoted', args: 'agent', mode: 'returns' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        const byName = m.calls.filter((c) => c.cmd === 'pkill' && c.args.includes(L.user));
        expect(byName.length).toBeGreaterThan(2); // once before the wait, again on its passes
        expect(m.out.filter((l) => SYSTEM_LINE.test(l))).toEqual([
          `Only macOS's own background programs of ${L.user} were still running; the uninstall goes on (they end with the user).`,
        ]);
        expect(state(m)).toEqual(before);
        expect(m.users.has(L.user)).toBe(false);
        expect(existsSync(join(m.root, home))).toBe(false);
      });

      it('an agent that makes the home again after the user is deleted: the home is removed again', async () => {
        let uid = -1;
        const { m, before } = await installed({
          answers: ['UNINSTALL'],
          handle: (c, sys) => {
            if (c.cmd === 'dscl' && c.args[1] === '-delete' && c.args[2] === `/Users/${L.user}`) {
              mkdirSync(join(sys.root, home, 'Library/Preferences'), { recursive: true });
              writeFileSync(join(sys.root, home, 'Library/Preferences/x.plist'), 'prefs');
            }
            return undefined;
          },
        });
        uid = uidOf(m);
        m.procs.push({ pid: 700, uid, comm: '/usr/sbin/cfprefsd', mode: 'returns' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        const del = idx(m, (c) => c.cmd === 'dscl' && c.args[1] === '-delete');
        const sweep = m.calls.findIndex(
          (c, i) => i > del && c.cmd === 'pkill' && c.args.join(' ') === `-KILL -u ${uid}`,
        );
        expect(del).toBeGreaterThanOrEqual(0);
        expect(sweep).toBeGreaterThan(del);
        expect(existsSync(join(m.root, home))).toBe(false);
        expect(state(m)).toEqual(before);
      });

      it.each([
        ['/usr/local/bin/node', 'node'],
        [`${home}/.local/bin/guildwise-runner`, 'guildwise-runner'],
        ['/usr/sbin/../../usr/local/bin/x', 'x'],
        ['/opt/homebrew/bin/git', 'git'],
      ])('strict rule: %s left next to a macOS agent stops the uninstall', async (comm, name) => {
        const { m } = await installed({ answers: ['UNINSTALL'] });
        const uid = uidOf(m);
        m.procs.push({ pid: 800, uid, comm: '/usr/sbin/distnoted', mode: 'returns' });
        m.procs.push({ pid: 801, uid, comm, mode: 'stays' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
        const err = m.err.join('\n');
        expect(err).toContain(`801 ${name}`);
        expect(err).toContain(RESTART);
        expect(out(m)).not.toMatch(SYSTEM_LINE);
        expect(m.users.has(L.user)).toBe(true);
        expect(existsSync(join(m.root, home))).toBe(true);
      });

      it('ps that cannot list the processes is no proof: the uninstall stops', async () => {
        const { m } = await installed({
          answers: ['UNINSTALL'],
          handle: (c) => (c.cmd === 'ps' ? { code: 1, stdout: '', stderr: 'ps: no' } : undefined),
        });
        m.procs.push({ pid: 900, uid: uidOf(m), comm: '/usr/sbin/distnoted', mode: 'stays' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
        expect(m.err.join('\n')).toContain(
          `Programs of ${L.user} are still running and would not stop. ${RESTART}`,
        );
        expect(out(m)).not.toMatch(SYSTEM_LINE);
        expect(m.users.has(L.user)).toBe(true);
      });
    } else {
      it('linux: the same commands in the same order, no launchctl', async () => {
        const { m, before } = await installed({ answers: ['UNINSTALL'] });
        m.procs.push({ pid: 500, uid: uidOf(m), comm: 'node' });
        expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
        const step = m.calls
          .filter((c) => ['loginctl', 'pkill', 'launchctl'].includes(c.cmd))
          .map((c) => [c.cmd, ...c.args].join(' '));
        expect(step).toEqual([
          `loginctl disable-linger ${L.user}`,
          `loginctl terminate-user ${L.user}`,
          `pkill -KILL -u ${L.user}`,
        ]);
        expect(state(m)).toEqual(before);
      });
    }

    it('programs that will not stop: pid and name of five, never the arguments, restart advice; a second run finishes', async () => {
      const { m, before } = await installed({ answers: ['UNINSTALL', 'UNINSTALL'] });
      const uid = uidOf(m);
      for (let i = 0; i < 7; i++)
        m.procs.push({
          pid: 601 + i,
          uid,
          comm: mac ? `${home}/bin/worker${i}` : `worker${i}`,
          ...(i === 0 ? { args: '--token=SECRET123' } : {}),
          mode: 'stays',
        });
      // a process of another user never shows
      m.procs.push({ pid: 42, uid: 1000, comm: '/usr/local/bin/other' });
      expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
      const err = m.err.join('\n');
      expect(err).toContain(
        `Programs of ${L.user} are still running and would not stop (601 worker0, 602 worker1, 603 worker2, 604 worker3, 605 worker4, and 2 more). ${RESTART}`,
      );
      expect(err).not.toContain('SECRET123');
      expect(err).not.toContain('--token');
      expect(err).not.toContain('606');
      expect(err).not.toContain('other');
      expect(m.calls.filter((c) => c.cmd === 'ps').map((c) => c.args)).toEqual([
        ['-A', '-ww', '-o', 'pid=,uid=,comm='],
      ]);
      expect(m.users.has(L.user)).toBe(true);
      // once those programs are gone (for example after a restart), uninstall again finishes
      m.procs.splice(0, m.procs.length);
      m.err.length = 0;
      expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
      expect(state(m)).toEqual(before);
    });
  });

  const failAt: { step: string; fail: (c: Call) => boolean }[] = mac
    ? [
        { step: 'app-link', fail: (c) => c.cmd === 'sudo' && c.args.includes('/bin/rm') },
        { step: 'readers', fail: (c) => c.cmd === 'dseditgroup' && c.args[1] === 'delete' },
        { step: 'user', fail: (c) => c.cmd === 'dscl' && c.args[1] === '-delete' },
        { step: 'processes', fail: (c) => c.cmd === 'pkill' },
      ]
    : [
        { step: 'service', fail: (c) => c.cmd === 'systemctl' && c.args[0] === 'daemon-reload' },
        { step: 'apparmor', fail: (c) => c.cmd === 'pkill' },
        { step: 'readers', fail: (c) => c.cmd === 'groupdel' },
        { step: 'user', fail: (c) => c.cmd === 'userdel' },
      ];
  it.each(failAt)(
    'interrupted at $step: running it again finishes; a third run finds nothing',
    async ({ fail }) => {
      const { m, before } = await installed({
        answers: ['UNINSTALL', 'UNINSTALL'],
        handle: (c) => (fail(c) ? { code: 1, stdout: '', stderr: 'interrupted' } : undefined),
      });
      const stuck = fail({ cmd: 'pkill', args: [] });
      if (stuck) {
        // processes that will not stop: the step stops with an error
        const uid = m.users.get(L.user)?.uid;
        m.setHandle((c) =>
          c.cmd === 'pgrep'
            ? { code: 0, stdout: '4242\n', stderr: '' }
            : c.cmd === 'ps'
              ? { code: 0, stdout: `4242 ${uid} /usr/local/bin/node\n`, stderr: '' }
              : undefined,
        );
        m.sys.ask = async () => 'UNINSTALL';
      }
      const first = await adm(['uninstall'], m.sys, instance);
      expect(first).not.toBe(0);
      if (stuck) expect(m.err.join('\n')).toContain('(4242 node). Restart the computer');
      m.setHandle(undefined);
      m.out.length = 0;
      expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
      expect(out(m)).toContain('Already gone:');
      expect(state(m)).toEqual(before);
      m.out.length = 0;
      expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
      expect(out(m)).toContain(`Nothing of the Guildwise app ${L.user} is left on this computer.`);
    },
  );

  if (!mac)
    it('a mount left inside the home stops before the home is removed; the next run finishes', async () => {
      const { m, before } = await installed({ answers: ['UNINSTALL', 'UNINSTALL'] });
      const mi = join(m.root, 'proc/self/mountinfo');
      mkdirSync(dirname(mi), { recursive: true });
      writeFileSync(mi, `99 1 0:5 / /home/${L.user}/.local/share/docker/overlay rw - overlay overlay rw\n`);
      expect(await adm(['uninstall'], m.sys, instance)).toBe(1);
      expect(m.err.join('\n')).toContain('is still mounted inside');
      expect(existsSync(join(m.root, `/home/${L.user}`))).toBe(true);
      rmSync(mi);
      expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
      expect(state(m)).toEqual(before);
    });

  it('a second runner keeps its user, service, files, id range and the shared tools', async () => {
    const m = machine(platform, { answers: ['UNINSTALL'] });
    const other = instance ? null : 'prod';
    await install(m, instance);
    await install(m, other);
    const O = admin.instanceLayout(other);
    const keep = (t: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(t).filter(
          ([k]) =>
            k.includes(O.user + (other ? '' : '/')) ||
            (k.startsWith(`${O.toolsDir}/`) && !(instance && k.startsWith(`${L.toolsDir}/`))) ||
            k === O.launchdPlist ||
            k === O.systemdUnit,
        ),
      );
    const otherBefore = keep(tree(m.root));
    const subuidBefore = mac ? '' : readFileSync(join(m.root, 'etc/subuid'), 'utf8');
    expect(Object.keys(otherBefore).length).toBeGreaterThan(5);
    expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
    expect(keep(tree(m.root))).toEqual(otherBefore);
    expect(m.users.has(O.user)).toBe(true);
    expect(m.users.has(L.user)).toBe(false);
    expect(m.groups.has(O.readersGroup)).toBe(true);
    expect(existsSync(join(m.root, mac ? O.launchdPlist : O.systemdUnit))).toBe(true);
    if (!mac) {
      const lines = readFileSync(join(m.root, 'etc/subuid'), 'utf8');
      expect(lines).toContain(`${O.user}:`);
      expect(lines).not.toContain(`${L.user}:`);
      expect(subuidBefore).toContain(`${L.user}:`);
    }
    // the shared top-level tools stay while another runner exists (the desktop app calls them)
    expect(existsSync(join(m.root, '/usr/local/lib/guildwise/guildwise-admin'))).toBe(true);
    expect(existsSync(join(m.root, '/usr/local/lib/guildwise/node/bin/node'))).toBe(true);
    expect(out(m)).toContain(`The other app user ${O.user}`);
    // alice's own files stay; only this runner's app link is gone
    const home = person(platform).home;
    expect(readFileSync(join(m.root, home, 'notes.txt'), 'utf8')).toBe('my own notes\n');
    const linkDir = mac ? 'Library/Application Support/Guildwise' : '.config/guildwise';
    expect(existsSync(join(m.root, home, linkDir, `app-link${other ? `-${other}` : ''}.json`))).toBe(true);
    expect(existsSync(join(m.root, home, linkDir, `app-link${instance ? `-${instance}` : ''}.json`))).toBe(
      false,
    );
  });

  it("removes and lists its own short command; another runner's command stays", async () => {
    const m = machine(platform, { answers: ['UNINSTALL'] });
    const other = instance ? null : 'prod';
    await install(m, instance);
    await install(m, other);
    const O = admin.instanceLayout(other);
    const own = `/usr/local/bin/${L.user}`;
    const theirs = `/usr/local/bin/${O.user}`;
    const theirsText = readFileSync(join(m.root, theirs), 'utf8');
    expect(readFileSync(join(m.root, own), 'utf8')).toContain(`# guildwise-runner-command v1 user=${L.user}`);
    m.out.length = 0;
    expect(await adm(['uninstall', '--dry-run'], m.sys, instance)).toBe(0);
    expect(out(m)).toContain(`  - Command ${own} (runs the Guildwise app as ${L.user})`);
    expect(out(m)).not.toContain(`Command ${theirs} `);
    m.out.length = 0;
    expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
    expect(out(m)).toContain(`Removed: Command ${own} (runs the Guildwise app as ${L.user})`);
    expect(existsSync(join(m.root, own))).toBe(false);
    expect(readFileSync(join(m.root, theirs), 'utf8')).toBe(theirsText);
  });

  it('a file of the same name that is not a Guildwise command stays, and the list says so', async () => {
    const { m } = await installed({ answers: ['UNINSTALL'] });
    const own = `/usr/local/bin/${L.user}`;
    writeFileSync(join(m.root, own), '#!/bin/sh\necho my own tool\n');
    expect(await adm(['uninstall', '--dry-run'], m.sys, instance)).toBe(0);
    expect(out(m)).not.toContain(`Command ${own}`);
    expect(out(m)).toContain(`  - ${own}: not a Guildwise command, left as it is.`);
    m.out.length = 0;
    expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
    expect(out(m)).not.toContain(`Removed: Command ${own}`);
    expect(readFileSync(join(m.root, own), 'utf8')).toBe('#!/bin/sh\necho my own tool\n');
  });

  if (!instance)
    it('--user: the dedicated runner keeps its short command (a person runner has none)', async () => {
      const m = machine(platform, { answers: ['UNINSTALL'] });
      await install(m, null);
      const home = person(platform).home;
      mkdirSync(join(m.root, home, '.aom-runner'), { recursive: true });
      writeFileSync(join(m.root, home, '.aom-runner/config.json'), '{}');
      const cmd = join(m.root, '/usr/local/bin/guildwise-runner');
      const text = readFileSync(cmd, 'utf8');
      expect(await adm(['uninstall', '--user', 'alice'], m.sys, null)).toBe(0);
      expect(out(m)).not.toContain('Command /usr/local/bin/');
      expect(readFileSync(cmd, 'utf8')).toBe(text);
    });

  it('a fresh install afterwards succeeds with the same name and the same id range', async () => {
    const { m } = await installed({ answers: ['UNINSTALL'] });
    const firstRange = mac ? '' : readFileSync(join(m.root, 'etc/subuid'), 'utf8');
    expect(await adm(['uninstall'], m.sys, instance)).toBe(0);
    m.calls.length = 0;
    await install(m, instance);
    expect(m.users.has(L.user)).toBe(true);
    expect(m.calls.some((c) => c.cmd === (mac ? 'dscl' : 'useradd'))).toBe(true);
    expect(existsSync(join(m.root, mac ? L.launchdPlist : L.systemdUnit))).toBe(true);
    if (!mac) expect(readFileSync(join(m.root, 'etc/subuid'), 'utf8')).toBe(firstRange);
    expect(await adm(['migrate-user', '--finish'], m.sys, instance)).toBe(1);
    expect(m.err.join('\n')).toContain('no migration is waiting');
  });

  const refusals: { why: string; set: (m: Machine, runnerUid: number) => void; args?: string[] }[] = [
    { why: 'not root', set: (m) => (m.sys.uid = () => 1000) },
    { why: 'not root, also for --dry-run', set: (m) => (m.sys.uid = () => 1000), args: ['--dry-run'] },
    { why: 'sudo by the runner user', set: (m) => (m.sys.env = { ...m.sys.env, SUDO_USER: L.user }) },
    { why: 'sudo by the runner uid', set: (m, uid) => (m.sys.env = { ...m.sys.env, SUDO_UID: String(uid) }) },
    { why: 'below a runner process', set: (m, uid) => (m.sys.ancestors = () => [{ pid: 77, uid }]) },
    { why: "inside an agent's session", set: (m) => (m.sys.env = { ...m.sys.env, AOM_SHIFT_ID: 's-1' }) },
    { why: 'no terminal to confirm on', set: (m) => (m.sys.isTTY = () => false) },
  ];
  it.each(refusals)('refused ($why): exit 2, nothing changed', async ({ set, args }) => {
    const { m } = await installed({ answers: ['UNINSTALL', 'LOSE WORK'] });
    const after = state(m);
    set(m, m.users.get(L.user)?.uid ?? -1);
    expect(await adm(['uninstall', ...(args ?? [])], m.sys, instance)).toBe(2);
    expect(state(m)).toEqual(after);
    expect(mutating(m.calls)).toEqual([]);
  });

  if (!instance)
    it('--user: a runner that runs as the person loses only its own files; the person and home stay', async () => {
      const m = machine(platform, { answers: ['UNINSTALL'] });
      const home = person(platform).home;
      const runnerRoot = `${home}/.local/share/guildwise/runner`;
      const w = (p: string, text = 'x') => {
        mkdirSync(dirname(join(m.root, p)), { recursive: true });
        writeFileSync(join(m.root, p), text);
      };
      w(`${runnerRoot}/1.12.0/aom-runner/cli.js`);
      w(`${home}/.aom-runner/config.json`, '{}');
      w(`${home}/.config/aom-runner/policy.json`, '{}');
      w(`${home}/guildwise-runner/src/app/file.ts`);
      w(
        mac
          ? `${home}/Library/LaunchAgents/com.guildwisehq.runner.plist`
          : `${home}/.config/systemd/user/aom-runner.service`,
      );
      mkdirSync(join(m.root, home, '.local/bin'), { recursive: true });
      symlinkSync(
        `${runnerRoot}/current/bin/guildwise-runner`,
        join(m.root, home, '.local/bin/guildwise-runner'),
      );
      symlinkSync('/usr/bin/true', join(m.root, home, '.local/bin/aom'));
      const before = state(m);
      expect(await adm(['uninstall', '--user', 'alice'], m.sys, null)).toBe(0);
      const after = state(m);
      expect(after.users).toEqual(before.users);
      expect(existsSync(join(m.root, runnerRoot))).toBe(false);
      expect(existsSync(join(m.root, home, '.aom-runner'))).toBe(false);
      expect(existsSync(join(m.root, home, '.config/aom-runner'))).toBe(false);
      expect(existsSync(join(m.root, home, 'guildwise-runner'))).toBe(false);
      expect(existsSync(join(m.root, home, '.local/bin/guildwise-runner'))).toBe(false);
      // a link the runner did not make, and the person's own files, stay
      expect(lstatSync(join(m.root, home, '.local/bin/aom')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(m.root, home, 'notes.txt'), 'utf8')).toBe('my own notes\n');
      expect(existsSync(join(m.root, home, '.claude/settings.json'))).toBe(true);
      // removed with alice's own rights, never root's
      for (const c of m.calls.filter((c) => c.args.includes('rm') || c.args.includes('/bin/rm')))
        expect(c.args).toContain('alice');
      expect(m.calls.some((c) => c.cmd === 'userdel' || (c.cmd === 'dscl' && c.args[1] === '-delete'))).toBe(
        false,
      );
      expect(out(m)).toContain('The user alice, their home folder');
      expect(await adm(['uninstall', '--user', 'guildwise-runner'], m.sys, null)).toBe(64);
    });

  if (!instance)
    it('--user next to the dedicated runner: its AppArmor profiles, app link and tree stay', async () => {
      const m = machine(platform, { answers: ['UNINSTALL'] });
      await install(m, null);
      const home = person(platform).home;
      const runnerRoot = `${home}/.local/share/guildwise/runner`;
      const w = (p: string, text = 'x') => {
        mkdirSync(dirname(join(m.root, p)), { recursive: true });
        writeFileSync(join(m.root, p), text);
      };
      // a runner as alice left behind next to the dedicated one (migrate-user --finish keeps it)
      w(`${runnerRoot}/1.12.0/aom-runner/cli.js`);
      w(`${home}/.aom-runner/app-link.json`, JSON.stringify({ operator: 'alice' }));
      w(
        `${home}/.aom-runner/pairings.json`,
        JSON.stringify({
          pairings: [{ id: 'c-example-w3', label: 'bad\u001b[2Jlabel', serverUrl: 'https://c.example' }],
        }),
      );
      w(`${home}/.config/aom-runner/policy.json`, '{}');
      const linkDir = mac ? 'Library/Application Support/Guildwise' : '.config/guildwise';
      const dedicatedLink = `${home}/${linkDir}/app-link.json`;
      const profiles = mac ? [] : [L.apparmorProfile, `/etc/apparmor.d/${L.user}-bwrap`];
      const dedicated = (t: Record<string, string>) =>
        Object.fromEntries(
          Object.entries(t).filter(
            ([k]) =>
              k.includes(`/${L.user}`) ||
              k === dedicatedLink ||
              k.startsWith('/etc/apparmor.d/') ||
              k.startsWith('/usr/local/lib/guildwise/'),
          ),
        );
      const before = dedicated(tree(m.root));
      expect(existsSync(join(m.root, dedicatedLink))).toBe(true);
      for (const p of profiles) expect(existsSync(join(m.root, p))).toBe(true);
      m.calls.length = 0;
      expect(await adm(['uninstall', '--user', 'alice'], m.sys, null)).toBe(0);
      expect(dedicated(tree(m.root))).toEqual(before);
      expect(m.users.has(L.user)).toBe(true);
      expect(m.calls.some((c) => c.cmd === 'apparmor_parser')).toBe(false);
      expect(existsSync(join(m.root, runnerRoot))).toBe(false);
      expect(existsSync(join(m.root, home, '.aom-runner'))).toBe(false);
      if (!mac) expect(out(m)).toContain(`The AppArmor profiles and desktop app link file of ${L.user}`);
      expect(out(m)).toContain(`The other app user ${L.user}`);
      // a runner-written label reaches the terminal without its control characters
      expect(out(m)).toContain('bad?[2Jlabel');
      expect(out(m)).not.toContain('\u001b');
    });
});

describe('uninstall command line', () => {
  it('--user is refused with --instance, and the top-level copy refuses --instance as before', async () => {
    const m = machine('linux');
    expect(await adm(['uninstall', '--user', 'alice'], m.sys, 'uat')).toBe(64);
    m.sys.execPath = admin.NODE_PATH;
    expect(await admin.main(['uninstall', '--instance', 'uat'], m.sys)).toBe(2);
    expect(await adm(['uninstall', '--dry-run'], m.sys, null)).toBe(0);
    expect(out(m)).toContain('Nothing of the Guildwise app guildwise-runner is left on this computer.');
  });

  it('--user --data-dir takes only a runner data folder below the home', async () => {
    const m = machine('linux', { answers: ['UNINSTALL'] });
    mkdirSync(join(m.root, ALICE.home, 'Documents'), { recursive: true });
    writeFileSync(join(m.root, ALICE.home, 'Documents/report.txt'), 'mine');
    const before = state(m);
    for (const dir of ['Documents', '.', ALICE.home])
      expect(await adm(['uninstall', '--user', 'alice', '--data-dir', dir], m.sys, null)).toBe(64);
    // outside the home: refused by the shared data-dir rule
    expect(await adm(['uninstall', '--user', 'alice', '--data-dir', '/tmp/x'], m.sys, null)).toBe(1);
    expect(m.err.join('\n')).toContain('--data-dir must be inside');
    expect(state(m)).toEqual(before);
    expect(mutating(m.calls)).toEqual([]);
    mkdirSync(join(m.root, ALICE.home, 'runner-data'), { recursive: true });
    writeFileSync(join(m.root, ALICE.home, 'runner-data/config.json'), '{}');
    expect(await adm(['uninstall', '--user', 'alice', '--data-dir', 'runner-data'], m.sys, null)).toBe(0);
    expect(existsSync(join(m.root, ALICE.home, 'runner-data'))).toBe(false);
    expect(readFileSync(join(m.root, ALICE.home, 'Documents/report.txt'), 'utf8')).toBe('mine');
  });
});

describe('docs/RUNNER.md', () => {
  it('lists what a runner owns and how to uninstall it', () => {
    const doc = readFileSync(join(import.meta.dirname, '../../../docs/RUNNER.md'), 'utf8');
    const section = doc.slice(doc.indexOf('### Uninstalling a runner'));
    expect(section.length).toBeGreaterThan(100);
    for (const item of [
      'guildwise-admin uninstall',
      '--dry-run',
      '--instance',
      '--user',
      'merge check',
      'pairings.json',
      'linger',
      '-bwrap',
      'subuid',
      'ACL',
      'readers group',
      '/etc/guildwise-runner',
      'migrate-user',
      'app-link',
      'UNINSTALL',
      'LOSE WORK',
      'Homebrew',
      'wsl --unregister',
      'retire',
    ])
      expect(section).toContain(item);
  });
});
