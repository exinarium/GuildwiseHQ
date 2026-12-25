import type { EnvEnsurePayload } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { actionHash, type HeldAction, type HeldRecord } from '../src/policy/held.ts';
import { CHANGED_SINCE_APPROVAL } from '../src/toolchain/ensure.ts';
import { type Harness, startHarness } from './harness.ts';
import { waitUntil } from './helpers.ts';
import { grantedAuthority } from './test-authority.ts';

/**
 * An `env.ensure` whose plan holds nothing to approve runs without a local hold (Strict, the install right on); it runs
 * as a yes with no approved action would, so anything new or changed is held again, once.
 */

let h: Harness | undefined;
// the held items are kept in a temporary folder; the guard against writing them from an agent session is not under test
const saved = { token: process.env.AOM_SHIFT_TOKEN, id: process.env.AOM_SHIFT_ID };
beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});
afterEach(async () => {
  await h?.stop();
  h = undefined;
  if (saved.token !== undefined) process.env.AOM_SHIFT_TOKEN = saved.token;
  if (saved.id !== undefined) process.env.AOM_SHIFT_ID = saved.id;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
const AGENT = '0190a000-0000-7000-8000-000000000002';
const IDS = {
  requestId: '0190a000-0000-7000-8000-000000000010',
  projectId: '0190a000-0000-7000-8000-000000000011',
  repoId: '0190a000-0000-7000-8000-000000000012',
};

const RECIPE_FIELDS = { tool: 'foo', name: 'Foo', version: '{}', commands: 'foo-install' };
const RECIPE: HeldAction = {
  kind: 'tool.install',
  label: 'install Foo with: foo-install (no checksum)',
  fields: RECIPE_FIELDS,
  hash: actionHash('tool.install', RECIPE_FIELDS),
};

type EnsureEnvOpts = { approvedActions?: ReadonlySet<string>; toolsOnly?: boolean };
type Plan = { actions: HeldAction[]; ranWithout: string[]; problems: string[] };

async function strictRunner(o: {
  plan: Plan | Error;
  report?: () => { tools: Array<Record<string, unknown>>; summary: string };
  setupDone?: boolean;
}) {
  const base = grantedAuthority({ setupDone: o.setupDone ?? true, devops: { agents: { [ORG]: AGENT } } });
  h = await startHarness({}, { authority: { ...base, autoApprove: () => false } });
  const runs: Array<EnsureEnvOpts | undefined> = [];
  let plans = 0;
  const runner = h.runner as unknown as {
    planEnv: (p: EnvEnsurePayload) => Promise<Plan>;
    ensureEnv: (p: EnvEnsurePayload, opts?: EnsureEnvOpts) => Promise<unknown>;
  };
  runner.planEnv = async () => {
    plans++;
    if (o.plan instanceof Error) throw o.plan;
    return o.plan;
  };
  runner.ensureEnv = async (_p, opts) => {
    runs.push(opts);
    return o.report?.() ?? { state: 'ready', tools: [], summary: 'ready' };
  };
  const server = h.server;
  server.send('command', {
    commandId: 'env1',
    command: 'env.ensure',
    payload: {
      ...IDS,
      repos: [{ repoId: IDS.repoId, name: 'toy', remoteUrlNormalized: 'example.com/toy' }],
      access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false },
    },
  });
  // the held records themselves (the Desk list groups them)
  const approvals = (h.runner as unknown as { approvals: { list: () => HeldRecord[] } }).approvals;
  const held = () => approvals.list().filter((i) => i.kind === 'env.ensure');
  return { server, runs, held, plans: () => plans };
}

const EMPTY: Plan = { actions: [], ranWithout: ['toy cloned at ~/code/toy'], problems: [] };

describe('env.ensure with nothing to approve (Strict, install right on)', () => {
  it('runs at once with no hold, as a yes with no approved action', async () => {
    const r = await strictRunner({ plan: EMPTY });
    const res = await r.server.waitFor('command.result', (m) => m.commandId === 'env1', 30_000);
    expect(res.ok).toBe(true);
    expect(r.held()).toEqual([]);
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]?.approvedActions).toEqual(new Set());
    expect(r.runs[0]?.toolsOnly).toBeUndefined();
  }, 60_000);

  it('a step that changed since the plan is held once, and not run again', async () => {
    const r = await strictRunner({
      plan: EMPTY,
      report: () => ({
        tools: [{ stack: 'extra', tool: 'Foo', status: 'needs_access', detail: CHANGED_SINCE_APPROVAL }],
        summary: '',
      }),
    });
    await waitUntil(() => r.held().length > 0, 30_000, 'the changed step held');
    await new Promise((res) => setTimeout(res, 300));
    expect(r.runs).toHaveLength(1);
    expect(r.plans()).toBe(2);
    expect(r.server.of('command.result').filter((m) => m.commandId === 'env1')).toEqual([]);
  }, 60_000);

  it('one tool without a checksum is held for exactly that install, nothing runs', async () => {
    const r = await strictRunner({ plan: { ...EMPTY, actions: [RECIPE] } });
    await waitUntil(() => r.held().length > 0, 30_000, 'the plan held');
    expect(r.held()[0]?.actions?.map((a) => a.hash)).toEqual([RECIPE.hash]);
    expect(r.runs).toEqual([]);
  }, 60_000);

  it('a planning error is held, nothing runs', async () => {
    const r = await strictRunner({ plan: new Error('tool box down') });
    await waitUntil(() => r.held().length > 0, 30_000, 'the plan held');
    expect(r.held()[0]?.actions ?? []).toEqual([]);
    expect(r.runs).toEqual([]);
  }, 60_000);

  it('with setup pending an empty plan is held, nothing runs', async () => {
    const r = await strictRunner({ plan: EMPTY, setupDone: false });
    await waitUntil(() => r.held().length > 0, 30_000, 'the plan held');
    expect(r.runs).toEqual([]);
  }, 60_000);
});
