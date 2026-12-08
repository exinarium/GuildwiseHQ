import { spawn as nodeSpawn } from 'node:child_process';
import { join } from 'node:path';
import { assetPath } from './assets.ts';

/**
 * No network for the image model runtime: it runs under `net-jail.py`, which installs a seccomp filter (socket() and
 * io_uring_setup() fail with EPERM), probes it and only then execs the runtime. When the filter cannot be installed the
 * jail exits JAIL_EXIT and the runtime never runs. The child's environment is an allow-list plus offline switches.
 */

export const JAIL_EXIT = 97;

/** argv that runs `cmd args` under the jail with `python`. */
export function isolatedArgv(python: string, cmd: string, args: string[]): [string, string[]] {
  return [python, ['-I', assetPath('net-jail.py'), '--', cmd, ...args]];
}

export interface IsolatedEnvBase {
  HOME: string;
  PATH: string;
  LANG?: string;
  CUDA_VISIBLE_DEVICES?: string;
  NVIDIA_VISIBLE_DEVICES?: string;
  NVIDIA_DRIVER_CAPABILITIES?: string;
}

/**
 * The child's whole environment: the allow-listed keys plus offline switches. Nothing else from process.env, so no
 * proxy, token or AOM_* setting ever reaches the runtime.
 */
export function isolatedEnv(base: IsolatedEnvBase): Record<string, string> {
  const env: Record<string, string> = { HOME: base.HOME, PATH: base.PATH, LANG: base.LANG || 'C.UTF-8' };
  for (const k of ['CUDA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES'] as const) {
    const v = base[k];
    if (v) env[k] = v;
  }
  return {
    ...env,
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    UV_OFFLINE: '1',
    PIP_NO_INDEX: '1',
    HF_HOME: join(base.HOME, 'hf'),
  };
}

/** The allow-listed part of an environment (`process.env` by default), for isolatedEnv. */
export function isolatedEnvBase(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): IsolatedEnvBase {
  return {
    HOME: home,
    PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin',
    ...(env.LANG ? { LANG: env.LANG } : {}),
    ...(env.CUDA_VISIBLE_DEVICES ? { CUDA_VISIBLE_DEVICES: env.CUDA_VISIBLE_DEVICES } : {}),
    ...(env.NVIDIA_VISIBLE_DEVICES ? { NVIDIA_VISIBLE_DEVICES: env.NVIDIA_VISIBLE_DEVICES } : {}),
    ...(env.NVIDIA_DRIVER_CAPABILITIES ? { NVIDIA_DRIVER_CAPABILITIES: env.NVIDIA_DRIVER_CAPABILITIES } : {}),
  };
}

export interface IsolationDeps {
  spawn?: typeof nodeSpawn;
  /** argv builder (tests swap in a fake jail). */
  argv?: (python: string, cmd: string, args: string[]) => [string, string[]];
  timeoutMs?: number;
}

/**
 * Start-up check: runs `python -c "print('ok')"` under the jail. Exit 0 with `ok` means isolation is available; exit 97
 * (the jail refused) or anything else means it is not, and the image side must not generate.
 */
export async function checkIsolation(
  python: string,
  deps: IsolationDeps = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const spawn = deps.spawn ?? nodeSpawn;
  const [bin, args] = (deps.argv ?? isolatedArgv)(python, python, ['-I', '-c', "print('ok')"]);
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: { ok: true } | { ok: false; reason: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: isolatedEnv(isolatedEnvBase(process.env, '/tmp')),
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, reason: 'the isolation check timed out' });
    }, deps.timeoutMs ?? 20_000);
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
    });
    child.stderr?.on('data', (c: Buffer) => {
      err = (err + c.toString()).slice(-2000);
    });
    child.on('error', (e) => finish({ ok: false, reason: `cannot start ${python}: ${e.message}` }));
    child.on('close', (code) => {
      if (code === 0 && out.trim() === 'ok') return finish({ ok: true });
      if (code === JAIL_EXIT) return finish({ ok: false, reason: jailReason(err) });
      finish({ ok: false, reason: `the isolation check exited ${code}` });
    });
  });
}

/** The reason the jail printed (`{"error":"isolation_unavailable","reason":...}`), or a generic one. */
export function jailReason(stderr: string): string {
  for (const line of stderr.split('\n').reverse()) {
    try {
      const j = JSON.parse(line) as { error?: unknown; reason?: unknown };
      if (j.error === 'isolation_unavailable' && typeof j.reason === 'string') return j.reason.slice(0, 200);
    } catch {
      // not the jail's line
    }
  }
  return 'the network jail refused to start';
}
