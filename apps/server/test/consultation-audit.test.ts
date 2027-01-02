import { randomUUID } from 'node:crypto';
import { decodeCursor, encodeCursor, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consultationReportLines, unreportedConsultations } from '../src/ceo/consultation-report.ts';
import { SYSTEM_ACTOR } from '../src/commands/common.ts';
import {
  endConsultation,
  markConsultationDispatched,
  openConsultation,
  recordAnswererReport,
} from '../src/commands/consultations.ts';
import { consultationDuplicateRefusal, consultationLedgerMatches } from '../src/consultations/dedup.ts';
import { getConsultation, searchConsultations } from '../src/consultations/read.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { consultAskRpc, consultShowRpc } from '../src/runner-gateway/consult-rpc.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** Consultations in the audit log: visibility, search, redaction, the ledger link, the duplicate check, the report. */
let w: World;
let orgId: string;
let projectB: string;
let ada: string;
let arch: string;
let tester: string;
let cardA: { id: string; ref: string };
let member: { id: string; cookie: string };
let admin: { id: string; cookie: string };
let otherOwner: { id: string; cookie: string };

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;

const fakeShift = async (agentId: string) => {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at)
     VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now())`,
    [id, orgId, agentId, w.workstationId],
  );
  return id;
};

/** Opens a consultation and has the answerer answer it (`share` flags the outcome for the ledger). */
async function answered(
  question: string,
  answer: string,
  over: Record<string, unknown> = {},
  share = false,
): Promise<string> {
  const r: any = await tx((t) =>
    openConsultation(ctx(), t, {
      orgId,
      askerKind: 'agent',
      askerAgentId: tester,
      answererAgentIds: [arch],
      question: [{ kind: 'text', text: question }],
      projectId: w.projectId,
      ...over,
    }),
  );
  const shiftId = await fakeShift(arch);
  await tx((t) => markConsultationDispatched(ctx(), t, r.consultationId, shiftId, arch));
  await tx((t) =>
    recordAnswererReport(ctx(), t, {
      consultationId: r.consultationId,
      shiftId,
      agentId: arch,
      op: 'decision',
      parts: [{ kind: 'text', text: answer }],
      ...(share ? { share: true } : {}),
    }),
  );
  return r.consultationId as string;
}

const inOrg = () => ({ 'x-aom-org': orgId });
const list = (cookie: string, query = '') =>
  w.t.req('GET', `/api/consultations${query}`, { cookie, headers: inOrg() });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  ada = (await w.hire('Ann', 'builder', 'senior')).id;
  arch = (await w.hire('Kim', 'architect', 'senior')).id;
  tester = (await w.hire('Tom', 'tester', 'senior')).id;
  const card = await w.card();
  cardA = { id: card.id ?? card.card?.id, ref: card.ref ?? card.card?.ref };
  const b = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'TWO', name: 'Two' } }),
    201,
  );
  projectB = b.project.id;
  member = await w.t.userSession(uniqueEmail('member'));
  await w.t.addOrgMember(orgId, member.id, 'member');
  await q(
    `INSERT INTO project_members (project_id, user_id, role, status, joined_at) VALUES ($1,$2,'manager','active',now())
     ON CONFLICT DO NOTHING`,
    [w.projectId, member.id],
  );
  admin = await w.t.userSession(uniqueEmail('admin'));
  await w.t.addOrgMember(orgId, admin.id, 'admin');
  // The owner of another organization.
  otherOwner = await w.t.userSession(uniqueEmail('stranger'));
  await ok(
    w.t.req('POST', '/api/projects', { cookie: otherOwner.cookie, body: { key: 'ELSE', name: 'Elsewhere' } }),
    201,
  );
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('visibility and search', () => {
  let inA: string;
  let inAandB: string;
  let noProject: string;
  beforeAll(async () => {
    inA = await answered(
      'Who goes first on the dispatcher file?',
      `${cardA.ref} goes first. password=hunter2secret`,
      { cardId: cardA.id },
    );
    inAandB = await answered('Does the billing export touch both apps?', 'Yes, both.');
    await q('UPDATE consultations SET project_id=$2, card_id=$3 WHERE id=$1', [inAandB, projectB, cardA.id]);
    noProject = await answered('How is the organization set up?', 'Like this.', { projectId: undefined });
  });

  it('shows the owner and an admin every consultation of the organization', async () => {
    for (const who of [w.owner, admin]) {
      const r = await ok<any>(list(who.cookie));
      const ids = r.rows.map((x: any) => x.id);
      expect(ids).toEqual(expect.arrayContaining([inA, inAandB, noProject]));
    }
  });

  it('shows a member only consultations of projects they are on (every touched project)', async () => {
    const r = await ok<any>(list(member.cookie));
    const ids = r.rows.map((x: any) => x.id);
    expect(ids).toContain(inA);
    expect(ids).not.toContain(inAandB);
    expect(ids).not.toContain(noProject);
    expect((await w.t.req('GET', `/api/consultations/${inAandB}`, { cookie: member.cookie })).status).toBe(
      404,
    );
    expect((await w.t.req('GET', `/api/consultations/${noProject}`, { cookie: member.cookie })).status).toBe(
      404,
    );
    // Text search does not leak a hidden one either.
    const s = await ok<any>(list(member.cookie, `?q=${encodeURIComponent('billing export')}`));
    expect(s.rows).toHaveLength(0);
  });

  it('hides everything from someone of another organization', async () => {
    expect((await w.t.req('GET', `/api/consultations/${inA}`, { cookie: otherOwner.cookie })).status).toBe(
      404,
    );
    const r = await list(otherOwner.cookie);
    if (r.status === 200) expect(r.body.rows.map((x: any) => x.id)).not.toContain(inA);
    else expect(r.status).toBe(403);
  });

  it('finds a consultation by project, card, agent and text, and reads its full text and outcome', async () => {
    const byProject = await ok<any>(list(admin.cookie, `?projectId=${projectB}`));
    expect(byProject.rows.map((x: any) => x.id)).toEqual([inAandB]);
    const byCard = await ok<any>(list(admin.cookie, `?cardRef=${cardA.ref.toLowerCase()}`));
    expect(byCard.rows.map((x: any) => x.id)).toEqual(expect.arrayContaining([inA, inAandB]));
    expect(byCard.rows.map((x: any) => x.id)).not.toContain(noProject);
    const byAgent = await ok<any>(list(admin.cookie, `?agentId=${arch}`));
    expect(byAgent.rows.length).toBeGreaterThanOrEqual(3);
    const byNobody = await ok<any>(list(admin.cookie, `?agentId=${ada}`));
    expect(byNobody.rows.map((x: any) => x.id)).not.toContain(inA);
    const byText = await ok<any>(list(admin.cookie, `?q=dispatcher`));
    expect(byText.rows.map((x: any) => x.id)).toEqual([inA]);
    const byAnswerText = await ok<any>(list(admin.cookie, `?q=goes+first`));
    expect(byAnswerText.rows.map((x: any) => x.id)).toContain(inA);
    const d = await ok<any>(w.t.req('GET', `/api/consultations/${inA}`, { cookie: admin.cookie }));
    expect(d.questionParts[0].text).toContain('dispatcher');
    expect(d.outcome.kind).toBe('decision');
    expect(d.turns.length).toBeGreaterThanOrEqual(2);
    expect(d.asker.name).toBe('Tom');
    expect(d.answerers.map((a: any) => a.name)).toEqual(['Kim']);
    expect(d.subjects.cards.map((k: any) => k.ref)).toEqual([cardA.ref]);
    expect(d.canShare).toBe(true);
  });

  it('masks secrets in the list, the detail and the agent read', async () => {
    const r = await ok<any>(list(admin.cookie, `?q=dispatcher`));
    expect(JSON.stringify(r)).not.toContain('hunter2secret');
    const d = await ok<any>(w.t.req('GET', `/api/consultations/${inA}`, { cookie: admin.cookie }));
    expect(JSON.stringify(d)).not.toContain('hunter2secret');
    // Stored text that slipped past the write side is still masked on read.
    await q(
      `UPDATE consultation_turns SET parts = '[{"kind":"text","text":"token ghp_abcdefghijklmnopqrstuvwxyz0123456789"}]'::jsonb
        WHERE consultation_id=$1 AND role='answerer'`,
      [inA],
    );
    const again = await ok<any>(w.t.req('GET', `/api/consultations/${inA}`, { cookie: admin.cookie }));
    expect(JSON.stringify(again)).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    const shown = await consultShowRpc(ctx(), { org_id: orgId, agent_id: tester }, { id: inA });
    expect(shown[0]).toBe(true);
    expect(JSON.stringify(shown[1])).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('lets an agent read a consultation it took part in or whose projects it may work on, not others', async () => {
    await q('UPDATE agents SET allowed_project_ids=$2 WHERE id=$1', [ada, [w.projectId]]);
    expect(await getConsultation(ctx().pool, inA, { kind: 'agent', agentId: ada })).toBeDefined();
    expect(await getConsultation(ctx().pool, inAandB, { kind: 'agent', agentId: ada })).toBeUndefined();
    expect(await getConsultation(ctx().pool, noProject, { kind: 'agent', agentId: ada })).toBeUndefined();
    expect(await getConsultation(ctx().pool, noProject, { kind: 'agent', agentId: arch })).toBeDefined();
    await q('UPDATE agents SET allowed_project_ids=NULL WHERE id=$1', [ada]);
  });

  it('pages with a cursor bound to its filters', async () => {
    const first = await searchConsultations(
      ctx().pool,
      orgId,
      { kind: 'user', userId: admin.id },
      { limit: 1 },
    );
    expect(first.rows).toHaveLength(1);
    expect(first.next).not.toBeNull();
    const second = await ok<any>(list(admin.cookie, `?limit=1&cursor=${encodeURIComponent(first.next!)}`));
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].id).not.toBe(first.rows[0]!.id);
    const wrong = await list(admin.cookie, `?limit=1&kind=group&cursor=${encodeURIComponent(first.next!)}`);
    expect(wrong.status).toBe(400);
  });

  it('walks every page and gets each consultation exactly once, newest first and by id at the same time', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++)
      ids.push(await answered(`Which pagewalkmarker step comes ${i}?`, `Step ${i}.`));
    // Three of them opened at the same moment: the id decides their order.
    await q(`UPDATE consultations SET opened_at = now() - interval '1 hour' WHERE id = ANY($1::uuid[])`, [
      ids.slice(1, 4),
    ]);
    const expected = (
      await q('SELECT id FROM consultations WHERE id = ANY($1::uuid[]) ORDER BY opened_at DESC, id DESC', [
        ids,
      ])
    ).map((r) => r.id as string);
    const reader = { kind: 'user' as const, userId: admin.id };
    const walked: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = await searchConsultations(ctx().pool, orgId, reader, {
        q: 'pagewalkmarker',
        limit: 2,
        cursor,
      });
      walked.push(...page.rows.map((r) => r.id));
      sizes.push(page.rows.length);
      if (!page.next) break;
      cursor = page.next;
    }
    expect(sizes).toEqual([2, 2, 2, 1]);
    expect(new Set(walked).size).toBe(7);
    expect([...walked].sort()).toEqual([...ids].sort());
    expect(walked).toEqual(expected);
  });

  it('refuses a cursor made for other filters, an unreadable one and a tampered one', async () => {
    const reader = { kind: 'user' as const, userId: admin.id };
    const first = await searchConsultations(ctx().pool, orgId, reader, { q: 'pagewalkmarker', limit: 2 });
    const next = first.next!;
    expect(next).toBeTruthy();
    const tamperedPos = decodeCursor(next)!;
    tamperedPos[1] = 'not-a-uuid';
    const tampered = encodeCursor(tamperedPos);
    for (const [query, cursor] of [
      [{ q: 'otherword', limit: 2 }, next],
      [{ q: 'pagewalkmarker', kind: 'group' as const, limit: 2 }, next],
      [{ q: 'pagewalkmarker', limit: 2 }, 'bogus'],
      [{ q: 'pagewalkmarker', limit: 2 }, tampered],
    ] as const)
      await expect(
        searchConsultations(ctx().pool, orgId, reader, { ...query, cursor }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'invalid_cursor',
      });
    for (const cursor of ['bogus', tampered]) {
      const r = await list(admin.cookie, `?q=pagewalkmarker&limit=2&cursor=${encodeURIComponent(cursor)}`);
      expect(r.status).toBe(400);
    }
    // A bad cursor is reported before a bad date.
    await expect(
      searchConsultations(ctx().pool, orgId, reader, { limit: 2, from: 'not a date', cursor: 'bogus' }),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
  });

  it('has no edit or delete route', async () => {
    for (const m of ['PUT', 'PATCH', 'DELETE'] as const)
      expect([404, 405]).toContain(
        (await w.t.req(m, `/api/consultations/${inA}`, { cookie: w.owner.cookie, body: {} })).status,
      );
  });
});

describe('outcomes in the ledger', () => {
  it('writes a shared outcome of a one-project consultation to the ledger with a link back', async () => {
    const id = await answered(
      'Which queue library do we standardise on for the workers?',
      'BullMQ, decided.',
      {},
      true,
    );
    const entries = await q('SELECT * FROM ledger_entries WHERE source_consultation_id=$1', [id]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.project_id).toBe(w.projectId);
    expect(entries[0]!.body).toContain('BullMQ');
    const page = await ok<any>(
      w.t.req('GET', `/api/ledger?projectId=${w.projectId}`, { cookie: w.owner.cookie }),
    );
    expect(page.entries.find((e: any) => e.id === entries[0]!.id).consultationId).toBe(id);
    // The link works: the consultation opens for the same reader.
    await ok(w.t.req('GET', `/api/consultations/${id}`, { cookie: w.owner.cookie }));
    expect((await q('SELECT shared FROM consultations WHERE id=$1', [id]))[0]!.shared).toBe(true);
  });

  it('writes nothing automatically for a consultation that touches two projects; the admin share names both', async () => {
    const id = await answered('Do both apps share the session cookie?', 'Yes, they do.', {
      cardId: cardA.id,
    });
    await q('UPDATE consultations SET project_id=$2 WHERE id=$1', [id, projectB]);
    await tx((t) => endConsultation(ctx(), t, id, 'answer', 'answered')); // already ended: a no-op
    expect(await q('SELECT 1 FROM ledger_entries WHERE source_consultation_id=$1', [id])).toHaveLength(0);
    const { shareConsultationOutcomeIn } = await import('../src/consultations/share.ts');
    const auto = await tx((t) => shareConsultationOutcomeIn(ctx(), t, id, SYSTEM_ACTOR, 'end'));
    expect(auto).toEqual({ entryIds: [], refused: 'many_projects' });
    const shared = await ok<any>(
      w.t.req('POST', `/api/consultations/${id}/share`, { cookie: admin.cookie, headers: inOrg() }),
    );
    expect(shared.entryIds).toHaveLength(2);
    // Idempotent.
    const again = await ok<any>(
      w.t.req('POST', `/api/consultations/${id}/share`, { cookie: admin.cookie, headers: inOrg() }),
    );
    expect(again.entryIds.sort()).toEqual(shared.entryIds.sort());
    expect(
      (await w.t.req('POST', `/api/consultations/${id}/share`, { cookie: member.cookie, headers: inOrg() }))
        .status,
    ).toBe(403);
  });

  it('refuses to record a consultation without an answer', async () => {
    const r: any = await tx((t) =>
      openConsultation(ctx(), t, {
        orgId,
        askerKind: 'agent',
        askerAgentId: tester,
        answererAgentIds: [arch],
        question: [{ kind: 'text', text: 'Anyone?' }],
        projectId: w.projectId,
      }),
    );
    await tx((t) =>
      endConsultation(ctx(), t, r.consultationId, 'no_answer', 'asker_ended', undefined, undefined, {
        shared: true,
      }),
    );
    expect(
      await q('SELECT 1 FROM ledger_entries WHERE source_consultation_id=$1', [r.consultationId]),
    ).toHaveLength(0);
    expect(
      (
        await w.t.req('POST', `/api/consultations/${r.consultationId}/share`, {
          cookie: admin.cookie,
          headers: inOrg(),
        })
      ).status,
    ).toBe(409);
  });

  it('clears the link when the consultation is removed', async () => {
    const id = await answered('Which port does the preview server use?', 'Port 4173.', {}, true);
    const [entry] = await q('SELECT id FROM ledger_entries WHERE source_consultation_id=$1', [id]);
    await q('DELETE FROM consultation_turns WHERE consultation_id=$1', [id]);
    await q('DELETE FROM consultation_answerers WHERE consultation_id=$1', [id]);
    await q('DELETE FROM consultations WHERE id=$1', [id]);
    const [after] = await q('SELECT source_consultation_id FROM ledger_entries WHERE id=$1', [entry!.id]);
    expect(after!.source_consultation_id).toBeNull();
  });
});

describe('the duplicate check before a new consultation', () => {
  const question = 'Which queue library do we standardise on for the workers?';

  it('offers the earlier consultation entry first and refuses the same question', async () => {
    const matches = await consultationLedgerMatches(ctx().pool, { orgId, projectId: w.projectId, question });
    expect(matches[0]?.consultationId).toBeDefined();
    expect(consultationDuplicateRefusal(question, matches, false)).toContain('from consultation');
    expect(consultationDuplicateRefusal(question, matches, true)).toBeNull();
  });

  it('does not refuse an unrelated question only because a loose match came from a consultation', async () => {
    const other = 'Should the workers log in JSON or plain text?';
    const matches = await consultationLedgerMatches(ctx().pool, {
      orgId,
      projectId: w.projectId,
      question: other,
    });
    expect(consultationDuplicateRefusal(other, matches, false)).toBeNull();
  });

  it('refuses `aom consult ask` with the same question unless --force', async () => {
    const shift = { id: randomUUID(), org_id: orgId, agent_id: tester, kind: 'card', card_id: null };
    const refused = await consultAskRpc(ctx(), shift, { question, agent: 'Kim' });
    expect(refused[0]).toBe(false);
    expect(refused[2]).toContain('--force');
    const forced = await consultAskRpc(ctx(), shift, { question, agent: 'Kim', force: true });
    expect(forced[0]).toBe(true);
  });
});

describe("the owner's report", () => {
  it('lists outcomes only, never the turns, and each consultation once', async () => {
    const id = await answered(
      'What would the cache change affect?',
      'Only the reader module. SECRET-TURN-TEXT-XYZ',
    );
    // A turn between the question and the answer (a clarifying exchange) never reaches the report.
    await q(
      `INSERT INTO consultation_turns (id, consultation_id, round, author_agent_id, role, kind, parts, created_at, event_seq)
       VALUES ($1,$2,1,$3,'answerer','clarify','[{"kind":"text","text":"internal turn detail QWERTY"}]'::jsonb, now(), 0)`,
      [randomUUID(), id, arch],
    );
    const { entries, more } = await unreportedConsultations(ctx().pool, orgId, 100);
    const e = entries.find((x) => x.consultationId === id)!;
    expect(e.outcome.kind).toBe('decision');
    expect(e.outcome.summary).toContain('reader module');
    const lines = consultationReportLines(entries, more).join('\n');
    expect(lines).toContain('## Team consultations');
    expect(lines).toContain(`/consultations/${id}`);
    expect(lines).not.toContain('QWERTY');
    expect(JSON.stringify(entries)).not.toContain('"parts"');
    const deskItemId = randomUUID();
    await ctx().store.append([
      {
        streamId: streamId.ceo(orgId),
        event: {
          type: 'ConsultationsReported',
          payload: { orgId, deskItemId, consultationIds: [id], at: new Date().toISOString() },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: { orgId, projectId: null, audience: 'org' } as never,
      },
    ]);
    const after = await unreportedConsultations(ctx().pool, orgId, 100);
    expect(after.entries.map((x) => x.consultationId)).not.toContain(id);
  });

  it('writes nothing when no consultation ended since the last report', () => {
    expect(consultationReportLines([], 0)).toEqual([]);
  });
});
