import { spawnSync } from 'node:child_process';
import { arch } from 'node:os';
import { describe, expect, it } from 'vitest';
import { checkIsolation, isolatedArgv, isolatedEnv, JAIL_EXIT, jailReason } from '../src/index.ts';

const PY = 'python3';
const hasPython =
  process.platform === 'linux' &&
  ['x64', 'arm64'].includes(arch()) &&
  spawnSync(PY, ['-c', '1']).status === 0;
const pyPath = hasPython
  ? spawnSync(PY, ['-c', 'import sys; print(sys.executable)']).stdout.toString().trim()
  : '';

const run = (code: string) => {
  const [bin, args] = isolatedArgv(PY, pyPath, ['-c', code]);
  return spawnSync(bin, args, { encoding: 'utf8' });
};

describe.skipIf(!hasPython)('network jail (seccomp)', () => {
  it('control: without the jail a socket opens', () => {
    expect(spawnSync(PY, ['-c', 'import socket; socket.socket().close()']).status).toBe(0);
  });

  it('inside the jail AF_UNIX works (libcuda needs it)', () => {
    const r = run(
      `import socket\nsocket.socket(socket.AF_UNIX).close()\nsocket.socketpair()\nprint('open')`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('open');
  });

  it('inside the jail every network socket family fails with EPERM', () => {
    for (const fam of ['AF_INET', 'AF_INET6', 'AF_NETLINK', 'AF_PACKET']) {
      const r = run(
        `import socket\ntry:\n  socket.socket(socket.${fam})\n  print('open')\nexcept PermissionError:\n  print('blocked')`,
      );
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe('blocked');
    }
  });

  it('the filter is inherited by the children of the jailed program', () => {
    const r = run(
      `import subprocess, sys\nprint(subprocess.run([sys.executable, '-c', 'import socket; socket.socket()']).returncode)`,
    );
    expect(r.stdout.trim()).not.toBe('0');
  });

  it('checkIsolation reports isolation as available', async () => {
    expect(await checkIsolation(pyPath)).toEqual({ ok: true });
  });

  it('a jail with no command refuses with exit 97', () => {
    const [bin, args] = isolatedArgv(PY, pyPath, []);
    const r = spawnSync(bin, args.slice(0, -1), { encoding: 'utf8' });
    expect(r.status).toBe(JAIL_EXIT);
    expect(jailReason(r.stderr)).toMatch(/usage|no command/);
  });
});

describe('isolation refused', () => {
  it('a missing python gives ok:false', async () => {
    const r = await checkIsolation('/nonexistent/python');
    expect(r.ok).toBe(false);
  });

  it('a jail that exits 97 gives ok:false with its reason', async () => {
    const r = await checkIsolation('sh', {
      argv: () => [
        'sh',
        [
          '-c',
          `echo '{"error":"isolation_unavailable","reason":"PR_SET_SECCOMP failed"}' >&2; exit ${JAIL_EXIT}`,
        ],
      ],
    });
    expect(r).toEqual({ ok: false, reason: 'PR_SET_SECCOMP failed' });
  });

  it('the child environment is an allow-list plus offline switches', () => {
    const env = isolatedEnv({ HOME: '/scratch', PATH: '/usr/bin', CUDA_VISIBLE_DEVICES: '0' });
    expect(env).toMatchObject({
      HOME: '/scratch',
      PATH: '/usr/bin',
      CUDA_VISIBLE_DEVICES: '0',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      HF_HOME: '/scratch/hf',
    });
    for (const k of Object.keys(env)) expect(k).not.toMatch(/PROXY|TOKEN|^AOM_/i);
  });
});
