import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

type Row = Record<string, unknown>;
const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await rawQ(sql, params)) as Row[];

let w: World;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = String((await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const sha = (c: string): string => c.repeat(40);

async function append(events: Array<{ type: string; payload: Record<string, unknown>; card?: string }>) {
  const ctx = w.t.app.ctx;
  await withAppendTx(ctx.pool, (tx) =>
    ctx.store.append(
      events.map((e) => ({
        streamId: e.card ? streamId.card(e.card) : streamId.project(w.projectId),
        event: { type: e.type, payload: e.payload } as never,
        actor: SYSTEM_ACTOR,
        scope: projectScope(orgId, w.projectId),
      })),
      { tx },
    ),
  );
}

describe('merge-check queue projections', () => {
  it('the check is on by default for a project', async () => {
    const [p] = await q('SELECT merge_check_enabled FROM projects WHERE id=$1', [w.projectId]);
    expect(p?.merge_check_enabled).toBe(true);
  });

  it('a queued card waits in finalize state checking; a red one goes back to Build with a new rework round', async () => {
    const card = await w.card();
    const entryId = randomUUID();
    const batchId = randomUUID();
    const at = new Date().toISOString();
    await append([
      {
        type: 'MergeCheckQueued',
        card: card.id,
        payload: {
          entryId,
          orgId,
          projectId: w.projectId,
          repoId: w.repoId,
          branch: 'main',
          cardId: card.id,
          cardRef: card.ref,
          workstationId: w.workstationId,
          cardSha: sha('a'),
          action: 'merge',
          request: { by: 'ba' },
          at,
        },
      },
    ]);
    const [c1] = await q(
      'SELECT status, finalize_state, finalize_action, rework_round FROM cards WHERE id=$1',
      [card.id],
    );
    expect(c1).toMatchObject({ status: 'waiting', finalize_state: 'checking', finalize_action: 'merge' });
    const [e1] = await q('SELECT status, position, card_ref FROM merge_check_entries WHERE id=$1', [entryId]);
    expect(e1?.status).toBe('queued');
    expect(Number(e1?.position)).toBeGreaterThan(0);

    await append([
      {
        type: 'MergeCheckBatchDispatched',
        payload: {
          batchId,
          orgId,
          projectId: w.projectId,
          repoId: w.repoId,
          branch: 'main',
          kind: 'cards',
          entryIds: [entryId],
          cardIds: [card.id],
          workstationId: w.workstationId,
          commandId: randomUUID(),
          baseSha: null,
          deadlineAt: at,
          at,
        },
      },
      {
        type: 'MergeCheckBatchFinished',
        payload: {
          batchId,
          projectId: w.projectId,
          status: 'done',
          verdict: 'red',
          baseSha: sha('b'),
          baseTree: sha('c'),
          tested: null,
          suites: [],
          reason: null,
          reasonKind: null,
          attempts: 1,
          durationMs: 1000,
          baseResults: [{ suiteKey: 'server', failing: [{ file: 'a.ts', name: 'x' }] }],
          at,
        },
      },
    ]);
    const [b] = await q(
      'SELECT status, verdict, base_tree, duration_ms FROM merge_check_batches WHERE id=$1',
      [batchId],
    );
    expect(b).toMatchObject({ status: 'done', verdict: 'red', base_tree: sha('c') });
    const base = await q(
      'SELECT suite_key, failing, reported FROM merge_check_base_results WHERE base_tree=$1',
      [sha('c')],
    );
    expect(base).toEqual([{ suite_key: 'server', failing: [{ file: 'a.ts', name: 'x' }], reported: false }]);
    const [e2] = await q('SELECT status, batch_id FROM merge_check_entries WHERE id=$1', [entryId]);
    expect(e2).toMatchObject({ status: 'testing', batch_id: batchId });

    await append([
      {
        type: 'MergeCheckFailed',
        card: card.id,
        payload: {
          entryId,
          batchId,
          cardId: card.id,
          projectId: w.projectId,
          toStage: 'build',
          failing: [{ suite: 'server', failing: [{ file: 'a.ts', name: 'x' }] }],
          baseFailing: [],
          reworkNote: 'The merge check failed',
          at,
        },
      },
    ]);
    const [c2] = await q('SELECT stage, status, finalize_state, rework_round FROM cards WHERE id=$1', [
      card.id,
    ]);
    expect(c2).toMatchObject({ stage: 'build', status: 'queued', finalize_state: null });
    expect(Number(c2?.rework_round)).toBe(Number(c1?.rework_round) + 1);
    const [e3] = await q('SELECT status FROM merge_check_entries WHERE id=$1', [entryId]);
    expect(e3?.status).toBe('red');
  });

  it('a requeued entry keeps its place; a landed one is closed; lanes pause, resume and arm', async () => {
    const card = await w.card();
    const entryId = randomUUID();
    const at = new Date().toISOString();
    const queued = {
      entryId,
      orgId,
      projectId: w.projectId,
      repoId: w.repoId,
      branch: 'main',
      cardId: card.id,
      cardRef: card.ref,
      workstationId: w.workstationId,
      cardSha: sha('a'),
      action: 'merge',
      request: {},
      at,
    };
    await append([{ type: 'MergeCheckQueued', card: card.id, payload: queued }]);
    const [before] = await q('SELECT position FROM merge_check_entries WHERE id=$1', [entryId]);
    await append([
      {
        type: 'MergeCheckEntryRequeued',
        payload: {
          entryId,
          projectId: w.projectId,
          reason: 'split',
          batchCap: 2,
          attempts: 0,
          note: 'split',
        },
      },
    ]);
    const [after] = await q('SELECT position, status, batch_cap FROM merge_check_entries WHERE id=$1', [
      entryId,
    ]);
    expect(after).toMatchObject({ position: before?.position, status: 'queued', batch_cap: 2 });
    // queueing the same entry again (a replayed event) changes nothing
    await append([{ type: 'MergeCheckQueued', card: card.id, payload: queued }]);
    expect(await q('SELECT 1 FROM merge_check_entries WHERE card_id=$1', [card.id])).toHaveLength(1);

    await append([
      {
        type: 'MergeCheckEntryLanded',
        payload: { entryId, projectId: w.projectId, mergeCommit: sha('d'), at },
      },
    ]);
    const [landed] = await q('SELECT status, merge_commit FROM merge_check_entries WHERE id=$1', [entryId]);
    expect(landed).toEqual({ status: 'landed', merge_commit: sha('d') });

    const lane = { projectId: w.projectId, repoId: w.repoId, branch: 'main' };
    await append([{ type: 'MergeCheckLanePaused', payload: { ...lane, reason: 'limit' } }]);
    expect(
      (await q('SELECT paused FROM merge_check_lanes WHERE project_id=$1', [w.projectId]))[0]?.paused,
    ).toBe(true);
    await append([
      { type: 'MergeCheckLaneResumed', payload: lane },
      { type: 'MergeCheckLaneArmed', payload: lane },
    ]);
    expect(
      (await q('SELECT paused, armed FROM merge_check_lanes WHERE project_id=$1', [w.projectId]))[0],
    ).toEqual({
      paused: false,
      armed: true,
    });
  });
});
