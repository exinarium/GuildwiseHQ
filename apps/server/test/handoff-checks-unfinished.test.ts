import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  designed,
  handoffEv,
  hireLeanTeam,
  leanAttach,
  leanPipeline,
  planned,
  resetLean,
  SHA1,
} from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** GWP-118: unit runs that ran out of time with no failure refuse a card's handoff once; the server keeps the count. */
let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const call = (method: string, url: string, body?: unknown) =>
  ok<any>(w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }), 200);

const unitEv = (name: string, status: string, extra: Record<string, unknown> = {}) => ({
  name,
  command: 'npx vitest related --run x',
  cwd: '.',
  kind: 'unit',
  status,
  exitCode: null,
  durationMs: 1000,
  summary: status,
  introduced: [],
  elsewhere: [],
  elsewhereCount: 0,
  ...extra,
});
const unfinished = (name: string, kind: 'timed_out' | 'not_run' = 'timed_out') =>
  unitEv(name, 'timeout', { unfinished: kind, summary: 'not finished, no failures' });

async function cardInBuild() {
  await freshState();
  await resetLean();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await hireLeanTeam(w);
  await call('PUT', `/api/projects/${w.projectId}/integration-tests`, {
    settings: { mode: 'off', suites: [] },
  });
  const card = await w.card({});
  await p.run('Pia', planned());
  await p.run('Arc', designed(card.ref));
  return card;
}
const handoff = async (checks: unknown[]) => {
  const start = await p.next('Bea');
  await p.startShift(r, start);
  const res = await p.report(
    r,
    start.shiftId,
    handoffEv(),
    leanAttach(SHA1, ['src/feature.ts'], { checks, checksPolicy: 2 }),
  );
  r.ended(start.shiftId, 'reported');
  return res;
};
const marked = async (cardId: string) =>
  (
    await q(
      `SELECT count(*)::int AS n FROM thread_messages WHERE thread_id=$1 AND data->'handoffChecks'->>'unfinished'='true'`,
      [cardId],
    )
  )[0]?.n as number;

describe('unit runs that did not finish with no failures', () => {
  it('refuses the first time, records it, accepts the second time (new shift) with a note naming the suites', async () => {
    const card = await cardInBuild();
    const checks = [
      unitEv('unit a', 'passed'),
      unfinished('unit apps/server'),
      unfinished('unit apps/web', 'not_run'),
    ];
    const first = await handoff(checks);
    expect(first.accepted).toBe(false);
    expect(first.error).toContain('Handoff checks not finished (no failures)');
    expect(await marked(card.id)).toBe(1);
    expect((await cardRow(card.id)).stage).toBe('build');

    const second = await handoff(checks);
    expect(second.accepted).toBe(true);
    const row = await cardRow(card.id);
    expect(row.stage).toBe('pre_review');
    expect(row.build_evidence.checks.map((c: any) => c.unfinished)).toEqual([
      undefined,
      'timed_out',
      'not_run',
    ]);
    const notes = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [card.id]);
    expect(notes.map((n: any) => n.body).join('\n')).toContain(
      'Handoff checks not finished (no failures): unit apps/server timed out, apps/web not run; the full suites run in Test.',
    );
    expect(await marked(card.id)).toBe(1);
  });

  it('a failure always refuses, with the normal text, and never changes the count', async () => {
    const card = await cardInBuild();
    expect((await handoff([unfinished('unit apps/server')])).accepted).toBe(false);
    expect(await marked(card.id)).toBe(1);
    for (let i = 0; i < 2; i++) {
      const bad = await handoff([
        unitEv('unit shared', 'failed', { summary: '1 test file failing' }),
        unfinished('unit apps/server'),
      ]);
      expect(bad.accepted).toBe(false);
      expect(bad.error).toContain('fails');
      expect(bad.error).not.toContain('not finished (no failures)');
    }
    expect(await marked(card.id)).toBe(1);
    expect((await handoff([unfinished('unit apps/server')])).accepted).toBe(true);
  });

  it('a check (lint) timeout refuses every time, and an unfinished result without policy 2 is not allowed', async () => {
    const card = await cardInBuild();
    const lint = { ...unitEv('lint', 'timeout'), kind: 'check' };
    expect((await handoff([lint])).accepted).toBe(false);
    expect((await handoff([lint])).accepted).toBe(false);
    expect(await marked(card.id)).toBe(0);
  });
});
