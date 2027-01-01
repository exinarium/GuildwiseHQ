/**
 * APP-21: the one small interface through which the Apple build commands reach macOS. Everything else in this folder
 * is plain code that tests run on Linux with a fake of this interface (test/apple/fake-mac.ts).
 */

import { spawn, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { userInfo } from 'node:os';

export interface MacUser {
  name: string;
  uid: number;
  gid: number;
  generatedUid: string;
  home: string;
}
export interface MacGroup {
  gid: number;
  generatedUid: string;
}
export interface Lstat {
  uid: number;
  gid: number;
  mode: number;
  size: number;
  isFile: boolean;
  isDir: boolean;
  isLink: boolean;
}
export interface Ran {
  code: number | null;
  signal: string | null;
  stdout: Buffer;
  stderr: string;
}
export interface Started {
  pid: number;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  exited: Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
}
export interface RunOpts {
  input?: Buffer | string;
  timeoutMs?: number;
  maxBytes?: number;
  tty?: boolean;
  cwd?: string;
  env?: Record<string, string>;
}

export interface AppleSystem {
  platform: NodeJS.Platform;
  /** the user this process runs as */
  me(): { name: string; uid: number };
  /** `dscl . -read /Users/<name>`; null when absent */
  user(name: string): MacUser | null;
  /** `dscl . -read /Groups/<name>`; null when absent */
  group(name: string): MacGroup | null;
  /** `dsmemberutil checkmembership` */
  isMember(user: string, group: string): boolean;
  /** lstat, never following a link */
  lstat(path: string): Lstat | null;
  /** a program to its end, no shell, fixed PATH, capped output */
  run(cmd: string, args: readonly string[], opts?: RunOpts): Promise<Ran>;
  /** a long program with streams (the broker run) */
  start(cmd: string, args: readonly string[], opts?: { cwd?: string }): Started;
  now(): Date;
  isTTY(): boolean;
}

const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function dsRead(kind: 'Users' | 'Groups', name: string, keys: string[]): Record<string, string> | null {
  const r = spawnSync('/usr/bin/dscl', ['.', '-read', `/${kind}/${name}`, ...keys], {
    encoding: 'utf8',
    env: { PATH: SAFE_PATH, LANG: 'C' },
    timeout: 30_000,
  });
  if (r.status !== 0) return null;
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(r.stdout)?.[1]?.trim() ?? '';
  return out;
}

export function realAppleSystem(): AppleSystem {
  return {
    platform: process.platform,
    me: () => ({ name: userInfo().username, uid: process.getuid?.() ?? -1 }),
    user(name) {
      const u = dsRead('Users', name, ['UniqueID', 'PrimaryGroupID', 'GeneratedUID', 'NFSHomeDirectory']);
      if (!u) return null;
      return {
        name,
        uid: Number(u.UniqueID),
        gid: Number(u.PrimaryGroupID),
        generatedUid: u.GeneratedUID ?? '',
        home: u.NFSHomeDirectory ?? '',
      };
    },
    group(name) {
      const g = dsRead('Groups', name, ['PrimaryGroupID', 'GeneratedUID']);
      return g ? { gid: Number(g.PrimaryGroupID), generatedUid: g.GeneratedUID ?? '' } : null;
    },
    isMember(user, group) {
      const r = spawnSync('/usr/sbin/dsmemberutil', ['checkmembership', '-U', user, '-G', group], {
        encoding: 'utf8',
        env: { PATH: SAFE_PATH, LANG: 'C' },
      });
      return r.status === 0 && /is a member/.test(r.stdout) && !/is not a member/.test(r.stdout);
    },
    lstat(path) {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st) return null;
      return {
        uid: st.uid,
        gid: st.gid,
        mode: st.mode & 0o7777,
        size: st.size,
        isFile: st.isFile(),
        isDir: st.isDirectory(),
        isLink: st.isSymbolicLink(),
      };
    },
    async run(cmd, args, opts = {}) {
      const r = spawnSync(cmd, [...args], {
        input: opts.input,
        cwd: opts.cwd,
        env: { PATH: SAFE_PATH, LANG: 'C', ...(opts.env ?? {}) },
        stdio: opts.tty ? 'inherit' : 'pipe',
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: opts.maxBytes ?? 64 * 1024 * 1024,
      });
      return {
        code: r.status,
        signal: r.signal,
        stdout: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0),
        stderr: r.stderr ? String(r.stderr).slice(0, 64 * 1024) : r.error ? String(r.error.message) : '',
      };
    },
    start(cmd, args, opts = {}) {
      const c = spawn(cmd, [...args], { cwd: opts.cwd, env: { PATH: SAFE_PATH, LANG: 'C' }, stdio: 'pipe' });
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        c.on('close', (code, signal) => resolve({ code, signal }));
        c.on('error', () => resolve({ code: 127, signal: null }));
      });
      return {
        pid: c.pid ?? -1,
        stdin: c.stdin,
        stdout: c.stdout,
        stderr: c.stderr,
        exited,
        kill: () => c.kill('SIGKILL'),
      };
    },
    now: () => new Date(),
    isTTY: () => Boolean(process.stdin.isTTY),
  };
}
