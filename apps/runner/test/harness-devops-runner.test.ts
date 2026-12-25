import { devopsRuntimeProblem, devopsWorkProblem, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * GWP-509: the runner's wiring for a DevOps engineer on the Gemini CLI and on Codex (modelled on opencode-devops-runner).
 * With the guard shell an approved job runs in the outer box and an outside ask is held; without it both are refused naming
 * the reason, before anything is held. Codex in its own sandbox is refused before routing: no hold, no "fix the box" step,
 * no grant step.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
const NO_GUARD = 'no bash on this computer that the guard shell can cover';
const LACKS = { docker: 'no Docker gatekeeper in this outer box yet', toolWrite: 'no tool write yet' };

type Runtime = 'gemini' | 'codex';
const MODEL: Record<Runtime, string> = { gemini: 'gemini-2.5-pro', codex: 'gpt-5' };

/**
 * A scripted Gemini or Codex adapter that builds the box; `harness` false is Codex in its own sandbox, whose box probe fails
 * closed with the runtime refusal, as CodexAdapter.boxMissing does.
 */
class BoxScripted extends ScriptedAdapter {
  guardShell: string | null = null;
  harness: boolean | undefined = undefined;
  /** GWP-650: the version of the binary (Codex), as CodexAdapter reads it; absent for the Gemini CLI */
  version: string | null | undefined = undefined;
  boxMissing(): string | null {
    return this.harness === false ? devopsRuntimeProblem('codex', { harness: false }) : null;
  }
  guardShellMissing(): string | null {
    return this.guardShell;
  }
  outerBoxLacks(): { docker?: string; toolWrite?: string } {
    return LACKS;
  }
  devopsEnvironment(): { harness?: boolean; runtimeVersion?: string | null } {
    return {
      ...(this.harness === undefined ? {} : { harness: this.harness }),
      ...(this.version === undefined ? {} : { runtimeVersion: this.version }),
    };
  }
}

async function runner(
  runtime: Runtime,
  script: (input: ShiftStartInput, ctl: Ctl) => Promise<unknown>,
  opts: { guardShell?: string | null; harness?: boolean; version?: string | null } = {},
) {
  const dir = tmp('aom-hd-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  const adapter = new BoxScripted(script);
  adapter.guardShell = opts.guardShell ?? null;
  adapter.harness = opts.harness;
  adapter.version = opts.version;
  h = await startHarness(
    {},
    {
      authority: new FileAuthority(store),
      policyDir: dir,
      approvalsPollMs: 50,
      adapters: new Map([[runtime, adapter]]),
      toolchainsRoot: tmp('aom-hd-tc-'),
    },
  );
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
  return { dir, store, adapter, harness: h, agentId };
}

function devopsMsg(runtime: Runtime, agentId: string) {
  const base = makeDevopsStart({ summary: 'start the app', agentId }) as Record<string, any>;
  return {
    ...base,
    orgId: ORG,
    agent: { ...base.agent, runtime, model: MODEL[runtime] },
  } as Record<string, any>;
}

const done = (ctl: Ctl) =>
  ctl.post('/v1/report', {
    report: {
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'done',
      data: { summary: 'done', commands: [] },
    },
  });

const noHolds = (env: { harness: Harness; dir: string }) => {
  expect(env.harness.server.of('approvals.held').every((m) => m.items.length === 0)).toBe(true);
  expect(new HeldStore(env.dir).list().filter((r) => r.state === 'held')).toEqual([]);
};

const stepKinds = (env: { harness: Harness }) =>
  ((env.harness.runner as any).approvals.listSteps() as { kind: string }[]).map((s) => s.kind);

describe.each(['gemini', 'codex'] as const)('GWP-509: DevOps on %s in the runner', (runtime) => {
  // Codex runs the box only in the runner's harness sandbox, and (GWP-650) only on a proven version
  const env0 = runtime === 'codex' ? { harness: true, version: '0.163.0' } : {};
  // read when a test runs (after the describe block's set-up)
  const outer = (): string =>
    devopsWorkProblem(runtime, MODEL[runtime], 'outer', {
      ...(runtime === 'codex' ? { harness: true, runtimeVersion: '0.163.0' } : {}),
      guardShellMissing: NO_GUARD,
    }) as string;

  it('a request starts in the inner box', async () => {
    const env = await runner(runtime, async (_input, ctl) => done(ctl), env0);
    const msg = devopsMsg(runtime, env.agentId);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(env.adapter.inputs).toHaveLength(1);
    expect(env.adapter.inputs[0]?.devopsBox).toBe(true);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
  }, 90_000);

  it('with the guard shell, an approved outside job (R2) starts in the outer box', async () => {
    const env = await runner(runtime, async (_input, ctl) => done(ctl), env0);
    const msg = devopsMsg(runtime, env.agentId);
    (env.harness.runner as any).approved().record(msg.devops.requestId, msg);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(env.adapter.inputs).toHaveLength(1);
    const input = env.adapter.inputs[0] as ShiftStartInput;
    expect(input.devopsBox).toBeFalsy();
    expect(input.boxRequestId).toBe(msg.devops.requestId);
    expect(input.dockerGate).toBeUndefined();
    expect(env.adapter.instructions[0]).toContain(LACKS.docker);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
  }, 90_000);

  it('with the guard shell, an outside ask is held (never refused)', async () => {
    const env = await runner(runtime, async (_input, ctl) => done(ctl), env0);
    const msg = devopsMsg(runtime, env.agentId);
    (env.harness.runner as any).holdOutside(msg, { why: 'compose', needs: 'ssh to the deploy host' });
    const heldMsg = await env.harness.server.waitFor(
      'approvals.held',
      (m) => m.items.some((i) => i.kind === 'devops.task'),
      60_000,
    );
    const item = heldMsg.items.find((i) => i.kind === 'devops.task');
    const record = new HeldStore(env.dir).list().find((r) => r.id === item?.id);
    expect(record?.state).toBe('held');
    expect(record?.detail).toContain('ssh to the deploy host');
    expect(env.adapter.inputs).toHaveLength(0);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
  }, 90_000);

  it('without the guard shell, an approved outside job is refused naming the reason; nothing held, no session', async () => {
    expect(outer()).toContain('approval ceiling');
    expect(outer()).toContain(NO_GUARD);
    const env = await runner(runtime, async (_input, ctl) => done(ctl), { ...env0, guardShell: NO_GUARD });
    const msg = devopsMsg(runtime, env.agentId);
    (env.harness.runner as any).approved().record(msg.devops.requestId, msg);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${outer()}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
  }, 90_000);

  it('without the guard shell, an outside ask is refused, never held', async () => {
    const env = await runner(runtime, async (_input, ctl) => done(ctl), { ...env0, guardShell: NO_GUARD });
    const msg = devopsMsg(runtime, env.agentId);
    (env.harness.runner as any).holdOutside(msg, { why: 'compose', needs: 'docker' });
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${outer()}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
  }, 90_000);
});

describe('GWP-509: DevOps on Codex in its own sandbox, in the runner', () => {
  const NATIVE = devopsRuntimeProblem('codex', { harness: false }) as string;

  it('names the reason and the way out', () => {
    expect(NATIVE).toContain('runs in its own sandbox');
    expect(NATIVE).toContain('runtimes.codex.sandbox "harness"');
    expect(NATIVE).toContain('pick another runtime for the DevOps engineer');
  });

  it('a request is refused before routing: runtime_role_refused, no hold, no box or grant step, no session', async () => {
    const env = await runner('codex', async (_input, ctl) => done(ctl), { harness: false });
    const msg = devopsMsg('codex', env.agentId);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${NATIVE}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
    expect(stepKinds(env)).not.toContain('devops.box');
    expect(stepKinds(env)).not.toContain('devops.grant');
  }, 90_000);

  it('an approved outside job is refused the same way, before any hold', async () => {
    const env = await runner('codex', async (_input, ctl) => done(ctl), { harness: false });
    const msg = devopsMsg('codex', env.agentId);
    (env.harness.runner as any).approved().record(msg.devops.requestId, msg);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${NATIVE}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
    expect(stepKinds(env)).not.toContain('devops.box');
    expect(stepKinds(env)).not.toContain('devops.grant');
  }, 90_000);

  it('an agent that is not granted is refused for the runtime, never sent to a grant step', async () => {
    const env = await runner('codex', async (_input, ctl) => done(ctl), { harness: false });
    const msg = devopsMsg('codex', uuidv7());
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${NATIVE}`);
    expect(stepKinds(env)).not.toContain('devops.grant');
  }, 90_000);
});

describe('GWP-650: DevOps on an unproven Codex version, in the runner', () => {
  it.each(['0.170.0', '0.181.0', null])(
    'Codex %s: a request is refused before routing, naming the version and the proven ones: no hold, no step, no session',
    async (version) => {
      const env = await runner('codex', async (_input, ctl) => done(ctl), { harness: true, version });
      const msg = devopsMsg('codex', env.agentId);
      env.harness.server.send('shift.start', msg);
      const rejected = await env.harness.server.waitFor(
        'shift.rejected',
        (m) => m.shiftId === msg.shiftId,
        60_000,
      );
      const why = devopsRuntimeProblem('codex', { harness: true, runtimeVersion: version }) as string;
      expect(why).toContain('Codex 0.163.0 and 0.180.0');
      expect(why).toContain(version === null ? 'unknown' : `Codex ${version} is installed here`);
      expect(rejected.detail).toBe(`runtime_role_refused: ${why}`);
      expect(env.adapter.inputs).toHaveLength(0);
      noHolds(env);
      expect(stepKinds(env)).not.toContain('devops.box');
      expect(stepKinds(env)).not.toContain('devops.grant');
    },
    90_000,
  );

  const UNKNOWN = devopsRuntimeProblem('codex', { harness: true, runtimeVersion: null }) as string;

  it('no Codex program here (no Codex adapter): refused as an unknown version, before any grant step or hold', async () => {
    // only the Gemini CLI is installed on this computer; the engineer is on Codex
    const env = await runner('gemini', async (_input, ctl) => done(ctl));
    const msg = devopsMsg('codex', env.agentId);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(UNKNOWN).toContain('the Codex version here is unknown');
    expect(UNKNOWN).toContain('Codex 0.163.0 and 0.180.0');
    expect(rejected.detail).toBe(`runtime_role_refused: ${UNKNOWN}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
    expect(stepKinds(env)).not.toContain('devops.box');
    expect(stepKinds(env)).not.toContain('devops.grant');
  }, 90_000);

  it('a Codex adapter that gives no version is refused as an unknown version', async () => {
    const env = await runner('codex', async (_input, ctl) => done(ctl), { harness: true });
    const msg = devopsMsg('codex', env.agentId);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toBe(`runtime_role_refused: ${UNKNOWN}`);
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
  }, 90_000);
});
