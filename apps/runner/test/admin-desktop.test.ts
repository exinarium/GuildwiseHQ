import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { PREFLIGHT_FIXES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ALICE, admin, fakeSystem, RUNNER } from './admin/fake-system.ts';

function machine(extra: Parameters<typeof fakeSystem>[0] = {}) {
  const f = fakeSystem({ users: [RUNNER, ALICE], ...extra });
  mkdirSync(join(f.root, RUNNER.home), { recursive: true });
  mkdirSync(join(f.root, ALICE.home), { recursive: true });
  return f;
}

const acting = <T extends { cmd: string }>(calls: T[]) =>
  calls.filter((c) => c.cmd !== 'getent' && c.cmd !== 'dscl');
const parseResults = (out: string[]) => out.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

describe('guildwise-admin fix (the administrator half of the one fix registry)', () => {
  it('knows exactly the admin ids of the shared registry', () => {
    const shared = Object.values(PREFLIGHT_FIXES)
      .filter((f) => f.runAs === 'admin' && (f.platforms.includes('linux') || f.platforms.includes('darwin')))
      .map((f) => f.id)
      .sort();
    expect([...admin.ADMIN_FIX_IDS].sort()).toEqual(shared);
  });

  it('refuses an unknown id with exit 64 and runs nothing', async () => {
    const f = machine();
    expect(await admin.main(['fix', 'set-up-docker', 'rm-rf'], f.sys)).toBe(64);
    expect(f.calls).toEqual([]);
    expect(f.err.join('\n')).toContain('not an administrator fix: rm-rf');
  });

  it('userns-bwrap: writes and loads the bwrap profile where user namespaces are restricted', async () => {
    const f = machine();
    mkdirSync(join(f.root, '/proc/sys/kernel'), { recursive: true });
    writeFileSync(join(f.root, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'), '1\n');
    mkdirSync(join(f.root, '/usr/bin'), { recursive: true });
    writeFileSync(join(f.root, '/usr/bin/bwrap'), 'bin');
    expect(await admin.main(['fix', 'userns-bwrap'], f.sys)).toBe(0);
    const profile = readFileSync(join(f.root, '/etc/apparmor.d/guildwise-runner-bwrap'), 'utf8');
    expect(profile).toContain('profile guildwise-runner-bwrap /usr/bin/bwrap');
    expect(profile).toContain('userns,');
    expect(f.calls).toContainEqual({
      cmd: 'apparmor_parser',
      args: ['-r', '/etc/apparmor.d/guildwise-runner-bwrap'],
    });
    expect(parseResults(f.out)).toEqual([{ id: 'userns-bwrap', ok: true, detail: expect.any(String) }]);
  });

  it('runs every fix even when one fails, prints one result each and exits 1', async () => {
    const f = machine();
    mkdirSync(join(f.root, '/proc/sys/kernel'), { recursive: true });
    writeFileSync(join(f.root, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'), '1\n');
    // no /usr/bin/bwrap: userns-bwrap fails
    const code = await admin.main(['fix', 'userns-bwrap', 'set-up-docker'], f.sys);
    const results = parseResults(f.out);
    expect(results.map((r) => r.id)).toEqual(['userns-bwrap', 'set-up-docker']);
    expect(results[0]).toMatchObject({ ok: false, detail: 'bubblewrap is not installed at /usr/bin/bwrap.' });
    expect(code).toBe(results.every((r) => r.ok) ? 0 : 1);
    expect(code).toBe(1);
  });

  it('takes exactly the argv the desktop app sends (--json): one result line per fix, exit 0 once all ran', async () => {
    const f = machine();
    mkdirSync(join(f.root, '/proc/sys/kernel'), { recursive: true });
    writeFileSync(join(f.root, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'), '1\n');
    // no /usr/bin/bwrap: userns-bwrap fails, set-up-docker runs
    const code = await admin.main(['fix', 'userns-bwrap', 'set-up-docker', '--json'], f.sys);
    expect(f.err.join('\n')).not.toContain('ERR_PARSE_ARGS');
    expect(code).toBe(0);
    const results = parseResults(f.out);
    expect(results.map((r) => r.id)).toEqual(['userns-bwrap', 'set-up-docker']);
    expect(results[0]).toMatchObject({ ok: false, detail: 'bubblewrap is not installed at /usr/bin/bwrap.' });
  });

  it('--json still refuses an unknown id with exit 64', async () => {
    const f = machine();
    expect(await admin.main(['fix', 'set-up-docker', 'rm-rf', '--json'], f.sys)).toBe(64);
    expect(f.calls).toEqual([]);
  });

  it('--needed: runs the doctor as the runner user and only the admin fixes failing lines name', async () => {
    const report = {
      version: 1,
      checks: [
        { id: 'sandbox', state: 'failed', fixId: 'userns-bwrap' },
        { id: 'devops-box', state: 'failed', fixId: 'userns-bwrap' },
        { id: 'docker-daemon', state: 'ok', fixId: 'set-up-docker' },
        { id: 'pdf', state: 'failed', fixId: 'install-pdf-renderer' },
      ],
    };
    const f = machine({
      handle: (c) =>
        c.cmd === 'runuser' && c.args.includes('doctor')
          ? { code: 1, stdout: JSON.stringify(report), stderr: '' }
          : undefined,
    });
    await admin.main(['fix', '--needed'], f.sys);
    expect(f.calls[f.calls.findIndex((c) => c.cmd === 'runuser')]).toEqual({
      cmd: 'runuser',
      args: [
        '-u',
        'guildwise-runner',
        '--',
        '/home/guildwise-runner/.local/bin/guildwise-runner',
        'doctor',
        '--json',
      ],
    });
    expect(parseResults(f.out).map((r) => r.id)).toEqual(['userns-bwrap']);
  });

  it('--progress-file writes JSON lines into the root-owned folder and refuses a path-like name', async () => {
    const f = machine();
    expect(await admin.main(['fix', 'set-up-docker', '--progress-file', '../../etc/passwd'], f.sys)).toBe(64);
    const name = 'abcdef0123456789abcd';
    await admin.main(['fix', 'set-up-docker', '--progress-file', name], f.sys);
    const file = join(f.root, admin.PROGRESS_DIR, `${name}.jsonl`);
    const lines = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ step: 'set-up-docker', status: 'running', detail: '' });
    expect(statSync(file).mode & 0o777).toBe(0o644);
    // never reused: a second batch with the same name is refused (O_EXCL)
    await expect(admin.main(['fix', 'set-up-docker', '--progress-file', name], f.sys)).rejects.toThrow();
  });
});

describe('guildwise-admin service start|stop|restart', () => {
  it('Linux: systemctl on the runner unit', async () => {
    for (const verb of ['start', 'stop', 'restart']) {
      const f = machine();
      expect(await admin.main(['service', verb], f.sys)).toBe(0);
      expect(acting(f.calls)).toEqual([{ cmd: 'systemctl', args: [verb, 'guildwise-runner'] }]);
    }
  });

  it('macOS: launchctl bootstrap/kickstart, bootout, kickstart -k', async () => {
    const start = machine({ platform: 'darwin' });
    await admin.main(['service', 'start'], start.sys);
    expect(acting(start.calls).map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
      'launchctl bootstrap system /Library/LaunchDaemons/com.guildwisehq.runner.plist',
      'launchctl kickstart -k system/com.guildwisehq.runner',
    ]);
    const stop = machine({ platform: 'darwin' });
    await admin.main(['service', 'stop'], stop.sys);
    expect(acting(stop.calls).map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
      'launchctl bootout system/com.guildwisehq.runner',
    ]);
  });
});

describe('guildwise-admin app-link', () => {
  it('gives the person the token and the runner only its hash, both 0600, then restarts the service', async () => {
    const f = machine();
    expect(await admin.main(['app-link', '--for-user', 'alice', '--port', '47712'], f.sys)).toBe(0);
    const runner = JSON.parse(readFileSync(join(f.root, RUNNER.home, '.aom-runner/app-link.json'), 'utf8'));
    const person = JSON.parse(
      readFileSync(join(f.root, ALICE.home, '.config/guildwise/app-link.json'), 'utf8'),
    );
    expect(person).toMatchObject({ version: 1, port: 47712, instance: null });
    expect(runner).toMatchObject({ version: 1, port: 47712, operator: 'alice' });
    expect(runner.tokenSha256).toBe(createHash('sha256').update(person.token).digest('hex'));
    expect(JSON.stringify(runner)).not.toContain(person.token);
    expect(statSync(join(f.root, ALICE.home, '.config/guildwise/app-link.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(f.root, RUNNER.home, '.aom-runner/app-link.json')).mode & 0o777).toBe(0o600);
    expect(f.calls).toContainEqual({ cmd: 'systemctl', args: ['restart', 'guildwise-runner'] });
    expect(f.out.join('\n')).not.toContain(person.token);
  });

  it('--first-choice opens the one safety choice only on the first link of the runner', async () => {
    const f = machine();
    const ticket = join(f.root, RUNNER.home, '.aom-runner/safety-first-choice.json');
    // who each written file is given to (the fake system does not chown)
    const owners: { file: string; uid: number; gid: number }[] = [];
    f.sys.fchown = (fd: unknown, uid: unknown, gid: unknown) => {
      owners.push({ file: readlinkSync(`/proc/self/fd/${fd}`), uid: Number(uid), gid: Number(gid) });
    };
    expect(
      await admin.main(['app-link', '--for-user', 'alice', '--port', '47712', '--first-choice'], f.sys),
    ).toBe(0);
    expect(JSON.parse(readFileSync(ticket, 'utf8'))).toMatchObject({ version: 1 });
    // root's file, readable by the runner, writable by nobody else: the runner refuses a ticket of any other owner
    expect(statSync(ticket).mode & 0o777).toBe(0o644);
    expect(owners.filter((o) => o.file.includes('.safety-first-choice.json.'))).toEqual([
      expect.objectContaining({ uid: 0, gid: 0 }),
    ]);
    expect(owners.filter((o) => o.file.includes('.app-link.json.'))).toContainEqual(
      expect.objectContaining({ uid: RUNNER.uid }),
    );
    // used or closed by the runner; a re-link (or a rotation) never opens it again
    rmSync(ticket);
    await admin.main(['app-link', '--for-user', 'alice', '--port', '47712', '--first-choice'], f.sys);
    expect(existsSync(ticket)).toBe(false);
  });

  it('without --first-choice no safety choice is opened', async () => {
    const f = machine();
    await admin.main(['app-link', '--for-user', 'alice', '--port', '47712'], f.sys);
    expect(existsSync(join(f.root, RUNNER.home, '.aom-runner/safety-first-choice.json'))).toBe(false);
  });

  it('rotates the token when run again', async () => {
    const f = machine();
    const file = join(f.root, ALICE.home, '.config/guildwise/app-link.json');
    await admin.main(['app-link', '--for-user', 'alice', '--port', '47712'], f.sys);
    const first = JSON.parse(readFileSync(file, 'utf8')).token;
    await admin.main(['app-link', '--for-user', 'alice', '--port', '47712'], f.sys);
    expect(JSON.parse(readFileSync(file, 'utf8')).token).not.toBe(first);
  });

  it('macOS: the link goes to Application Support', async () => {
    const dscl = (u: typeof ALICE) =>
      `UniqueID: ${u.uid}\nPrimaryGroupID: ${u.gid}\nNFSHomeDirectory: ${u.home}\n`;
    const f = machine({
      platform: 'darwin',
      handle: (c) => {
        if (c.cmd !== 'dscl') return undefined;
        const u = [RUNNER, ALICE].find((x) => c.args[2] === `/Users/${x.name}`);
        return u ? { code: 0, stdout: dscl(u), stderr: '' } : { code: 1, stdout: '', stderr: '' };
      },
    });
    await admin.main(['app-link', '--for-user', 'alice', '--port', '47700'], f.sys);
    expect(existsSync(join(f.root, ALICE.home, 'Library/Application Support/Guildwise/app-link.json'))).toBe(
      true,
    );
  });

  it('refuses a symlinked link folder, root as the person and a port out of range', async () => {
    const f = machine();
    mkdirSync(join(f.root, '/tmp/elsewhere'), { recursive: true });
    symlinkSync(join(f.root, '/tmp/elsewhere'), join(f.root, ALICE.home, '.config'));
    expect(await admin.main(['app-link', '--for-user', 'alice', '--port', '47712'], f.sys)).not.toBe(0);
    expect(existsSync(join(f.root, '/tmp/elsewhere/guildwise'))).toBe(false);
    const g = machine({ users: [RUNNER, ALICE, { name: 'root', uid: 0, gid: 0, home: '/root' }] });
    expect(await admin.main(['app-link', '--for-user', 'root', '--port', '47712'], g.sys)).not.toBe(0);
    expect(await admin.main(['app-link', '--for-user', 'alice', '--port', '8080'], g.sys)).toBe(64);
  });

  it('--stdout (the Windows app through wsl -u root): prints the link once, writes no person file', async () => {
    const f = machine();
    expect(await admin.main(['app-link', '--stdout', '--port', '47712'], f.sys)).toBe(0);
    const line = f.out.filter((l) => l.startsWith('{')).pop() ?? '';
    const link = JSON.parse(line);
    expect(link).toMatchObject({ version: 1, port: 47712, instance: null });
    const runner = JSON.parse(readFileSync(join(f.root, RUNNER.home, '.aom-runner/app-link.json'), 'utf8'));
    expect(runner).toMatchObject({ operator: 'windows', port: 47712 });
    expect(runner.tokenSha256).toBe(createHash('sha256').update(link.token).digest('hex'));
    expect(existsSync(join(f.root, ALICE.home, '.config/guildwise'))).toBe(false);
    expect(f.calls).toContainEqual({ cmd: 'systemctl', args: ['restart', 'guildwise-runner'] });
    const g = machine();
    expect(await admin.main(['app-link', '--stdout', '--for-user', 'alice', '--port', '47712'], g.sys)).toBe(
      64,
    );
  });

  it('picks a free port in 47700-47799 when none is given', async () => {
    const f = machine();
    (f.sys as unknown as { portFree: (p: number) => Promise<boolean> }).portFree = async (p) => p === 47703;
    await admin.main(['app-link', '--for-user', 'alice'], f.sys);
    const person = JSON.parse(
      readFileSync(join(f.root, ALICE.home, '.config/guildwise/app-link.json'), 'utf8'),
    );
    expect(person.port).toBe(47703);
  });
});

describe('guildwise-admin pair', () => {
  it("runs the runner's own pair as the runner user and never prints the code", async () => {
    const f = machine();
    expect(await admin.main(['pair', '--server', 'https://gw.example', '--code', 'ABC123'], f.sys)).toBe(0);
    expect(acting(f.calls)).toEqual([
      {
        cmd: 'runuser',
        args: [
          '-u',
          'guildwise-runner',
          '--',
          '/home/guildwise-runner/.local/bin/guildwise-runner',
          'pair',
          '--server',
          'https://gw.example',
          '--code',
          'ABC123',
        ],
      },
    ]);
    expect([...f.out, ...f.err].join('\n')).not.toContain('ABC123');
  });

  it('refuses a code or server that is not one', async () => {
    const f = machine();
    expect(await admin.main(['pair', '--server', 'https://gw.example', '--code', 'A; rm'], f.sys)).toBe(64);
    expect(await admin.main(['pair', '--server', 'file:///etc', '--code', 'ABC123'], f.sys)).toBe(64);
    expect(acting(f.calls)).toEqual([]);
  });

  it('a failed pairing exits non-zero without the code', async () => {
    const f = machine({
      handle: (c) => (c.cmd === 'runuser' ? { code: 1, stdout: '', stderr: 'ABC123 bad' } : undefined),
    });
    expect(await admin.main(['pair', '--server', 'https://gw.example', '--code', 'ABC123'], f.sys)).toBe(1);
    expect(f.err.join('\n')).not.toContain('ABC123');
  });
});
