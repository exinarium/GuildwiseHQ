import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { uuidv7 } from '@aom/shared';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import type { GrantContext } from '../src/box/folder-check.ts';
import type { GuardConfig } from '../src/devops/guard.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { approve, defaultCliDeps } from '../src/policy/cli.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * gate-fixes-6 (F1b, S1): the runner's own judgement of a boxed paths ask: the Always folder is the folder the write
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
  const d = mkdtempSync(join(base, 'gf6-root-'));
  chmodSync(d, 0o755);
  roots.push(d);
  return d;
}
afterAll(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

let ROOT = '';
let GRANTED: string[] = [];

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
  writeRoots: [input.sandbox.home, input.sandbox.scratch, input.sandbox.tmp, tmpdir(), '/tmp', ...GRANTED],
  pathGrant: { roots: [ROOT], boxHome: '/box/home', granted: GRANTED },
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
    return input.devopsBox
      ? s
      : Object.assign(s, { guardConfig: guardOf(input), grantContext: ctxOf(), grantFolders: GRANTED });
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
async function outsideRun(outside: (input: ShiftStartInput, ctl: Ctl) => Promise<void>, approval?: string[]) {
  const dir = tmp('aom-gf6-policy-');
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
    ...(approval ? { approval: { action: 'write it', reason: 'r', commands: approval } } : {}),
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

describe('gate-fixes-6 U4: the runner answers asks about an opened folder', () => {
  const ask = (ctl: Ctl, commands: string[], blockedBy?: string) => askApproval(ctl, commands, blockedBy);
  const msgOf = (x: any) => String(x.json.message ?? x.json.error ?? '');

  it('re-asking the approved command, or a --switch paths ask the guard allows, gets "writable for this shift"; nothing is sent', async () => {
    ROOT = ceilingRoot();
    const F = `${ROOT}/qa-extra`;
    GRANTED = [F];
    const approved = `mkdir -p ${F} && printf qa > ${F}/note.txt`;
    const seen: Record<string, any> = {};
    const r = await outsideRun(
      async (_i, ctl) => {
        seen.repeat = await ask(ctl, [approved], 'allowedPaths');
        seen.suffixed = await ask(ctl, [`${approved}; echo exit=$?; cat ${F}/note.txt`], 'allowedPaths');
        seen.curl = await ask(ctl, [`curl -L -o ${ROOT}-elsewhere/x https://example.com/x`], 'allowedPaths');
        await done(ctl);
      },
      [approved],
    );
    await r.harness.server.waitFor('shift.ended', (m) => m.shiftId === r.msg.shiftId, 60_000);
    for (const k of ['repeat', 'suffixed', 'curl']) expect(seen[k].json.accepted, k).toBe(false);
    expect(msgOf(seen.repeat)).toContain(`already approved: ${F} is writable for this shift`);
    expect(msgOf(seen.repeat)).toContain('echo exit=$?');
    expect(msgOf(seen.suffixed)).toContain(`${F} is writable for this shift`);
    // S1: curl -o writes where the guard cannot see: never "writable"
    expect(msgOf(seen.curl)).toContain('the runner cannot tell where this writes');
    expect(msgOf(seen.curl)).not.toContain('is writable for this shift');
    expect(approvalReports(r.harness, r.msg.shiftId)).toEqual([]);
  }, 120_000);

  it('an ordinary approval (no --switch) for an allowed command still goes to the server', async () => {
    ROOT = ceilingRoot();
    const F = `${ROOT}/qa-extra`;
    GRANTED = [F];
    const r = await outsideRun(async (_i, ctl) => {
      await ask(ctl, [`printf x > ${F}/a.txt`]);
    });
    await r.harness.server.waitFor(
      'shift.report',
      (m) =>
        m.shiftId === r.msg.shiftId && (m.report as { outcomeId?: string }).outcomeId === 'devops_approval',
      60_000,
    );
    expect(approvalReports(r.harness, r.msg.shiftId)).toHaveLength(1);
  }, 120_000);
});
