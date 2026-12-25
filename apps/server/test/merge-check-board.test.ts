import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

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
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 20, 10, minutes)).toISOString();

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

const tileOf = async (cardId: string) => {
  const board = await ok<any>(
    w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie: w.owner.cookie }),
  );
  return board.columns.flatMap((c: any) => c.cards).find((c: any) => c.id === cardId);
};
const detailOf = async (cardId: string) =>
  ok<any>(w.t.req('GET', `/api/cards/${cardId}`, { cookie: w.owner.cookie }));

async function queue(branch: string, minute = 0) {
  const card = await w.card();
  const entryId = randomUUID();
  await append([
    {
      type: 'MergeCheckQueued',
      card: card.id,
      payload: {
        entryId,
        orgId,
        projectId: w.projectId,
        repoId: w.repoId,
        branch,
        cardId: card.id,
        cardRef: card.ref,
        workstationId: w.workstationId,
        cardSha: sha('a'),
        action: 'merge',
        request: {},
        at: at(minute),
      },
    },
  ]);
  return { card, entryId };
}

async function dispatch(
  branch: string,
  entries: Array<{ card: any; entryId: string }>,
  minute: number,
  kind = 'cards',
) {
  const batchId = randomUUID();
  await append([
    {
      type: 'MergeCheckBatchDispatched',
      payload: {
        batchId,
        orgId,
        projectId: w.projectId,
        repoId: w.repoId,
        branch,
        kind,
        entryIds: entries.map((e) => e.entryId),
        cardIds: entries.map((e) => e.card.id),
        workstationId: w.workstationId,
        commandId: randomUUID(),
        baseSha: null,
        deadlineAt: at(minute + 30),
        at: at(minute),
      },
    },
    {
      type: 'MergeCheckBatchStarted',
      payload: {
        batchId,
        projectId: w.projectId,
        baseSha: sha('b'),
        deadlineAt: at(minute + 30),
        at: at(minute + 1),
      },
    },
  ]);
  return batchId;
}

const suite = (over: Record<string, unknown> = {}) => ({
  name: 'server',
  outcome: 'failed',
  reason: null,
  passed: 10,
  failed: 1,
  skipped: 0,
  durationMs: 1000,
  failing: [{ file: 'a.test.ts', name: 'adds', message: 'expected 2, got 3' }],
  outputTail: 'FAIL a.test.ts > adds\nexpected 2, got 3',
  log: 'server.log',
  ...over,
});

async function finish(batchId: string, minute: number, suites: unknown[], verdict = 'red') {
  await append([
    {
      type: 'MergeCheckBatchFinished',
      payload: {
        batchId,
        projectId: w.projectId,
        status: 'done',
        verdict,
        baseSha: sha('b'),
        baseTree: sha('c'),
        tested: { base: sha('b'), merges: [], commit: sha('e'), tree: sha('f') },
        suites,
        reason: null,
        reasonKind: null,
        attempts: 1,
        durationMs: 60_000,
        baseResults: [],
        at: at(minute),
      },
    },
  ]);
}

describe('merge check on the board (GWP-595)', () => {
  it('queued cards show their place per repository and branch and wait on the merge check, not on a bug', async () => {
    const a = await queue('lane-places');
    const b = await queue('lane-places');
    const c = await queue('lane-places');
    const d = await queue('lane-other');
    const tiles = await Promise.all([a, b, c, d].map((x) => tileOf(x.card.id)));
    expect(tiles.map((t) => [t.mergeCheck.place, t.mergeCheck.queueLength])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
      [1, 1],
    ]);
    for (const t of tiles) {
      expect(t.waitingFor).toBe('merge_check');
      expect(t.mergeCheck).toMatchObject({ state: 'queued', branch: expect.any(String), durationMs: null });
    }
    expect(tiles[0].mergeCheck.checkId).toBe(a.entryId);
  });

  it('a running check shows its batch and clock; the others move up; split, pause and a landed check', async () => {
    const a = await queue('lane-run');
    const b = await queue('lane-run');
    const c = await queue('lane-run');
    const batchId = await dispatch('lane-run', [a, b], 5);
    const ta = await tileOf(a.card.id);
    expect(ta.mergeCheck).toMatchObject({
      state: 'running',
      batchSize: 2,
      place: null,
      runningSince: at(6),
      startedAt: at(5),
      durationMs: null,
      retest: null,
    });
    expect((await tileOf(c.card.id)).mergeCheck).toMatchObject({ state: 'queued', place: 1, queueLength: 1 });

    await append([
      {
        type: 'MergeCheckEntryRequeued',
        payload: {
          entryId: b.entryId,
          projectId: w.projectId,
          reason: 'split',
          batchCap: 1,
          attempts: 1,
          note: 'split',
        },
      },
      {
        type: 'MergeCheckLanePaused',
        payload: {
          projectId: w.projectId,
          repoId: w.repoId,
          branch: 'lane-run',
          reason: 'memory limit too small',
        },
      },
    ]);
    expect((await tileOf(b.card.id)).mergeCheck).toMatchObject({
      state: 'queued',
      place: 1,
      queueLength: 2,
      retest: 'split',
      paused: 'memory limit too small',
      note: 'split',
    });

    await finish(
      batchId,
      11,
      [suite({ outcome: 'passed', failed: 0, failing: [], outputTail: null })],
      'green',
    );
    await append([
      {
        type: 'MergeCheckLandingRequested',
        payload: {
          landingId: randomUUID(),
          projectId: w.projectId,
          batchId,
          entryIds: [a.entryId],
          workstationId: w.workstationId,
          commandId: randomUUID(),
          baseSha: sha('b'),
          tree: sha('f'),
          result: { baseFailing: [], flaky: [] },
          at: at(11),
        },
      },
    ]);
    expect((await tileOf(a.card.id)).mergeCheck).toMatchObject({ state: 'landing', durationMs: 6 * 60_000 });
    await append([
      {
        type: 'MergeCheckEntryLanded',
        payload: { entryId: a.entryId, projectId: w.projectId, mergeCommit: sha('d'), at: at(12) },
      },
    ]);
    const landed = (await tileOf(a.card.id)).mergeCheck;
    expect(landed).toMatchObject({ state: 'passed', durationMs: 7 * 60_000, finishedAt: at(12) });
    const detail = (await detailOf(a.card.id)).testing.mergeChecks[0];
    expect(detail).toMatchObject({
      state: 'passed',
      mergeCommit: sha('d'),
      commit: sha('e'),
      baseCommit: sha('b'),
    });
  });

  it('a red check counts the failing tests; the card page lists them and the log route serves the stored tail', async () => {
    const a = await queue('lane-red');
    const b = await queue('lane-red');
    const batchId = await dispatch('lane-red', [a, b], 20, 'confirm');
    expect((await tileOf(a.card.id)).mergeCheck.retest).toBe('confirm');
    await finish(batchId, 25, [
      suite(),
      suite({ name: 'web', outcome: 'passed', failed: 0, failing: [], outputTail: null }),
    ]);
    await append([
      {
        type: 'MergeCheckFailed',
        card: a.card.id,
        payload: {
          entryId: a.entryId,
          batchId,
          cardId: a.card.id,
          projectId: w.projectId,
          toStage: 'build',
          failing: [{ suite: 'server', failing: [{ file: 'a.test.ts', name: 'adds' }] }],
          baseFailing: [],
          reworkNote: 'The merge check failed',
          at: at(26),
        },
      },
    ]);
    const tile = await tileOf(a.card.id);
    expect(tile.waitingFor).toBeNull();
    expect(tile.mergeCheck).toMatchObject({
      state: 'failed',
      failingCount: 1,
      durationMs: 6 * 60_000,
      fixCards: [],
    });

    const check = (await detailOf(a.card.id)).testing.mergeChecks[0];
    expect(check.redWith).toEqual([{ id: b.card.id, ref: b.card.ref }]);
    expect(check.suites).toHaveLength(2);
    expect(check.suites[0]).toMatchObject({
      name: 'server',
      outcome: 'failed',
      hasLog: true,
      failing: [
        { label: 'a.test.ts > adds', message: 'expected 2, got 3', base: null, known: null, flaky: false },
      ],
    });
    expect(check.suites[1].hasLog).toBe(false);

    const url = (cardId: string, entryId: string, s: string) =>
      `/api/cards/${cardId}/merge-checks/${entryId}/log?suite=${s}`;
    const log = await ok<any>(
      w.t.req('GET', url(a.card.id, a.entryId, 'server'), { cookie: w.owner.cookie }),
    );
    expect(log).toEqual({
      checkId: a.entryId,
      suite: 'server',
      text: 'FAIL a.test.ts > adds\nexpected 2, got 3',
      truncated: true,
    });
    // another card's entry, a suite without output, a user who cannot see the card
    expect(
      (await w.t.req('GET', url(b.card.id, a.entryId, 'server'), { cookie: w.owner.cookie })).status,
    ).toBe(404);
    expect((await w.t.req('GET', url(a.card.id, a.entryId, 'web'), { cookie: w.owner.cookie })).status).toBe(
      404,
    );
    const stranger = await w.t.userSession(uniqueEmail('stranger'));
    expect(
      (await w.t.req('GET', url(a.card.id, a.entryId, 'server'), { cookie: stranger.cookie })).status,
    ).toBe(404);
  });

  it("a failure that is not the card's fault names the open fix card; a done fix card is not named", async () => {
    const fix = await w.card({ title: 'Fix the server suite' });
    const doneFix = await w.card({ title: 'Old web fix' });
    await append([
      {
        type: 'PostMergeSuiteBugOpened',
        card: fix.id,
        payload: {
          cardId: fix.id,
          projectId: w.projectId,
          repoId: w.repoId,
          suite: 'Server ',
          runId: randomUUID(),
          commit: null,
          failing: [{ file: 'b.test.ts', name: 'flaky base' }],
        },
      },
      {
        type: 'PostMergeSuiteBugOpened',
        card: doneFix.id,
        payload: {
          cardId: doneFix.id,
          projectId: w.projectId,
          repoId: w.repoId,
          suite: 'web',
          runId: randomUUID(),
          commit: null,
          failing: [{ file: 'w.test.ts', name: 'x' }],
        },
      },
    ]);
    await q(`UPDATE cards SET status='done' WHERE id=$1`, [doneFix.id]);
    const a = await queue('lane-base');
    const batchId = await dispatch('lane-base', [a], 40);
    await finish(
      batchId,
      44,
      [
        suite({ failing: [{ file: 'b.test.ts', name: 'flaky base', message: 'boom' }] }),
        suite({ name: 'web', failing: [{ file: 'w.test.ts', name: 'x' }] }),
      ],
      'green',
    );
    await append([
      {
        type: 'MergeCheckLandingRequested',
        payload: {
          landingId: randomUUID(),
          projectId: w.projectId,
          batchId,
          entryIds: [a.entryId],
          workstationId: w.workstationId,
          commandId: randomUUID(),
          baseSha: sha('b'),
          tree: sha('f'),
          result: {
            baseFailing: [
              { suite: 'server', failing: [{ file: 'b.test.ts', name: 'flaky base' }] },
              { suite: 'web', failing: [{ file: 'w.test.ts', name: 'x' }] },
            ],
            flaky: [],
          },
          at: at(44),
        },
      },
    ]);
    const tile = await tileOf(a.card.id);
    expect(tile.mergeCheck).toMatchObject({ state: 'landing', fixCards: [{ id: fix.id, ref: fix.ref }] });
    const check = (await detailOf(a.card.id)).testing.mergeChecks[0];
    expect(check.baseFailures).toEqual([
      { suite: 'server', label: 'b.test.ts > flaky base', fixCard: { id: fix.id, ref: fix.ref } },
      { suite: 'web', label: 'w.test.ts > x', fixCard: null },
    ]);
    expect(check.suites[0].failing[0].base).toEqual({ fixCard: { id: fix.id, ref: fix.ref } });
  });

  it('a withdrawn entry, a base job and a card that never queued show no merge check', async () => {
    const plain = await w.card();
    expect((await tileOf(plain.id)).mergeCheck).toBeUndefined();
    expect((await detailOf(plain.id)).testing.mergeChecks).toEqual([]);

    const a = await queue('lane-gone');
    await dispatch('lane-gone', [], 50, 'base');
    expect((await tileOf(a.card.id)).mergeCheck).toMatchObject({ state: 'queued', place: 1 });
    await append([
      {
        type: 'MergeCheckEntryWithdrawn',
        payload: { entryId: a.entryId, projectId: w.projectId, reason: 'moved', at: at(51) },
      },
    ]);
    expect((await tileOf(a.card.id)).mergeCheck).toBeUndefined();
  });
});
