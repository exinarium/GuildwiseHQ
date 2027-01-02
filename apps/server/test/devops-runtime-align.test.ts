import {
  DIRECT_RUNTIME,
  DIRECT_RUNTIME_ROLE_TEXT,
  devopsHomeRuntimeProblem,
  type RuntimeInfo,
  streamId,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alignDevopsRuntime, devopsModelOn, runtimePaused } from '../src/commands/devops.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, until, type World } from './helpers/world.ts';

/**
 * `alignDevopsRuntime` on `runtimes.report`: the DevOps engineer moves to an available runtime the shared DevOps rule accepts
 * (`devopsHomeRuntimeProblem`), not merely the first available one; with none accepted it keeps the earlier choice, so the
 * runner's DevOps runtime refusal still surfaces.
 */
let w: World;
let r: FakeRunner;
let agentId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  const a = await until(
    async () =>
      (
        await q(`SELECT id FROM agents WHERE workstation_id=$1 AND is_devops AND status='active' LIMIT 1`, [
          w.workstationId,
        ])
      )[0],
    5000,
    'devops hired',
  );
  agentId = String(a.id);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const rt = (id: string, available: boolean, extra: Partial<RuntimeInfo> = {}): RuntimeInfo => ({
  id,
  version: '1',
  available,
  capabilities: ['shell', 'edit', 'web'],
  ...extra,
});
const runtimeNow = async () =>
  String((await q(`SELECT runtime FROM agents WHERE id=$1`, [agentId]))[0]?.runtime);
/** The runtimes the engineer was moved to, oldest first. */
const moves = async (): Promise<string[]> =>
  (
    await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='AgentChanged' ORDER BY seq`, [
      streamId.agent(agentId),
    ])
  )
    .map((e: { payload?: { changes?: { runtime?: unknown } } }) => e.payload?.changes?.runtime)
    .filter((x: unknown): x is string => typeof x === 'string');

async function report(runtimes: ReturnType<typeof rt>[], expected: string) {
  r.send('runtimes.report', { runtimes });
  await until(async () => (await runtimeNow()) === expected || null, 5000, `devops on ${expected}`);
}

/** Sends a report that must not move the engineer, then one that moves it to `marker`, and returns the moves in between. */
async function noMove(runtimes: ReturnType<typeof rt>[], marker: ReturnType<typeof rt>[], markerId: string) {
  const before = (await moves()).length;
  r.send('runtimes.report', { runtimes });
  await report(marker, markerId);
  return (await moves()).slice(before);
}

describe('alignDevopsRuntime prefers a runtime DevOps may use', () => {
  it('the shared rule refuses the model-only runtime for DevOps and accepts the CLI runtimes', () => {
    expect(devopsHomeRuntimeProblem(DIRECT_RUNTIME)).toBe(DIRECT_RUNTIME_ROLE_TEXT);
    for (const id of ['claude-code', 'mock', 'gemini']) expect(devopsHomeRuntimeProblem(id)).toBeNull();
  });

  it('moves past a refused first runtime to an accepted one', async () => {
    await report(
      [rt('mock', false), rt('claude-code', false), rt(DIRECT_RUNTIME, true), rt('gemini', true)],
      'gemini',
    );
    expect((await moves()).at(-1)).toBe('gemini');
    expect(await moves()).not.toContain(DIRECT_RUNTIME);
  });

  it('keeps an agent on an available accepted runtime', async () => {
    const between = await noMove(
      [rt('claude-code', true), rt('gemini', true)],
      [rt('claude-code', true)],
      'claude-code',
    );
    expect(between).toEqual(['claude-code']);
  });

  it('an empty or all-unavailable report changes nothing', async () => {
    const between = await noMove(
      [rt('claude-code', false), rt('gemini', false)],
      [rt('gemini', true)],
      'gemini',
    );
    expect(between).toEqual(['gemini']);
  });

  it('falls back to the first available runtime when none is accepted, then leaves it for an accepted one', async () => {
    await report([rt('mock', false), rt('claude-code', false), rt(DIRECT_RUNTIME, true)], DIRECT_RUNTIME);
    // the refusal the runner gives the DevOps shift there is still the shared rule's text
    expect(devopsHomeRuntimeProblem(await runtimeNow())).toBe(DIRECT_RUNTIME_ROLE_TEXT);
    // no move between refused runtimes: it stays while nothing accepted is here
    const between = await noMove(
      [rt(DIRECT_RUNTIME, true)],
      [rt(DIRECT_RUNTIME, true), rt('gemini', true)],
      'gemini',
    );
    expect(between).toEqual(['gemini']);
  });

  it('prefers an accepted runtime other than the mock, and takes the mock when it is the only accepted one', async () => {
    await report([rt('mock', true), rt(DIRECT_RUNTIME, true), rt('claude-code', true)], 'claude-code');
    await report([rt(DIRECT_RUNTIME, true), rt('mock', true)], 'mock');
  });
});

/** The `changes` of every `AgentChanged` of the engineer, oldest first. */
const changes = async (): Promise<Record<string, unknown>[]> =>
  (
    await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='AgentChanged' ORDER BY seq`, [
      streamId.agent(agentId),
    ])
  ).map((e: { payload?: { changes?: Record<string, unknown> } }) => e.payload?.changes ?? {});
const agentNow = async () =>
  (await q(`SELECT runtime, model, effort FROM agents WHERE id=$1`, [agentId]))[0] as {
    runtime: string;
    model: string;
    effort: string | null;
  };
const setAgent = (runtime: string, model: string, effort: string | null) =>
  q(`UPDATE agents SET runtime=$2, model=$3, effort=$4 WHERE id=$1`, [agentId, runtime, model, effort]);
const account = (login: 'ok' | 'expired' | 'none', usage: 'ok' | 'limited') => ({
  key: 'main',
  main: true,
  source: 'default' as const,
  login,
  usage,
});
const soon = () => new Date(Date.now() + 3_600_000).toISOString();
const ctx = () => w.t.app.ctx;
/** Puts the engineer on claude-code/opus/high, aligns it with `runtimes` and returns its row and the changes written. */
async function paused(runtimes: RuntimeInfo[]) {
  await setAgent('claude-code', 'opus', 'high');
  const before = (await changes()).length;
  await alignDevopsRuntime(ctx(), w.workstationId, runtimes);
  return { row: await agentNow(), changes: (await changes()).slice(before) };
}

describe('GWP-650: alignDevopsRuntime and the Codex version', () => {
  it.each(['0.163.0', '0.180.0'])('an engineer on Codex %s stays', async (version) => {
    await setAgent('codex', 'gpt-6-sol', 'medium');
    const before = (await changes()).length;
    await alignDevopsRuntime(ctx(), w.workstationId, [rt('codex', true, { version }), rt('gemini', true)]);
    expect((await agentNow()).runtime).toBe('codex');
    expect((await changes()).slice(before)).toEqual([]);
  });

  it.each(['0.170.0', '0.181.0', 'unknown'])(
    'an engineer on Codex %s moves to a runtime DevOps may use',
    async (version) => {
      await setAgent('codex', 'gpt-6-sol', 'medium');
      await alignDevopsRuntime(ctx(), w.workstationId, [rt('codex', true, { version }), rt('gemini', true)]);
      expect((await agentNow()).runtime).toBe('gemini');
    },
  );

  it('a proven Codex can be the target of a move; an unproven one is not chosen over another accepted runtime', async () => {
    await setAgent('claude-code', 'opus', 'high');
    await alignDevopsRuntime(ctx(), w.workstationId, [
      rt('claude-code', false),
      rt('codex', true, { version: '0.180.0' }),
    ]);
    expect((await agentNow()).runtime).toBe('codex');
    await setAgent('claude-code', 'opus', 'high');
    await alignDevopsRuntime(ctx(), w.workstationId, [
      rt('claude-code', false),
      rt('codex', true, { version: '0.170.0' }),
      rt('gemini', true),
    ]);
    expect((await agentNow()).runtime).toBe('gemini');
  });
});

describe('alignDevopsRuntime keeps a paused runtime and sets a fitting model on a move', () => {
  it('an expired sign-in keeps the runtime and the model, and writes no AgentChanged', async () => {
    const kept = await paused([rt('claude-code', false, { auth: 'expired' }), rt('gemini', true)]);
    expect(kept).toEqual({ row: { runtime: 'claude-code', model: 'opus', effort: 'high' }, changes: [] });
  });

  it('a usage limit keeps the runtime and the model, and writes no AgentChanged', async () => {
    const kept = await paused([
      rt('claude-code', false, { usage: 'limited', limitedUntil: soon() }),
      rt('gemini', true),
    ]);
    expect(kept).toEqual({ row: { runtime: 'claude-code', model: 'opus', effort: 'high' }, changes: [] });
  });

  it('an expired or limited account (no top-level reason) keeps the runtime and the model too', async () => {
    for (const acc of [account('expired', 'ok'), account('ok', 'limited')]) {
      const kept = await paused([rt('claude-code', false, { accounts: [acc] }), rt('gemini', true)]);
      expect(kept).toEqual({ row: { runtime: 'claude-code', model: 'opus', effort: 'high' }, changes: [] });
    }
  });

  it('the same report without a reason moves the engineer (the reason is what keeps it)', async () => {
    const moved = await paused([rt('claude-code', false), rt('gemini', true)]);
    expect(moved).toEqual({
      row: { runtime: 'gemini', model: 'gemini-3.1-pro-preview', effort: null },
      changes: [{ runtime: 'gemini', model: 'gemini-3.1-pro-preview', effort: null }],
    });
  });

  it('a runtime that comes back after an expired sign-in changes nothing', async () => {
    await setAgent('claude-code', 'opus', 'high');
    const before = (await changes()).length;
    await alignDevopsRuntime(ctx(), w.workstationId, [
      rt('claude-code', false, { auth: 'expired' }),
      rt('gemini', true),
    ]);
    await alignDevopsRuntime(ctx(), w.workstationId, [rt('claude-code', true), rt('gemini', true)]);
    expect(await agentNow()).toEqual({ runtime: 'claude-code', model: 'opus', effort: 'high' });
    expect((await changes()).slice(before)).toEqual([]);
  });

  it('a paused runtime reported by the runner keeps the engineer until the runtime is gone', async () => {
    await setAgent('claude-code', 'opus', 'high');
    const before = (await changes()).length;
    // the marker moves to codex, which a wrong move on the paused report (to gemini) would not reach first
    r.send('runtimes.report', {
      runtimes: [rt('claude-code', false, { auth: 'expired' }), rt('gemini', true)],
    });
    await report([rt('codex', true)], 'codex');
    expect((await changes()).slice(before).map((c) => c.runtime)).toEqual(['codex']);
  });

  it('a removed runtime moves the engineer, with a model the new runtime knows', async () => {
    await setAgent('gemini', 'gemini-3.5-flash', null);
    const before = (await changes()).length;
    await report([rt('claude-code', true)], 'claude-code');
    expect(await agentNow()).toEqual({ runtime: 'claude-code', model: 'sonnet', effort: 'medium' });
    expect((await changes()).slice(before)).toEqual([
      { runtime: 'claude-code', model: 'sonnet', effort: 'medium' },
    ]);
  });

  it('a runtime whose binary no longer runs moves the engineer, even when it also reports an expired sign-in', async () => {
    await setAgent('claude-code', 'opus', 'high');
    await report(
      [rt('claude-code', false, { version: 'unknown', auth: 'expired' }), rt('gemini', true)],
      'gemini',
    );
    expect(await agentNow()).toEqual({ runtime: 'gemini', model: 'gemini-3.1-pro-preview', effort: null });
  });
});

describe('runtimePaused', () => {
  const base = { id: 'claude-code', available: false, version: '2.1.0' };
  it('is false for an absent, an available or a not-running runtime', () => {
    expect(runtimePaused(undefined)).toBe(false);
    expect(runtimePaused({ ...base, available: true, auth: 'expired' })).toBe(false);
    expect(runtimePaused({ ...base, version: 'unknown', auth: 'expired' })).toBe(false);
    expect(runtimePaused({ ...base, version: 'blocked', usage: 'limited' })).toBe(false);
  });
  it('is false for an unavailable runtime that gives no reason (older runners)', () => {
    expect(runtimePaused(base)).toBe(false);
    expect(runtimePaused({ id: 'gemini', available: false })).toBe(false);
    expect(runtimePaused({ ...base, auth: 'ok', usage: 'ok', accounts: [account('ok', 'ok')] })).toBe(false);
  });
  it('is true for an expired sign-in or a usage limit, top-level or on an account', () => {
    expect(runtimePaused({ ...base, auth: 'expired' })).toBe(true);
    expect(runtimePaused({ ...base, usage: 'limited' })).toBe(true);
    expect(runtimePaused({ ...base, accounts: [account('expired', 'ok')] })).toBe(true);
    expect(runtimePaused({ ...base, accounts: [account('ok', 'limited')] })).toBe(true);
    expect(runtimePaused({ id: 'gemini', available: false, auth: 'expired' })).toBe(true);
  });
});

describe('devopsModelOn', () => {
  const next = (id: string, extra: Partial<RuntimeInfo> = {}) => ({ id, available: true, ...extra });
  it('keeps a model the new runtime knows, with its effort', () => {
    expect(devopsModelOn(next('mock'), { runtime: 'claude-code', model: 'mock', effort: null })).toEqual({
      model: 'mock',
      effort: null,
    });
    const extras = { models: [{ id: 'gemini-9-ultra', label: 'Gemini 9' }] };
    expect(
      devopsModelOn(next('gemini', extras), {
        runtime: 'claude-code',
        model: 'gemini-9-ultra',
        effort: null,
      }),
    ).toEqual({ model: 'gemini-9-ultra', effort: null });
  });
  it('picks the option of the same size when the new runtime does not know the model', () => {
    expect(
      devopsModelOn(next('claude-code'), { runtime: 'gemini', model: 'gemini-3.5-flash', effort: null }),
    ).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(devopsModelOn(next('gemini'), { runtime: 'claude-code', model: 'opus', effort: 'high' })).toEqual({
      model: 'gemini-3.1-pro-preview',
      effort: null,
    });
    expect(devopsModelOn(next('codex'), { runtime: 'claude-code', model: 'haiku', effort: null })).toEqual({
      model: 'gpt-6-luna',
      effort: 'medium',
    });
    expect(devopsModelOn(next('claude-code'), { runtime: 'mock', model: 'mock', effort: null })).toEqual({
      model: 'sonnet',
      effort: 'medium',
    });
  });
  it('keeps the effort when the new model offers it, and takes medium for an unknown model', () => {
    expect(devopsModelOn(next('codex'), { runtime: 'claude-code', model: 'opus', effort: 'xhigh' })).toEqual({
      model: 'gpt-6-astra',
      effort: 'xhigh',
    });
    expect(devopsModelOn(next('claude-code'), { runtime: 'gemini', model: 'nope', effort: 'max' })).toEqual({
      model: 'sonnet',
      effort: 'medium',
    });
  });
  it('keeps the old model when the new runtime offers nothing to choose from', () => {
    expect(
      devopsModelOn(next('opencode'), { runtime: 'claude-code', model: 'sonnet', effort: 'medium' }),
    ).toEqual({
      model: 'sonnet',
      effort: 'medium',
    });
  });
});
