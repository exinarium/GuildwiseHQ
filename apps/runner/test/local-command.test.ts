import { localCommandOk } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  cliHint,
  detectShortCli,
  detectWslDistro,
  hintText,
  localCli,
  localCommand,
  prefixFor,
  resetCliHint,
  runnerCli,
} from '../src/policy/local-command.ts';
import type { ShortCommandDeps } from '../src/setup/short-command.ts';
import { admin } from './admin/fake-system.ts';

describe('local-command renderer', () => {
  it('dedicated user: sudo -u with the absolute bin path (sudo secure_path never finds the bare command)', () => {
    const cli = localCli({ username: 'guildwise-runner', home: '/home/guildwise-runner' });
    expect(cli).toBe('sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner');
    expect(localCommand(cli, 'approve', ['a1b2c3d4e5'])).toBe(`${cli} approve a1b2c3d4e5`);
  });

  it('a named instance uses its own user', () => {
    const cli = localCli({ username: 'guildwise-runner-uat', home: '/home/guildwise-runner-uat' });
    expect(cli).toBe(
      'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner',
    );
    expect(localCommandOk(`${cli} setup`)).toBe(true);
  });

  it('current user and macOS: the absolute bin path only', () => {
    expect(localCli({ username: 'anna', home: '/home/anna' })).toBe('/home/anna/.local/bin/guildwise-runner');
    const mac = localCli({ username: 'guildwise-runner', home: '/Users/guildwise-runner' });
    expect(mac).toBe('sudo -u guildwise-runner -H /Users/guildwise-runner/.local/bin/guildwise-runner');
  });

  it('WSL: a wsl -d prefix', () => {
    const cli = localCli({ username: 'anna', home: '/home/anna', wslDistro: 'Guildwise' });
    expect(cli).toBe('wsl -d Guildwise -- /home/anna/.local/bin/guildwise-runner');
    expect(localCommandOk(`${cli} pending`)).toBe(true);
    expect(detectWslDistro({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })).toBe('Ubuntu-24.04');
    expect(detectWslDistro({ WSL_DISTRO_NAME: 'bad name' })).toBeUndefined();
    expect(detectWslDistro({})).toBeUndefined();
  });

  it('WSL with the dedicated runner user (dedicated distro and shared Ubuntu): `wsl -d <distro> -u <user> --` [B3]', () => {
    const dedicated = localCli({
      username: 'guildwise-runner',
      home: '/home/guildwise-runner',
      wslDistro: 'guildwise-runner',
    });
    expect(dedicated).toBe(
      'wsl -d guildwise-runner -u guildwise-runner -- /home/guildwise-runner/.local/bin/guildwise-runner',
    );
    expect(localCommand(dedicated, 'approve', ['a1b2c3d4e5'])).toBe(`${dedicated} approve a1b2c3d4e5`);
    const shared = localCli({
      username: 'guildwise-runner-uat',
      home: '/home/guildwise-runner-uat',
      wslDistro: 'Ubuntu',
    });
    expect(shared).toBe(
      'wsl -d Ubuntu -u guildwise-runner-uat -- /home/guildwise-runner-uat/.local/bin/guildwise-runner',
    );
    expect(localCommandOk(`${shared} setup`)).toBe(true);
  });

  it('demo videos (mock runtime only) show a demo runner user, never the real home', () => {
    expect(runnerCli(undefined, { AOM_RUNNER_MOCK: '1', AOM_MOCK_RUNNER_USER: 'guildwise-runner' })).toBe(
      'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner',
    );
    // ignored outside the mock runtime, and for anything that is not a runner user name
    expect(runnerCli(undefined, { AOM_MOCK_RUNNER_USER: 'guildwise-runner' })).not.toContain(
      '/home/guildwise-runner/',
    );
    expect(runnerCli(undefined, { AOM_RUNNER_MOCK: '1', AOM_MOCK_RUNNER_USER: 'root' })).not.toContain(
      '/home/root',
    );
  });

  it('a home that would need quoting gives no command, never the bare program name', () => {
    expect(localCli({ username: 'anna', home: '/home/an na' })).toBeNull();
    expect(localCommand(null, 'approve', ['a1b2c3d4e5'])).toBeNull();
  });

  it('refuses to render an argument outside the grammar', () => {
    const cli = localCli({ username: 'anna', home: '/home/anna' });
    expect(localCommand(cli, 'repo allow-scripts', ['--help'])).toBeNull();
    expect(localCommand(cli, 'approve', ['x; rm -rf ~'])).toBeNull();
  });
});

/** A fake /usr/local/bin holding the installer's command for `owner` (root-owned, 0755). */
function shortDeps(owner: string | null, over: Partial<ShortCommandDeps> = {}): Partial<ShortCommandDeps> {
  return {
    platform: 'linux',
    wsl: false,
    lstat: (p) =>
      owner && p === `/usr/local/bin/${owner}` ? { isFile: () => true, uid: 0, mode: 0o100755 } : undefined,
    readFile: () =>
      owner ? (admin.shortCommandText(owner, `/home/${owner}/.local/bin/guildwise-runner`) as string) : '',
    ...over,
  };
}

describe('the short command (/usr/local/bin/<runner user>)', () => {
  const linux = { username: 'guildwise-runner', home: '/home/guildwise-runner' };
  const uat = { username: 'guildwise-runner-uat', home: '/var/guildwise-runner-uat' };

  it('is used when the installer placed it, for the single and a named runner', () => {
    expect(detectShortCli(linux, shortDeps('guildwise-runner'))).toBe('guildwise-runner');
    expect(detectShortCli(uat, shortDeps('guildwise-runner-uat'))).toBe('guildwise-runner-uat');
    expect(hintText(prefixFor(uat, shortDeps('guildwise-runner-uat')), 'approvals passkey add')).toBe(
      'guildwise-runner-uat approvals passkey add',
    );
  });

  it('falls back to the full form with the real user and home when it is absent or not ours', () => {
    expect(detectShortCli(uat, shortDeps(null))).toBeNull();
    // the file of another runner on the same computer
    expect(detectShortCli(uat, shortDeps('guildwise-runner'))).toBeNull();
    expect(hintText(prefixFor(uat, shortDeps(null)), 'approvals passkey add')).toBe(
      'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner approvals passkey add',
    );
    expect(hintText(prefixFor(linux, shortDeps(null)), 'setup')).toBe(
      'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner setup',
    );
  });

  it('is never used for a person, under WSL, or for a writable file', () => {
    expect(detectShortCli({ username: 'anna', home: '/home/anna' }, shortDeps('anna'))).toBeNull();
    expect(detectShortCli({ ...linux, wslDistro: 'Ubuntu' }, shortDeps('guildwise-runner'))).toBeNull();
    expect(
      detectShortCli(
        linux,
        shortDeps('guildwise-runner', { lstat: () => ({ isFile: () => true, uid: 0, mode: 0o100777 }) }),
      ),
    ).toBeNull();
  });

  it('every hint shows a known prefix, or the placeholder with help, never a bare program name', () => {
    resetCliHint('guildwise-runner-uat');
    expect(cliHint('passkey trust')).toBe('guildwise-runner-uat passkey trust');
    resetCliHint(null);
    expect(cliHint('passkey trust')).toMatch(
      /^<runner command> passkey trust \(.*sudo -u <its user> -H <its home>\/\.local\/bin\/guildwise-runner\./,
    );
    resetCliHint();
  });
});
