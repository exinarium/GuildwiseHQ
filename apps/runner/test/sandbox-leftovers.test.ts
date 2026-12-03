import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { holdSandboxRepo } from '../src/git/config-lock.ts';
import { COMMON_DIR_DENIED_NAMES } from '../src/git/harden.ts';
import { brokenRepos, scanAllRepos, scanRepos } from '../src/git/repo-scan.ts';
import {
  cloneRootsUnder,
  describeSweep,
  sweepSandboxLeftovers,
  sweepThenScan,
} from '../src/git/sandbox-leftovers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      execFileSync('chmod', ['-R', 'u+rwX', d]);
    } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function makeClone() {
  const base = mkdtempSync(join(tmpdir(), 'leftovers-'));
  dirs.push(base);
  const clone = join(base, 'repo');
  mkdirSync(clone);
  git(clone, 'init', '-q', '-b', 'main');
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const wt = join(base, 'wt');
  git(clone, 'worktree', 'add', '-q', '-b', 'card', wt);
  return { base, clone, wt, common: join(clone, '.git') };
}

const list = (d: string): string[] => readdirSync(d).sort();

/** A fake sandbox: plants an empty read-only file (mode 0444) at each path, like a bwrap mount point. */
function plant(p: string): void {
  mkdirSync(join(p, '..'), { recursive: true });
  closeSync(openSync(p, 'wx', 0o444));
  chmodSync(p, 0o444);
}

const CLAUDE = ['agents', 'commands', 'hooks', 'launch.json', 'loop.md', 'output-styles', 'routines'];

/** The incident's set. */
function fakeSandboxPlants(clone: string, common: string): void {
  for (const n of COMMON_DIR_DENIED_NAMES) if (!existsSyncAny(join(common, n))) plant(join(common, n));
  plant(join(common, 'config.lock'));
  plant(join(common, '.mcp.json'));
  for (const n of CLAUDE) plant(join(common, '.claude', n));
  plant(join(common, 'objects', 'info', 'http-alternates'));
  plant(join(clone, '.mcp.json'));
  for (const h of ['0123456789ab', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd'])
    plant(join(common, `commondir.claude-sandbox-quarantine-${h}`));
}
const existsSyncAny = (p: string): boolean => existsSync(p);

describe('sweepSandboxLeftovers', () => {
  it('removes the whole incident set and leaves a clone git can use', () => {
    const { clone, wt, common } = makeClone();
    mkdirSync(join(common, 'objects', 'info'), { recursive: true });
    const before = { common: list(common), info: list(join(common, 'objects', 'info')), root: list(clone) };
    fakeSandboxPlants(clone, common);
    expect(() => git(clone, 'rev-parse', '--git-common-dir')).toThrow(); // empty commondir
    const res = sweepSandboxLeftovers(clone);
    expect(res.kept).toEqual([]);
    expect(res.removed.length).toBeGreaterThan(30);
    expect(list(common)).toEqual(before.common);
    expect(list(join(common, 'objects', 'info'))).toEqual(before.info);
    expect(list(clone)).toEqual(before.root);
    expect(git(clone, 'status', '--short')).toBe('');
    expect(git(clone, 'rev-parse', '--git-common-dir').trim()).toBe('.git');
    expect(git(wt, 'rev-parse', '--is-inside-work-tree').trim()).toBe('true');
  });

  it('keeps everything that is not certainly a sandbox leftover, with the reason', () => {
    const { clone, common } = makeClone();
    writeFileSync(join(common, 'MERGE_HEAD'), 'abc\n'); // real, writable, content
    writeFileSync(join(clone, '.mcp.json'), '{}\n');
    mkdirSync(join(common, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(common, '.claude', 'agents', 'a.md'), 'x');
    writeFileSync(join(common, 'ORIG_HEAD'), ''); // writable and empty: a real empty file
    writeFileSync(join(common, `commondir.claude-sandbox-quarantine-0123456789ab`), 'real content');
    symlinkSync('/etc/passwd', join(common, 'commondir'));
    plant(join(common, 'REVERT_HEAD'));
    const logged: string[] = [];
    const res = sweepSandboxLeftovers(clone, { log: (r) => logged.push(describeSweep(r)) });
    const why = (n: string) => res.kept.find((k) => k.path.endsWith(n))?.why;
    expect(why('MERGE_HEAD')).toBe('not empty');
    expect(why('.mcp.json')).toBe('not empty');
    expect(why(join('agents'))).toBe('not empty');
    expect(why('ORIG_HEAD')).toBe('writable: not a sandbox stub');
    expect(why('quarantine-0123456789ab')).toMatch(/not empty: inspect/);
    expect(why('commondir')).toMatch(/symlink/);
    expect(existsSync(join(common, 'MERGE_HEAD'))).toBe(true);
    expect(existsSync(join(common, '.claude', 'agents', 'a.md'))).toBe(true);
    expect(res.removed).toEqual([join(common, 'REVERT_HEAD')]);
    expect(logged[0]).toContain('removed 1');
    expect(logged[0]).toContain('MERGE_HEAD: not empty');
  });

  it('keeps a tracked .mcp.json in the work tree', () => {
    const { clone } = makeClone();
    writeFileSync(join(clone, '.mcp.json'), '');
    git(clone, 'add', '-f', '.mcp.json');
    chmodSync(join(clone, '.mcp.json'), 0o444);
    const res = sweepSandboxLeftovers(clone);
    expect(res.kept.map((k) => k.why)).toContain('tracked');
    expect(existsSync(join(clone, '.mcp.json'))).toBe(true);
  });

  it('runs no git before the common dir is clean (a broken commondir does not matter)', () => {
    const { clone, common } = makeClone();
    plant(join(common, 'commondir'));
    const res = sweepSandboxLeftovers(clone);
    expect(res.removed).toContain(join(common, 'commondir'));
    expect(res.kept).toEqual([]);
  });

  it('removes nothing from a clean clone and logs nothing', () => {
    const { clone } = makeClone();
    const logged: string[] = [];
    const res = sweepSandboxLeftovers(clone, { log: (r) => logged.push(describeSweep(r)) });
    expect(res.removed).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('finds clones under a repo root the way the scan does', () => {
    const { base, clone } = makeClone();
    expect(cloneRootsUnder(base)).toEqual([clone]);
  });
});

describe('holdSandboxRepo with a fake sandbox', () => {
  it('normal end: only the last release sweeps', () => {
    const { clone, common } = makeClone();
    const a = holdSandboxRepo([common]);
    const b = holdSandboxRepo([common]);
    plant(join(common, 'commondir'));
    a();
    expect(existsSync(join(common, 'commondir'))).toBe(true); // another live session still uses it
    b();
    expect(existsSync(join(common, 'commondir'))).toBe(false);
    expect(git(clone, 'rev-parse', '--git-common-dir').trim()).toBe('.git');
  });

  it('simulated kill: release after the killed process sweeps', async () => {
    const { clone, common } = makeClone();
    const release = holdSandboxRepo([common]);
    const { spawn } = await import('node:child_process');
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    plant(join(common, 'commondir'));
    plant(join(common, 'commondir.claude-sandbox-quarantine-0123456789ab'));
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await exited;
    release(); // what spawnSession's onExit does
    expect(list(common).filter((n) => n.startsWith('commondir'))).toEqual([]);
    expect(git(clone, 'status', '--short')).toBe('');
  });

  it('never removes a non-empty file at the last release', () => {
    const { common } = makeClone();
    const release = holdSandboxRepo([common]);
    writeFileSync(join(common, 'MERGE_HEAD'), 'abc\n');
    release();
    expect(existsSync(join(common, 'MERGE_HEAD'))).toBe(true);
  });
});

describe('sweepThenScan (runner start-up)', () => {
  const quietLog = () => {
    const lines: string[] = [];
    return {
      lines,
      log: { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`) },
    };
  };

  it('kills orphans, then sweeps every clone, then scans: a clone with sandbox leftovers is reported as a normal repo', async () => {
    const { base, clone, common } = makeClone();
    git(clone, 'remote', 'add', 'origin', 'https://example.test/acme/repo.git');
    fakeSandboxPlants(clone, common);
    expect(() => git(clone, 'status')).toThrow(); // empty commondir: git is broken before the sweep
    // without the sweep the scan sees a broken clone
    const unswept = await scanAllRepos([base]);
    expect(brokenRepos(unswept)).toHaveLength(1);
    const calls: string[] = [];
    let reported: Awaited<ReturnType<typeof scanRepos>> = [];
    let all: Awaited<ReturnType<typeof scanAllRepos>> = [];
    const { lines, log } = quietLog();
    await sweepThenScan({
      repoRoots: [base],
      killOrphans: () => {
        calls.push('killOrphans');
        return 2;
      },
      sweep: (repo, o) => {
        calls.push(`sweep ${repo}`);
        return sweepSandboxLeftovers(repo, o);
      },
      scan: async () => {
        calls.push('scan');
        all = await scanAllRepos([base]);
        reported = await scanRepos([base]);
      },
      log,
    });
    expect(calls).toEqual(['killOrphans', `sweep ${clone}`, 'scan']);
    expect(reported).toEqual([
      expect.objectContaining({
        localPath: clone,
        remoteUrl: 'https://example.test/acme/repo.git',
        headBranch: 'main',
      }),
    ]);
    expect(all).toEqual([expect.objectContaining({ localPath: clone, broken: null })]);
    expect(brokenRepos(all)).toEqual([]);
    expect(list(common).filter((n) => n.startsWith('commondir'))).toEqual([]);
    expect(lines[0]).toBe('WARN killed 2 process(es) of agent sessions an earlier runner left');
    expect(lines[1]).toMatch(/^sandbox leftovers .*: removed \d+/);
  });

  it('sweeps every clone under every root, and a failed sweep stops neither the others nor the scan', async () => {
    const a = makeClone();
    const b = makeClone();
    plant(join(b.common, 'commondir'));
    const calls: string[] = [];
    const { lines, log } = quietLog();
    await sweepThenScan({
      repoRoots: [a.base, b.base],
      killOrphans: () => null,
      sweep: (repo, o) => {
        calls.push(`sweep ${repo}`);
        if (repo === a.clone) throw new Error('boom');
        return sweepSandboxLeftovers(repo, o);
      },
      scan: async () => {
        calls.push('scan');
      },
      log,
    });
    expect(calls).toEqual([`sweep ${a.clone}`, `sweep ${b.clone}`, 'scan']);
    expect(existsSync(join(b.common, 'commondir'))).toBe(false);
    expect(lines).toContain('WARN orphaned agent sessions cannot be looked for on this platform');
    expect(lines).toContain(`WARN sandbox leftovers sweep of ${a.clone} failed: Error: boom`);
  });

  it('SIGKILL with no release: the plants of a killed fake sandbox are removed at the next start-up, real files kept', async () => {
    const { base, clone, common } = makeClone();
    writeFileSync(join(common, 'MERGE_HEAD'), 'abc\n'); // a real merge in progress
    // The fake sandbox: a separate process that plants mount points, like bwrap does, and then is killed with -9 while the
    // session holds the clone. The runner died with it, so no holdSandboxRepo release ever runs.
    const script = [
      "const fs = require('node:fs'), path = require('node:path');",
      'const plant = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.closeSync(fs.openSync(p, "wx", 0o444)); };',
      'for (const p of process.argv.slice(1)) plant(p);',
      "process.stdout.write('ready\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const plants = [
      join(common, 'commondir'),
      join(common, 'ORIG_HEAD'),
      join(common, 'config.lock'),
      join(common, '.claude', 'hooks'),
      join(common, '.mcp.json'),
      join(common, 'commondir.claude-sandbox-quarantine-0123456789ab'),
      join(clone, '.mcp.json'),
    ];
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', script, ...plants], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((res, rej) => {
      child.stdout.once('data', () => res());
      child.once('exit', (c) => rej(new Error(`fake sandbox exited early (${c})`)));
    });
    const exited = new Promise((r) => child.once('exit', (_c, sig) => r(sig)));
    child.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');
    for (const p of plants) expect(existsSync(p)).toBe(true); // nothing cleaned them: the release never ran
    expect(() => git(clone, 'status')).toThrow();

    let scanned = false;
    const { log } = quietLog();
    await sweepThenScan({
      repoRoots: [base],
      killOrphans: () => 0,
      scan: async () => {
        scanned = true;
        expect(git(clone, 'rev-parse', '--git-common-dir').trim()).toBe('.git'); // clean before the scan
      },
      log,
    });
    expect(scanned).toBe(true);
    for (const p of plants) expect(existsSync(p)).toBe(false);
    expect(existsSync(join(common, '.claude'))).toBe(false);
    expect(existsSync(join(common, 'MERGE_HEAD'))).toBe(true);
    expect(git(clone, 'status', '--short')).toBe('');
  });
});
