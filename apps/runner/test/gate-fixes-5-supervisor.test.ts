import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { uuidv7 } from '@aom/shared';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { type GrantContext, grantPrecheck } from '../src/box/folder-check.ts';
import { classifyCommand, type GuardConfig, grantFolder } from '../src/devops/guard.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { approve, defaultCliDeps } from '../src/policy/cli.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * gate-fixes-5 (F1b, S1, S2): the runner's own judgement of a boxed paths ask: the Always folder is the folder the write
 * needs (the mkdir target itself), the Desk gets it as `grantFolder`; a folder no click can open never reaches the Desk
 * (the same `grantPrecheck` as the box start); a folder above the ceiling raises the local step.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';

/** The ceiling root lives outside /tmp: the guard treats /tmp as the session's own folder. */
const roots: string[] = [];
function ceilingRoot(): string {
  const base = join(userInfo().homedir, '.cache', 'aom-runner-tests');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const d = mkdtempSync(join(base, 'gf5-root-'));
  chmodSync(d, 0o755);
  roots.push(d);
  return d;
}
afterAll(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

let ROOT = '';

/** What claude-code keeps in memory for an outer box (gate-fixes-5: with `pathGrant` and the grant context). */
const guardOf = (input: ShiftStartInput): GuardConfig => ({
  sessionRef: input.shiftId,
  kind: 'shift',
  deleteRoots: [],
  home: homedir(),
  protectedBranches: [],
  approvedCommands: input.devopsGuard?.approvedCommands ?? [],
  frozenBranches: [],
  access: input.devopsGuard?.access ?? { allowInstall: false, allowDocker: false, allowedPaths: [] },
  writeRoots: [input.sandbox.home, input.sandbox.scratch, input.sandbox.tmp, tmpdir(), '/tmp'],
  pathGrant: { roots: [ROOT], boxHome: '/box/home' },
});
const ctxOf = (): GrantContext => ({
  roots: [ROOT],
  nl: {
    home: homedir(),
    policyRoot: '/nonexistent/policy',
    worktrees: '/nonexistent/wt',
    runnerRoot: '/nonexistent/r',
  },
  avoid: [],
});

class GuardedBox extends ScriptedAdapter {
  boxMissing(): string | null {
    return null;
  }
  override async start(input: ShiftStartInput) {
    const s = await super.start(input);
    return input.devopsBox ? s : Object.assign(s, { guardConfig: guardOf(input), grantContext: ctxOf() });
  }
}

const askApproval = (ctl: Ctl, commands: string[], blockedBy?: string) =>
  ctl.post('/v1/report', {
    report: {
      kind: 'outcome',
      outcomeId: 'devops_approval',
      note: 'Needs approval',
      data: { action: 'write it', reason: 'needed', commands, ...(blockedBy ? { blockedBy } : {}) },
    },
  });

const done = (ctl: Ctl) =>
  ctl.post('/v1/report', {
    report: {
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'done',
      data: { summary: 'done', commands: [] },
    },
  });

/** One DevOps job: the box session leaves the box, the local yes runs it in the outer box, where `outside` runs. */
async function outsideRun(outside: (input: ShiftStartInput, ctl: Ctl) => Promise<void>) {
  const dir = tmp('aom-gf5-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  let calls = 0;
  const adapter = new GuardedBox(async (input, ctl) => {
    calls++;
    if (calls === 1) {
      await ctl.post('/v1/rpc', {
        method: 'devops.outside',
        params: { needs: 'write a folder', why: 'qa' },
      });
      await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
      return;
    }
    await outside(input, ctl);
  });
  h = await startHarness(
    {},
    {
      authority: new FileAuthority(store),
      policyDir: dir,
      approvalsPollMs: 50,
      adapters: new Map([['mock', adapter]]),
    },
  );
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
  const base = makeDevopsStart({
    summary: 'write a folder',
    agentId,
    access: { allowInstall: false, allowDocker: false, sudo: false, allowedPaths: [] },
  }) as Record<string, any>;
  const msg = { ...base, orgId: ORG } as Record<string, any>;
  h.server.send('shift.start', msg);
  const heldMsg = await h.server.waitFor('approvals.held', (m) =>
    m.items.some((i) => i.kind === 'devops.task'),
  );
  const item = heldMsg.items.find((i) => i.kind === 'devops.task');
  await approve({ ...defaultCliDeps(dir), ask: async () => 'yes', out: () => undefined }, item?.id as string);
  return { msg, harness: h };
}

const approvalReports = (hh: Harness, shiftId: string) =>
  hh.server
    .of('shift.report')
    .filter(
      (m) => m.shiftId === shiftId && (m.report as { outcomeId?: string }).outcomeId === 'devops_approval',
    )
    .map((m) => (m.report as { data: Record<string, unknown> }).data);

describe('gate-fixes-5: a boxed paths ask', () => {
  it('F1b: a mkdir gets the folder itself as the Always folder (not its parent) and the Desk gets grantFolder', async () => {
    ROOT = ceilingRoot();
    const cmd = `mkdir -p ${ROOT}/qa-extra && printf qa > ${ROOT}/qa-extra/note.txt`;
    const r = await outsideRun(async (_i, ctl) => {
      await askApproval(ctl, [cmd], 'allowedPaths');
    });
    await r.harness.server.waitFor(
      'shift.report',
      (m) =>
        m.shiftId === r.msg.shiftId && (m.report as { outcomeId?: string }).outcomeId === 'devops_approval',
      60_000,
    );
    const [d] = approvalReports(r.harness, r.msg.shiftId);
    expect(d?.blockedBy).toBe('allowedPaths');
    expect(d?.alwaysPath).toBe(`${ROOT}/qa-extra`);
    expect(d?.grantFolder).toBe(`${ROOT}/qa-extra`);
    expect(d?.alwaysRefusal).toBeUndefined();
  }, 120_000);

  it('S1: a folder the box would refuse (a .git component, ~, above the ceiling) never reaches the Desk; above the ceiling raises the local step', async () => {
    ROOT = ceilingRoot();
    const seen: Record<string, any> = {};
    const r = await outsideRun(async (_i, ctl) => {
      seen.git = await askApproval(ctl, [`printf x > ${ROOT}/r/.git/hooks/pre-commit`], 'allowedPaths');
      seen.tilde = await askApproval(
        ctl,
        ['mkdir -p ~/qa-extra && printf qa > ~/qa-extra/note.txt'],
        'allowedPaths',
      );
      seen.beyond = await askApproval(ctl, [`printf x > ${ROOT}-elsewhere/x`], 'allowedPaths');
      await done(ctl);
    });
    await r.harness.server.waitFor('shift.ended', (m) => m.shiftId === r.msg.shiftId, 60_000);
    for (const k of ['git', 'tilde', 'beyond']) expect(seen[k].json.accepted, k).toBe(false);
    expect(String(seen.git.json.message ?? seen.git.json.error)).toContain('.git');
    expect(String(seen.tilde.json.message ?? seen.tilde.json.error)).toContain('private box home');
    expect(String(seen.beyond.json.message ?? seen.beyond.json.error)).toContain('The most DevOps may get');
    expect(approvalReports(r.harness, r.msg.shiftId)).toEqual([]);
    const steps = r.harness.server
      .of('approvals.held')
      .flatMap((m) => m.steps ?? [])
      .filter((s) => s.kind === 'devops.ceiling');
    expect(steps.some((s) => String(s.summary).includes(`${ROOT}-elsewhere`))).toBe(true);
  }, 120_000);

  it('Rework 2 (B2): an in-box refusal the runner itself judges path_beyond_limit raises the local ceiling step; a forged one does not', async () => {
    ROOT = ceilingRoot();
    const entry = (shiftId: string, command: string) => ({
      method: 'devops.audit',
      params: {
        entries: [
          {
            at: new Date().toISOString(),
            sessionRef: shiftId,
            kind: 'shift',
            decision: 'refused',
            rule: 'path_beyond_limit',
            command,
            target: '/whatever',
          },
        ],
      },
    });
    const r = await outsideRun(async (input, ctl) => {
      // the guard refused a write above the ceiling; DevOps reports done without asking the Desk
      await ctl.post(
        '/v1/rpc',
        entry(input.shiftId, `mkdir -p ${ROOT}-beyond && printf x > ${ROOT}-beyond/x`),
      );
      // a forged record for a write the runner judges allowed (inside its own /tmp) raises nothing
      await ctl.post('/v1/rpc', entry(input.shiftId, 'printf x > /tmp/fine.txt'));
      await done(ctl);
    });
    await r.harness.server.waitFor('shift.ended', (m) => m.shiftId === r.msg.shiftId, 60_000);
    const steps = r.harness.server
      .of('approvals.held')
      .flatMap((m) => m.steps ?? [])
      .filter((s) => s.kind === 'devops.ceiling');
    expect(steps.some((s) => String(s.summary).includes(`${ROOT}-beyond`))).toBe(true);
    expect(steps.some((s) => String(s.summary).includes('/tmp'))).toBe(false);
  }, 120_000);

  it('Rework 2 (B1): a new request in the inner box gets the remembered Always folders (narrowed to the ceiling) to bind', async () => {
    ROOT = ceilingRoot();
    const dir = tmp('aom-gf5-policy-');
    const store = new PolicyStore(dir);
    store.write({ ...store.get(), setupDone: true });
    store.update((p) => ({ ...p, ceiling: { ...p.ceiling, mountRoots: [ROOT] } }));
    const adapter = new GuardedBox(async (_input, ctl) => {
      await done(ctl);
    });
    h = await startHarness(
      {},
      {
        authority: new FileAuthority(store),
        policyDir: dir,
        approvalsPollMs: 50,
        adapters: new Map([['mock', adapter]]),
      },
    );
    const agentId = uuidv7();
    store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
    const base = makeDevopsStart({
      summary: 'write the always folder',
      agentId,
      access: {
        allowInstall: false,
        allowDocker: false,
        sudo: false,
        allowedPaths: [`${ROOT}/always`, '/srv/beyond-the-ceiling'],
      },
    }) as Record<string, any>;
    const msg = { ...base, orgId: ORG } as Record<string, any>;
    h.server.send('shift.start', msg);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    const input = adapter.inputs[0];
    expect(input?.devopsBox).toBe(true);
    expect(input?.alwaysWriteFolders).toEqual([`${ROOT}/always`]);
    expect(input?.ceilingRoots).toEqual([ROOT]);
  }, 120_000);

  it('S1: the ask-time and the launch-time check are the same function (same verdict for the same folder)', () => {
    ROOT = ceilingRoot();
    const cfg = guardOf({
      shiftId: 's',
      sandbox: { home: '/h', scratch: '/s', tmp: '/t' },
      devopsGuard: { access: { allowInstall: false, allowDocker: false, allowedPaths: [] } },
    } as unknown as ShiftStartInput);
    for (const cmd of [`mkdir -p ${ROOT}/ok`, `printf x > ${ROOT}/a/.git/x`]) {
      const v = classifyCommand(cmd, cfg, '/s');
      const g = grantFolder(v.target as string, !!v.targetIsDir);
      expect(grantPrecheck(g, ctxOf()) === null).toBe(cmd.endsWith('/ok'));
    }
  });
});
