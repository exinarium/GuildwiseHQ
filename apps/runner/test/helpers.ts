import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { normalizeRemoteUrl } from '@aom/shared';
import { afterAll } from 'vitest';
import { type AccountCredential, ClaudeAccountRegistry } from '../src/adapters/claude-accounts.ts';
import type { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { type RunnerConfig, RunnerConfigSchema } from '../src/config.ts';
import type { RunnerPaths } from '../src/paths.ts';
import { isPortFree } from '../src/runs/ports.ts';

type ClaudeHost = NonNullable<ConstructorParameters<typeof ClaudeCodeAdapter>[2]>;

/**
 * The adapter host of a signed-in workstation. A plain Claude start is refused on a workstation with no Claude sign-in,
 * and CI has none. This builds the account registry exactly as ClaudeCodeAdapter does when none is handed in (same home,
 * root, monitors, clock, zone and main credential); its `env` test hook holds a fake token, which only the sign-in
 * presence check reads. No session, credential copy or process ever sees it.
 */
export function signedIn<H extends ClaudeHost>(
  cfg: ConstructorParameters<typeof ClaudeCodeAdapter>[0],
  paths: RunnerPaths | undefined,
  host: H = {} as H,
): H & { accounts: ClaudeAccountRegistry } {
  return {
    ...host,
    accounts: new ClaudeAccountRegistry({
      home: host.home ?? homedir(),
      ...(paths ? { root: paths.root } : {}),
      accounts: () => [],
      mainCredential: (): AccountCredential => {
        const c = host.credentials?.();
        return (c ? { ...cfg, ...c } : cfg) as AccountCredential;
      },
      ...(host.auth ? { mainAuth: host.auth } : {}),
      ...(host.usage ? { mainUsage: host.usage } : {}),
      ...(host.now ? { now: host.now } : {}),
      ...(host.zone ? { zone: host.zone } : {}),
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'test-signed-in' },
    }),
  };
}

const dirs: string[] = [];

export function tmp(prefix = 'aom-runner-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** Call once per test file to remove temp dirs. */
export function cleanupTmp(): void {
  afterAll(() => {
    // a shift that is still wrapping up may write into its directory while it is removed (ENOTEMPTY): retry instead of failing the file
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

export function sh(cwd: string, cmd: string, args: string[]): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...GIT_ENV },
  }).trim();
}

export interface TestRepo {
  root: string;
  /** Bare origin. */
  origin: string;
  /** Working clone; its parent is the repo root to scan. */
  clone: string;
  scanRoot: string;
  remoteNormalized: string;
}

/** Bare origin + clone with one commit on `main` (and a unit test file) pushed to origin. */
export function makeRepo(): TestRepo {
  const root = tmp();
  const origin = join(root, 'origin.git');
  const scanRoot = join(root, 'work');
  const clone = join(scanRoot, 'toy');
  mkdirSync(scanRoot, { recursive: true });
  sh(root, 'git', ['init', '--bare', '-b', 'main', origin]);
  sh(scanRoot, 'git', ['clone', origin, clone]);
  sh(clone, 'git', ['checkout', '-b', 'main']);
  writeFileSync(join(clone, 'README.md'), '# toy\n');
  mkdirSync(join(clone, 'test'), { recursive: true });
  writeFileSync(join(clone, 'test', 'existing.test.ts'), '// existing test\n');
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', 'initial']);
  sh(clone, 'git', ['push', '-u', 'origin', 'main']);
  return { root, origin, clone, scanRoot, remoteNormalized: normalizeRemoteUrl(origin) };
}

export function makeConfig(serverUrl: string, over: Partial<RunnerConfig> = {}): RunnerConfig {
  return RunnerConfigSchema.parse({
    serverUrl,
    workstationId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
    runnerToken: 'aomr_testtoken',
    runtimes: { mock: { enabled: true } },
    ...over,
  });
}

export const waitUntil = async (
  pred: () => boolean | Promise<boolean>,
  ms = 10_000,
  what = 'condition',
): Promise<void> => {
  const start = Date.now();
  // The wait ends the moment the condition holds: the bound only matters on failure, and git/process work under a
  // loaded machine is far slower than the per-call guesses.
  const bound = Math.max(ms, 30_000);
  while (!(await pred())) {
    if (Date.now() - start > bound) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A server listening on 127.0.0.1 on a port the system chose (port 0, read back). The caller closes it. */
export function listenLoopback(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      if (a && typeof a === 'object') resolve({ server, port: a.port });
      else server.close(() => reject(new Error('the loopback listener has no port')));
    });
  });
}

/** Closes `server` and resolves once it no longer listens (also when it was never listening). */
export const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()));

/**
 * `count` different loopback ports that were free on IPv4 and IPv6 a moment ago. All probes stay open until every
 * port is known, so the ports differ; each one is then checked the way the RunManager checks a port before use.
 */
export async function freePorts(count: number): Promise<number[]> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const open: Array<{ server: Server; port: number }> = [];
    try {
      for (let i = 0; i < count; i++) open.push(await listenLoopback());
    } finally {
      await Promise.all(open.map((o) => closeServer(o.server)));
    }
    const ports = open.map((o) => o.port);
    let ok = true;
    for (const p of ports) if (!(await isPortFree(p))) ok = false;
    if (ok) return ports;
  }
  throw new Error(`no ${count} free loopback ports`);
}

/** One loopback port that was free on IPv4 and IPv6 a moment ago. */
export const freePort = async (): Promise<number> => (await freePorts(1))[0] as number;

/** Make `dir` a git repository with one commit of everything in it. Same files, author and dates always give the same commit id. */
export function gitCommit(dir: string): void {
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
  };
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'init'],
  ]) {
    const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
}

/** Replaces the loose object `id` (a blob) in the clone's object store with `content`: the same id, other content. */
export function forgeBlob(clone: string, id: string, content: string): void {
  const file = join(clone, '.git', 'objects', id.slice(0, 2), id.slice(2));
  const raw = Buffer.from(content);
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) chmodSync(file, 0o644);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`blob ${raw.length}\0`), raw])));
}

/**
 * Replaces the loose tree `treeId` in the clone's object store with the same tree plus one extra file `zzz-evil`
 * (the id of an existing blob): the same id, other content. A merge or checkout that reads the tree from the shared
 * store would carry the entry into a new commit; git does not re-hash trees on read.
 */
export function forgeTreeWithEvilEntry(clone: string, treeId: string): void {
  const raw = execFileSync('git', ['cat-file', 'tree', treeId], { cwd: clone });
  const blob = execFileSync('git', ['rev-parse', 'HEAD:README.md'], { cwd: clone, encoding: 'utf8' }).trim();
  const forged = Buffer.concat([raw, Buffer.from('100644 zzz-evil\0'), Buffer.from(blob, 'hex')]);
  const file = join(clone, '.git', 'objects', treeId.slice(0, 2), treeId.slice(2));
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) chmodSync(file, 0o644);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`tree ${forged.length}\0`), forged])));
}

/** Makes a writer's `objects/info/alternates` in the clone point at `dir`. */
export function addAlternates(clone: string, dir: string): void {
  mkdirSync(join(clone, '.git', 'objects', 'info'), { recursive: true });
  writeFileSync(join(clone, '.git', 'objects', 'info', 'alternates'), `${dir}\n`);
}

/**
 * GWP-49: shell lines for a fake `claude` that copies the session's own settings folder (the folder of the file passed as
 * `--settings`: settings.json, skill-guard.json, subagent-guard.json, agents.json) to `dest` while the session runs. The
 * folder is removed when the session ends, so a test reads this copy afterwards.
 */
export const copyOwnSettingsSh = (dest: string): string =>
  `prev=; for a in "$@"; do if [ "$prev" = --settings ]; then mkdir -p "${dest}"; cp -R "$(dirname "$a")/." "${dest}/"; fi; prev=$a; done\n`;

/** The own settings.json of a session that `copyOwnSettingsSh` copied to `dest`. */
export const ownSettingsCopy = (dest: string): any =>
  JSON.parse(readFileSync(join(dest, 'settings.json'), 'utf8'));

/** Bubblewrap flags that mount something, with the position of their destination after the flag. */
const BWRAP_DEST_AT: Record<string, number> = {
  '--bind': 2,
  '--ro-bind': 2,
  '--bind-fd': 2,
  '--ro-bind-fd': 2,
  '--symlink': 2,
  '--tmpfs': 1,
  '--dev': 1,
  '--proc': 1,
};

/**
 * GWP-518: the mount a bubblewrap argv shows at `path` in the box: the LAST mount whose destination is `path` or one of its
 * ancestors (a later bind of `/usr/bin` hides a file bound at `/usr/bin/bash` earlier). `[flag, src, dest]`; src is empty for
 * a flag without one.
 */
export function visibleMountAt(args: string[], path: string): [string, string, string] | undefined {
  let seen: [string, string, string] | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] as string;
    const at = BWRAP_DEST_AT[flag];
    if (!at) continue;
    const dest = args[i + at] as string;
    const covers = dest === path || path.startsWith(dest.endsWith('/') ? dest : `${dest}/`);
    if (covers) seen = [flag, at === 2 ? (args[i + 1] as string) : '', dest];
    i += at;
  }
  return seen;
}

/**
 * Parses the complete lines of a JSON-lines text. Only text up to the last newline counts: a last part without a
 * newline is a line a fake program is still writing, so it is not there yet and the caller polls again. A complete
 * line that is not JSON still throws.
 */
// biome-ignore lint/suspicious/noExplicitAny: callers read fields of fake-program records without a declared shape
export function parseJsonLines<T = any>(text: string): T[] {
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  return text
    .slice(0, end)
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}

/** The complete JSON lines of a file written by a fake program; a missing file has none yet. */
// biome-ignore lint/suspicious/noExplicitAny: same as parseJsonLines
export function readJsonLines<T = any>(file: string): T[] {
  return existsSync(file) ? parseJsonLines<T>(readFileSync(file, 'utf8')) : [];
}
