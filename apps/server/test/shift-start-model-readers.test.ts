import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { shiftHelpers } from './helpers/shifts.ts';
import { createWorld, MOCK_RUNTIME, markOnline, ok, until, type World } from './helpers/world.ts';

// The model a shift was started with (shifts.start_model) against the model it was requested with (shifts.model, the
// agent's own model when claimed): a plain start, a card override, the workstation switch and the switch's fallback.
// Readers: the shift view (requestedModel, startModel, model), team tuning and the cost fallback.

const BEN_MODEL = 'claude-sonnet-4-5';
const OPUS = 'claude-opus-4-5';
const SWITCH_MODEL = 'gateway:qwen3-coder';

let w: World;
let r: FakeRunner;
let seen = 0;
let metricsUrl = '';

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  await w.hire('Ben', 'builder', 'junior', { model: BEN_MODEL, capacity: 4 });
  metricsUrl = `/api/metrics?projectId=${w.projectId}`;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const hh = () => shiftHelpers(w);
const shiftRow = async (id: string) =>
  (await q('SELECT model, start_model FROM shifts WHERE id=$1', [id]))[0] as {
    model: string;
    start_model: string | null;
  };
const shiftView = (id: string) => ok<any>(w.t.req('GET', `/api/shifts/${id}`, { cookie: w.owner.cookie }));

/**
 * The workstation's runtimes: the agent's mock runtime, and claude-code (the switch's runtime) when it is available.
 * Kept here so that every start (which reports the workstation online again) reports the same runtimes.
 */
let runtimes: unknown = MOCK_RUNTIME;
async function setRuntimes(claudeAvailable: boolean) {
  runtimes = [
    { id: 'mock', version: '1', available: true, capabilities: ['shell', 'edit', 'web'] },
    { id: 'claude-code', version: '2', available: claudeAvailable, capabilities: ['shell', 'edit', 'web'] },
  ];
  await q(`UPDATE workstations SET runtimes = $2::jsonb WHERE id=$1`, [
    w.workstationId,
    JSON.stringify(runtimes),
  ]);
}
async function setSwitch(on: boolean) {
  await q(`UPDATE workstations SET model_override=$2::jsonb WHERE id=$1`, [
    w.workstationId,
    on ? JSON.stringify({ backend: 'gateway', model: 'qwen3-coder' }) : null,
  ]);
}

/**
 * Starts one card shift for Ben, optionally with a card model override, ends it with the given usage and returns the
 * shift id and the model the runner was told to launch with.
 */
async function runCard(opts: { override?: Record<string, unknown>; usage?: Record<string, unknown> } = {}) {
  await markOnline(w.t, w.workstationId, { repoIds: [w.repoId], runtimes });
  await q(
    `UPDATE cards SET status='cancelled', claim_id=NULL, claimed_by_agent_id=NULL, claim_shift_id=NULL
      WHERE status NOT IN ('done','cancelled')`,
  );
  await q(`UPDATE shifts SET status='ended' WHERE status <> 'ended'`);
  const card = await w.card({ title: `start model ${++seen}` });
  if (opts.override) {
    await q(`UPDATE cards SET model_override=$2::jsonb WHERE id=$1`, [
      card.id,
      JSON.stringify(opts.override),
    ]);
  }
  const start = await hh().dispatchTo(r, 'Ben', r.received.length);
  await hh().startShift(r, start);
  r.ended(start.shiftId, 'stopped', {
    usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1000, outputTokens: 100, ...opts.usage },
  });
  await until(
    async () => (await q('SELECT 1 FROM shift_costs WHERE shift_id=$1', [start.shiftId]))[0],
    5000,
    'shift cost row',
  );
  return { shiftId: start.shiftId as string, sentModel: start.agent.model as string };
}

describe('the model a shift was started with', () => {
  it('requested = started: a plain start stores the same model as the shift and the view shows it', async () => {
    await setSwitch(false);
    await setRuntimes(true);
    const a = await runCard();
    expect(a.sentModel).toBe(BEN_MODEL);
    expect(await shiftRow(a.shiftId)).toEqual({ model: BEN_MODEL, start_model: BEN_MODEL });
    const view = await shiftView(a.shiftId);
    expect(view).toMatchObject({ model: BEN_MODEL, startModel: BEN_MODEL, requestedModel: BEN_MODEL });
  });

  it('card override: the shift stores the model it was started with, and the agent model stays the requested one', async () => {
    await setSwitch(false);
    const b = await runCard({ override: { model: OPUS, runtime: 'mock' } });
    expect(b.sentModel).toBe(OPUS);
    expect(await shiftRow(b.shiftId)).toEqual({ model: BEN_MODEL, start_model: OPUS });
    const view = await shiftView(b.shiftId);
    expect(view).toMatchObject({ model: OPUS, startModel: OPUS, requestedModel: BEN_MODEL });
    // The cost fallback: no model in the usage, so the shift is priced and labelled by the model it started with
    const cost = (await q('SELECT model FROM shift_costs WHERE shift_id=$1', [b.shiftId]))[0];
    expect(cost?.model).toBe(OPUS);
  });

  it('workstation switch (local endpoint): the shift stores the switch model, not the agent model', async () => {
    await setRuntimes(true);
    await setSwitch(true);
    const c = await runCard();
    expect(c.sentModel).toBe(SWITCH_MODEL);
    expect(await shiftRow(c.shiftId)).toEqual({ model: BEN_MODEL, start_model: SWITCH_MODEL });
    expect(await shiftView(c.shiftId)).toMatchObject({
      model: SWITCH_MODEL,
      startModel: SWITCH_MODEL,
      requestedModel: BEN_MODEL,
    });
  });

  it('switch fallback: a card override the workstation cannot run falls back to the switch model, and that is stored', async () => {
    // the card asks for a runtime this workstation does not have: not reachable, so the switch decides
    await setSwitch(true);
    await setRuntimes(true);
    const d = await runCard({ override: { model: OPUS, runtime: 'codex' } });
    expect(d.sentModel).toBe(SWITCH_MODEL);
    expect(await shiftRow(d.shiftId)).toEqual({ model: BEN_MODEL, start_model: SWITCH_MODEL });
    await setSwitch(false);
  });

  it('team tuning groups the shifts by the model they were started with', async () => {
    const m = await ok<any>(w.t.req('GET', metricsUrl, { cookie: w.owner.cookie }));
    const models = m.team.byRole
      .filter((x: any) => x.roleKey === 'builder')
      .map((x: any) => x.model)
      .sort();
    expect(models).toEqual(expect.arrayContaining([BEN_MODEL, OPUS, SWITCH_MODEL]));
  });
});
