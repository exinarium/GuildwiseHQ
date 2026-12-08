import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setGitAfterHook } from '../src/git/git.ts';
import { resetOriginSeen } from '../src/git/origin-seen.ts';
import type { Logger } from '../src/log.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

/**
 * The start-of-shift origin read keeps its outcome on the shift itself (`originHeadWhy`, `originReadError`), so shifts
 * starting at the same time each report their own reason. It is one ls-remote per shift and no fetch.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  setGitAfterHook(null);
  resetOriginSeen();
  await h?.stop();
  h = undefined;
});

type FakeShift = {
  msg: Record<string, unknown>;
  worktree: { path: string; baseBranch: string; branchName: string };
  startedAt: Date;
  startedAtMs: number;
  baseTips: string[];
  mainShas: string[];
  originHead?: string | null;
  originHeadWhy?: string;
  originReadError?: { repo: string; branch: string; reason: string };
  originStartTips?: Record<string, string | null>;
  baseSha?: string;
  baseFromOrigin?: boolean;
};

interface Sup {
  startBaseSha(s: FakeShift): Promise<string | undefined>;
  noteUnknownOriginHead(s: FakeShift): void;
  recordBaseTips(s: FakeShift, onlyFetched?: boolean): Promise<void>;
  addProgress: (s: FakeShift, kind: string, text: string) => void;
  persist: (s: FakeShift) => void;
}

function cardWorktree(clone: string, ref: string): string {
  const wt = join(tmp(), ref);
  sh(clone, 'git', ['worktree', 'add', '-q', '-b', `guildwise/${ref.toLowerCase()}`, wt, 'main']);
  return wt;
}

function shift(ref: string, wt: string): FakeShift {
  return {
    msg: {
      brief: { card: { ref }, project: { workingBranch: 'main' } },
      prepare: {},
    },
    worktree: { path: wt, baseBranch: 'main', branchName: `guildwise/${ref.toLowerCase()}` },
    startedAt: new Date(),
    startedAtMs: Date.now(),
    baseTips: [],
    mainShas: [],
  };
}

describe('start notes are kept per shift', () => {
  it('three shifts starting together each keep their own origin-head outcome and note', async () => {
    const warn: string[] = [];
    const log: Logger = { info() {}, warn: (m: string) => void warn.push(m), error() {} };
    h = await startHarness({}, { log });
    const ok = h.repo;
    const b = makeRepo();
    const c = makeRepo();
    sh(b.clone, 'git', ['remote', 'set-url', 'origin', join(b.root, 'gone-bravo.git')]);
    sh(c.clone, 'git', ['remote', 'set-url', 'origin', join(c.root, 'gone-charlie.git')]);
    const sA = shift('TOY-1', cardWorktree(ok.clone, 'TOY-1'));
    const sB = shift('TOY-2', cardWorktree(b.clone, 'TOY-2'));
    const sC = shift('TOY-3', cardWorktree(c.clone, 'TOY-3'));

    const sup = h.runner.supervisor as unknown as Sup;
    const notes: Array<[string, string]> = [];
    sup.addProgress = (s, _kind, text) => {
      notes.push([(s.msg.brief as { card: { ref: string } }).card.ref, text]);
    };
    sup.persist = () => {};

    // origin is asked once per shift (ls-remote); nothing is fetched for the start read
    const net: Array<{ cwd: string; cmd: string }> = [];
    setGitAfterHook((args, cwd) => {
      const cmd = args.find((x) => x === 'ls-remote' || x === 'fetch');
      if (cmd && !args.some((x) => x.startsWith('/') && x.endsWith('/toy'))) net.push({ cwd, cmd });
    });
    const [a, bb, cc] = await Promise.all([sup.startBaseSha(sA), sup.startBaseSha(sB), sup.startBaseSha(sC)]);
    setGitAfterHook(null);

    const real = sh(ok.origin, 'git', ['rev-parse', 'main']);
    expect(a).toBe(real);
    expect(sA.originHead).toBe('main');
    expect(sA.originHeadWhy).toBeUndefined();
    expect(sA.originReadError).toBeUndefined();
    expect(sA.originStartTips).toEqual({ main: real });

    expect(bb).toBeUndefined();
    expect(cc).toBeUndefined();
    expect(sB.originHeadWhy).toContain('gone-bravo');
    expect(sB.originHeadWhy).not.toContain('gone-charlie');
    expect(sC.originHeadWhy).toContain('gone-charlie');
    expect(sC.originHeadWhy).not.toContain('gone-bravo');
    expect(sB.originReadError).toMatchObject({ repo: 'toy', branch: 'main' });
    expect(sC.originReadError).toMatchObject({ repo: 'toy', branch: 'main' });

    expect(net.filter((n) => n.cmd === 'fetch')).toEqual([]);
    expect(net.filter((n) => n.cmd === 'ls-remote')).toHaveLength(3);

    for (const s of [sA, sB, sC]) sup.noteUnknownOriginHead(s);
    expect(notes.map((n) => n[0])).toEqual(['TOY-2', 'TOY-3']);
    expect(notes[0]?.[1]).toContain('gone-bravo');
    expect(notes[0]?.[1]).not.toContain('gone-charlie');
    expect(notes[1]?.[1]).toContain('gone-charlie');
    expect(notes[1]?.[1]).not.toContain('gone-bravo');
  }, 90_000);

  it('a forged refs/remotes/origin/main changes neither the start base nor the recorded base tips', async () => {
    h = await startHarness();
    const repo = h.repo;
    const real = sh(repo.origin, 'git', ['rev-parse', 'main']);
    // a commit only in the clone, written under origin's name with a fetch-like reflog line
    const side = cardWorktree(repo.clone, 'TOY-9');
    sh(side, 'git', ['commit', '-q', '--allow-empty', '-m', 'forged']);
    const forged = sh(side, 'git', ['rev-parse', 'HEAD']);
    sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', forged]);
    sh(repo.clone, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/other', forged]);

    const sup = h.runner.supervisor as unknown as Sup;
    sup.persist = () => {};
    const s = shift('TOY-1', cardWorktree(repo.clone, 'TOY-1'));
    expect(await sup.startBaseSha(s)).toBe(real);
    s.baseSha = real;
    await sup.recordBaseTips(s);
    expect(s.baseTips).toEqual([real]);
    // later: only tips the runner learned since the start, never the clone's refs or reflog
    await sup.recordBaseTips(s, true);
    expect(s.baseTips).not.toContain(forged);
  }, 90_000);
});
