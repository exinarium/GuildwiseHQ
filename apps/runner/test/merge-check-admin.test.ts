import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareAdapter } from '../src/checks/prepare-adapter.ts';
import { CgroupTree } from '../src/merge-check/limits.ts';
import { mergeCheckUnavailable } from '../src/merge-check/main.ts';
import { admin, fakeSystem, RUNNER } from './admin/fake-system.ts';

const MC_UNIT = '/etc/systemd/system/guildwise-runner-merge-check.service';

describe('merge-check unit: installed, removed and controlled with the runner', () => {
  it('service install writes both units; the merge check is PartOf/WantedBy the runner unit, delegated, with totals', async () => {
    const f = fakeSystem({ users: [RUNNER] });
    Object.assign(f.sys, { cpus: 8, totalMemBytes: 32 * 1024 ** 3 });
    expect(await admin.main(['service', 'install', '--start'], f.sys)).toBe(0);
    expect(existsSync(join(f.root, admin.SYSTEMD_UNIT))).toBe(true);
    const unit = readFileSync(join(f.root, MC_UNIT), 'utf8');
    for (const line of [
      'After=guildwise-runner.service',
      'PartOf=guildwise-runner.service',
      'User=guildwise-runner',
      'ExecStart="/home/guildwise-runner/.local/share/guildwise/runner/current/aom-runner" merge-check serve',
      'Restart=always',
      'Delegate=cpu memory pids',
      'CPUWeight=20',
      'Nice=10',
      'CPUQuota=400%',
      'MemoryMax=8192M',
      'MemorySwapMax=0',
      'OOMPolicy=continue',
      'WantedBy=guildwise-runner.service',
    ])
      expect(unit).toContain(`${line}\n`);
    expect(statSync(join(f.root, MC_UNIT)).mode & 0o777).toBe(0o644);
    expect(f.calls).toContainEqual({
      cmd: 'systemctl',
      args: ['enable', '--now', 'guildwise-runner-merge-check'],
    });
  });

  it('defaults: at least one core and 4G; --merge-check-cpu/--merge-check-memory set the totals', async () => {
    const f = fakeSystem({ users: [RUNNER] });
    Object.assign(f.sys, { cpus: 1, totalMemBytes: 2 * 1024 ** 3 });
    expect(await admin.main(['service', 'install'], f.sys)).toBe(0);
    let unit = readFileSync(join(f.root, MC_UNIT), 'utf8');
    expect(unit).toContain('CPUQuota=100%\n');
    expect(unit).toContain('MemoryMax=4096M\n');
    expect(
      await admin.main(
        ['service', 'install', '--merge-check-cpu', '200%', '--merge-check-memory', '6G'],
        f.sys,
      ),
    ).toBe(0);
    unit = readFileSync(join(f.root, MC_UNIT), 'utf8');
    expect(unit).toContain('CPUQuota=200%\n');
    expect(unit).toContain('MemoryMax=6G\n');
  });

  it('refuses limits that are not a plain percentage or size (no unit injection)', async () => {
    const f = fakeSystem({ users: [RUNNER] });
    expect(
      await admin.main(['service', 'install', '--merge-check-cpu', '200%\nExecStartPre=/bin/evil'], f.sys),
    ).not.toBe(0);
    expect(await admin.main(['service', 'install', '--merge-check-memory', '512M'], f.sys)).not.toBe(0);
    expect(existsSync(join(f.root, MC_UNIT))).toBe(false);
  });

  it('service remove removes both units', async () => {
    const f = fakeSystem({ users: [RUNNER] });
    expect(await admin.main(['service', 'install'], f.sys)).toBe(0);
    expect(await admin.main(['service', 'remove'], f.sys)).toBe(0);
    expect(existsSync(join(f.root, MC_UNIT))).toBe(false);
    expect(existsSync(join(f.root, admin.SYSTEMD_UNIT))).toBe(false);
    expect(f.calls).toContainEqual({
      cmd: 'systemctl',
      args: ['disable', '--now', 'guildwise-runner-merge-check'],
    });
  });

  it('service stop|start|restart also reaches the merge check once its unit exists', async () => {
    const f = fakeSystem({ users: [RUNNER] });
    expect(await admin.main(['service', 'restart'], f.sys)).toBe(0);
    expect(f.calls).not.toContainEqual({
      cmd: 'systemctl',
      args: ['restart', 'guildwise-runner-merge-check'],
    });
    expect(await admin.main(['service', 'install'], f.sys)).toBe(0);
    for (const verb of ['stop', 'start', 'restart']) {
      expect(await admin.main(['service', verb], f.sys)).toBe(0);
      expect(f.calls).toContainEqual({ cmd: 'systemctl', args: [verb, 'guildwise-runner'] });
      expect(f.calls).toContainEqual({ cmd: 'systemctl', args: [verb, 'guildwise-runner-merge-check'] });
    }
  });

  it('fix merge-check-unit installs the unit on a computer installed before it; verify names the fix until then', async () => {
    const f = fakeSystem({ users: [RUNNER] });
    const runnerUnit = join(f.root, admin.SYSTEMD_UNIT);
    mkdirSync(dirname(runnerUnit), { recursive: true });
    writeFileSync(runnerUnit, '[Unit]\n');
    await admin.main(['verify'], f.sys);
    expect(f.err.join('\n')).toContain('fix merge-check-unit');
    f.err.length = 0;
    expect(await admin.main(['fix', 'merge-check-unit'], f.sys)).toBe(0);
    expect(readFileSync(join(f.root, MC_UNIT), 'utf8')).toContain('PartOf=guildwise-runner.service\n');
    expect(f.calls).toContainEqual({
      cmd: 'systemctl',
      args: ['enable', '--now', 'guildwise-runner-merge-check'],
    });
    await admin.main(['verify'], f.sys);
    expect(f.err.join('\n')).not.toContain('merge-check');
  });

  it('a named instance gets its own merge-check unit tied to its own runner unit', () => {
    const L = admin.instanceLayout('uat');
    expect(L.mergeCheckService).toBe('guildwise-runner-uat-merge-check');
    const text = admin.mergeCheckUnitText(
      { ...RUNNER, name: 'guildwise-runner-uat', home: '/home/guildwise-runner-uat' },
      '/home/guildwise-runner-uat/.local/share/guildwise/runner',
      null,
      L,
      true,
      { cpu: '100%', memory: '4G' },
    );
    expect(text).toContain('PartOf=guildwise-runner-uat.service\n');
    expect(text).toContain('WantedBy=guildwise-runner-uat.service\n');
  });
});

describe('merge check where it cannot run: answered unavailable, never run without limits', () => {
  it('not Linux: unavailable with the reason, no cgroup touched', () => {
    let touched = false;
    const r = mergeCheckUnavailable({
      platform: 'darwin',
      tree: () => {
        touched = true;
        return null;
      },
    });
    expect(r.reason).toContain('Linux with systemd only');
    expect(r.tree).toBeNull();
    expect(touched).toBe(false);
  });

  it('no cgroup v2 path, or a cgroup that is not delegated (no systemd unit): unavailable', () => {
    expect(mergeCheckUnavailable({ platform: 'linux', tree: () => null }).reason).toContain('no cgroup');
    const refusing = new CgroupTree('/sys/fs/cgroup/user.slice/x', {
      readFileSync: () => '',
      writeFileSync: () => {
        throw new Error('EACCES');
      },
      mkdirSync: () => undefined,
      rmdirSync: () => undefined,
      existsSync: () => false,
    });
    const r = mergeCheckUnavailable({ platform: 'linux', tree: () => refusing });
    expect(r.reason).toContain('merge-check-unit');
    expect(r.tree).toBeNull();
  });

  it('a delegated cgroup: available', () => {
    const writes: string[] = [];
    const ok = new CgroupTree('/sys/fs/cgroup/system.slice/mc.service', {
      readFileSync: () => '',
      writeFileSync: (p) => void writes.push(p),
      mkdirSync: () => undefined,
      rmdirSync: () => undefined,
      existsSync: () => false,
    });
    const r = mergeCheckUnavailable({ platform: 'linux', tree: () => ok });
    expect(r.reason).toBeNull();
    expect(writes.some((w) => w.endsWith('cgroup.subtree_control'))).toBe(true);
  });
});

describe('the one prepare adapter', () => {
  it('passes the request and trust through, and names the first failed step', async () => {
    const seen: unknown[] = [];
    const prep = prepareAdapter({
      trustLockfile: false,
      platform: 'linux',
      prepare: (async (i: unknown) => {
        seen.push(i);
        return {
          ok: false,
          steps: [
            { name: 'submodules', status: 'skipped', ms: 0 },
            { name: 'dependencies', status: 'failed', detail: 'ERR_PNPM_NO_OFFLINE_META', ms: 1 },
          ],
        };
      }) as never,
    });
    const launch = async () => ({ cmd: 'x', args: [], env: {} }) as never;
    expect(await prep({ worktree: '/w', projectPath: 'app', launch })).toEqual({
      ok: false,
      problem: 'dependencies: ERR_PNPM_NO_OFFLINE_META',
    });
    expect(seen[0]).toMatchObject({
      worktree: '/w',
      projectPath: 'app',
      trustLockfile: false,
      platform: 'linux',
    });
    const good = prepareAdapter({
      trustLockfile: true,
      prepare: (async () => ({ ok: true, steps: [] })) as never,
    });
    expect(await good({ worktree: '/w', launch })).toEqual({ ok: true });
  });
});
