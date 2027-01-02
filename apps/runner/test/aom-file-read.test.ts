import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type AomContext, runAom, USAGE } from '../src/aom/aom-cli.ts';
import {
  FILE_LIST_MAX,
  FILE_READ_MAX_BYTES,
  FILE_ROOTS_UNAVAILABLE,
  listDir,
  readWindow,
  resolveReadable,
} from '../src/aom/file-read.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

let base = '';
let root = '';
let outside = '';

/** Every entry under `dir` (not following links): path, type, size, mtime, mode. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      out.push(
        `${relative(dir, p)}|${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f'}|${st.size}|${st.mtimeMs}|${st.mode}`,
      );
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

const ok = (r: { text: string } | { error: string }): string => {
  if ('error' in r) throw new Error(`expected text, got: ${r.error}`);
  return r.text;
};
const err = (r: { text: string } | { error: string }): string => {
  if ('text' in r) throw new Error(`expected a refusal, got: ${r.text.slice(0, 200)}`);
  return r.error;
};

beforeAll(() => {
  base = realpathSync(tmp('aom-file-read-'));
  root = join(base, 'root');
  outside = join(base, 'outside');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'certs'));
  mkdirSync(join(root, 'x', '.codex'), { recursive: true });
  mkdirSync(join(root, '.config', 'gh'), { recursive: true });
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'many'));
  mkdirSync(outside);
  writeFileSync(
    join(root, 'src', 'a.ts'),
    Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
  );
  writeFileSync(join(root, '.env'), 'ENV-SECRET\n');
  writeFileSync(join(root, 'certs', 'x.pem'), 'PEM-SECRET\n');
  writeFileSync(join(root, 'x', '.codex', 'auth.json'), '{"t":"SIGNIN"}\n');
  writeFileSync(join(root, '.config', 'gh', 'hosts.yml'), 'token: GH\n');
  writeFileSync(join(root, '.git', 'config'), '[remote "o"]\n url = https://u:TOKEN@h/r\n');
  writeFileSync(join(root, 'bin.dat'), Buffer.from([65, 0, 66]));
  writeFileSync(join(root, 'big.txt'), Buffer.alloc(FILE_READ_MAX_BYTES + 1, 97));
  writeFileSync(join(root, 'long.txt'), `${'y'.repeat(40 * 1024)}\n`);
  writeFileSync(join(root, 'empty.txt'), '');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE\n');
  symlinkSync('src/a.ts', join(root, 'in'));
  symlinkSync(join(outside, 'secret.txt'), join(root, 'out'));
  symlinkSync('.env', join(root, 'notes.txt'));
  symlinkSync('..', join(root, 'up'));
  for (let i = 0; i < FILE_LIST_MAX + 3; i++)
    writeFileSync(join(root, 'many', `f${String(i).padStart(4, '0')}`), '');
});

const read = (arg: string, from = 1, lines = 250) => readWindow(arg, root, [root], { from, lines });

describe('aom file read (GWP-652)', () => {
  it('reads a window of a file, relative or absolute, with a trailer naming the next --from', () => {
    const t = ok(read('src/a.ts'));
    expect(t.startsWith(`== ${join(root, 'src', 'a.ts')} (lines 1-250 of 300) ==\n`)).toBe(true);
    expect(t).toContain('     1\tline 1\n');
    expect(t).toContain('   250\tline 250\n');
    expect(t).not.toContain('line 251');
    expect(t).toContain(
      `… truncated: lines 1-250 of 300 shown; continue with: aom file read ${join(root, 'src', 'a.ts')} --from 251\n`,
    );
    expect(ok(read(join(root, 'src', 'a.ts')))).toBe(t);
    const rest = ok(read('src/a.ts', 251));
    expect(rest).toContain('(lines 251-300 of 300)');
    expect(rest).toContain('   300\tline 300\n');
    expect(rest).not.toContain('truncated');
    expect(ok(read('src/a.ts', 1, 10))).toContain('(lines 1-10 of 300)');
    // a link that stays inside is followed
    expect(ok(read('in'))).toContain(`== ${join(root, 'src', 'a.ts')} (lines 1-250 of 300) ==`);
    expect(ok(read('empty.txt'))).toBe(`== ${join(root, 'empty.txt')} (empty) ==\n`);
    expect(err(read('src/a.ts', 301))).toBe('src/a.ts has 300 lines: --from 301 is past the end');
  });

  it('cuts one line longer than the window and marks it', () => {
    const t = ok(read('long.txt'));
    expect(Buffer.byteLength(t)).toBeLessThan(17 * 1024);
    expect(t).toContain('… (line cut)');
  });

  it('refuses outside paths, escapes, secrets, sign-ins, git config, binaries, big files, folders and missing files', () => {
    expect(err(read('../outside/secret.txt'))).toBe(
      `../outside/secret.txt is outside the folders this shift may read (${root})`,
    );
    expect(err(read('/etc/passwd'))).toMatch(/^\/etc\/passwd is outside the folders/);
    expect(err(read('out'))).toBe(
      `out leads outside the folders this shift may read (its real location is ${join(outside, 'secret.txt')})`,
    );
    expect(err(read('up/outside/secret.txt'))).toBe(
      `up/outside/secret.txt leads outside the folders this shift may read (its real location is ${join(outside, 'secret.txt')})`,
    );
    for (const p of ['.env', 'certs/x.pem', 'notes.txt'])
      expect(err(read(p))).toBe(`${p} is a secret file (.env, keys, certificates): not read`);
    expect(err(read('x/.codex/auth.json'))).toBe(
      'x/.codex/auth.json is inside a sign-in or credential folder (.codex): not read',
    );
    expect(err(read('.config/gh/hosts.yml'))).toBe(
      '.config/gh/hosts.yml is inside a sign-in or credential folder (.config/gh): not read',
    );
    expect(err(read('.git/config'))).toBe('.git/config may hold a remote with a token: not read');
    expect(err(read('bin.dat'))).toBe('bin.dat is a binary file: not shown');
    expect(err(read('big.txt'))).toBe(
      'big.txt is 4.0 MiB, above the 4 MiB read limit of aom file read: not read',
    );
    expect(err(read('missing.ts'))).toBe('missing.ts does not exist (or is not opened in this box)');
    expect(err(read('src'))).toBe('src is a folder: use aom file list');
    // never any content in a refusal
    for (const p of ['.env', 'out', 'notes.txt', 'x/.codex/auth.json', '.git/config'])
      expect(err(read(p))).not.toMatch(/SECRET|OUTSIDE|SIGNIN|TOKEN/);
  });

  it('a root inside a sign-in folder is refused too, and a root that does not exist opens nothing', () => {
    expect(
      err(
        readWindow('auth.json', join(root, 'x', '.codex'), [join(root, 'x', '.codex')], {
          from: 1,
          lines: 1,
        }),
      ),
    ).toMatch(/sign-in or credential folder \(\.codex\)/);
    expect(resolveReadable('a', base, [join(base, 'nope')])).toMatchObject({ ok: false });
  });

  it('refuses a FIFO without blocking, as not a regular file', () => {
    if (process.platform !== 'linux') return;
    const fifo = join(base, 'fifo-root');
    mkdirSync(fifo, { recursive: true });
    if (spawnSync('mkfifo', [join(fifo, 'pipe')]).status !== 0) return;
    expect(err(readWindow('pipe', fifo, [fifo], { from: 1, lines: 1 }))).toBe(
      'pipe is not a regular file: not read',
    );
  });

  it('refuses a character device (the box masks a secret with /dev/null) as hidden', () => {
    if (process.platform !== 'linux') return;
    // /dev itself as the root: /dev/null is what a masked file is in the box
    expect(err(readWindow('null', '/dev', ['/dev'], { from: 1, lines: 1 }))).toBe(
      'null is hidden in this box (a secret or sign-in file): not read',
    );
  });
});

describe('aom file list (GWP-652)', () => {
  it('lists a folder: folders first, links marked, refused names marked, capped', () => {
    const t = ok(listDir('.', root, [root]));
    const lines = t.split('\n');
    expect(lines[0]).toMatch(new RegExp(`^== ${root}/ \\(\\d+ entries\\) ==$`));
    const body = lines.slice(1).filter(Boolean);
    const firstFile = body.findIndex((l) => !l.includes('/'));
    expect(body.slice(0, firstFile).every((l) => /\/( \[not readable\])?$/.test(l))).toBe(true);
    expect(body).toContain('.env [not readable]');
    expect(body).toContain('.config/');
    expect(ok(listDir('.config', root, [root]))).toContain('gh/ [not readable]');
    expect(body).toContain('out@');
    expect(body).toContain('notes.txt@');
    expect(body).toContain('src/');
    const many = ok(listDir('many', root, [root]));
    expect(many).toContain(`… 3 more entries not shown\n`);
    expect(many.split('\n').filter((l) => l.startsWith('f')).length).toBe(FILE_LIST_MAX);
    expect(ok(listDir('x', root, [root]))).toContain('.codex/ [not readable]');
  });

  it('refuses outside folders and files; without an argument lists the roots', () => {
    expect(err(listDir('../outside', root, [root]))).toMatch(/is outside the folders this shift may read/);
    expect(err(listDir('up', root, [root]))).toMatch(/leads outside/);
    expect(err(listDir('src/a.ts', root, [root]))).toBe('src/a.ts is a file: use aom file read');
    expect(err(listDir('x/.codex', root, [root]))).toMatch(/sign-in or credential folder/);
    expect(ok(listDir(undefined, root, [root, outside, join(base, 'gone')]))).toBe(`${root}/\n${outside}/\n`);
  });
});

describe('aom file writes nothing (GWP-652)', () => {
  it('leaves the folders unchanged after every case', () => {
    const before = [snapshot(root), snapshot(outside)];
    for (const p of [
      'src/a.ts',
      'in',
      '.env',
      'out',
      'up/outside/secret.txt',
      'big.txt',
      'bin.dat',
      'missing',
      'src',
    ])
      read(p);
    for (const p of ['.', 'many', 'x', '../outside', undefined]) listDir(p, root, [root]);
    expect([snapshot(root), snapshot(outside)]).toEqual(before);
  });

  it('the module holds no write API', () => {
    const src = readFileSync(new URL('../src/aom/file-read.ts', import.meta.url), 'utf8');
    for (const banned of [
      'writeFile',
      'appendFile',
      'mkdir',
      'rmSync',
      'rm(',
      'rename',
      'unlink',
      'copyFile',
      'symlink',
      'utimes',
      'O_WRONLY',
      'O_RDWR',
      'O_CREAT',
      'O_TRUNC',
      "'w'",
      "'a'",
      "'w+'",
      "'r+'",
    ])
      expect(src, banned).not.toContain(banned);
  });
});

describe('aom file on the command line (GWP-652)', () => {
  const servers: IpcServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  async function setup(answer: { ok: true; result: unknown } | { ok: false; error: string }) {
    const methods: string[] = [];
    const ipc = new IpcServer();
    servers.push(ipc);
    await ipc.start();
    const token = ipc.registerShift({
      report: async () => ({ accepted: true, message: 'ok' }) as never,
      rpc: async (r) => {
        methods.push(r.method);
        return answer as never;
      },
    });
    const out: string[] = [];
    const errs: string[] = [];
    const ctx: AomContext = {
      env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
      io: { out: (s) => out.push(s), err: (s) => errs.push(s) },
      fetch,
      readFile: () => '',
      cwd: root,
    };
    return { run: (...argv: string[]) => runAom(argv, ctx), methods, out, errs };
  }

  it('reads with the roots the runner names', async () => {
    const s = await setup({ ok: true, result: { roots: [root] } });
    expect(await s.run('file', 'read', 'src/a.ts', '--from', '251')).toBe(0);
    expect(s.methods).toEqual(['file.roots']);
    expect(s.out.join('')).toContain('   300\tline 300');
    expect(await s.run('file', 'list', 'src')).toBe(0);
    expect(s.out.join('')).toContain('a.ts');
  });

  it('a refusal exits 1 with the reason on stderr and nothing on stdout', async () => {
    const s = await setup({ ok: true, result: { roots: [root] } });
    expect(await s.run('file', 'read', '.env')).toBe(1);
    expect(s.out).toEqual([]);
    expect(s.errs.join('')).toBe('aom file: .env is a secret file (.env, keys, certificates): not read\n');
  });

  it('exits 2 where the runner does not grant aom file', async () => {
    const s = await setup({ ok: false, error: FILE_ROOTS_UNAVAILABLE });
    expect(await s.run('file', 'read', 'src/a.ts')).toBe(2);
    expect(s.out).toEqual([]);
    expect(s.errs.join('')).toBe(`aom file: ${FILE_ROOTS_UNAVAILABLE}\n`);
  });

  it('refuses an answer without usable roots, and bad arguments, before reading anything', async () => {
    for (const result of [{ roots: [] }, { roots: ['relative/dir'] }, {}]) {
      const s = await setup({ ok: true, result });
      expect(await s.run('file', 'read', 'src/a.ts')).toBe(1);
      expect(s.out).toEqual([]);
    }
    const s = await setup({ ok: true, result: { roots: [root] } });
    for (const argv of [
      ['file', 'read', 'src/a.ts', '--lines', '0'],
      ['file', 'read', 'src/a.ts', '--lines', '251'],
      ['file', 'read', 'src/a.ts', '--from', '0'],
      ['file', 'read', 'src/a.ts', '--from', 'x'],
      ['file', 'read'],
      ['file', 'write', 'x'],
      ['file', 'list', 'a', 'b'],
    ])
      expect(await s.run(...argv), argv.join(' ')).toBe(1);
    expect(s.methods).toEqual([]);
    expect(s.errs.join('')).toContain('usage: aom file read <path>');
  });

  it('is listed in the usage', () => {
    expect(USAGE).toContain('file read <path> [--from <line>] [--lines <n>] | file list [<dir>]');
  });
});
