import { DIRECT_RUNTIME, DIRECT_RUNTIME_ROLE_TEXT, devopsHomeRuntimeProblem, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const rt = (id: string, available: boolean) => ({
  id,
  version: '1',
  available,
  capabilities: ['shell', 'edit', 'web'],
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
