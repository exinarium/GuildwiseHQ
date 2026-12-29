import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { CONTINUE_NOTHING_COMMITTED, continueRefusal } from '../src/shifts/continue.ts';

const servers: IpcServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup() {
  const reports: unknown[] = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r);
      return { accepted: true, message: 'The card stays in Build.' } as never;
    },
    rpc: async () => ({ ok: true, result: {} }),
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => '',
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), reports, out, err };
}

describe('aom continue', () => {
  it('sends a continue report with the note', async () => {
    const { run, reports } = await setup();
    expect(await run('continue', '--note', 'batch 2 done; next: batch 3')).toBe(0);
    expect(JSON.stringify(reports)).toContain('"kind":"continue"');
    expect(JSON.stringify(reports)).toContain('batch 2 done; next: batch 3');
  });

  it('refuses without a note and sends nothing', async () => {
    const { run, reports, err } = await setup();
    expect(await run('continue')).not.toBe(0);
    expect(reports).toEqual([]);
    expect(err.join('')).toContain('--note');
  });
});

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();

function repo(): { dir: string; start: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aom-continue-'));
  dirs.push(dir);
  gitIn(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'start');
  return { dir, start: gitIn(dir, 'rev-parse', 'HEAD') };
}

describe('the runner check before a continue report leaves', () => {
  it('refuses when nothing was committed since the shift started', async () => {
    const { dir, start } = repo();
    writeFileSync(join(dir, 'a.txt'), 'two\n'); // changed, not committed
    expect(await continueRefusal(dir, start)).toBe(CONTINUE_NOTHING_COMMITTED);
  });

  it('lets it go after a commit', async () => {
    const { dir, start } = repo();
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    gitIn(dir, 'commit', '-qam', 'batch 1');
    expect(await continueRefusal(dir, start)).toBeNull();
  });

  it('refuses a shift without a card worktree', async () => {
    expect(await continueRefusal(undefined, undefined)).toContain('card worktree');
  });
});
