import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RepairRunPayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type AdaRepairHost, adaRepairCommand, adaRepairDeps } from '../src/devops/repair/ada.ts';
import { repairAuditFile } from '../src/devops/repair/audit.ts';
import { CEO_ALLOWED } from '../src/devops/repair/registry.ts';
import { runRepair } from '../src/devops/repair/service.ts';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { setTipStore, TipStore } from '../src/git/pushable-tips.ts';
import { MAINTENANCE_KINDS, MAINTENANCE_WORDS } from '../src/policy/maintenance.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const BRANCH = 'guildwise/gwp-1-card';
const ORG = '00000000-0000-4000-8000-0000000000aa';

function fixture(over: Partial<AdaRepairHost> = {}) {
  const repo = makeRepo();
  const root = tmp();
  const wtRoot = join(root, 'worktrees');
  const wt = join(wtRoot, 'GWP-abc', 'GWP-1');
  mkdirSync(dirname(wt), { recursive: true });
  sh(repo.clone, 'git', ['worktree', 'add', '-q', '-b', BRANCH, wt, 'main']);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const ledger = BranchLedger.forRoot(dataDir);
  ledger.record(repo.remoteNormalized, BRANCH, 'created');
  const tips = TipStore.forRoot(dataDir);
  setTipStore(tips);
  const audits: Record<string, unknown>[] = [];
  const host: AdaRepairHost = {
    dataDir,
    worktreesRoot: wtRoot,
    policyRoot: join(root, 'policy'),
    protectedBranches: [],
    ledger,
    anyCardShift: () => false,
    permitted: () => true,
    sendAudit: (e) => audits.push(e),
    ...over,
  };
  const payload = (action: string, params: Record<string, unknown> = {}): RepairRunPayload => ({
    repairRef: '00000000-0000-4000-8000-000000000001',
    orgId: ORG,
    requestId: '00000000-0000-4000-8000-000000000002',
    action,
    params,
    card: {
      ref: 'GWP-1',
      projectKey: 'GWP',
      branch: BRANCH,
      worktreePath: wt,
      remoteUrlNormalized: repo.remoteNormalized,
      workingBranch: 'development',
    },
    by: { kind: 'ceo', agentId: '00000000-0000-4000-8000-000000000003', name: 'Ada' },
    ground: 'stuck',
    why: 'no progress for 31 minutes',
  });
  const commit = (name: string): string => {
    writeFileSync(join(wt, name), `${name}\n`);
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-q', '-m', name]);
    return sh(wt, 'git', ['rev-parse', 'HEAD']);
  };
  const audit = () =>
    existsSync(repairAuditFile(dataDir))
      ? readFileSync(repairAuditFile(dataDir), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return { repo, wt, host, payload, commit, tips, audit, audits };
}

describe("Ada's repair (repair.run, caller ceo)", () => {
  it('the runner keeps its own list: only the four named repairs, and repair.ada is a maintenance kind', () => {
    expect([...CEO_ALLOWED].sort()).toEqual([
      'branch-restore',
      'remove-stale-lock',
      'undo',
      'worktree-reattach',
    ]);
    expect(MAINTENANCE_KINDS).toContain('repair.ada');
  });

  it("the owner's consent line of the maintenance permission names Ada's repairs", () => {
    const line = MAINTENANCE_WORDS.line('Acme');
    expect(line).toContain('lets your CEO run a named repair of a card branch or worktree');
    expect(line).toContain('only when DevOps is stuck, offline or itself the problem');
  });

  it('refuses an action outside her list (not_for_ada) and audits it', async () => {
    const f = fixture();
    for (const action of ['clean-stray-files', 'remove-empty-ref', 'list']) {
      const r = await adaRepairCommand(f.host, f.payload(action));
      expect(r.decision).toBe('refused');
      expect(r.refusal?.rule).toBe('not_for_ada');
    }
    expect(f.audit().map((a) => a.refusal?.rule)).toEqual(['not_for_ada', 'not_for_ada', 'not_for_ada']);
  });

  it('refuses with the fixed sentence when the per-computer permission is off', async () => {
    const f = fixture({ permitted: () => false });
    const r = await adaRepairCommand(f.host, f.payload('worktree-reattach'));
    expect(r.refusal?.rule).toBe('permission_off');
    expect(r.report).toContain('The maintenance permission is off on this computer, so Ada cannot run');
  });

  it('refuses while any shift of the card runs, a DevOps shift included', async () => {
    const f = fixture({ anyCardShift: (ref) => ref === 'GWP-1' });
    const r = await adaRepairCommand(f.host, f.payload('worktree-reattach'));
    expect(r.refusal?.rule).toBe('shift_holds_worktree');
  });

  it('runs branch-restore with a backup and an audit line naming Ada and the ground; undo of her own repair works', async () => {
    const f = fixture();
    const c1 = f.commit('design.txt');
    const c2 = f.commit('work.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, c2, 'shift-end');
    sh(f.wt, 'git', ['reset', '-q', '--hard', c1]);
    const r = await adaRepairCommand(f.host, f.payload('branch-restore', { to: c2.slice(0, 12) }));
    expect(r.decision, r.report).toBe('done');
    expect(r.backupPath).toBeTruthy();
    expect(sh(f.wt, 'git', ['rev-parse', BRANCH])).toBe(c2);
    const line = f.audit().at(-1);
    expect(line.by).toMatchObject({
      kind: 'ceo',
      name: 'Ada',
      ground: 'stuck',
      shiftId: `ceo:${f.payload('x').repairRef}`,
    });
    const sent = f.audits.at(-1) as { repair: { by?: unknown; ground?: unknown } };
    expect(sent.repair.by).toEqual({ kind: 'ceo', name: 'Ada' });
    expect(sent.repair.ground).toBe('stuck');
    const u = await adaRepairCommand(f.host, f.payload('undo', { id: r.id }));
    expect(u.decision, u.report).toBe('done');
    expect(sh(f.wt, 'git', ['rev-parse', BRANCH])).toBe(c1);
  });

  it('refuses undo of a DevOps repair (not her own)', async () => {
    const f = fixture();
    const c1 = f.commit('design.txt');
    const c2 = f.commit('work.txt');
    f.tips.record(f.repo.remoteNormalized, `refs/heads/${BRANCH}`, c2, 'shift-end');
    sh(f.wt, 'git', ['reset', '-q', '--hard', c1]);
    // the same repair, run by a DevOps shift
    const devopsDeps = {
      ...adaRepairDeps(f.host, f.payload('x')),
      caller: 'devops' as const,
      isDevops: true,
      by: { shiftId: 's-1' },
    };
    const d = await runRepair(devopsDeps, { action: 'branch-restore', params: { to: c2.slice(0, 12) } });
    expect(d.decision, d.report).toBe('done');
    const u = await adaRepairCommand(f.host, f.payload('undo', { id: d.id }));
    expect(u.refusal?.rule).toBe('not_own_repair');
  });

  it('the DevOps caller is unchanged: a non-DevOps caller without caller ceo is still refused not_devops', async () => {
    const f = fixture();
    const deps = { ...adaRepairDeps(f.host, f.payload('x')), caller: undefined, isDevops: false };
    const r = await runRepair(deps, { action: 'worktree-reattach', params: {} });
    expect(r.refusal?.rule).toBe('not_devops');
  });
});
