import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await appoint(w);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const offerOf = async (query: string) =>
  (await ok<{ offer: any }>(owner('GET', `/api/ceo/corrections/offer?${query}`))).offer;
const correct = (body: Record<string, unknown>) =>
  owner('POST', '/api/ceo/corrections', { text: 'I would have waited for me', ...body });

async function action(over: {
  cls: string;
  status?: string;
  inverse?: unknown;
  result?: unknown;
  mode?: string;
}): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, result, inverse, created_at, event_seq)
     VALUES ($1,$2,$3,'x',$4,$5,1,$6,$7::jsonb,$8::jsonb,now(),(SELECT COALESCE(max(event_seq),0)+1 FROM ceo_actions))`,
    [
      id,
      w.owner.id,
      over.cls,
      over.mode ?? 'decided',
      over.status ?? 'done',
      `k:${id}`,
      JSON.stringify(over.result ?? {}),
      over.inverse ? JSON.stringify(over.inverse) : null,
    ],
  );
  return id;
}
async function decision(over: {
  matter: string;
  cardId?: string;
  actionId?: string;
  reversible?: boolean;
}): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO involvement_decisions (id, org_id, project_id, card_id, section, matter, basis, level, what, why, action_id, reversible, created_at)
     VALUES ($1,$2,$3,$4,'decided',$5,'level','hands_off','Merged the change','It was safe',$6,$7,now())`,
    [
      id,
      w.owner.id,
      w.projectId,
      over.cardId ?? null,
      over.matter,
      over.actionId ?? null,
      over.reversible ?? false,
    ],
  );
  return id;
}
const revertCards = async () => q(`SELECT id, ref, title, fields FROM cards WHERE title LIKE 'Revert %'`);
const rows = async () => q(`SELECT * FROM ceo_compensations ORDER BY created_at`);

describe('a merge: the way back is a revert card', () => {
  it('offers a revert card once the merge landed, and accepting creates exactly one, linked to the decision', async () => {
    const card = await w.card({ title: 'Rework billing' });
    await q(`UPDATE cards SET finalize_result=$2::jsonb WHERE id=$1`, [
      card.id,
      JSON.stringify({ mergeCommit: '1a2b3c4d5e6f' }),
    ]);
    const decisionId = await decision({ matter: 'section3:large_merge', cardId: card.id });
    const offer = await offerOf(`involvementDecisionId=${decisionId}`);
    expect(offer).toMatchObject({ kind: 'revert_card', taken: null });
    expect(offer.detail).toContain(card.ref);
    expect(offer.detail).toContain('1a2b3c4');

    const before = (await revertCards()).length;
    const first = await ok<any>(correct({ involvementDecisionId: decisionId, compensate: true }));
    expect(first.compensation).toMatchObject({ kind: 'revert_card', status: 'created' });
    expect(first.compensation.card.ref).toBeTruthy();
    expect(first.message).toContain(first.compensation.card.ref);
    const made = await revertCards();
    expect(made).toHaveLength(before + 1);
    const revert = made.find((c) => c.id === first.compensation.card.id)!;
    expect(revert.title).toContain(card.ref);
    expect(JSON.stringify(revert.fields)).toContain('1a2b3c4d5e6f');
    expect(
      (await q(`SELECT * FROM ceo_compensations WHERE key=$1`, [`revert:${card.id}:1a2b3c4d5e6f`]))[0],
    ).toMatchObject({ kind: 'revert_card', status: 'done', involvement_decision_id: decisionId });
    expect(first.correctionId).toBeTruthy();
    // the merged card's thread says why the revert card exists
    expect(
      (
        await q(
          `SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%asked the team to revert%'`,
          [card.id],
        )
      ).length,
    ).toBe(1);

    // accepting again (also from another entry point of the same merge) creates nothing new
    const again = await ok<any>(correct({ involvementDecisionId: decisionId, compensate: true }));
    expect(again.compensation).toMatchObject({ kind: 'revert_card', status: 'already' });
    expect(again.compensation.card.ref).toBe(first.compensation.card.ref);
    expect(await revertCards()).toHaveLength(before + 1);
    expect((await offerOf(`involvementDecisionId=${decisionId}`)).taken).toMatchObject({ status: 'already' });
  });

  it('declining records the correction and creates nothing', async () => {
    const card = await w.card({ title: 'Rework search' });
    await q(`UPDATE cards SET finalize_result=$2::jsonb WHERE id=$1`, [
      card.id,
      JSON.stringify({ mergeCommit: 'ffeeddccbbaa' }),
    ]);
    const decisionId = await decision({ matter: 'sensitive_code', cardId: card.id });
    const before = (await revertCards()).length;
    const rowsBefore = (await rows()).length;
    const res = await ok<any>(correct({ involvementDecisionId: decisionId, compensate: false }));
    expect(res.compensation).toBeNull();
    expect(res.memoryId).toBeTruthy();
    expect(await revertCards()).toHaveLength(before);
    expect(await rows()).toHaveLength(rowsBefore);
    expect(
      (await q(`SELECT correction_id FROM involvement_decisions WHERE id=$1`, [decisionId]))[0]!
        .correction_id,
    ).toBe(res.correctionId);
  });

  it('offers nothing before the merge landed, for a PR-only card and for a design approval', async () => {
    const pending = await w.card({ title: 'Not merged yet' });
    expect(
      await offerOf(
        `involvementDecisionId=${await decision({ matter: 'section3:large_merge', cardId: pending.id })}`,
      ),
    ).toBeNull();
    const pr = await w.card({ title: 'PR only' });
    await q(`UPDATE cards SET finalize_result=$2::jsonb WHERE id=$1`, [
      pr.id,
      JSON.stringify({ prUrl: 'https://example.com/pr/1' }),
    ]);
    expect(
      await offerOf(`involvementDecisionId=${await decision({ matter: 'sensitive_code', cardId: pr.id })}`),
    ).toBeNull();
    const design = await w.card({ title: 'Design' });
    await q(`UPDATE cards SET finalize_result=$2::jsonb WHERE id=$1`, [
      design.id,
      JSON.stringify({ mergeCommit: '0123456789ab' }),
    ]);
    expect(
      await offerOf(
        `involvementDecisionId=${await decision({ matter: 'design_approval', cardId: design.id })}`,
      ),
    ).toBeNull();
  });
});

describe('a retirement: the way back is hiring again', () => {
  it('offers hire again; accepting hires one agent on the same terms with a new name, once', async () => {
    const hired = await w.hire('Marlowe', 'builder', 'senior');
    const agentId = (hired.agent?.id ?? hired.id) as string;
    await q(`UPDATE agents SET status='retired', retired_at=now(), allowed_project_ids='{}' WHERE id=$1`, [
      agentId,
    ]);
    const actionId = await action({ cls: 'agent.retire', result: { agentId } });

    const offer = await offerOf(`actionId=${actionId}`);
    expect(offer).toMatchObject({ kind: 'hire_again', taken: null });
    expect(offer.detail).toContain('Marlowe');

    const res = await ok<any>(correct({ actionId, compensate: true }));
    expect(res.compensation).toMatchObject({ kind: 'hire_again', status: 'created' });
    const newId = res.compensation.agent.id as string;
    const old = (await q(`SELECT * FROM agents WHERE id=$1`, [agentId]))[0]!;
    const hiredAgain = (await q(`SELECT * FROM agents WHERE id=$1`, [newId]))[0]!;
    expect(hiredAgain).toMatchObject({
      status: 'active',
      role_key: old.role_key,
      seniority: old.seniority,
      model: old.model,
      runtime: old.runtime,
      workstation_id: old.workstation_id,
    });
    expect(hiredAgain.name).not.toBe('Marlowe');

    const again = await ok<any>(correct({ actionId, compensate: true }));
    expect(again.compensation).toMatchObject({ kind: 'hire_again', status: 'already' });
    expect(
      (
        await q(`SELECT count(*)::int AS n FROM agents WHERE status='active' AND name=$1`, [hiredAgain.name])
      )[0]!.n,
    ).toBe(1);
  });

  it('refuses (nothing hired) when the computer is gone, and the correction still stands', async () => {
    const hired = await w.hire('Quill', 'builder', 'junior');
    const agentId = (hired.agent?.id ?? hired.id) as string;
    await q(`UPDATE agents SET status='retired', retired_at=now(), allowed_project_ids='{}' WHERE id=$1`, [
      agentId,
    ]);
    await q(`UPDATE agents SET workstation_id=NULL WHERE id=$1`, [agentId]);
    const actionId = await action({ cls: 'agent.retire', result: { agentId } });
    const active = (await q(`SELECT count(*)::int AS n FROM agents WHERE status='active'`))[0]!.n;
    const res = await ok<any>(correct({ actionId, compensate: true }));
    expect(res.compensation).toMatchObject({ kind: 'hire_again', status: 'refused' });
    expect((await q(`SELECT count(*)::int AS n FROM agents WHERE status='active'`))[0]!.n).toBe(active);
    expect(await q(`SELECT 1 FROM ceo_compensations WHERE key=$1`, [`rehire:${agentId}`])).toHaveLength(0);
    expect(res.correctionId).toBeTruthy();
  });
});

describe('a release: the way back is the previous release again', () => {
  const run = async (over: {
    project?: string;
    target?: string;
    commit: string;
    finished: string;
    status?: string;
  }) => {
    const id = randomUUID();
    await q(
      `INSERT INTO deploy_runs (id, org_id, project_id, recipe_id, env, target_name, hash, commit, deployed_commit, trigger, requested_by,
         status, created_at, finished_at, updated_at)
       VALUES ($1,$2,$3,$4,'production',$5,'h',$6,$6,'request','{}'::jsonb,$7,$8,$8,$8)`,
      [
        id,
        w.owner.id,
        over.project ?? w.projectId,
        randomUUID(),
        over.target ?? 'web-1',
        over.commit,
        over.status ?? 'succeeded',
        over.finished,
      ],
    );
    return id;
  };
  const release = async (runId: string) =>
    action({ cls: 'deploy.run', result: { runs: [{ runId, target: 'web-1', status: 'queued' }] } });

  it('offers the previous release of the same target when the decided one is still current', async () => {
    await run({ commit: 'aaaaaaa1111', finished: '2026-01-01T10:00:00Z', target: 'only-a' });
    const decided = await run({ commit: 'bbbbbbb2222', finished: '2026-01-02T10:00:00Z', target: 'only-a' });
    const actionId = await action({
      cls: 'deploy.run',
      result: { runs: [{ runId: decided, target: 'only-a', status: 'queued' }] },
    });
    const offer = await offerOf(`actionId=${actionId}`);
    expect(offer).toMatchObject({ kind: 'previous_release', taken: null });
    expect(offer.detail).toContain('aaaaaaa');
    expect(offer.detail).toContain('only-a');
  });

  it('offers nothing when there is no earlier release, or a newer release went out since', async () => {
    const lone = await run({ commit: 'ccccccc3333', finished: '2026-02-01T10:00:00Z', target: 'lone' });
    expect(
      await offerOf(
        `actionId=${await action({ cls: 'deploy.run', result: { runs: [{ runId: lone, target: 'lone', status: 'queued' }] } })}`,
      ),
    ).toBeNull();
    await run({ commit: 'ddddddd4444', finished: '2026-03-01T10:00:00Z', target: 'moved' });
    const old = await run({ commit: 'eeeeeee5555', finished: '2026-03-02T10:00:00Z', target: 'moved' });
    await run({ commit: 'fffffff6666', finished: '2026-03-03T10:00:00Z', target: 'moved' });
    expect(
      await offerOf(
        `actionId=${await action({ cls: 'deploy.run', result: { runs: [{ runId: old, target: 'moved', status: 'queued' }] } })}`,
      ),
    ).toBeNull();
  });

  it('accepting asks for the rollback through the usual command; a refusal is reported, recorded and may be tried again', async () => {
    await run({ commit: '1111111aaaa', finished: '2026-04-01T10:00:00Z', target: 'web-1' });
    const decided = await run({ commit: '2222222bbbb', finished: '2026-04-02T10:00:00Z', target: 'web-1' });
    const actionId = await release(decided);
    const res = await ok<any>(correct({ actionId, compensate: true }));
    expect(res.correctionId).toBeTruthy();
    expect(res.compensation.kind).toBe('previous_release');
    const row = (await q(`SELECT * FROM ceo_compensations WHERE key=$1`, [`rollback:${decided}`]))[0]!;
    expect(row.action_id).toBe(actionId);
    if (res.compensation.status === 'refused') {
      // nothing is set up to deploy here: the command said no, the claim was settled as failed, and it may be asked again
      expect(row.status).toBe('failed');
      const again = await ok<any>(correct({ actionId, compensate: true }));
      expect(again.compensation.status).not.toBe('already');
    } else {
      expect(row.status).toBe('done');
      const again = await ok<any>(correct({ actionId, compensate: true }));
      expect(again.compensation.status).toBe('already');
    }
  });
});

describe("what can be undone keeps today's flow", () => {
  it('offers nothing for an action with an inverse or a reversible decision, and compensate then does nothing', async () => {
    const bench = await action({
      cls: 'agent.bench',
      inverse: {
        kind: 'inverse',
        action: 'allow-restore',
        params: {},
        preconditions: {},
        label: 'Bring back',
      },
    });
    expect(await offerOf(`actionId=${bench}`)).toBeNull();
    const reversible = await decision({ matter: 'section3:large_merge', reversible: true });
    expect(await offerOf(`involvementDecisionId=${reversible}`)).toBeNull();
    const before = (await rows()).length;
    const res = await ok<any>(correct({ actionId: bench, compensate: true }));
    expect(res.compensation).toBeNull();
    expect(res.memoryId).toBeTruthy();
    expect(await rows()).toHaveLength(before);
  });

  it('refuses to combine the offer with undo or redo', async () => {
    const bench = await action({
      cls: 'agent.bench',
      inverse: {
        kind: 'inverse',
        action: 'allow-restore',
        params: {},
        preconditions: {},
        label: 'Bring back',
      },
    });
    const res = await correct({ actionId: bench, compensate: true, remedy: 'undo' });
    expect(res.status).toBe(400);
  });

  it('asks for a decision', async () => {
    expect((await owner('GET', '/api/ceo/corrections/offer')).status).toBe(400);
  });
});

describe('permissions', () => {
  it('a member cannot ask for the offer or accept it', async () => {
    const card = await w.card({ title: 'Members cannot' });
    await q(`UPDATE cards SET finalize_result=$2::jsonb WHERE id=$1`, [
      card.id,
      JSON.stringify({ mergeCommit: '9999999aaaaa' }),
    ]);
    const decisionId = await decision({ matter: 'section3:large_merge', cardId: card.id });
    const revertsBefore = (await revertCards()).length;
    const member = await w.t.userSession(`member-${randomUUID().slice(0, 6)}@example.com`);
    await w.t.addOrgMember(w.owner.id, member.id, 'member');
    const get = await w.t.req('GET', `/api/ceo/corrections/offer?involvementDecisionId=${decisionId}`, {
      cookie: member.cookie,
    });
    // refused outright, or answered for the member's own organization: never this organization's offer
    expect(get.status === 200 ? get.body.offer : null).toBeNull();
    const post = await w.t.req('POST', '/api/ceo/corrections', {
      cookie: member.cookie,
      body: { text: 'No right to', involvementDecisionId: decisionId, compensate: true },
    });
    expect(post.status).not.toBe(200);
    expect(await revertCards()).toHaveLength(revertsBefore);
  });
});
