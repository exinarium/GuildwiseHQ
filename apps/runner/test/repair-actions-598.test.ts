import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dropWorktreeHolder, holdWorktree, worktreeHolders } from '../src/adapters/sandbox-placeholders.ts';
import { repairAuditFile } from '../src/devops/repair/audit.ts';
import { readManifest } from '../src/devops/repair/backup.ts';
import { repairHolds, waitRepairDone } from '../src/devops/repair/busy.ts';
import { prepareInstallRunner } from '../src/devops/repair/install-runner.ts';
import { runRepair } from '../src/devops/repair/service.ts';
import type { RepairDeps, ShiftControl, StopEvidence } from '../src/devops/repair/types.ts';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { TipStore } from '../src/git/pushable-tips.ts';
import { CardBarrier } from '../src/shifts/card-barrier.ts';
import { PREP_STUCK_MS, STOP_GRACE_MS, shiftProcessPids, stopEvidenceOf } from '../src/shifts/shift-procs.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const BRANCH = 'guildwise/gwp-1-card';
const TSC = resolve(__dirname, '../../../node_modules/.bin/tsc');
const S = '0190a000-0000-7000-8000-000000000001';

function fixture(files: Record<string, string> = {}) {
  const repo = makeRepo();
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.clone, p)), { recursive: true });
    writeFileSync(join(repo.clone, p), c);
  }
  if (Object.keys(files).length) {
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-q', '-m', 'fixture']);
  }
  const root = tmp();
  const wtRoot = join(root, 'worktrees');
  const wt = join(wtRoot, 'GWP-abc', 'GWP-1');
  mkdirSync(dirname(wt), { recursive: true });
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'main']);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const ledger = BranchLedger.forRoot(dataDir);
  ledger.record(repo.remoteNormalized, BRANCH, 'created');
  const deps: RepairDeps = {
    dataDir,
    worktreesRoot: wtRoot,
    card: {
      ref: 'GWP-1',
      projectKey: 'GWP',
      branch: BRANCH,
      worktreePath: wt,
      remoteUrlNormalized: repo.remoteNormalized,
      workingBranch: 'main',
    },
    by: { shiftId: 'shift-devops-1', agentId: 'agent-1' },
    orgId: 'org-1',
    isDevops: true,
    guard: { home: join(root, 'home') },
    privateRoots: [join(root, 'private')],
    protectedBranches: [],
    ledger,
    tips: TipStore.forRoot(dataDir),
  };
  const audit = () =>
    existsSync(repairAuditFile(dataDir))
      ? readFileSync(repairAuditFile(dataDir), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const status = () => sh(wt, 'git', ['status', '--porcelain', '--untracked-files=all']);
  return { repo, root, wt, dataDir, deps, audit, status };
}

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** A fake shift control: `S` is stopped unless `live` says otherwise. */
function control(o: { live?: boolean; cardRef?: string; kind?: string } = {}) {
  const cleared: string[] = [];
  const ev = (): StopEvidence =>
    o.live
      ? { stopped: false, why: `shift ${S} is still running (pids 4242)` }
      : {
          stopped: true,
          cardRef: o.cardRef ?? 'GWP-1',
          kind: o.kind ?? 'card',
          projectKey: 'GWP',
          leftovers: ['active entry', 'worktree hold'],
          record: { shiftId: S },
        };
  const c: ShiftControl = {
    stoppedShifts: () => (o.live || cleared.length ? [] : [S]),
    stopEvidence: ev,
    clearStopped: (id) => {
      const e = ev();
      if (!e.stopped) return { running: e.why };
      cleared.push(id);
      dropWorktreeHolder(id);
      return { cleared: ['active entry', 'worktree hold'] };
    },
  };
  return { c, cleared };
}

describe('shift liveness and the stop rule', () => {
  const procs = [
    { pid: 10, ppid: 1 },
    { pid: 11, ppid: 10 },
    { pid: 12, ppid: 11 },
    { pid: 20, ppid: 1 },
  ];
  it('finds the processes of a shift by AOM_SHIFT_ID or its env folder, with their descendants', () => {
    const env = (pid: number) =>
      pid === 10
        ? [`AOM_SHIFT_ID=${S}`]
        : pid === 20
          ? ['AOM_SHIFT_ENV_FILE=/data/session-env/x.1/env.json']
          : [];
    expect(shiftProcessPids(S, undefined, procs, env)).toEqual([10, 11, 12]);
    expect(shiftProcessPids('other', '/data/session-env/x.1', procs, env)).toEqual([20]);
    expect(shiftProcessPids('other', undefined, procs, env)).toEqual([]);
  });

  const facts = {
    shiftId: S,
    kind: 'card',
    cardRef: 'GWP-1',
    inActive: true,
    hasSession: true,
    reportPending: false,
    delegates: 0,
    leftovers: ['active entry'],
    record: {},
  };
  it('counts a shift as running while a process lives, inside the grace period, with a report in flight, or without /proc', () => {
    const now = 10_000_000;
    expect(stopEvidenceOf({ ...facts, streamEndedAt: now - STOP_GRACE_MS - 1 }, [], now).stopped).toBe(true);
    const live = stopEvidenceOf({ ...facts, streamEndedAt: 0 }, [4242], now);
    expect(live).toMatchObject({ stopped: false, why: expect.stringContaining('4242') });
    expect(stopEvidenceOf({ ...facts, streamEndedAt: now - 40_000 }, [], now)).toMatchObject({
      stopped: false,
      why: expect.stringContaining('wait 80 s'),
    });
    expect(stopEvidenceOf({ ...facts }, [], now).stopped).toBe(false); // the session has not ended
    expect(stopEvidenceOf({ ...facts, streamEndedAt: 0, reportPending: true }, [], now)).toMatchObject({
      stopped: false,
      why: expect.stringContaining('report'),
    });
    expect(stopEvidenceOf({ ...facts, streamEndedAt: 0, delegates: 1 }, [], now).stopped).toBe(false);
    expect(stopEvidenceOf({ ...facts, streamEndedAt: 0 }, null, now).stopped).toBe(false);
  });

  it('counts a shift stuck in preparation as stopped only after the preparation limit; a bare record needs no grace', () => {
    const now = 100_000_000;
    const prep = { ...facts, hasSession: false };
    expect(stopEvidenceOf({ ...prep, startedAt: now - 60_000 }, [], now).stopped).toBe(false);
    expect(stopEvidenceOf({ ...prep, startedAt: now - PREP_STUCK_MS - 1 }, [], now).stopped).toBe(true);
    expect(stopEvidenceOf({ ...facts, inActive: false, hasSession: false }, [], now).stopped).toBe(true);
  });
});

describe('leaked holds', () => {
  it('drops a stopped shift from every worktree and from the card barrier', async () => {
    const a = tmp();
    holdWorktree(a, S);
    const keep = holdWorktree(a, 'other');
    expect(dropWorktreeHolder(S)).toEqual([resolve(a)]);
    expect(worktreeHolders(a)).toEqual(['other']);
    keep();
    const b = new CardBarrier();
    b.hold('k', S);
    b.hold('k', 'next');
    expect(b.drop(S)).toBe(1);
    expect(b.holders('k')).toEqual(['next']);
  });

  it('a shift start waits while a repair holds its worktree, and gives up at the limit', async () => {
    const wt = tmp();
    const release = holdWorktree(wt, 'runner:repair:abc');
    expect(repairHolds(wt)).toBe(true);
    expect(await waitRepairDone(wt, 30, 5)).toBe(false);
    setTimeout(release, 20);
    expect(await waitRepairDone(wt, 2_000, 5)).toBe(true);
    expect(repairHolds(wt)).toBe(false);
  });
});

describe('repair: clear-stopped-shift', () => {
  it('clears a stopped shift despite its own leftover hold, audits, keeps the evidence, and cannot be undone', async () => {
    const f = fixture();
    const { c, cleared } = control();
    const release = holdWorktree(f.wt, S);
    try {
      const before = f.status();
      const r = await runRepair({ ...f.deps, shifts: c }, { action: 'clear-stopped-shift', params: {} });
      expect(r.decision).toBe('done');
      expect(cleared).toEqual([S]);
      expect(worktreeHolders(f.wt)).not.toContain(S);
      expect(r.report).toContain('cleared stopped shift');
      expect(r.report).not.toContain('Undo:');
      expect(f.status()).toBe(before);
      expect(existsSync(join(f.dataDir, 'repairs', r.id, 'shift.json'))).toBe(true);
      const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
      expect(u.decision).toBe('refused');
      expect(u.refusal?.rule).toBe('cannot_undo');
      expect(f.audit().map((a) => a.action)).toEqual(['clear-stopped-shift', 'undo']);
    } finally {
      release();
    }
  });

  it('is refused for a shift whose process is still alive, and changes nothing', async () => {
    const f = fixture();
    const { c, cleared } = control({ live: true });
    const r = await runRepair(
      { ...f.deps, shifts: c },
      { action: 'clear-stopped-shift', params: { shift: S } },
    );
    expect(r.decision).toBe('refused');
    expect(r.refusal?.rule).toBe('shift_running');
    expect(cleared).toEqual([]);
  });

  it("is refused for another card's shift, a non-card shift, and while another shift holds the folder", async () => {
    const f = fixture();
    const other = await runRepair(
      { ...f.deps, shifts: control({ cardRef: 'GWP-2' }).c },
      { action: 'clear-stopped-shift', params: { shift: S } },
    );
    expect(other.refusal?.rule).toBe('other_project');
    const ceo = await runRepair(
      { ...f.deps, shifts: control({ kind: 'ceo' }).c },
      { action: 'clear-stopped-shift', params: { shift: S } },
    );
    expect(ceo.refusal?.rule).toBe('not_card_shift');
    const release = holdWorktree(f.wt, 'shift-builder-9');
    try {
      const busy = await runRepair(
        { ...f.deps, shifts: control().c },
        { action: 'clear-stopped-shift', params: { shift: S } },
      );
      expect(busy.refusal?.rule).toBe('shift_holds_worktree');
    } finally {
      release();
    }
  });
});

describe('repair: restart-check', () => {
  const checks = [
    {
      name: 'typecheck',
      kind: 'check' as const,
      suite: { name: 'typecheck', cmd: ['tsc'], cwd: '.', timeoutMin: 5 },
    },
    { name: 'assistant pack', kind: 'pack' as const },
  ];

  it('refuses an unknown check and names the valid ones', async () => {
    const f = fixture();
    const deps = { ...f.deps, card: { ...f.deps.card!, repairChecks: checks } } as RepairDeps;
    const r = await runRepair(
      {
        ...deps,
        shifts: {
          ...control().c,
          runRepairCheck: async () => ({ status: 'passed', summary: '', durationMs: 1 }),
        },
      },
      { action: 'restart-check', params: { check: 'rm -rf /' } },
    );
    expect(r.refusal?.rule).toBe('unknown_check');
    expect(r.refusal?.text).toContain('typecheck');
    const none = await runRepair(f.deps, { action: 'restart-check', params: { check: 'typecheck' } });
    expect(none.refusal?.rule).toBe('unknown_check');
  });

  it('re-runs a failing check, reports the new result as done, restores what it wrote, and cannot be undone', async () => {
    const f = fixture();
    const seen: string[] = [];
    const shifts: ShiftControl = {
      ...control().c,
      runRepairCheck: async (i) => {
        seen.push(`${i.check.name}@${i.headSha.slice(0, 8)}`);
        writeFileSync(join(i.worktree, 'README.md'), 'changed by the check\n');
        writeFileSync(join(i.worktree, 'tsbuildinfo.out'), 'x');
        return { status: 'failed', summary: 'src/a.ts(1,1): error TS2322', durationMs: 4200 };
      },
    };
    const before = f.status();
    const deps = { ...f.deps, card: { ...f.deps.card!, repairChecks: checks }, shifts } as RepairDeps;
    const r = await runRepair(deps, { action: 'restart-check', params: { check: 'TypeCheck' } });
    expect(r.decision).toBe('done');
    expect(seen).toHaveLength(1);
    expect(r.report).toContain('failed');
    expect(r.report).toContain('TS2322');
    expect(r.report).toContain('not build evidence');
    expect(f.status()).toBe(before);
    const report = readManifest(f.dataDir, r.id)?.extra?.report as { restored: string[] } | undefined;
    expect(report).toBeDefined();
    expect([...(report?.restored ?? [])].sort()).toEqual(['README.md', 'tsbuildinfo.out']);
    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.refusal?.rule).toBe('cannot_undo');
  });

  it('is refused while a shift works in the folder', async () => {
    const f = fixture();
    const deps = {
      ...f.deps,
      card: { ...f.deps.card!, repairChecks: checks },
      shifts: {
        ...control().c,
        runRepairCheck: async () => ({ status: 'passed' as const, summary: '', durationMs: 1 }),
      },
    } as RepairDeps;
    const release = holdWorktree(f.wt, 'shift-builder-9');
    try {
      const r = await runRepair(deps, { action: 'restart-check', params: { check: 'typecheck' } });
      expect(r.refusal?.rule).toBe('shift_holds_worktree');
    } finally {
      release();
    }
  });
});

/** The GWP-581 case: a stray nested copy of a package declares the same class again, and the typecheck fails. */
const DUP = 'export declare class Box { private v: string; }\n';
const GWP581 = {
  '.gitignore': 'node_modules\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'package.json': '{ "name": "root", "private": true }\n',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      moduleResolution: 'node',
      module: 'commonjs',
      target: 'es2020',
      types: [],
    },
    include: ['src', 'packages/a/src'],
  }),
  'src/make.ts': "import { Box } from 'dup';\nexport const b: Box = new Box();\n",
  'packages/a/src/x.ts':
    "import { Box } from 'dup';\nimport { b } from '../../../src/make';\nexport const c: Box = b;\n",
};

function dupInstall(wt: string, stray: boolean) {
  for (const d of ['node_modules/dup', ...(stray ? ['packages/a/node_modules/dup'] : [])]) {
    mkdirSync(join(wt, d), { recursive: true });
    writeFileSync(join(wt, d, 'index.d.ts'), DUP);
    writeFileSync(join(wt, d, 'package.json'), '{ "name": "dup", "types": "index.d.ts" }\n');
  }
}

const typecheck = (wt: string) => spawnSync(TSC, ['-p', 'tsconfig.json'], { cwd: wt, encoding: 'utf8' });

describe('repair: reinstall-packages (GWP-581)', () => {
  it('moves the stray copy aside, reinstalls from the unchanged lockfile, the typecheck passes, and undo puts it back', async () => {
    const f = fixture(GWP581);
    dupInstall(f.wt, true);
    writeFileSync(join(f.wt, 'packages/a/node_modules/dup/marker'), 'old');
    const bad = typecheck(f.wt);
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).toContain('TS2322');
    const lock = sha(join(f.wt, 'pnpm-lock.yaml'));
    const status = f.status();
    const calls: string[][] = [];
    const deps: RepairDeps = {
      ...f.deps,
      install: async ({ worktree, steps }) => {
        calls.push(steps[0]!.args);
        dupInstall(worktree, false); // what the lockfile installs: the root copy only
        return [{ label: 'pnpm install', ok: true, ms: 5, output: '' }];
      },
    };
    const r = await runRepair(deps, { action: 'reinstall-packages', params: {} });
    expect(r.decision).toBe('done');
    expect(calls).toEqual([['install', '--frozen-lockfile', '--offline']]);
    expect(typecheck(f.wt).status).toBe(0);
    expect(sha(join(f.wt, 'pnpm-lock.yaml'))).toBe(lock);
    expect(f.status()).toBe(status);
    expect(r.report).toContain('packages/a/node_modules (stray, not recreated)');
    expect(
      existsSync(join(f.dataDir, 'repair-installs', r.id, 'moved', 'packages/a/node_modules/dup/marker')),
    ).toBe(true);
    expect(f.audit().map((a) => a.action)).toEqual(['reinstall-packages']);

    const u = await runRepair(f.deps, { action: 'undo', params: { id: r.id } });
    expect(u.decision).toBe('done');
    expect(readFileSync(join(f.wt, 'packages/a/node_modules/dup/marker'), 'utf8')).toBe('old');
  });

  it('rolls back a failed install: every folder is back and the action fails', async () => {
    const f = fixture(GWP581);
    dupInstall(f.wt, true);
    const r = await runRepair(
      {
        ...f.deps,
        install: async () => [
          { label: 'pnpm install', ok: false, ms: 1, output: 'ERR_PNPM_NO_OFFLINE_TARBALL dup' },
        ],
      },
      { action: 'reinstall-packages', params: {} },
    );
    expect(r.decision).not.toBe('done');
    expect(r.report).not.toContain('--online');
    expect(r.report).toContain('aom devops install');
    expect(existsSync(join(f.wt, 'packages/a/node_modules/dup/index.d.ts'))).toBe(true);
    expect(existsSync(join(f.wt, 'node_modules/dup/index.d.ts'))).toBe(true);
  });

  it('refuses --online before any backup: nothing moved, the installer never runs', async () => {
    const f = fixture(GWP581);
    dupInstall(f.wt, true);
    let ran = 0;
    const r = await runRepair(
      {
        ...f.deps,
        install: async () => {
          ran++;
          return [{ label: 'x', ok: true, ms: 1, output: '' }];
        },
      },
      { action: 'reinstall-packages', params: { online: true } },
    );
    expect(r.decision).toBe('refused');
    expect(r.refusal?.rule).toBe('online_install');
    expect(r.refusal?.text).toContain('aom devops install');
    expect(ran).toBe(0);
    expect(existsSync(join(f.wt, 'packages/a/node_modules/dup/index.d.ts'))).toBe(true);
    expect(
      existsSync(join(f.dataDir, 'repair-installs')) ? readdirSync(join(f.dataDir, 'repair-installs')) : [],
    ).toEqual([]);
  });

  it('refuses an uncommitted lockfile and another install in the folder, and while a shift works there', async () => {
    const f = fixture(GWP581);
    const install = async () => [{ label: 'x', ok: true, ms: 1, output: '' }];
    writeFileSync(join(f.wt, 'pnpm-lock.yaml'), "lockfileVersion: '9.1'\n");
    const dirty = await runRepair({ ...f.deps, install }, { action: 'reinstall-packages', params: {} });
    expect(dirty.refusal?.rule).toBe('lockfile_changed');
    sh(f.wt, 'git', ['checkout', '--', 'pnpm-lock.yaml']);
    const busy = await runRepair(
      { ...f.deps, install, shifts: { ...control().c, installRunning: () => true } },
      { action: 'reinstall-packages', params: {} },
    );
    expect(busy.refusal?.rule).toBe('install_running');
    const release = holdWorktree(f.wt, 'shift-builder-9');
    try {
      const held = await runRepair({ ...f.deps, install }, { action: 'reinstall-packages', params: {} });
      expect(held.refusal?.rule).toBe('shift_holds_worktree');
    } finally {
      release();
    }
  });

  it("refuses another project's repository and a secret path", async () => {
    const f = fixture(GWP581);
    const install = async () => [{ label: 'x', ok: true, ms: 1, output: '' }];
    const other = await runRepair(
      { ...f.deps, install, card: { ...f.deps.card!, projectKey: 'OTH' } },
      { action: 'reinstall-packages', params: {} },
    );
    expect(other.refusal?.rule).toBe('other_project');
    const secret = await runRepair(
      { ...f.deps, install, guard: { home: f.deps.guard.home, secretRoots: [dirname(dirname(f.wt))] } },
      { action: 'reinstall-packages', params: {} },
    );
    expect(secret.refusal?.rule).toBe('secret_path');
  });
});

describe('repair: reinstall-packages, submodules and a runner stopped in the middle', () => {
  it('reinstalls a filled submodule with its own lockfile too, each lockfile unchanged', async () => {
    const f = fixture(GWP581);
    const lib = join(f.root, 'lib-src');
    mkdirSync(lib, { recursive: true });
    sh(f.root, 'git', ['init', '-q', '-b', 'main', lib]);
    writeFileSync(join(lib, '.gitignore'), 'node_modules\n');
    writeFileSync(join(lib, 'package.json'), '{ "name": "lib", "private": true }\n');
    writeFileSync(join(lib, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');
    sh(lib, 'git', ['add', '-A']);
    sh(lib, 'git', ['commit', '-q', '-m', 'lib']);
    sh(f.wt, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib']);
    sh(f.wt, 'git', ['commit', '-q', '-m', 'add lib']);
    dupInstall(f.wt, false);
    mkdirSync(join(f.wt, 'lib/node_modules/old'), { recursive: true });
    const libLock = sha(join(f.wt, 'lib/package-lock.json'));
    const seen: Array<{ dir: string; tool: string; args: string[] }> = [];
    const r = await runRepair(
      {
        ...f.deps,
        install: async ({ worktree, steps }) => {
          for (const st of steps) {
            seen.push(st);
            mkdirSync(join(worktree, st.dir, 'node_modules'), { recursive: true });
          }
          return steps.map((st) => ({ label: `${st.dir}: ${st.tool}`, ok: true, ms: 1, output: '' }));
        },
      },
      { action: 'reinstall-packages', params: {} },
    );
    expect(r.decision).toBe('done');
    expect(seen).toEqual([
      { dir: '.', tool: 'pnpm', args: ['install', '--frozen-lockfile', '--offline'] },
      { dir: 'lib', tool: 'npm', args: ['ci', '--offline'] },
    ]);
    expect(sha(join(f.wt, 'lib/package-lock.json'))).toBe(libLock);
    expect(existsSync(join(f.wt, 'lib/node_modules'))).toBe(true);
    expect(existsSync(join(f.wt, 'lib/node_modules/old'))).toBe(false);
  });

  it('refuses a submodule lockfile with uncommitted changes before anything moves', async () => {
    const f = fixture(GWP581);
    const lib = join(f.root, 'lib-src');
    mkdirSync(lib, { recursive: true });
    sh(f.root, 'git', ['init', '-q', '-b', 'main', lib]);
    writeFileSync(join(lib, 'package.json'), '{ "name": "lib" }\n');
    writeFileSync(join(lib, 'yarn.lock'), '# yarn\n');
    sh(lib, 'git', ['add', '-A']);
    sh(lib, 'git', ['commit', '-q', '-m', 'lib']);
    sh(f.wt, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib']);
    sh(f.wt, 'git', ['commit', '-q', '-m', 'add lib']);
    writeFileSync(join(f.wt, 'lib/yarn.lock'), '# changed\n');
    dupInstall(f.wt, false);
    const r = await runRepair(
      { ...f.deps, install: async () => [{ label: 'x', ok: true, ms: 1, output: '' }] },
      { action: 'reinstall-packages', params: {} },
    );
    expect(r.refusal?.rule).toBe('lockfile_changed');
    expect(r.refusal?.text).toContain('lib/yarn.lock');
    expect(existsSync(join(f.wt, 'node_modules/dup/index.d.ts'))).toBe(true);
  });

  it('a reinstall the runner stopped in the middle stays marked, and undo puts the old folders back', async () => {
    const f = fixture(GWP581);
    dupInstall(f.wt, true);
    writeFileSync(join(f.wt, 'packages/a/node_modules/dup/marker'), 'old');
    let id = '';
    let half: () => void = () => {};
    const halfDone = new Promise<void>((r) => {
      half = r;
    });
    // the install makes half a tree and never ends: the runner "stops" here
    void runRepair(
      {
        ...f.deps,
        install: async ({ worktree }) => {
          mkdirSync(join(worktree, 'node_modules/partial'), { recursive: true });
          half();
          return new Promise(() => {});
        },
      },
      { action: 'reinstall-packages', params: {} },
      {
        onStarted: (i) => {
          id = i;
        },
      },
    );
    await halfDone;
    expect(readManifest(f.dataDir, id)?.running).toBe(true);
    expect(readManifest(f.dataDir, id)?.after).toBeUndefined();
    // a restarted runner holds nothing and knows no job of that id
    for (const h of worktreeHolders(f.wt)) dropWorktreeHolder(h);
    const u = await runRepair(f.deps, { action: 'undo', params: { id } });
    expect(u.decision).toBe('done');
    expect(u.report).toContain('cut short');
    expect(readFileSync(join(f.wt, 'packages/a/node_modules/dup/marker'), 'utf8')).toBe('old');
    expect(existsSync(join(f.wt, 'node_modules/dup/index.d.ts'))).toBe(true);
    expect(existsSync(join(f.wt, 'node_modules/partial'))).toBe(false);
    expect(readManifest(f.dataDir, id)?.running).toBeUndefined();
    const again = await runRepair(f.deps, { action: 'undo', params: { id } });
    expect(again.refusal?.rule).toBe('already_undone');
  });

  it('refuses a second repair in the folder while a long reinstall is still installing, and allows it after', async () => {
    const f = fixture(GWP581);
    dupInstall(f.wt, true);
    let half: () => void = () => {};
    const halfDone = new Promise<void>((r) => {
      half = r;
    });
    let finish: () => void = () => {};
    const finished = new Promise<void>((r) => {
      finish = r;
    });
    let id = '';
    let second = 0;
    const first = runRepair(
      {
        ...f.deps,
        install: async ({ worktree }) => {
          mkdirSync(join(worktree, 'node_modules/partial'), { recursive: true });
          half();
          await finished;
          dupInstall(worktree, false);
          return [{ label: 'pnpm install', ok: true, ms: 5, output: '' }];
        },
      },
      { action: 'reinstall-packages', params: {} },
      {
        onStarted: (i) => {
          id = i;
        },
      },
    );
    await halfDone;
    // the long repair now holds only the worktree, not the clone lock
    expect(repairHolds(f.wt)).toBe(true);
    const install = async () => {
      second++;
      return [{ label: 'x', ok: true, ms: 1, output: '' }];
    };
    const again = await runRepair({ ...f.deps, install }, { action: 'reinstall-packages', params: {} });
    expect(again.decision).toBe('refused');
    expect(again.refusal?.rule).toBe('repair_running');
    expect(second).toBe(0);
    // the half-written tree was not moved into another backup
    expect(existsSync(join(f.wt, 'node_modules/partial'))).toBe(true);
    const clean = await runRepair(f.deps, { action: 'clean-stray-files', params: {} });
    expect(clean.refusal?.rule).toBe('repair_running');
    const undo = await runRepair(f.deps, { action: 'undo', params: { id } });
    expect(undo.decision).toBe('refused');
    finish();
    const r = await first;
    expect(r.decision).toBe('done');
    expect(repairHolds(f.wt)).toBe(false);
    const later = await runRepair({ ...f.deps, install }, { action: 'reinstall-packages', params: {} });
    expect(later.decision).toBe('done');
    expect(second).toBe(1);
  });

  it('a finished reinstall carries no running mark, and a rolled-back one is not undoable', async () => {
    const f = fixture(GWP581);
    dupInstall(f.wt, false);
    const ok = await runRepair(
      { ...f.deps, install: async () => [{ label: 'x', ok: true, ms: 1, output: '' }] },
      { action: 'reinstall-packages', params: {} },
    );
    expect(ok.decision).toBe('done');
    expect(readManifest(f.dataDir, ok.id)?.running).toBeUndefined();
    dupInstall(f.wt, false);
    const bad = await runRepair(
      { ...f.deps, install: async () => [{ label: 'x', ok: false, ms: 1, output: 'boom' }] },
      { action: 'reinstall-packages', params: {} },
    );
    expect(bad.decision).toBe('failed_rolled_back');
    expect(readManifest(f.dataDir, bad.id)?.running).toBeUndefined();
    const u = await runRepair(f.deps, { action: 'undo', params: { id: bad.id } });
    expect(u.refusal?.rule).toBe('not_undoable');
  });
});

describe('the reinstall install runner', () => {
  it('runs exactly the frozen step through the preparation and reports a failure with its detail', async () => {
    const seen: unknown[] = [];
    const run = prepareInstallRunner({
      launch: async () => {
        throw new Error('unused');
      },
      platform: 'linux',
      trustLockfile: true,
      budgetMs: 1000,
      prepare: async (i) => {
        const stacks = i.stacks?.(i.worktree) ?? [];
        seen.push({ projectPath: i.projectPath, steps: stacks[0]?.steps });
        return { ok: true, steps: [{ name: stacks[0]!.steps[0]!.name, status: 'done', ms: 1 }] };
      },
    });
    const out = await run({
      worktree: '/w',
      steps: [{ dir: 'core', tool: 'pnpm', args: ['install', '--frozen-lockfile', '--offline'] }],
      signal: new AbortController().signal,
    });
    expect(out[0]?.ok).toBe(true);
    expect(seen).toEqual([
      {
        projectPath: 'core',
        steps: [
          {
            name: 'core: pnpm install --frozen-lockfile --offline',
            cmd: 'pnpm',
            args: ['install', '--frozen-lockfile', '--offline'],
          },
        ],
      },
    ]);
  });
});
