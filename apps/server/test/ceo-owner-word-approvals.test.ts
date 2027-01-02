import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sessionOfUser } from '../src/auth/sessions.ts';
import { resolveDeskItem } from '../src/commands/desk.ts';
import { sweepSubworkflows } from '../src/commands/subworkflows.ts';
import { Browser } from './helpers/browser.ts';
import { appoint, ceo, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { designed, hireLeanTeam, leanPipeline, planned, resetLean } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { seed } from './helpers/seed.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, fullFields, ok, until, type World } from './helpers/world.ts';

/** Owner's decision D1 as the server reads it; flipped per test to cover both values. */
const d1 = vi.hoisted(() => ({ value: true }));
vi.mock('@aom/shared', async (importOriginal) => {
  const m = await importOriginal<Record<string, unknown>>();
  return {
    ...m,
    get OWNER_WORD_MAY_APPROVE_BOUND_MERGES() {
      return d1.value;
    },
  };
});

/**
 * The owner's word (GWP-606) on approvals: a design approval and a merge into the working branch are carried out on the
 * owner's verified message; a merge that needs the passkey only at the commit Ada showed, into the working branch, and
 * only while D1 allows it.
 */
let w: World;
let r: FakeRunner;
let b: Browser;
let p: ReturnType<typeof leanPipeline>;
let threadId: string;

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) });

beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' },
    project: { workflowKey: 'code' },
    lean: true,
    designGate: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  p = leanPipeline(w, r);
  await freshState();
  await resetLean();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await hireLeanTeam(w);
  await appoint(w);
  await keepOnline(w);
  threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId;
  b = await Browser.open(w.baseUrl, w.owner.cookie);
  await b.hello();
});
afterAll(async () => {
  b?.close();
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

let seq = 0;
let current: any;
async function openTurn(text: string) {
  w.t.clock.advance(1000);
  const body = `${text} [${++seq}]`;
  b.send({ type: 'chat.send', threadId, body, clientMsgId: `m-${seq}-${randomUUID()}` });
  current = (await r.waitFor('chat.start', (f: any) => f.message === body)) as any;
  current.messageId = (await q(`SELECT message_id FROM ceo_turns WHERE id=$1`, [current.chatId]))[0]!
    .message_id as string;
  return current;
}
const finish = async (start: any) => {
  r.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: 'done',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    runtimeSessionId: 'sess-x',
  });
  await until(
    async () =>
      (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='done'`, [start.chatId])).length === 1,
    5000,
    'turn done',
  );
  if (current === start) current = undefined;
};
afterEach(async () => {
  d1.value = true;
  if (!current) return;
  const open = (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='running'`, [current.chatId])).length;
  if (open) await finish(current).catch(() => undefined);
  current = undefined;
});
const rpc = (start: any, params: Record<string, unknown>) => ceo(r, start.chatId, params);

async function present(...items: string[]) {
  const t = await openTurn('what needs me?');
  const res = await rpc(t, { op: 'desk_present', items });
  expect(res.ok).toBe(true);
  await finish(t);
  return res.result;
}
async function sayYes(id: string, words = 'yes, approve') {
  const t = await openTurn(words);
  const res = (await rpc(t, { op: 'owner_word', message: t.messageId, item: id, choice: 'approve', words }))
    .result;
  await finish(t);
  return res;
}
const status = async (id: string) => (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]!.status;
const passkeyAsked = async (cardId: string) =>
  (
    await q(
      `SELECT 1 FROM events WHERE type LIKE 'Passkey%' AND (payload->>'cardId'=$1::text OR payload->>'deskItemId' IN
         (SELECT id::text FROM desk_items WHERE card_id=$1::uuid))`,
      [cardId],
    )
  ).length;

describe("a design approval on the owner's word", () => {
  it('approves the design at the design gate: the card moves on to Build and no passkey is asked', async () => {
    await q('UPDATE projects SET design_gate=true WHERE id=$1', [w.projectId]);
    const card = await w.card({
      title: 'Design on the word',
      fields: fullFields({ affectedAreas: 'apps/web/src/components/' }),
    });
    await p.run('Pia', planned());
    await p.run('Arc', designed(card.ref));
    await sweepSubworkflows(w.t.app.ctx);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'design_gate' });
    const item = (
      await q(`SELECT id FROM desk_items WHERE card_id=$1 AND subkind='approval_step' AND status='open'`, [
        card.id,
      ])
    )[0]!.id as string;
    await present(item);
    const res = await sayYes(item, 'yes, approve the design');
    expect(res).toMatchObject({ status: 'decided' });
    expect((await cardRow(card.id)).stage).toBe('build');
    expect(await status(item)).not.toBe('open');
    expect(await passkeyAsked(card.id)).toBe(0);
    const rec = (
      await q(`SELECT * FROM owner_word_decisions WHERE desk_item_id=$1 AND outcome='decided'`, [item])
    )[0]!;
    expect(rec).toMatchObject({ owner_user_id: w.owner.id, card_id: card.id, card_ref: card.ref });
    expect(rec.choice).toMatchObject({ choice: 'approve', resolution: 'approved' });
    // the step was the owner's decision, with the mark, not Ada's involvement
    const resolved = (
      await q(`SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`, [
        item,
      ])
    )[0]!;
    expect(resolved.payload.ownerWord).toMatchObject({ messageId: rec.message_id, threadId });
    expect(resolved.payload.by).toEqual({ kind: 'user', userId: w.owner.id });
    await q('UPDATE projects SET design_gate=false WHERE id=$1', [w.projectId]);
  });
});

const SHOWN = 'c3'.repeat(20);
const MOVED = 'd4'.repeat(20);

/** A large change waiting on the Desk for the merge approval into `base`, at commit `SHOWN`. */
async function largeMerge(base = 'development') {
  await q(`UPDATE project_repos SET working_branch='development', main_branch='main' WHERE id=$1`, [
    w.repoId,
  ]);
  const card = await w.card({ title: `Large merge into ${base}` });
  await q(
    `UPDATE cards SET status='waiting', stage='finalize', finalize_state='awaiting_approval', finalize_action='merge',
            claim_id=NULL, head_sha=$2, base_branch=$3, repo_id=$4, home_workstation_id=$5,
            branch_name=$6, worktree_path='/w/x'
      WHERE id=$1`,
    [card.id, SHOWN, base, w.repoId, w.workstationId, `guildwise/${card.ref.toLowerCase()}`],
  );
  const id = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: id,
          kind: 'approval',
          subkind: 'large_merge',
          title: `Merge ${card.ref}`,
          body: '',
          options: [],
          blocking: false,
          pinned: true,
          cardId: card.id,
          affectedCardIds: [card.id],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
    },
  ]);
  return { id, card };
}
const finalizeCommands = (cardId: string) =>
  q(`SELECT payload FROM runner_commands WHERE type='finalize.execute' AND payload->>'cardId'=$1`, [cardId]);
const expectMergePasskey = async (res: any, id: string, cardId: string) => {
  expect(res).toMatchObject({
    status: 'refused',
    code: 'needs_passkey',
    category: 'merge_passkey',
    link: `/desk/${id}`,
  });
  expect(res.message).toContain('needs your passkey');
  expect(await status(id)).toBe('open');
  expect(await finalizeCommands(cardId)).toHaveLength(0);
  expect(await cardRow(cardId)).toMatchObject({ finalize_state: 'awaiting_approval' });
};

describe("a merge into the working branch on the owner's word (D1)", () => {
  it('a large merge at the commit Ada showed is approved without the passkey and lands only that commit', async () => {
    const { id, card } = await largeMerge();
    const shown = await present(id);
    expect(shown.items[0]).toMatchObject({ id, ownerWord: true });
    const res = await sayYes(id, 'yes, merge it');
    expect(res).toMatchObject({ status: 'decided' });
    expect(await status(id)).not.toBe('open');
    const cmds = await finalizeCommands(card.id);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.payload).toMatchObject({
      action: 'merge',
      expectedSha: SHOWN,
      baseBranch: 'development',
    });
    expect(await passkeyAsked(card.id)).toBe(0);
  });

  it('refused with "needs your passkey" when the card head moved after Ada showed it', async () => {
    const { id, card } = await largeMerge();
    await present(id);
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, MOVED]);
    await expectMergePasskey(await sayYes(id, 'yes, merge it'), id, card.id);
  });

  it('refused with "needs your passkey" when the merge goes into the main branch', async () => {
    const { id, card } = await largeMerge('main');
    await present(id);
    await expectMergePasskey(await sayYes(id, 'yes, merge it'), id, card.id);
  });

  it('refused with "needs your passkey" when the working branch is the main branch', async () => {
    const { id, card } = await largeMerge();
    await q(`UPDATE project_repos SET main_branch='development' WHERE id=$1`, [w.repoId]);
    await present(id);
    await expectMergePasskey(await sayYes(id, 'yes, merge it'), id, card.id);
  });

  it("refused when only another repository of the project has this working branch, not the card's own", async () => {
    const { id, card } = await largeMerge();
    // the card's own repository works on main; a second repository of the same project works on development
    await q(`UPDATE project_repos SET working_branch='main', main_branch='main' WHERE id=$1`, [w.repoId]);
    const other = randomUUID();
    await q(
      `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, main_branch)
       VALUES ($1, $2, 'other', 'https://example.com/acme/other.git', $3, 'development', 'main')`,
      [other, w.projectId, `example.com/acme/other-${other}`],
    );
    try {
      await present(id);
      await expectMergePasskey(await sayYes(id, 'yes, merge it'), id, card.id);
    } finally {
      await q('UPDATE project_repos SET removed_at=now() WHERE id=$1', [other]);
    }
  });

  it('refused with "needs your passkey" when D1 is off (OWNER_WORD_MAY_APPROVE_BOUND_MERGES false)', async () => {
    const { id, card } = await largeMerge();
    const shown = await present(id);
    d1.value = false;
    await expectMergePasskey(await sayYes(id, 'yes, merge it'), id, card.id);
    expect(shown.items[0]).toMatchObject({ id });
  });

  it('a "no" on a large merge needs no passkey: the merge is not done', async () => {
    const { id, card } = await largeMerge();
    await present(id);
    const t = await openTurn('no, not now');
    const res = (
      await rpc(t, {
        op: 'owner_word',
        message: t.messageId,
        item: id,
        choice: 'reject',
        words: 'no, not now',
      })
    ).result;
    await finish(t);
    expect(res).toMatchObject({ status: 'decided' });
    expect(await finalizeCommands(card.id)).toHaveLength(0);
  });

  it('under the lock: a bound approval whose commit is no longer the head is refused, and no mark means the passkey', async () => {
    const { id, card } = await largeMerge();
    const ctx = w.t.app.ctx;
    const ownerUser = (await sessionOfUser(ctx, w.owner.id)).user;
    const mark = {
      decisionId: randomUUID(),
      ownerUserId: w.owner.id,
      threadId,
      messageId: randomUUID(),
      turnId: randomUUID(),
      words: 'yes, merge it',
      carriedByAgentId: randomUUID(),
    };
    // the head moved between the check and the transaction
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, MOVED]);
    await expect(
      resolveDeskItem(
        ctx,
        ownerUser,
        id,
        { resolution: 'approved' },
        { ownerWord: mark, ownerWordBoundSha: SHOWN },
      ),
    ).rejects.toMatchObject({ code: 'stale' });
    // a bound commit without the owner's word is no stand-in for the passkey
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHOWN]);
    await expect(
      resolveDeskItem(ctx, ownerUser, id, { resolution: 'approved' }, { ownerWordBoundSha: SHOWN }),
    ).rejects.toMatchObject({ code: 'passkey_required' });
    expect(await status(id)).toBe('open');
    expect(await finalizeCommands(card.id)).toHaveLength(0);
  });
});
