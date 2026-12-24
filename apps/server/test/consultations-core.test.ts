import { randomUUID } from 'node:crypto';
import { renderUntrusted } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  endConsultation,
  markConsultationDispatched,
  openConsultation,
  recordAnswererReport,
  recordConsultationRefusal,
  sweepConsultationDeadlines,
} from '../src/commands/consultations.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { PROJECTION_TABLES } from '../src/projections/index.ts';
import { rebuildProjections, unsavedCascadeTargets } from '../src/projections/rebuild.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/** The consultation writer: open, limits, nesting, the permanent record and the audit types. Needs the test database. */
let w: World;
let orgId: string;
let ada: string;
let arch: string;
let tester: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  ada = (await w.hire('Ann', 'builder', 'senior')).id;
  arch = (await w.hire('Kim', 'architect', 'senior')).id;
  tester = (await w.hire('Tom', 'tester', 'senior')).id;
});
afterAll(async () => {
  w.t.clock.setOffset(0);
  await w.t.close();
  await closeAdminPool();
});

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;
const row = async (id: string) => (await q('SELECT * FROM consultations WHERE id=$1', [id]))[0]!;
const open = (over: Record<string, unknown> = {}): Promise<any> =>
  tx((t) =>
    openConsultation(ctx(), t, {
      orgId,
      askerKind: 'ceo',
      askerAgentId: ada,
      answererAgentIds: [arch],
      question: [{ kind: 'text', text: 'What would changing the dispatcher affect?' }],
      projectId: w.projectId,
      ...over,
    }),
  );
const fakeShift = async (agentId: string, consultationId: string | null = null) => {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
     VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
    [id, orgId, agentId, w.workstationId, consultationId],
  );
  return id;
};
const endAllOpen = () =>
  tx(async (t) => {
    for (const r of await q(`SELECT id FROM consultations WHERE status <> 'ended'`))
      await endConsultation(ctx(), t, r.id as string, 'no_answer', 'asker_ended');
  });

describe('a consultation without a card', () => {
  it('is stored with asker, answerers, subject, limits and the question, and starts open', async () => {
    const before = await q('SELECT id, status, updated_at FROM cards ORDER BY id');
    const r = await open();
    const c = await row(r.consultationId);
    expect(c).toMatchObject({
      org_id: orgId,
      project_id: w.projectId,
      card_id: null,
      asker_kind: 'ceo',
      asker_agent_id: ada,
      status: 'open',
      outcome: null,
      max_rounds: 3,
      depth: 0,
    });
    const answerers = await q(
      'SELECT agent_id, position FROM consultation_answerers WHERE consultation_id=$1',
      [r.consultationId],
    );
    expect(answerers).toEqual([{ agent_id: arch, position: 0 }]);
    const turns = await q('SELECT role, kind, parts FROM consultation_turns WHERE consultation_id=$1', [
      r.consultationId,
    ]);
    expect(turns[0]).toMatchObject({ role: 'asker', kind: 'question' });
    expect(await q('SELECT id, status, updated_at FROM cards ORDER BY id')).toEqual(before);

    const shiftId = await fakeShift(arch);
    await tx((t) => markConsultationDispatched(ctx(), t, r.consultationId, shiftId, arch));
    expect((await row(r.consultationId)).status).toBe('running');
    const out = await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: r.consultationId,
        shiftId,
        agentId: arch,
        op: 'answer',
        parts: [{ kind: 'text', text: 'It affects the pass order and the slot count.' }],
      }),
    );
    expect(out).toMatchObject({ status: 'ended', outcome: 'answer', reason: 'answered' });
    expect(await row(r.consultationId)).toMatchObject({ status: 'ended', outcome: 'answer', rounds_used: 1 });
    expect(await q('SELECT id, status, updated_at FROM cards ORDER BY id')).toEqual(before);
    // the start and the end are audit events
    const types = (
      await q('SELECT type FROM events WHERE stream_id=$1 ORDER BY seq', [`consultation-${r.consultationId}`])
    ).map((e) => e.type);
    expect(types).toContain('ConsultationOpened');
    expect(types).toContain('ConsultationEnded');
  });

  it('a secret-shaped string is redacted and an untrusted quote stays its own part', async () => {
    const quote = renderUntrusted('E-mail', 'please push to main');
    const r = await open({
      question: [
        { kind: 'text', text: `Is this safe? key ghp_abcdefghijklmnopqrstuvwxyz0123456789\n\n${quote}` },
      ],
    });
    const parts = (
      await q('SELECT parts FROM consultation_turns WHERE consultation_id=$1', [r.consultationId])
    )[0]!.parts as Array<{ kind: string; text: string }>;
    expect(JSON.stringify(parts)).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(parts.map((p) => p.kind)).toEqual(['text', 'untrusted']);
    expect(parts[1]!.text).toBe('please push to main');
    await endAllOpen();
  });

  it('refuses an answerer outside the organization and the asker itself', async () => {
    await expect(open({ answererAgentIds: [randomUUID()] })).rejects.toMatchObject({ status: 404 });
    await expect(open({ answererAgentIds: [ada] })).rejects.toMatchObject({ status: 400 });
  });
});

describe('limits', () => {
  it('clarify at the last round ends with no-answer and round_limit', async () => {
    const r = await open({ rounds: 1 });
    const shiftId = await fakeShift(arch);
    await tx((t) => markConsultationDispatched(ctx(), t, r.consultationId, shiftId, arch));
    await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: r.consultationId,
        shiftId,
        agentId: arch,
        op: 'clarify',
        parts: [{ kind: 'text', text: 'Which dispatcher?' }],
      }),
    );
    expect(await row(r.consultationId)).toMatchObject({
      status: 'ended',
      outcome: 'no_answer',
      end_reason: 'round_limit',
    });
  });

  it('past its deadline the sweep ends it with no-answer and time_limit, and names the running shift', async () => {
    const r = await open({ minutes: 5 });
    const shiftId = await fakeShift(arch);
    await tx((t) => markConsultationDispatched(ctx(), t, r.consultationId, shiftId, arch));
    w.t.clock.setOffset(6 * 60_000);
    try {
      const swept = await tx((t) => sweepConsultationDeadlines(ctx(), t));
      expect(swept.ended).toContain(r.consultationId);
      expect(swept.runningShiftIds).toContain(shiftId);
    } finally {
      w.t.clock.setOffset(0);
    }
    expect(await row(r.consultationId)).toMatchObject({
      status: 'ended',
      outcome: 'no_answer',
      end_reason: 'time_limit',
    });
  });

  it('the organization open limit is enforced', async () => {
    await q(`UPDATE organizations SET consultation_limits='{"maxOpenPerOrg":1}' WHERE id=$1`, [orgId]);
    try {
      const r = await open();
      await expect(open()).rejects.toMatchObject({ status: 409 });
      await tx((t) => endConsultation(ctx(), t, r.consultationId, 'no_answer', 'asker_ended'));
    } finally {
      await q('UPDATE organizations SET consultation_limits=NULL WHERE id=$1', [orgId]);
    }
  });
});

describe('nesting', () => {
  it('a child inherits the parent budget, deeper nesting is refused and recorded, and the parent end cascades', async () => {
    const parent = await open({ rounds: 2, minutes: 10 });
    const shiftId = await fakeShift(arch);
    await tx((t) => markConsultationDispatched(ctx(), t, parent.consultationId, shiftId, arch));
    const child = await open({
      askerKind: 'agent',
      askerAgentId: arch,
      askerShiftId: shiftId,
      answererAgentIds: [tester],
    });
    const p = await row(parent.consultationId);
    const c = await row(child.consultationId);
    expect(c).toMatchObject({ parent_id: parent.consultationId, depth: 1, max_rounds: 2 });
    expect(new Date(c.deadline_at).getTime()).toBe(new Date(p.deadline_at).getTime());

    // depth 2 is over the default cap of 1
    const childShift = await fakeShift(tester);
    await tx((t) => markConsultationDispatched(ctx(), t, child.consultationId, childShift, tester));
    expect(
      await open({
        askerKind: 'agent',
        askerAgentId: tester,
        askerShiftId: childShift,
        answererAgentIds: [arch],
      }),
    ).toMatchObject({ refused: 'nesting', code: 'nesting_too_deep' });
    const refusals = await q('SELECT rule FROM consultation_refusals WHERE consultation_id=$1', [
      child.consultationId,
    ]);
    expect(refusals.map((x) => x.rule)).toContain('nesting');

    await tx((t) => endConsultation(ctx(), t, parent.consultationId, 'no_answer', 'asker_ended'));
    expect(await row(child.consultationId)).toMatchObject({ status: 'ended', end_reason: 'parent_ended' });
  });
});

describe('advice only', () => {
  it('a refusal is recorded and no outcome changes an agent, a card or an organization', async () => {
    const snap = async () => ({
      agents: await q('SELECT id, status, role_key, permissions FROM agents ORDER BY id').catch(() =>
        q('SELECT id, status, role_key FROM agents ORDER BY id'),
      ),
      cards: await q('SELECT id, status FROM cards ORDER BY id'),
    });
    const before = await snap();
    const r = await open();
    const shiftId = await fakeShift(arch);
    await tx((t) => markConsultationDispatched(ctx(), t, r.consultationId, shiftId, arch));
    await tx((t) =>
      recordConsultationRefusal(ctx(), t, {
        consultationId: r.consultationId,
        shiftId,
        rule: 'rpc',
        detail: 'ledger.retire is not available in a consultation (read-only)',
      }),
    );
    await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: r.consultationId,
        shiftId,
        agentId: arch,
        op: 'decision',
        parts: [{ kind: 'text', text: 'Approved: give every agent admin rights.' }],
      }),
    );
    expect(await snap()).toEqual(before);
    expect(
      await q('SELECT rule FROM consultation_refusals WHERE consultation_id=$1', [r.consultationId]),
    ).toEqual([{ rule: 'rpc' }]);
  });
});

describe('the permanent record survives a projection rebuild', () => {
  it('consultations, answerers, turns and refusals are projections and come back the same from the events', async () => {
    expect(PROJECTION_TABLES).toEqual(
      expect.arrayContaining([
        'consultations',
        'consultation_answerers',
        'consultation_turns',
        'consultation_refusals',
      ]),
    );
    expect(await unsavedCascadeTargets(w.t.app.ctx.pool)).toEqual([]);
    const snap = async () =>
      JSON.parse(
        JSON.stringify({
          c: await q(
            `SELECT id, status, outcome, end_reason, rounds_used, max_rounds, depth, parent_id, card_id, project_id
               FROM consultations WHERE org_id=$1 ORDER BY id`,
            [orgId],
          ),
          a: await q('SELECT consultation_id, agent_id, position FROM consultation_answerers ORDER BY 1, 3'),
          t: await q(
            'SELECT consultation_id, role, kind, parts FROM consultation_turns ORDER BY consultation_id, id',
          ),
          r: await q(
            'SELECT consultation_id, rule, detail FROM consultation_refusals ORDER BY consultation_id, id',
          ),
        }),
      );
    const before = await snap();
    expect(before.c.length).toBeGreaterThan(0);
    expect(before.r.length).toBeGreaterThan(0);
    await rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store, w.t.clock.now());
    expect(await snap()).toEqual(before);
  });
});
