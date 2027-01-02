import { join } from 'node:path';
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
 * outer box. GWP-565: opencode's outer box has the Docker gatekeeper and the tool-folder write; a runtime whose outer box lacks
 * them (`outerBoxLacks`, the generic path) gets neither, with its reason. Where the guard shell cannot run on this computer,
 * work outside the box is refused naming the approval ceiling, before anything is held, and the box session is never told the
 * owner will be asked.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
const NO_GUARD = 'no bash on this computer that the guard shell can cover';
const OUTER = devopsWorkProblem('opencode', 'local/qwen', 'outer', { guardShellMissing: NO_GUARD }) as string;
const LACKS = {
  docker: "this runtime's outer box has no Docker gatekeeper",
  toolWrite: "this runtime's outer box has no tool write",
};

/**
 * A scripted adapter that builds the box; its guard shell probe answers `guardShell` (null: it runs here) and its outer box
 * lacks `lacks` (the generic path; `{}`: it has the Docker gatekeeper and the tool write, as opencode's does).
 */
class BoxScripted extends ScriptedAdapter {
  guardShell: string | null = NO_GUARD;
  box: string | null = null;
  lacks: { docker?: string; toolWrite?: string } = LACKS;
  boxMissing(): string | null {
    return this.box;
  }
  guardShellMissing(): string | null {
    return this.guardShell;
  }
  outerBoxLacks(): { docker?: string; toolWrite?: string } {
    return this.lacks;
  }
}

async function opencodeRunner(
  script: (input: ShiftStartInput, ctl: Ctl) => Promise<unknown>,
  guardShell: string | null = NO_GUARD,
  policy: Record<string, unknown> = {},
  more: {
    box?: string | null;
    claude?: ScriptedAdapter;
    lacks?: { docker?: string; toolWrite?: string };
  } = {},
) {
  const dir = tmp('aom-oc-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true, ...policy });
  const adapter = new BoxScripted(script);
  adapter.guardShell = guardShell;
  adapter.box = more.box ?? null;
  if (more.lacks) adapter.lacks = more.lacks;
  const toolchains = tmp('aom-oc-tc-');
  h = await startHarness(
    {},
    {
      authority: new FileAuthority(store),
      policyDir: dir,
      approvalsPollMs: 50,
      adapters: new Map<string, ScriptedAdapter>([
        ['opencode', adapter],
        ...(more.claude ? [['claude-code', more.claude] as [string, ScriptedAdapter]] : []),
      ]),
      toolchainsRoot: toolchains,
    },
  );
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
  return { dir, store, adapter, harness: h, agentId, toolchains };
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

describe('GWP-519: DevOps in the runner, with the guard shell, on a runtime whose outer box lacks Docker and the tool write', () => {
  it('an approved outside job (R2) starts in the outer box, without Docker or the tool-folder write', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null, { toolInstall: true });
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
    // the download tick is on, so a Claude Code agent would get the tool lines (asserted below)
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null, { toolInstall: true });
    const msg = opencodeMsg(env.agentId);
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
    expect(record?.detail).not.toContain('Outside the box it may also');
    expect(record?.detail).not.toContain(join(env.toolchains, 'devops'));
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
    expect((env.harness.runner as any).outsideGrantLines(msg)).toBe('');
    expect(env.adapter.inputs).toHaveLength(0);
    // regression (Claude Code): the same tick still gives a Claude Code agent the tool lines
    const claude = { ...msg, agent: { ...msg.agent, runtime: 'claude-code', model: 'claude-sonnet-4-5' } };
    const lines = (env.harness.runner as any).outsideGrantLines(claude) as string;
    expect(lines).toContain('Outside the box it may also');
    expect(lines).toContain(join(env.toolchains, 'devops'));
  }, 90_000);

  it('M2/M3: aom toolchain ensure on opencode names the missing tool write, never the outside path', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null, { toolInstall: true });
    const runner = env.harness.runner as any;
    const calls: unknown[] = [];
    runner.ensureEnv = async (payload: unknown) => {
      calls.push(payload);
      return { tools: [], summary: '' };
    };
    const base = opencodeMsg(env.agentId);
    const msg: Record<string, any> = {
      ...base,
      devops: { ...base.devops, card: undefined },
      postAs: undefined,
    };
    // M2: a catalogued tool the project does not need (no repository)
    const m2 = await runner.toolchainEnsure(msg, 'node');
    expect(m2.ok).toBe(false);
    expect(m2.error).toContain('not needed by this project');
    expect(m2.error).toContain(LACKS.toolWrite);
    expect(m2.error).not.toContain('aom devops-outside');
    // M3: the project names a repository, the preparation finds no such tool
    const withRepo = {
      ...base,
      devops: { ...base.devops, card: { remoteUrlNormalized: 'github.com/acme/app' } },
    };
    const m3 = await runner.toolchainEnsure(withRepo, 'node');
    expect(calls).toHaveLength(1);
    expect(m3.ok).toBe(false);
    expect(m3.error).toContain('not needed by this project');
    expect(m3.error).toContain(LACKS.toolWrite);
    expect(m3.error).not.toContain('aom devops-outside');
    // regression (Claude Code): the same answers offer the ask that continues in the outer safety box
    const claude = { ...msg, agent: { ...msg.agent, runtime: 'claude-code', model: 'claude-sonnet-4-5' } };
    const cc = await runner.toolchainEnsure(claude, 'node');
    expect(cc.error).toContain('aom devops-outside');
    expect(cc.error).toContain('outer safety box');
  }, 90_000);
});

describe('GWP-565: DevOps on opencode, whose outer box has the Docker gatekeeper and the tool-folder write', () => {
  const GATE_POLICY = {
    toolInstall: true,
    docker: 'shared',
    dockerHost: 'unix:///run/aom-gf1-test/docker.sock',
  };

  it('an approved outside job (R2) gets the gatekeeper and the tool-folder write, as Claude Code', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null, GATE_POLICY, { lacks: {} });
    const msg = opencodeMsg(env.agentId);
    msg.devops.access = { ...msg.devops.access, allowDocker: true };
    (env.harness.runner as any).approved().record(msg.devops.requestId, msg);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(env.adapter.inputs).toHaveLength(1);
    const input = env.adapter.inputs[0] as ShiftStartInput;
    expect(input.devopsBox).toBeFalsy();
    expect(input.boxRequestId).toBe(msg.devops.requestId);
    expect(input.dockerGate?.upstream).toBe('/run/aom-gf1-test/docker.sock');
    expect(input.dockerGate?.owner?.requestId).toBe(msg.devops.requestId);
    expect(input.devopsGuard?.access?.allowDocker).toBe(true);
    expect(input.devopsGuard?.dockerUnavailable).toBeUndefined();
    expect(input.toolchainWrite?.dir).toBe(join(env.toolchains, 'devops'));
    expect(env.adapter.instructions[0]).toContain("Docker: yes, through the runner's Docker gatekeeper");
    expect(env.adapter.instructions[0]).toContain(join(env.toolchains, 'devops'));
    expect(env.adapter.instructions[0]).not.toContain(LACKS.docker);
    // the hold text offers the tool write, and aom toolchain ensure offers the way out, as on Claude Code
    const runner = env.harness.runner as any;
    expect(runner.outsideGrantLines(msg)).toContain(join(env.toolchains, 'devops'));
    const m2 = await runner.toolchainEnsure(
      { ...msg, devops: { ...msg.devops, card: undefined }, postAs: undefined },
      'node',
    );
    expect(m2.ok).toBe(false);
    expect(m2.error).toContain('aom devops-outside');
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
  }, 90_000);

  it('the ceiling has Docker off: no gatekeeper, the guard refuses Docker with the reason', async () => {
    const env = await opencodeRunner(
      async (_input, ctl) => done(ctl),
      null,
      { ...GATE_POLICY, ceiling: { docker: false, mountRoots: [], containerEgress: false } },
      { lacks: {} },
    );
    const msg = opencodeMsg(env.agentId);
    msg.devops.access = { ...msg.devops.access, allowDocker: true };
    // the runner narrows the Desk's Docker yes to the ceiling before it matches an approval, and records the narrowed
    // job when the owner approves it: the remembered yes is the job without Docker
    const approvedJob = {
      ...msg,
      devops: { ...msg.devops, access: { ...msg.devops.access, allowDocker: false } },
    };
    (env.harness.runner as any).approved().record(msg.devops.requestId, approvedJob);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    const input = env.adapter.inputs[0] as ShiftStartInput;
    // the outer box (the approved job), not the inner one
    expect(input.devopsBox).toBeFalsy();
    expect(input.boxRequestId).toBe(msg.devops.requestId);
    expect(input.dockerGate).toBeUndefined();
    expect(input.devopsGuard?.dockerUnavailable).toContain('off on this computer');
    expect(env.adapter.instructions[0]).toContain('Docker: not available');
    // the tool write does not depend on Docker
    expect(input.toolchainWrite?.dir).toBe(join(env.toolchains, 'devops'));
  }, 90_000);
});

describe('GWP-563: a read-only DevOps scan on opencode runs in the inner box', () => {
  function scanMsg(agentId: string) {
    const base = opencodeMsg(agentId, 'scan the project');
    return {
      ...base,
      devops: {
        ...base.devops,
        scanKind: 'run_scan',
        access: { allowInstall: true, allowDocker: true, allowedPaths: ['/srv/app'] },
      },
    } as Record<string, any>;
  }

  it('reaches the adapter in the inner box: request folder, guard, audit; no grants, Docker or tool write; runner verbs limited', async () => {
    const seen: Record<string, any> = {};
    const env = await opencodeRunner(
      async (input, ctl) => {
        seen.push = await ctl.post('/v1/rpc', {
          method: 'git.push',
          params: { repo: '/x', refspecs: ['main'] },
        });
        seen.add = await ctl.post('/v1/rpc', { method: 'toolchain.add', params: { tool: 'node' } });
        seen.audit = await ctl.post('/v1/rpc', {
          method: 'devops.audit',
          params: {
            entries: [
              {
                at: new Date().toISOString(),
                sessionRef: input.shiftId,
                kind: 'shift',
                decision: 'allowed',
                rule: 'scan',
                command: 'ls -la',
              },
            ],
          },
        });
        await done(ctl);
      },
      null,
      { toolInstall: true },
    );
    const msg = scanMsg(env.agentId);
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(env.harness.server.of('shift.rejected').some((m) => m.shiftId === msg.shiftId)).toBe(false);
    expect(env.adapter.inputs).toHaveLength(1);
    const input = env.adapter.inputs[0] as ShiftStartInput;
    expect(input.devopsBox).toBe(true);
    expect(input.boxRequestId).toBe(msg.devops.requestId);
    expect(input.devopsGuard?.readOnlyScan).toBe(true);
    expect(typeof input.boxAudit).toBe('function');
    // the request folder is the working folder (the guard's scratch)
    expect(input.cwd.endsWith(join('devops', msg.devops.requestId))).toBe(true);
    // no write grant, Docker, tool write or outer network, even with Always folders, installs and Docker allowed
    expect(input.alwaysWriteFolders).toBeUndefined();
    expect(input.onceWriteFolders).toBeUndefined();
    expect(input.ceilingRoots).toBeUndefined();
    expect(input.dockerGate).toBeUndefined();
    expect(input.toolchainWrite ?? null).toBeNull();
    expect(input.outerEgress).toBeUndefined();
    // runner verbs outside the scan's set are refused
    expect(seen.push.json.ok).toBe(false);
    expect(seen.push.json.error).toContain('not available in a read-only scan');
    expect(seen.add.json.ok).toBe(false);
    expect(seen.add.json.error).toContain('not available in a read-only scan');
    // the audit is recorded, marked untrusted (it comes from inside the box)
    expect(seen.audit.json.ok).toBe(true);
    const audits = env.harness.server
      .of('devops.audit')
      .flatMap((m) => m.entries as Array<Record<string, unknown>>);
    expect(audits.some((e) => e.rule === 'untrusted:scan' && e.command === 'ls -la')).toBe(true);
    // the scan note, never the box note's way out; the request folder is per shift, under "# This shift" in the first
    // message, and not in the instruction block
    expect(env.adapter.instructions[0]).toContain('This scan runs in the safety box');
    const shift = input.prompt.indexOf('# This shift');
    expect(shift).toBeGreaterThanOrEqual(0);
    expect(input.prompt.slice(shift)).toContain(input.cwd);
    expect(env.adapter.instructions[0]).not.toContain(input.cwd);
    expect(env.adapter.instructions[0]).not.toContain(OUTSIDE_HINT);
    expect(env.adapter.instructions[0]).not.toContain('You work inside the safety box');
    noHolds(env);
  }, 90_000);

  it('the box cannot start here: refused with the reason before the adapter, a Desk step raised, nothing held', async () => {
    const env = await opencodeRunner(
      async (_input, ctl) => done(ctl),
      null,
      {},
      { box: 'bubblewrap too old' },
    );
    const msg = scanMsg(env.agentId);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toContain('bubblewrap too old');
    expect(env.adapter.inputs).toHaveLength(0);
    const runner = env.harness.runner as any;
    const steps = runner.approvals.listSteps() as Array<{ kind: string; summary: string }>;
    expect(steps.some((st) => st.kind === 'devops.box' && st.summary.includes('bubblewrap too old'))).toBe(
      true,
    );
    noHolds(env);
  }, 90_000);

  it('the guard shell cannot run here: refused naming the approval ceiling and the reason; nothing starts', async () => {
    const env = await opencodeRunner(async (_input, ctl) => done(ctl));
    const msg = scanMsg(env.agentId);
    env.harness.server.send('shift.start', msg);
    const rejected = await env.harness.server.waitFor(
      'shift.rejected',
      (m) => m.shiftId === msg.shiftId,
      60_000,
    );
    expect(rejected.detail).toMatch(/^runtime_role_refused: DevOps needs its approval ceiling/);
    expect(rejected.detail).toContain(NO_GUARD);
    expect(rejected.detail).toContain('read-only scan');
    expect(env.adapter.inputs).toHaveLength(0);
    noHolds(env);
  }, 90_000);

  it('Claude Code is unchanged: its scan gets no box, no box request id and no scan note', async () => {
    const claude = new ScriptedAdapter(async (_input, ctl) => done(ctl));
    const env = await opencodeRunner(async (_input, ctl) => done(ctl), null, {}, { claude });
    const base = scanMsg(env.agentId);
    const msg: Record<string, any> = {
      ...base,
      agent: { ...base.agent, runtime: 'claude-code', model: 'claude-sonnet-4-5' },
    };
    env.harness.server.send('shift.start', msg);
    await env.harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(claude.inputs).toHaveLength(1);
    const input = claude.inputs[0] as ShiftStartInput;
    expect(input.devopsBox).toBeUndefined();
    expect(input.boxRequestId).toBeUndefined();
    expect(input.boxAudit).toBeUndefined();
    expect(input.devopsGuard?.readOnlyScan).toBe(true);
    expect(input.cwd.endsWith(join('devops', msg.devops.requestId))).toBe(false);
    expect(claude.instructions[0]).not.toContain('This scan runs in the safety box');
    expect(env.adapter.inputs).toHaveLength(0);
  }, 90_000);
});
