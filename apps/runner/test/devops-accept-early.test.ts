import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { devopsAcceptLine, devopsPrepareLine } from '../src/devops/accept-log.ts';
import { ConflictRecords, setConflictRecords } from '../src/git/conflict-record.ts';
import { recordTip } from '../src/git/pushable-tips.ts';
import { RebaseConflictError, rebaseOntoBase } from '../src/git/rebase.ts';
import { makeScratchClone } from '../src/git/scratch-clone.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import type { RunnerOptions } from '../src/runner.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * GWP-159: the server releases a shift that is not accepted within 30 s, and a conflict's scratch clone of a large
 * repository takes longer. A DevOps shift is accepted after its cheap refusal checks and before its slow preparation (the
 * scratch clone, the card worktree snapshot); both snapshots are still taken before the agent's first command.
 */

const t = vi.hoisted(() => ({
  events: [] as string[],
  identityRefusal: null as string | null,
  routeRefusal: null as string | null,
}));

vi.mock('../src/devops/card-fence.ts', async (orig) => {
  const m = await orig<typeof import('../src/devops/card-fence.ts')>();
  return {
    ...m,
    snapshotCardWorktrees: vi.fn(async (...a: Parameters<typeof m.snapshotCardWorktrees>) => {
      t.events.push('fence');
      return m.snapshotCardWorktrees(...a);
    }),
  };
});
vi.mock('../src/git/conflict-record.ts', async (orig) => {
  const m = await orig<typeof import('../src/git/conflict-record.ts')>();
  return {
    ...m,
    conflictRefSnapshot: vi.fn(async (...a: Parameters<typeof m.conflictRefSnapshot>) => {
      t.events.push('conflictRefs');
      return m.conflictRefSnapshot(...a);
    }),
  };
});
vi.mock('../src/devops/devops-git.ts', async (orig) => {
  const m = await orig<typeof import('../src/devops/devops-git.ts')>();
  return {
    ...m,
    devopsRequestIdentity: vi.fn(
      async (...a: Parameters<typeof m.devopsRequestIdentity>) =>
        t.identityRefusal ?? m.devopsRequestIdentity(...a),
    ),
  };
});
vi.mock('../src/policy/devops-route.ts', async (orig) => {
  const m = await orig<typeof import('../src/policy/devops-route.ts')>();
  return {
    ...m,
    routeDevopsShift: vi.fn((...a: Parameters<typeof m.routeDevopsShift>) =>
      t.routeRefusal ? { route: 'refuse', reason: t.routeRefusal } : m.routeDevopsShift(...a),
    ),
  };
});

cleanupTmp();
const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const CARD = 'guildwise/toy-1-fix';
const saved: Record<string, string | undefined> = {};
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const rev = (dir: string, ref = 'HEAD') => sh(dir, 'git', ['rev-parse', ref]);

function theirs(repo: TestRepo, file: string, text: string) {
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  writeFileSync(join(other, file), text);
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-m', `theirs ${file}`]);
  sh(other, 'git', ['push', 'origin', 'main']);
}

/** A scripted runtime that builds the box (like Claude Code with bubblewrap present). */
class BoxScripted extends ScriptedAdapter {
  boxMissing(): string | null {
    return null;
  }
}

type Script = (input: ShiftStartInput, ctl: Ctl) => Promise<unknown>;
type Supervisor = {
  deps: { transport: { send: (type: string, body: Record<string, unknown>) => unknown } };
  active: Map<string, { sandbox?: { tmp: string } }>;
};

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  setConflictRecords(null);
  t.events.length = 0;
  t.identityRefusal = null;
  t.routeRefusal = null;
});

/** Every `shift.accepted` the supervisor sends becomes an `accepted` event, at the moment it is sent. */
function recordAccepts(harness: Harness): void {
  const transport = (harness.runner.supervisor as unknown as Supervisor).deps.transport;
  const send = transport.send.bind(transport);
  transport.send = (type, body) => {
    if (type === 'shift.accepted') t.events.push('accepted');
    return send(type, body);
  };
}

/** A card branch with a real, recorded conflict, a runner around `script`, and the conflict request message. */
async function setup(script: Script, runnerOpts: Partial<RunnerOptions> = {}) {
  setConflictRecords(new ConflictRecords(join(tmp(), 'conflicts.json')));
  const repo = makeRepo();
  const adapter = new BoxScripted(script);
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]), ...runnerOpts }, repo);
  recordAccepts(h);
  const wt = join(tmp(), 'card-wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: U,
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: CARD,
    },
    defaultPath: wt,
  });
  writeFileSync(join(wt, 'README.md'), '# toy (card)\n');
  sh(wt, 'git', ['commit', '-am', 'card change']);
  await recordTip(wt, `refs/heads/${CARD}`, rev(wt), 'shift-end');
  theirs(repo, 'README.md', '# toy (main)\n');
  await expect(rebaseOntoBase(wt, 'main', { name: 'Toy Dev', email: 'dev@toy.test' })).rejects.toBeInstanceOf(
    RebaseConflictError,
  );
  const base = makeDevopsStart({ summary: 'resolve the conflict' }) as Record<string, any>;
  const msg: Record<string, any> = {
    ...base,
    orgId: '0190a000-0000-7000-8000-000000000001',
    devops: {
      ...base.devops,
      card: { ref: 'TOY-1', title: 'Fix', remoteUrlNormalized: repo.remoteNormalized },
      conflictCard: { ref: 'TOY-1', branch: CARD },
    },
  };
  const requestDir = join(h.dataDir, 'agents', msg.agent.agentId, 'devops', msg.devops.requestId);
  return { repo, head: rev(wt), msg, adapter, harness: h, requestDir };
}

async function runToEnd(harness: Harness, msg: Record<string, any>) {
  harness.server.send('shift.start', msg);
  await harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 90_000);
  await harness.runner.supervisor.whenSettled(msg.shiftId);
}

const report = (ctl: Ctl, summary: string) =>
  ctl.post('/v1/report', {
    report: { kind: 'outcome', outcomeId: 'devops_done', note: summary, data: { summary, commands: [] } },
  });

const untilAborted = (ctl: Ctl) =>
  new Promise<void>((r) => {
    if (ctl.signal.aborted) r();
    else ctl.signal.addEventListener('abort', () => r(), { once: true });
  });

const logged = (harness: Harness): string[] => {
  const out: string[] = [];
  const log = (harness.runner as unknown as { log: Record<string, (...a: unknown[]) => void> }).log;
  for (const level of ['info', 'warn'] as const) {
    const orig = log[level]!.bind(log);
    log[level] = (...a: unknown[]) => {
      out.push(a.map(String).join(' '));
      orig(...a);
    };
  }
  return out;
};

const expectCloneGone = (requestDir: string) => {
  expect(existsSync(requestDir)).toBe(true);
  expect(existsSync(join(requestDir, 'clone'))).toBe(false);
  expect(readdirSync(requestDir).filter((n) => n.startsWith('clone'))).toEqual([]);
};

const acceptsOf = (harness: Harness, shiftId: string) =>
  harness.server.of('shift.accepted').filter((m) => m.shiftId === shiftId);

const before = (a: string, b: string) => {
  expect(t.events).toContain(a);
  expect(t.events).toContain(b);
  expect(t.events.indexOf(a)).toBeLessThan(t.events.indexOf(b));
};

describe('GWP-159: a DevOps shift is accepted before its scratch clone', () => {
  it('conflict shift: the accept reaches the server while the clone is still held; snapshots come before the agent', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let cloneCalled!: () => void;
    const cloning = new Promise<void>((r) => (cloneCalled = r));
    let acceptedAtClone = -1;
    const s = await setup(
      async (_input, ctl) => {
        t.events.push('agent');
        await report(ctl, 'Failed: the conflict needs a person');
      },
      {
        supervisorOverrides: {
          makeScratchClone: async (o) => {
            t.events.push('clone');
            acceptedAtClone = acceptsOf(h!, s.msg.shiftId).length;
            cloneCalled();
            await held;
            return makeScratchClone(o);
          },
        },
      },
    );
    const lines = logged(s.harness);
    s.harness.server.send('shift.start', s.msg);
    await cloning;
    // the server has the accept while the clone has not finished
    await s.harness.server.waitFor('shift.accepted', (m) => m.shiftId === s.msg.shiftId, 10_000);
    expect(s.adapter.inputs.length).toBe(0);
    release();
    await s.harness.server.waitFor('shift.ended', (m) => m.shiftId === s.msg.shiftId, 90_000);
    await s.harness.runner.supervisor.whenSettled(s.msg.shiftId);
    expect(acceptedAtClone).toBeGreaterThanOrEqual(0);
    expect(acceptsOf(s.harness, s.msg.shiftId)).toHaveLength(1);
    expect(t.events.slice(0, 5)).toEqual(['conflictRefs', 'accepted', 'clone', 'fence', 'agent']);
    expectCloneGone(s.requestDir);
    const all = lines.join('\n');
    const id = s.msg.shiftId;
    expect(lines.filter((l) => l.startsWith('devops accept:'))).toHaveLength(1);
    expect(all).toMatch(
      new RegExp(
        `devops accept: shift ${id} card TOY-1 conflict yes: accepted \\d+ ms after it was received`,
      ),
    );
    expect(all).toMatch(
      new RegExp(
        `devops prepare: shift ${id} card TOY-1 conflict yes: scratch clone \\d+ ms, card worktree snapshot \\d+ ms`,
      ),
    );
  }, 120_000);

  it('plain DevOps shift: accepted, no clone, the fence snapshot before the agent', async () => {
    const make = vi.fn(makeScratchClone);
    const adapter = new BoxScripted(async (_input, ctl) => {
      t.events.push('agent');
      await report(ctl, 'Done: nothing to do');
    });
    h = await startHarness(
      {},
      { adapters: new Map([['mock', adapter]]), supervisorOverrides: { makeScratchClone: make } },
    );
    recordAccepts(h);
    const lines = logged(h);
    const msg = makeDevopsStart({ summary: 'tidy up the disk' }) as Record<string, any>;
    await runToEnd(h, msg);
    expect(make).not.toHaveBeenCalled();
    expect(acceptsOf(h, msg.shiftId)).toHaveLength(1);
    before('accepted', 'fence');
    before('fence', 'agent');
    expect(t.events).not.toContain('conflictRefs');
    const all = lines.join('\n');
    expect(all).toMatch(
      new RegExp(
        `devops accept: shift ${msg.shiftId} card - conflict no: accepted \\d+ ms after it was received`,
      ),
    );
    expect(all).toMatch(
      new RegExp(
        `devops prepare: shift ${msg.shiftId} card - conflict no: scratch clone none, card worktree snapshot \\d+ ms`,
      ),
    );
  }, 120_000);
});

describe('GWP-159: a clone that fails after the accept', () => {
  it("ends the shift with today's reason and message; the partial clone, the slot, the temp folder and the record go", async () => {
    let tmpDir = '';
    const s = await setup(
      async () => {
        t.events.push('agent');
      },
      {
        supervisorOverrides: {
          makeScratchClone: async (o) => {
            // a partial clone and a temp file of the shift
            mkdirSync(join(o.requestDir, 'clone', '.git'), { recursive: true });
            writeFileSync(join(o.requestDir, 'clone', 'half'), 'x');
            const active = (h!.runner.supervisor as unknown as Supervisor).active;
            tmpDir = [...active.values()][0]?.sandbox?.tmp ?? '';
            if (tmpDir) writeFileSync(join(tmpDir, 'shift-temp'), 'x');
            throw new Error('boom');
          },
        },
      },
    );
    const lines = logged(s.harness);
    s.harness.server.send('shift.start', s.msg);
    const rej = await s.harness.server.waitFor('shift.rejected', (m) => m.shiftId === s.msg.shiftId, 60_000);
    await s.harness.runner.supervisor.whenSettled(s.msg.shiftId);
    expect(acceptsOf(s.harness, s.msg.shiftId)).toHaveLength(1);
    expect(rej.reason).toBe('internal');
    expect(rej.detail).toBe('the scratch clone for the conflict could not be made: Error: boom');
    expect(t.events).not.toContain('agent');
    expect(s.adapter.inputs.length).toBe(0);
    expectCloneGone(s.requestDir);
    // the slot is free and nothing of the shift is kept
    expect(s.harness.runner.supervisor.hasShift(s.msg.shiftId)).toBe(false);
    expect(s.harness.runner.supervisor.activeAgentIds().has(s.msg.agent.agentId)).toBe(false);
    expect(existsSync(join(s.harness.dataDir, 'active-shifts', `${s.msg.shiftId}.json`))).toBe(false);
    expect(tmpDir).not.toBe('');
    expect(existsSync(join(tmpDir, 'shift-temp'))).toBe(false);
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `devops prepare: shift ${s.msg.shiftId} card TOY-1 conflict yes: scratch clone failed after \\d+ ms`,
      ),
    );
  }, 120_000);

  it('tamper detection at the end is unchanged: the branch stays, the clone goes', async () => {
    const s = await setup(async (input, ctl) => {
      const clone = join(input.cwd, 'clone');
      writeFileSync(join(clone, '.git', 'objects', 'info', 'alternates'), '/elsewhere\n');
      await report(ctl, 'Resolved: kept both headings');
    });
    const lines = logged(s.harness);
    await runToEnd(s.harness, s.msg);
    expect(rev(s.repo.clone, `refs/heads/${CARD}`)).toBe(s.head);
    expect(lines.join('\n')).toContain(
      `${CARD} was not moved: the scratch clone was tampered with: a objects/info/alternates appeared in its .git`,
    );
    expectCloneGone(s.requestDir);
  }, 120_000);
});

describe('GWP-159: refusals still come before any accept', () => {
  const refusedWith = async (harness: Harness, msg: Record<string, any>) => {
    harness.server.send('shift.start', msg);
    const rej = await harness.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId, 60_000);
    await harness.runner.supervisor.whenSettled(msg.shiftId);
    expect(acceptsOf(harness, msg.shiftId)).toEqual([]);
    expect(t.events).not.toContain('accepted');
    return rej;
  };

  it('a cancelled request', async () => {
    const make = vi.fn(makeScratchClone);
    const s = await setup(async () => undefined, { supervisorOverrides: { makeScratchClone: make } });
    (s.harness.runner as unknown as { cancelledRequests: Map<string, unknown> }).cancelledRequests.set(
      s.msg.devops.requestId,
      { attempt: 1, by: 'Pieter' },
    );
    const rej = await refusedWith(s.harness, s.msg);
    expect(rej.detail).toBe('cancelled by Pieter');
    expect(make).not.toHaveBeenCalled();
  }, 120_000);

  it('a request the DevOps gate refuses', async () => {
    const make = vi.fn(makeScratchClone);
    const s = await setup(async () => undefined, { supervisorOverrides: { makeScratchClone: make } });
    t.routeRefusal = 'no DevOps grant on this workstation';
    const rej = await refusedWith(s.harness, s.msg);
    expect(rej.detail).toBe('no DevOps grant on this workstation');
    expect(make).not.toHaveBeenCalled();
  }, 120_000);

  it('no free shift slot', async () => {
    const make = vi.fn(makeScratchClone);
    const s = await setup(async () => undefined, {
      supervisorOverrides: { makeScratchClone: make, shiftCap: () => ({ max: 0, source: 'runner_config' }) },
    });
    const rej = await refusedWith(s.harness, s.msg);
    expect(rej.reason).toBe('busy');
    expect(make).not.toHaveBeenCalled();
  }, 120_000);

  it('another shift of the same request is still preparing its clone', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = await setup(async (_input, ctl) => report(ctl, 'Failed: try again'), {
      supervisorOverrides: {
        makeScratchClone: async (o) => {
          await held;
          return makeScratchClone(o);
        },
      },
    });
    s.harness.server.send('shift.start', s.msg);
    await s.harness.server.waitFor('shift.accepted', (m) => m.shiftId === s.msg.shiftId, 30_000);
    const again = { ...s.msg, shiftId: (makeDevopsStart({}) as Record<string, any>).shiftId };
    s.harness.server.send('shift.start', again);
    const rej = await s.harness.server.waitFor('shift.rejected', (m) => m.shiftId === again.shiftId, 30_000);
    expect(rej.reason).toBe('busy');
    expect(String(rej.detail)).toMatch(
      /another shift of DevOps request \S+ is still running on this workstation/,
    );
    expect(acceptsOf(s.harness, again.shiftId)).toEqual([]);
    release();
    await s.harness.server.waitFor('shift.ended', (m) => m.shiftId === s.msg.shiftId, 90_000);
    await s.harness.runner.supervisor.whenSettled(s.msg.shiftId);
    expectCloneGone(s.requestDir);
  }, 120_000);

  it('an app identity that cannot be used', async () => {
    const make = vi.fn(makeScratchClone);
    const s = await setup(async () => undefined, { supervisorOverrides: { makeScratchClone: make } });
    t.identityRefusal = 'app_identity_failed: The app Guild Bot could not be used';
    const rej = await refusedWith(s.harness, s.msg);
    expect(rej.reason).toBe('internal');
    expect(rej.detail).toBe('app_identity_failed: The app Guild Bot could not be used');
    expect(make).not.toHaveBeenCalled();
  }, 120_000);

  it('no disk room for the clone', async () => {
    const make = vi.fn(makeScratchClone);
    const s = await setup(async () => undefined, {
      supervisorOverrides: { makeScratchClone: make, diskFree: () => 10 * 1024 * 1024 },
    });
    const rej = await refusedWith(s.harness, s.msg);
    expect(rej.reason).toBe('worktree_failed');
    expect(String(rej.detail)).toMatch(/^disk_full: a scratch clone for this conflict needs about /);
    expect(make).not.toHaveBeenCalled();
    expect(existsSync(join(s.requestDir, 'clone'))).toBe(false);
  }, 120_000);
});

describe('GWP-159: the start log lines', () => {
  const msg = {
    shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789ff',
    devops: { card: { ref: 'GWP-140' }, conflictCard: { ref: 'GWP-140', branch: 'b' } },
  } as unknown as Parameters<typeof devopsAcceptLine>[0];

  it('accept: shift id, card ref, conflict and whole ms', () => {
    expect(devopsAcceptLine(msg, 41.6)).toBe(
      'devops accept: shift 019e3f6a-7b1c-7a2d-8c3e-0123456789ff card GWP-140 conflict yes: accepted 42 ms after it was received',
    );
    expect(devopsAcceptLine({ shiftId: 's', devops: undefined } as typeof msg, 3)).toBe(
      'devops accept: shift s card - conflict no: accepted 3 ms after it was received',
    );
  });

  it('prepare: clone time, no clone, or a failed clone', () => {
    expect(devopsPrepareLine(msg, 52_001, 120)).toMatch(
      /scratch clone 52001 ms, card worktree snapshot 120 ms$/,
    );
    expect(devopsPrepareLine(msg, 'none', 8)).toMatch(/: scratch clone none, card worktree snapshot 8 ms$/);
    expect(devopsPrepareLine(msg, { failedAfterMs: 900 }, null)).toMatch(
      /: scratch clone failed after 900 ms$/,
    );
  });
});
