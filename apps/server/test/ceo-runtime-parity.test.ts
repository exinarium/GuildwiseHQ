import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The CEO's actions reach the server as the same `aom ceo` rpc whatever runtime the CEO runs on (the runner's shell on
 * Claude Code and the harness runtimes, the in-process `aom` tool on a direct model): the server checks them the same way.
 * The same allowed action and the same forbidden ones (no reason, an unknown target) give the same answer on every runtime.
 */
let w: World;
let r: FakeRunner;
let shiftId: string;
let ceoId: string;

const RUNTIMES = [
  { name: 'Claude Code (Anthropic)', runtime: 'claude-code', model: 'sonnet' },
  { name: 'Claude Code (gateway, local model)', runtime: 'claude-code', model: 'gateway:qwen3-coder' },
  { name: 'Claude Code (Bedrock)', runtime: 'claude-code', model: 'bedrock:anthropic.claude-sonnet-4' },
  { name: 'opencode', runtime: 'opencode', model: 'ollama/qwen3' },
  { name: 'direct model', runtime: 'direct-model', model: 'openai:gpt-5' },
] as const;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await w.hire('Sam', 'builder', 'senior', { model: 'sonnet' });
  ceoId = await appoint(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

/** The answer without what differs per call by design (ids, times). */
const shape = (resp: any, ref = '\u0000') =>
  JSON.parse(
    JSON.stringify(resp, (k, v) =>
      ['rpcId', 'actionId', 'id', 'at', 'ts', 'createdAt', 'expiresAt'].includes(k) ? undefined : v,
    )
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replaceAll(ref, '<card>'),
  );

describe('the CEO action checks on every runtime', () => {
  it('gives the same answer to the same allowed and forbidden actions whatever the CEO runs on', async () => {
    const answers: Record<string, unknown> = {};
    for (const rt of RUNTIMES) {
      await q(`UPDATE agents SET runtime=$2, model=$3 WHERE id=$1`, [ceoId, rt.runtime, rt.model]);
      const card = await w.card({ title: 'Move me' });
      const allowed = await act(r, shiftId, 'reassign', { card: card.ref, agent: 'Sam' });
      const unknownTarget = await act(r, shiftId, 'reassign', { card: card.ref, agent: 'Nobody' });
      const noReason = await act(r, shiftId, 'reassign', { card: card.ref, agent: 'Sam' }, { reason: '' });
      answers[rt.name] = {
        allowed: shape(allowed).result?.status,
        unknownTarget: shape(unknownTarget, card.ref),
        noReason: shape(noReason, card.ref),
      };
      expect(allowed.ok, `${rt.name}: ${JSON.stringify(allowed)}`).toBe(true);
      expect(allowed.result.status).toBe('executed');
      expect(unknownTarget.result?.status).toBe('refused');
      expect(noReason.ok === false || noReason.result?.status === 'refused').toBe(true);
    }
    const reference = answers[RUNTIMES[0].name];
    for (const rt of RUNTIMES.slice(1)) expect(answers[rt.name], rt.name).toEqual(reference);
  });
});
