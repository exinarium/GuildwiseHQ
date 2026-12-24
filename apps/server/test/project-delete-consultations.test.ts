import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  endConsultation,
  markConsultationDispatched,
  openConsultation,
  recordConsultationRefusal,
} from '../src/commands/consultations.ts';
import { type Tx, withAppendTx } from '../src/db/tx.ts';
import { deleteProjectRows } from '../src/projections/projects.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { deleteOrgRows } from '../src/simulation/wipe.ts';
import { closeAdminPool, inRolledBackTransaction, q } from './helpers/db.ts';
import { twoStoredOptions } from './helpers/questions.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Deleting a project removes its consultations (open, ended, nested, escalated) with their answerers, turns and
 * refusals, detaches another project's consultation from it, and a catalog-driven guard fails when a table with a
 * foreign key to a project, card, Desk item (or any table the deletion empties) is not handled. Needs the test database.
 */
let w: World;
let orgId: string;
let ada: string;
let arch: string;
let tester: string;

beforeAll(async () => {
  w = await createWorld({ listen: false, env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  ada = (await w.hire('Ann', 'builder', 'senior')).id;
  arch = (await w.hire('Kim', 'architect', 'senior')).id;
  tester = (await w.hire('Tom', 'tester', 'senior')).id;
  await q(`UPDATE organizations SET consultation_limits='{"maxOpenPerOrg":20}' WHERE id=$1`, [orgId]);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method as 'GET', url, { cookie: w.owner.cookie, ...(body ? { body } : {}) });
const newProject = async (key: string): Promise<string> =>
  (await ok<any>(owner('POST', '/api/projects', { key, name: key }), 201)).project.id;
const newCard = async (projectId: string): Promise<string> =>
  (
    await ok<any>(
      owner('POST', '/api/cards', {
        projectId,
        title: `Card ${randomUUID().slice(0, 4)}`,
        cardType: 'feature',
        fields: {
          context: 'c',
          requirements: 'r',
          acceptanceCriteria: ['a'],
          affectedAreas: 'x',
          constraints: 'y',
          testPlan: 't',
        },
        completionAction: 'merge',
      }),
      201,
    )
  ).card.id;
const archiveAndDelete = async (id: string, key: string) => {
  await ok(owner('POST', `/api/projects/${id}/archive`));
  return owner('POST', `/api/projects/${id}/delete`, { confirmKey: key });
};
const newDeskItem = async (projectId: string): Promise<string> => {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId,
          projectId,
          askedBy: { kind: 'agent', role: 'builder' },
          question: 'Which colour?',
          ...twoStoredOptions(),
          blocking: false,
          pinned: false,
          affectedCardIds: [],
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId, projectId, audience: 'project' },
    },
  ]);
  return deskItemId;
};

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;
const open = async (over: Record<string, unknown>): Promise<string> => {
  const r = await tx((t) =>
    openConsultation(ctx(), t, {
      orgId,
      askerKind: 'ceo',
      askerAgentId: ada,
      answererAgentIds: [arch],
      question: [{ kind: 'text', text: 'What would this change affect?' }],
      ...over,
    }),
  );
  expect(r).toHaveProperty('consultationId');
  return (r as { consultationId: string }).consultationId;
};
const refuse = (consultationId: string) =>
  tx((t) =>
    recordConsultationRefusal(ctx(), t, { consultationId, rule: 'tool', detail: 'not allowed here' }),
  );
const fakeShift = async (agentId: string, consultationId: string) => {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
     VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
    [id, orgId, agentId, w.workstationId, consultationId],
  );
  return id;
};
const childRows = async (ids: string[]) => ({
  consultations: (await q('SELECT 1 FROM consultations WHERE id = ANY($1::uuid[])', [ids])).length,
  answerers: (await q('SELECT 1 FROM consultation_answerers WHERE consultation_id = ANY($1::uuid[])', [ids]))
    .length,
  turns: (await q('SELECT 1 FROM consultation_turns WHERE consultation_id = ANY($1::uuid[])', [ids])).length,
  refusals: (await q('SELECT 1 FROM consultation_refusals WHERE consultation_id = ANY($1::uuid[])', [ids]))
    .length,
});

// ------------------------------------------------------------------------------- the foreign keys in the catalog

interface Fk {
  table: string;
  refTable: string;
  onDelete: string;
  columns: string[];
}
const FKS = `
  SELECT cl.relname AS "table", rcl.relname AS "refTable", k.confdeltype AS "onDelete",
         array_agg(a.attname::text ORDER BY a.attnum) AS columns
    FROM pg_constraint k
    JOIN pg_class cl ON cl.oid = k.conrelid AND cl.relnamespace = 'public'::regnamespace
    JOIN pg_class rcl ON rcl.oid = k.confrelid AND rcl.relnamespace = 'public'::regnamespace
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
   WHERE k.contype = 'f' AND rcl.relname = ANY($1::text[])
   GROUP BY k.oid, cl.relname, rcl.relname, k.confdeltype`;

/** The tables a list of statements deletes from, and the `table.column`s it sets to NULL. */
function parseStatements(sql: string[]): { deleted: Set<string>; detached: Set<string> } {
  const deleted = new Set<string>();
  const detached = new Set<string>();
  for (const raw of sql) {
    const s = raw.replace(/\s+/g, ' ').trim();
    const del = /^DELETE FROM (\w+)\b/i.exec(s);
    if (del) deleted.add(del[1]!);
    const upd = /^UPDATE (\w+) SET (.*?) WHERE /i.exec(s);
    if (upd) for (const m of upd[2]!.matchAll(/(\w+) = NULL\b/gi)) detached.add(`${upd[1]}.${m[1]}`);
  }
  return { deleted, detached };
}

/** The foreign keys the database does not handle itself and the deletion neither deletes nor detaches. */
function uncovered(fks: Fk[], deleted: Set<string>, detached: Set<string>): string[] {
  return fks
    .filter(
      (k) =>
        !['c', 'n', 'd'].includes(k.onDelete) &&
        !deleted.has(k.table) &&
        !k.columns.every((c) => detached.has(`${k.table}.${c}`)),
    )
    .map((k) => `${k.table}(${k.columns.join(',')}) -> ${k.refTable}`)
    .sort();
}

/** Runs deleteProjectRows for a project that does not exist (nothing changes) and checks the catalog against it. */
async function uncoveredIn(db: pg.PoolClient): Promise<string[]> {
  const sql: string[] = [];
  const recorder = {
    query: (text: string, params?: unknown[]) => {
      sql.push(text);
      return db.query(text, params);
    },
  };
  await deleteProjectRows(recorder as unknown as Tx, randomUUID());
  const { deleted, detached } = parseStatements(sql);
  const fks = (await db.query<Fk>(FKS, [['projects', 'cards', 'desk_items', ...deleted]])).rows;
  return uncovered(fks, deleted, detached);
}

describe('the statement parser of the schema guard', () => {
  it('reads deleted tables and every column set to NULL', () => {
    const r = parseStatements([
      'DELETE FROM card_handoffs WHERE card_id IN (SELECT 1)',
      `UPDATE workstation_holds SET card_id = NULL, project_id = NULL
        WHERE project_id=$1`,
      'UPDATE agents SET allowed_project_ids = array_remove(allowed_project_ids, $1::uuid) WHERE true',
    ]);
    expect([...r.deleted]).toEqual(['card_handoffs']);
    expect([...r.detached].sort()).toEqual(['workstation_holds.card_id', 'workstation_holds.project_id']);
  });
});

// --------------------------------------------------------------------------------------------------- deletion

describe('deleting a project with consultations', () => {
  let p1: string;
  let p2: string;
  let p1Cards: string[];
  let p1Desk: string[];
  let p1Consults: string[];
  let otherConsult: string;
  let otherBefore: Record<string, unknown>;
  let otherChildren: Awaited<ReturnType<typeof childRows>>;
  let p2Card: string;
  let orgLedgerId: string;
  let sweepFks: Fk[];

  it('setup: open, ended, nested and escalated consultations, another project pointing in, a graph and a sub-workflow', async () => {
    p1 = await newProject('DEL');
    p2 = await newProject('KEEP');
    const cardA = await newCard(p1);
    const cardB = await newCard(p1);
    p2Card = await newCard(p2);
    p1Cards = [cardA, cardB];
    const deskA = await newDeskItem(p1);
    const deskB = await newDeskItem(p1);
    p1Desk = [deskA, deskB];

    // open, on a P1 card, asked from a P1 card about a P1 Desk item; dispatched, with a refusal
    const openId = await open({ cardId: cardA, askerCardId: cardB, deskItemId: deskA });
    const consultShift = await fakeShift(arch, openId);
    await tx((t) => markConsultationDispatched(ctx(), t, openId, consultShift, arch));
    await refuse(openId);
    // ended
    const endedId = await open({ projectId: p1 });
    await tx((t) => endConsultation(ctx(), t, endedId, 'no_answer', 'asker_ended'));
    await refuse(endedId);
    // nested in the open one
    const nestedId = await open({
      askerKind: 'agent',
      askerAgentId: arch,
      askerShiftId: await fakeShift(arch, openId),
      answererAgentIds: [tester],
      projectId: p1,
    });
    // escalated to a P1 Desk item (no command sets it outside the chain: SQL)
    const escalatedId = await open({ projectId: p1 });
    await q('UPDATE consultations SET escalated_desk_item_id=$2 WHERE id=$1', [escalatedId, deskB]);
    p1Consults = [openId, endedId, nestedId, escalatedId];
    const nested = (await q('SELECT parent_id, depth FROM consultations WHERE id=$1', [nestedId]))[0]!;
    expect(nested).toMatchObject({ parent_id: openId, depth: 1 });

    // another project's consultation, nested in a P1 one and pointing at P1's cards and Desk items
    otherConsult = await open({
      askerKind: 'agent',
      askerAgentId: arch,
      askerShiftId: await fakeShift(arch, openId),
      answererAgentIds: [tester],
      projectId: p2,
      askerCardId: cardA,
      deskItemId: deskA,
    });
    // the command ties card_id to the consultation's project; the schema does not
    await q('UPDATE consultations SET card_id=$2, escalated_desk_item_id=$3 WHERE id=$1', [
      otherConsult,
      cardB,
      deskB,
    ]);
    await refuse(otherConsult);
    otherBefore = (await q('SELECT * FROM consultations WHERE id=$1', [otherConsult]))[0]!;
    expect(otherBefore).toMatchObject({
      project_id: p2,
      parent_id: openId,
      card_id: cardB,
      asker_card_id: cardA,
      desk_item_id: deskA,
      escalated_desk_item_id: deskB,
    });
    otherChildren = await childRows([otherConsult]);
    expect(otherChildren).toMatchObject({ consultations: 1, answerers: 1, refusals: 1 });
    expect(otherChildren.turns).toBeGreaterThanOrEqual(1);

    const c = await childRows(p1Consults);
    expect(c.consultations).toBe(4);
    expect(c.answerers).toBeGreaterThanOrEqual(4);
    expect(c.turns).toBeGreaterThanOrEqual(4);
    expect(c.refusals).toBe(2);

    // a sub-workflow link between two P1 cards, one from a P2 card to a P1 child, and a graph row of P1
    await q(
      `INSERT INTO subworkflow_runs (parent_card_id, stage_id, entry_seq, child_card_id, child_project_id, workflow_key,
         workflow_version, mode, status, started_at)
       VALUES ($1,'sub',1,$2,$3,'code',1,'wait','done',now()), ($4,'sub',1,$5,$3,'code',1,'continue','done',now())`,
      [cardA, cardB, p1, p2Card, await newCard(p1)],
    );
    await q(
      `INSERT INTO project_graphs (project_id, repo_id, repo_key, org_id, status, updated_at)
       VALUES ($1,$2,'toy',$3,'requested',now())`,
      [p1, randomUUID(), orgId],
    );
    p1Cards = (await q('SELECT id FROM cards WHERE project_id=$1', [p1])).map((r) => r.id as string);
    // an organisation-wide standing order recorded from an answer on a P1 Desk item, superseded by a P1 entry
    orgLedgerId = randomUUID();
    const p1LedgerId = randomUUID();
    await q(
      `INSERT INTO ledger_entries (id, org_id, project_id, scope, title, body, created_by_kind, created_by_id, created_at)
       VALUES ($1,$2,$3,'standing_order','Project rule','Run the linter.','agent',$4,now())`,
      [p1LedgerId, orgId, p1, ada],
    );
    await q(
      `INSERT INTO ledger_entries (id, org_id, scope, title, body, created_by_kind, created_by_id, created_at,
         source_desk_item_id, superseded_by)
       VALUES ($1,$2,'standing_order','Org rule','Always write tests.','agent',$3,now(),$4,$5)`,
      [orgLedgerId, orgId, ada, deskA, p1LedgerId],
    );
    p1Desk = (
      await q(
        'SELECT id FROM desk_items WHERE project_id=$1 OR card_id IN (SELECT id FROM cards WHERE project_id=$1)',
        [p1],
      )
    ).map((r) => r.id as string);
    sweepFks = (await q<Fk>(FKS, [['projects', 'cards', 'desk_items', 'consultations']])).filter(
      (k) => k.columns.length === 1,
    );
    expect(sweepFks.some((k) => k.table === 'consultation_turns')).toBe(true);
  });

  it('deletes the project without an error', async () => {
    const res = await archiveAndDelete(p1, 'DEL');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await q('SELECT 1 FROM projects WHERE id=$1', [p1])).toHaveLength(0);
  });

  it('leaves no row of it in the consultation tables or any table with a key to it', async () => {
    expect(await childRows(p1Consults)).toEqual({ consultations: 0, answerers: 0, turns: 0, refusals: 0 });
    expect(await q('SELECT 1 FROM consultations WHERE project_id=$1', [p1])).toHaveLength(0);
    expect(await q('SELECT 1 FROM project_graphs WHERE project_id=$1', [p1])).toHaveLength(0);
    expect(
      await q(
        'SELECT 1 FROM subworkflow_runs WHERE child_project_id=$1 OR parent_card_id = ANY($2::uuid[]) OR child_card_id = ANY($2::uuid[])',
        [p1, p1Cards],
      ),
    ).toHaveLength(0);
    const ids: Record<string, string[]> = {
      projects: [p1],
      cards: p1Cards,
      desk_items: p1Desk,
      consultations: p1Consults,
    };
    const left: string[] = [];
    for (const k of sweepFks) {
      const n = (
        await q(`SELECT count(*)::int AS n FROM ${k.table} WHERE ${k.columns[0]}::text = ANY($1::text[])`, [
          ids[k.refTable],
        ])
      )[0]!.n as number;
      if (n > 0) left.push(`${k.table}.${k.columns[0]}: ${n}`);
    }
    expect(left).toEqual([]);
  });

  it("keeps another project's consultation, with only its pointers into the project detached", async () => {
    const after = (await q('SELECT * FROM consultations WHERE id=$1', [otherConsult]))[0];
    expect(after).toEqual({
      ...otherBefore,
      parent_id: null,
      card_id: null,
      asker_card_id: null,
      desk_item_id: null,
      escalated_desk_item_id: null,
    });
    expect(await childRows([otherConsult])).toEqual(otherChildren);
    expect(await q('SELECT 1 FROM projects WHERE id=$1', [p2])).toHaveLength(1);
    expect(await q('SELECT 1 FROM cards WHERE id=$1', [p2Card])).toHaveLength(1);
  });

  it('keeps an organisation-wide ledger entry recorded from one of its Desk items, without the links', async () => {
    expect(
      await q('SELECT source_desk_item_id, superseded_by FROM ledger_entries WHERE id=$1', [orgLedgerId]),
    ).toEqual([{ source_desk_item_id: null, superseded_by: null }]);
    expect(await q('SELECT 1 FROM ledger_entries WHERE project_id=$1', [p1])).toHaveLength(0);
  });

  it('a project with no consultations, graph or sub-workflow deletes as before', async () => {
    const id = await newProject('EMP');
    await newCard(id);
    expect((await archiveAndDelete(id, 'EMP')).status).toBe(200);
    expect(await q('SELECT 1 FROM projects WHERE id=$1', [id])).toHaveLength(0);
    expect(await q('SELECT 1 FROM cards WHERE project_id=$1', [id])).toHaveLength(0);
  });

  it('a projection rebuild replays the deletion without error', async () => {
    await expect(rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store)).resolves.toBeDefined();
    expect(await childRows(p1Consults)).toEqual({ consultations: 0, answerers: 0, turns: 0, refusals: 0 });
    // the replayed events detach it again (the columns set by SQL above are not replayed)
    expect((await q('SELECT * FROM consultations WHERE id=$1', [otherConsult]))[0]).toMatchObject({
      project_id: p2,
      parent_id: null,
      asker_card_id: null,
      desk_item_id: null,
    });
  });
});

// ------------------------------------------------------------------------------------------------ schema guard

describe('the schema guard', () => {
  it('every foreign key to projects, cards, desk_items or a table the deletion empties is handled', async () => {
    await inRolledBackTransaction(async (db) => {
      expect(await uncoveredIn(db)).toEqual([]);
    });
  });

  it('fails on a new table with an unhandled key, and accepts one the database cascades', async () => {
    await inRolledBackTransaction(async (db) => {
      await db.query(
        'CREATE TABLE fk_probe_uncovered (id uuid PRIMARY KEY, card_id uuid REFERENCES cards(id))',
      );
      await db.query(
        'CREATE TABLE fk_probe_cascade (id uuid PRIMARY KEY, desk_item_id uuid REFERENCES desk_items(id) ON DELETE CASCADE)',
      );
      expect(await uncoveredIn(db)).toEqual(['fk_probe_uncovered(card_id) -> cards']);
    });
  });
});

// ---------------------------------------------------------------------------------------------- organisation wipe

describe('wiping an organisation', () => {
  it('removes its consultations, nested ones and their answerers, turns and refusals', async () => {
    const p = await newProject('WIP');
    const parent = await open({ projectId: p });
    const nested = await open({
      askerKind: 'agent',
      askerAgentId: arch,
      askerShiftId: await fakeShift(arch, parent),
      answererAgentIds: [tester],
      projectId: p,
    });
    await refuse(parent);
    const ended = await open({ projectId: p });
    await tx((t) => endConsultation(ctx(), t, ended, 'no_answer', 'asker_ended'));
    expect((await childRows([parent, nested, ended])).consultations).toBe(3);
    const ids = (await q('SELECT id FROM consultations WHERE org_id=$1', [orgId])).map((r) => r.id);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    await inRolledBackTransaction(async (db) => {
      await deleteOrgRows(db as unknown as Tx, orgId, []);
      const left = async (table: string, col: string) =>
        (await db.query(`SELECT 1 FROM ${table} WHERE ${col} = ANY($1::uuid[])`, [ids])).rows.length;
      expect(await left('consultations', 'id')).toBe(0);
      expect(await left('consultation_answerers', 'consultation_id')).toBe(0);
      expect(await left('consultation_turns', 'consultation_id')).toBe(0);
      expect(await left('consultation_refusals', 'consultation_id')).toBe(0);
    });
  });
});
