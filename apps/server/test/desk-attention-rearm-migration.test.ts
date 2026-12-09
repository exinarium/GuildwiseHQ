import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DATA_MIGRATIONS,
  type DataMigrationEnv,
  DESK_ATTENTION_REARM_MIGRATION,
  migrateDeskAttentionRearm,
  runDataMigrations,
} from '../src/data-migrations/index.ts';
import type { PgEventStore } from '../src/eventstore/pg-event-store.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
const logs: string[] = [];
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
});
afterAll(async () => {
  // Leave the shared database as the boot left it: no desk items, the migration recorded.
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  await q(
    `INSERT INTO data_migrations (name, completed_at, summary) VALUES ($1, now(), '{"rearmed":[]}')
     ON CONFLICT (name) DO NOTHING`,
    [DESK_ATTENTION_REARM_MIGRATION],
  );
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  // The app boot has already run and recorded the migration.
  await q('DELETE FROM data_migrations WHERE name=$1', [DESK_ATTENTION_REARM_MIGRATION]);
  logs.length = 0;
});

const env = (): DataMigrationEnv => ({
  pool: w.t.app.ctx.pool,
  store: w.t.app.ctx.store as PgEventStore,
  clock: w.t.clock,
  log: (m) => logs.push(m),
  secretKey: w.t.app.ctx.config.secretKey,
  twoFactorKey: w.t.app.ctx.config.twoFactorKey,
});

const scope = () => ({ orgId, projectId: w.projectId, audience: 'project' as const });
const system = { kind: 'system', id: null } as const;

async function raise(cardId: string): Promise<string> {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId,
          question: 'The test database refuses connections. What should I do?',
          blocking: true,
          pinned: false,
          cardId,
          affectedCardIds: [cardId],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  return deskItemId;
}

const finalize = (cardId: string, toStage: string) =>
  seed(w, [
    {
      streamId: streamId.card(cardId),
      event: {
        type: 'CardFinalized',
        payload: { cardId, action: 'merge', resultRef: { mergeCommit: 'abc1234' }, toStage },
      },
      actor: system,
      scope: scope(),
    },
  ]);

/** The release as the old rule wrote it, past the projector. */
async function releaseOld(id: string, card: { id: string; ref: string }): Promise<void> {
  const at = '2026-12-05T23:57:00.000Z';
  await q(
    `UPDATE desk_items SET released_at=$2, released=$3::jsonb, attention_trail = attention_trail || $4::jsonb
      WHERE id=$1`,
    [
      id,
      at,
      JSON.stringify({
        at,
        reason: 'merged',
        cardId: card.id,
        cardRef: card.ref,
        eventSeq: '1',
        source: 'event',
      }),
      JSON.stringify([
        { at, kind: 'released', note: `${card.ref} merged, no longer needs you`, eventSeq: '1' },
      ]),
    ],
  );
}

const desk = (qs = '') => ok<any>(w.t.req('GET', `/api/desk${qs}`, { cookie: w.owner.cookie }));
const item = async (id: string) => (await desk('?status=all')).items.find((i: any) => i.id === id);
const row = async (id: string) => (await q('SELECT * FROM desk_items WHERE id=$1', [id]))[0]!;
const snapshot = async (id: string) => {
  const r = await row(id);
  return {
    released_at: r.released_at,
    released: r.released,
    attention_trail: r.attention_trail,
    updated_at: r.updated_at,
  };
};
const waitingAgain = async (id: string) =>
  ((await row(id)).attention_trail as Array<{ kind: string }>).filter((t) => t.kind === 'waiting_again');

/** A merged card in `stage`, parked on a blocking question that the old rule released. */
async function parked(stage: string, release = true) {
  const card = await w.card();
  await finalize(card.id, stage);
  const id = await raise(card.id);
  if (release) await releaseOld(id, card);
  return { card, id };
}

describe('desk-attention-rearm-2026-12', () => {
  for (const stage of ['qa_steps', 'manual_qa']) {
    it(`re-arms a released item on a blocked merged card in ${stage}`, async () => {
      const { card, id } = await parked(stage);
      expect((await row(id)).released_at).not.toBeNull();
      expect((await item(id)).attention).toBe('fyi');

      const report = await migrateDeskAttentionRearm(env());

      expect(report).toEqual({ rearmed: [{ id, ref: card.ref }] });
      const r = await row(id);
      expect(r.released_at).toBeNull();
      expect(r.released).toBeNull();
      expect(r.status).toBe('open');
      expect(r.blocking).toBe(true);
      const entries = await waitingAgain(id);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        kind: 'waiting_again',
        note: `${card.ref} still needs you: it is merged but still waits on this question`,
        cardId: card.id,
        eventSeq: null,
        source: 'backfill',
      });
      expect((await item(id)).attention).toBe('waiting');
      expect((await desk()).counts).toMatchObject({ waiting: 1 });
      expect(logs).toContain(`${DESK_ATTENTION_REARM_MIGRATION}: 1 item(s) waiting on you again`);
      const recorded = await q('SELECT summary FROM data_migrations WHERE name=$1', [
        DESK_ATTENTION_REARM_MIGRATION,
      ]);
      expect(recorded[0]!.summary).toEqual({ rearmed: [{ id, ref: card.ref }] });
    });
  }

  it('leaves an item alone when its card is not merged', async () => {
    const card = await w.card();
    const id = await raise(card.id);
    await releaseOld(id, card);
    const before = await snapshot(id);
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    expect(await snapshot(id)).toEqual(before);
  });

  it('leaves an item alone when its card is in another stage', async () => {
    const { card, id } = await parked('qa_steps');
    await q(`UPDATE cards SET stage='review' WHERE id=$1`, [card.id]);
    const before = await snapshot(id);
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    expect(await snapshot(id)).toEqual(before);
  });

  it('leaves an item alone when its card is not blocked', async () => {
    const { card, id } = await parked('qa_steps');
    await q(`UPDATE cards SET status='queued' WHERE id=$1`, [card.id]);
    const before = await snapshot(id);
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    expect(await snapshot(id)).toEqual(before);
  });

  it('leaves a closed item alone', async () => {
    const { id } = await parked('qa_steps');
    await q(`UPDATE desk_items SET status='answered' WHERE id=$1`, [id]);
    const before = await snapshot(id);
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    expect(await snapshot(id)).toEqual(before);
  });

  it('leaves an item that is not released alone', async () => {
    const { id } = await parked('qa_steps', false);
    const before = await snapshot(id);
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    expect(await snapshot(id)).toEqual(before);
    expect(await waitingAgain(id)).toHaveLength(0);
    expect((await item(id)).attention).toBe('waiting');
  });

  it('leaves a released item without its own blocker row alone, even when its card is parked by another item', async () => {
    const { card } = await parked('qa_steps', false);
    const other = await raise(card.id);
    await releaseOld(other, card);
    await q('DELETE FROM card_blockers WHERE desk_item_id=$1', [other]);
    const before = await snapshot(other);
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    expect(await snapshot(other)).toEqual(before);
  });

  it('runs once: a second run and the boot runner change nothing', async () => {
    const a = await parked('qa_steps');
    const b = await parked('manual_qa');
    const first = await migrateDeskAttentionRearm(env());
    expect(first?.rearmed.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    const before = [await snapshot(a.id), await snapshot(b.id)];

    expect(await migrateDeskAttentionRearm(env())).toBeNull();
    await runDataMigrations(env());

    expect([await snapshot(a.id), await snapshot(b.id)]).toEqual(before);
    expect(await waitingAgain(a.id)).toHaveLength(1);
    expect(await waitingAgain(b.id)).toHaveLength(1);
  });

  it('on a desk with nothing to fix, records itself and changes nothing', async () => {
    expect(await migrateDeskAttentionRearm(env())).toEqual({ rearmed: [] });
    const recorded = await q('SELECT summary FROM data_migrations WHERE name=$1', [
      DESK_ATTENTION_REARM_MIGRATION,
    ]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.summary).toEqual({ rearmed: [] });
    expect(logs).toContain(`${DESK_ATTENTION_REARM_MIGRATION}: 0 item(s) waiting on you again`);
  });

  it('runs at boot right after desk-attention-release-2026-12', () => {
    const names = DATA_MIGRATIONS.map((m) => m.name);
    expect(names.indexOf(DESK_ATTENTION_REARM_MIGRATION)).toBe(
      names.indexOf('desk-attention-release-2026-12') + 1,
    );
  });
});
