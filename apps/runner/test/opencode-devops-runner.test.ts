import { devopsWorkProblem, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { OUTSIDE_HINT } from '../src/devops/requests.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * GWP-443/519: the runner's wiring for a DevOps engineer on opencode. With the guard shell (GWP-518) approved work runs in the
 * outer box, without Docker or the tool-folder write (opencode's outer box has neither yet). Where the guard shell cannot run
 * on this computer, work outside the box is refused naming the approval ceiling, before anything is held, and the box session
 * is never told the owner will be asked.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
const NO_GUARD = 'no bash on this computer that the guard shell can cover';
const OUTER = devopsWorkProblem('opencode', 'local/qwen', 'outer', { guardShellMissing: NO_GUARD }) as string;
const LACKS = { docker: "opencode's outer box has no Docker gatekeeper yet", toolWrite: 'no tool write yet' };

/** A scripted opencode adapter that builds the box; its guard shell probe answers `guardShell` (null: it runs here). */
class BoxScripted extends ScriptedAdapter {
  guardShell: string | null = NO_GUARD;
  boxMissing(): string | null {
    return null;
  }
  guardShellMissing(): string | null {
    return this.guardShell;
  }
  outerBoxLacks(): { docker?: string; toolWrite?: string } {
    return LACKS;
  }
}

async function opencodeRunner(
  script: (input: ShiftStartInput, ctl: Ctl) => Promise<unknown>,
  guardShell: string | null = NO_GUARD,
) {
  const dir = tmp('aom-oc-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  const adapter = new BoxScripted(script);
  adapter.guardShell = guardShell;
  h = await startHarness(
    {},
    {
      authority: new FileAuthority(store),
      policyDir: dir,
      approvalsPollMs: 50,
      adapters: new Map([['opencode', adapter]]),
    },
  );
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
  return { dir, store, adapter, harness: h, agentId };
}

function opencodeMsg(agentId: string, summary = 'start the app') {
  const base = makeDevopsStart({ summary, agentId }) as Record<string, any>;
  return {
    ...base,
    orgId: ORG,
    agent: { ...base.agent, runtime: 'opencode', model: 'local/qwen' },
  } as Record<string, any>;
}

const done = (ctl: Ctl) =>
  ctl.post('/v1/report', {
    report: {
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'done',
      data: { summary: 'Not done: docker is outside the box', commands: [] },
    },
  });

const noHolds = (env: { harness: Harness; dir: string }) => {
  expect(env.harness.server.of('approvals.held').every((m) => m.items.length === 0)).toBe(true);
  expect(new HeldStore(env.dir).list().filter((r) => r.state === 'held')).toEqual([]);
};

describe('GWP-443/519: DevOps on opencode in the runner, where the guard shell cannot run', () => {
  it('names the approval ceiling and the reason for work outside the box', () => {
    expect(OUTER).toContain('approval ceiling');
    expect(OUTER).toContain(NO_GUARD);
    expect(devopsWorkProblem('opencode', 'local/qwen', 'outer')).toBeNull();
  });

  it('aom devops-outside in the box is refused with the guarantee; the session goes on, nothing is held', async () => {
    const seen: Record<string, any> = {};
    const env = await opencodeRunner(async (_input, ctl) => {
      seen.outside = await ctl.post('/v1/rpc', {
        method: 'devops.outside',
        params: { needs: 'docker', why: 'the app runs in docker compose' },
      });
      seen.push = await ctl.post('/v1/rpc', {
        method: 'git.push',
        params: { repo: '/x', refspecs: ['main'] },
      });
      // still running: the report is accepted
      seen.done = await done(ctl);
    });
    const msg = opencodeMsg(env.agentId);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(env.adapter.inputs).toHaveLength(1);
    expect(env.adapter.inputs[0]?.devopsBox).toBe(true);
    expect(seen.outside.json.ok).toBe(false);
    expect(seen.outside.json.error).toContain(OUTER);
    expect(seen.outside.json.error).toContain('aom devops-done');
    expect(seen.outside.json.error).not.toContain('owner is asked');
    expect(seen.push.json.ok).toBe(false);
    expect(seen.push.json.error).toContain(OUTER);
    expect(seen.push.json.error).not.toContain(OUTSIDE_HINT);
    expect(seen.done.json.accepted).toBe(true);
    // the box note never offers the way out the runtime would refuse
    expect(env.adapter.instructions[0]).toContain('You work inside the safety box');
    expect(env.adapter.instructions[0]).not.toContain(OUTSIDE_HINT);
    expect(env.adapter.instructions[0]).toContain('This request cannot leave the box');
    noHolds(env);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
  }, 90_000);

  it('M1: an approval asked from the box names the problem, never the outside path', async () => {
    const seen: Record<string, any> = {};
    const env = await opencodeRunner(async (_input, ctl) => {
      seen.approval = await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'devops_approval', note: 'n', data: { action: 'run docker' } },
      });
      await done(ctl);
    });
    const msg = opencodeMsg(env.agentId);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    const text = JSON.stringify(seen.approval.json);
    expect(text).toContain('an approval is not asked from here');
    expect(text).toContain(NO_GUARD);
    expect(text).not.toContain('aom devops-outside');
  }, 90_000);

  it('an approved outside job (R2) is refused with runtime_role_refused before any hold; no session starts', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl));
    const msg = opencodeMsg(env.agentId);
    // the exact job was approved once (for example while the agent was on Claude Code)
    (env.harness.runner as any).approved().record(msg.devops.requestId, msg);
    expect((env.harness.runner as any).approved().match(msg)).toBeDefined();
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${OUTER}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
  }, 90_000);

  it('the backstop: an outside ask that still reaches the runner is refused, never held', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl));
    const msg = opencodeMsg(env.agentId);
    (env.harness.runner as any).holdOutside(msg, { why: 'compose', needs: 'docker' });
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${OUTER}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
  }, 90_000);
});

describe('GWP-519: DevOps on opencode in the runner, with the guard shell', () => {
  it('an approved outside job (R2) starts in the outer box, without Docker or the tool-folder write', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null);
    env.store.update((p) => ({ ...p, toolDownloads: true }) as never);
    const msg = opencodeMsg(env.agentId);
    msg.devops.access = { ...msg.devops.access, allowDocker: true };
    (env.harness.runner as any).approved().record(msg.devops.requestId, msg);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(env.adapter.inputs).toHaveLength(1);
    const input = env.adapter.inputs[0] as ShiftStartInput;
    // the outer box: a box request without the inner box flag
    expect(input.devopsBox).toBeFalsy();
    expect(input.boxRequestId).toBe(msg.devops.requestId);
    expect(input.dockerGate).toBeUndefined();
    expect(input.toolchainWrite ?? null).toBeNull();
    // the note says Docker is unavailable with opencode's reason
    expect(env.adapter.instructions[0]).toContain(LACKS.docker);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
  }, 90_000);

  it('an outside ask is held (never refused); the hold text offers no tool-folder write', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null);
    const msg = opencodeMsg(env.agentId);
    (env.harness.runner as any).holdOutside(msg, { why: 'compose', needs: 'ssh to the deploy host' });
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
    expect((env.harness.runner as any).outsideGrantLines(msg)).toBe('');
    expect(env.adapter.inputs).toHaveLength(0);
  }, 90_000);
});
