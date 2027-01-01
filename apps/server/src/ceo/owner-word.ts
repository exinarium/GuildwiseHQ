import { randomUUID } from 'node:crypto';
import {
  anchorOk,
  choiceInWords,
  OWNER_WORD_MAY_APPROVE_BOUND_MERGES,
  OWNER_WORD_REFUSAL_TEXT,
  type OwnerWordCategory,
  type OwnerWordChoice,
  type OwnerWordMark,
  type OwnerWordRefusal,
  ownerWordGate,
  ownerWordItemLink,
  ownerWordPasskeyText,
  type PastedRange,
  viaAdaLine,
  viaAdaMessageLink,
  wordsInOwnText,
} from '@aom/shared';
import { orgOwnerId } from '../auth/org-context.ts';
import { sessionOfUser } from '../auth/sessions.ts';
import { decideStepOnOwnersWord } from '../commands/approval.ts';
import { cardMessage } from '../commands/common.ts';
import { answerDeskItem, dismissDeskItem, resolveDeskItem } from '../commands/desk.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { deskDecisionOf } from '../desk/choices.ts';
import { HttpError } from '../errors.ts';
import { dismissOnlyCloses } from '../queries/desk.ts';
import type { CeoCall } from './gateway.ts';

/** A listed item stays answerable on the owner's word for this long. */
export const PRESENTATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface OwnerWordRequest {
  message?: string | undefined;
  item: string;
  choice: OwnerWordChoice;
  words: string;
  text?: string | undefined;
  note?: string | undefined;
}

export type OwnerWordResult =
  | { status: 'decided'; decisionId: string; message: string }
  | { status: 'duplicate'; decisionId: string; message: string }
  | {
      status: 'refused';
      code: OwnerWordRefusal | `command:${string}`;
      category?: OwnerWordCategory;
      message: string;
      link: string;
    };

/** The call is the owner's own chat turn: a running owner turn of the browser session, nothing from outside. */
export function ownerTurnOf(call: CeoCall): Row | null {
  const { turn, origin } = call;
  if (call.kind !== 'owner' || !turn) return null;
  if (turn.mode !== 'owner' || turn.status !== 'running') return null;
  if (
    origin.fromKey ||
    origin.untrusted ||
    origin.order ||
    origin.acceptedFrom ||
    origin.keyChatOnly ||
    origin.phoneChatOnly
  )
    return null;
  return turn;
}

/**
 * `aom ceo desk present`: Ada lists Desk items for the owner in this conversation. The server records the list (the
 * numbers the owner may answer with, and the commit of a merge) and returns the lines Ada shows.
 */
export async function presentDeskItems(
  ctx: Ctx,
  call: CeoCall,
  itemIds: string[],
): Promise<{ text: string; items: Array<Record<string, unknown>> } | string> {
  const turn = ownerTurnOf(call);
  if (!turn) return "Desk items are listed for the owner in the owner's own chat turn only";
  const ids = [...new Set(itemIds)];
  const found = await rows(
    ctx.pool,
    `SELECT d.*, c.ref AS card_ref, c.head_sha AS card_head_sha
       FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id
      WHERE d.org_id=$1 AND d.id = ANY($2::uuid[])`,
    [call.orgId, ids],
  );
  const byId = new Map(found.map((r) => [r.id as string, r]));
  const missing = ids.filter((id) => !byId.get(id) || byId.get(id)?.status !== 'open');
  if (missing.length) return `not an open Desk item of this organization: ${missing.join(', ')}`;
  await recordPresentation(
    ctx,
    call,
    turn,
    ids.map((id) => ({ id, version: (byId.get(id) as Row).card_head_sha ?? null })),
  );
  const lines: string[] = [];
  const items: Array<Record<string, unknown>> = [];
  for (const [i, id] of ids.entries()) {
    const d = byId.get(id) as Row;
    const position = i + 1;
    const gate = ownerWordGate({
      kind: d.kind,
      subkind: d.subkind,
      data: d.data,
      dismissOnlyCloses: dismissOnlyCloses(d),
      resolution: 'approved',
    });
    const options = ((d.options ?? []) as Array<{ id: string; label: string }>).map((o) => o.label);
    const passkey = gate.ok ? '' : ` (needs your passkey: ${ownerWordItemLink(id)})`;
    lines.push(
      `${position}. ${d.card_ref ? `${d.card_ref}: ` : ''}${d.title}${options.length ? ` [${options.join(' / ')}]` : ''}${passkey}`,
    );
    items.push({ position, id, title: d.title, cardRef: d.card_ref ?? null, options, ownerWord: gate.ok });
  }
  return { text: lines.join('\n'), items };
}

/**
 * Records the list Ada shows the owner in this turn: one `ada_desk_presentations` row per item, numbered in order, with
 * the card's head commit (the version a merge is bound to). The numbers the owner answers with resolve against it.
 */
export async function recordPresentation(
  ctx: Ctx,
  call: CeoCall,
  turn: Row,
  items: Array<{ id: string; version: string | null; advised?: string | null }>,
): Promise<void> {
  const now = ctx.clock.now();
  for (const [i, it] of items.entries())
    await ctx.pool.query(
      `INSERT INTO ada_desk_presentations (id, org_id, thread_id, turn_id, desk_item_id, position, list_size, version,
                                           advised_choice, presented_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        randomUUID(),
        call.orgId,
        turn.thread_id,
        turn.id,
        it.id,
        i + 1,
        items.length,
        it.version,
        it.advised ?? null,
        now,
      ],
    );
}

interface Refusal {
  code: OwnerWordRefusal | `command:${string}`;
  category?: OwnerWordCategory;
  message?: string;
}

/**
 * `aom ceo owner-word`: Ada carries out one Desk decision on the owner's word. Every check reads the server's own rows;
 * nothing Ada says about who spoke counts. A refusal is logged and leaves the item waiting.
 */
export async function carryOutOwnerWord(
  ctx: Ctx,
  call: CeoCall,
  req: OwnerWordRequest,
): Promise<OwnerWordResult> {
  const link = ownerWordItemLink(req.item);
  const refuse = async (r: Refusal, extra: Partial<RecordRow> = {}): Promise<OwnerWordResult> => {
    const message = r.message ?? OWNER_WORD_REFUSAL_TEXT[r.code as OwnerWordRefusal] ?? r.code;
    await writeRecord(ctx.pool, {
      orgId: call.orgId,
      outcome: 'refused',
      code: r.code,
      category: r.category ?? null,
      words: req.words.slice(0, 500),
      deskItemId: req.item,
      choice: { choice: req.choice },
      agentId: call.agent.id,
      at: ctx.clock.now(),
      messageId: req.message ?? null,
      threadId: call.turn?.thread_id ?? null,
      turnId: call.turn?.id ?? null,
      ...extra,
    });
    ctx.log.warn({ orgId: call.orgId, item: req.item, code: r.code }, "owner's word refused");
    return {
      status: 'refused',
      code: r.code,
      ...(r.category ? { category: r.category } : {}),
      message,
      link,
    };
  };

  // 1. The owner's own chat turn, nothing else.
  const turn = ownerTurnOf(call);
  if (!turn) return refuse({ code: 'not_owner_turn' });
  // 2. The message this turn answers.
  if (!req.message) return refuse({ code: 'no_message' });
  if (req.message !== turn.message_id) return refuse({ code: 'not_this_turn' });
  // 3. A genuine message by the current owner, typed in their own browser session in their own thread with Ada.
  const ownerId = await orgOwnerId(ctx.pool, call.orgId);
  const msg = await one(
    ctx.pool,
    `SELECT m.id, m.body, m.data, m.created_at, m.author_kind, m.author_user_id, th.created_by, th.agent_id,
            th.kind AS thread_kind, th.deleted_at, t.source, u.kind AS user_kind, u.status AS user_status
       FROM ceo_turns t
       JOIN thread_messages m ON m.id = t.message_id AND m.thread_id = t.thread_id
       JOIN threads th ON th.id = t.thread_id
       LEFT JOIN users u ON u.id = m.author_user_id
      WHERE t.id=$1 AND t.org_id=$2 AND m.id=$3`,
    [turn.id, call.orgId, req.message],
  );
  if (!msg) return refuse({ code: 'unknown_message' });
  if (msg.author_kind !== 'user') return refuse({ code: 'agent_message' });
  const data = (msg.data ?? {}) as { outside?: unknown; pasted?: PastedRange[] };
  if (data.outside || msg.source !== 'web_session') return refuse({ code: 'api_message' });
  if (
    msg.author_user_id !== ownerId ||
    msg.created_by !== ownerId ||
    msg.user_kind !== 'user' ||
    msg.user_status !== 'active'
  )
    return refuse({ code: 'not_owner' });
  if (msg.thread_kind !== 'chat' || msg.agent_id !== call.ceo.agentId || msg.deleted_at)
    return refuse({ code: 'unknown_message' });
  // 4. The owner's own words: not quoted, pasted or forwarded.
  const verbatim = wordsInOwnText(
    msg.body as string,
    req.words,
    Array.isArray(data.pasted) ? data.pasted : [],
  );
  if (!verbatim) return refuse({ code: 'words_not_owners' }, { ownerUserId: ownerId });
  // Idempotency: the same message, and every message it sends again (a chain of "Send again"), decide an item once.
  const done = await one(
    ctx.pool,
    `WITH RECURSIVE chain(id, depth) AS (
       SELECT $1::uuid, 0
       UNION
       SELECT (m.data->>'resendOf')::uuid, c.depth + 1
         FROM chain c JOIN thread_messages m ON m.id = c.id
        WHERE m.data->>'resendOf' ~* '^[0-9a-f-]{36}$' AND c.depth < 50
     )
     SELECT id FROM owner_word_decisions
      WHERE message_id IN (SELECT id FROM chain) AND desk_item_id=$2 AND outcome='decided' LIMIT 1`,
    [req.message, req.item],
  );
  if (done) return { status: 'duplicate', decisionId: done.id, message: 'already decided on this message' };
  // 5. The item was listed in this conversation before the message, and the words name it.
  const item = await one(
    ctx.pool,
    `SELECT d.*, c.ref AS card_ref FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id
      WHERE d.id=$1 AND d.org_id=$2`,
    [req.item, call.orgId],
  );
  const shown = item
    ? await one(
        ctx.pool,
        `SELECT p.* FROM ada_desk_presentations p JOIN ceo_turns pt ON pt.id = p.turn_id
          WHERE p.thread_id=$1 AND p.desk_item_id=$2 AND p.presented_at < $3 AND p.presented_at > $4
            AND pt.mode='owner' AND p.turn_id <> $5
          ORDER BY p.presented_at DESC LIMIT 1`,
        [
          turn.thread_id,
          req.item,
          msg.created_at,
          new Date(new Date(msg.created_at).getTime() - PRESENTATION_MAX_AGE_MS),
          turn.id,
        ],
      )
    : undefined;
  if (!item || item.status !== 'open' || !shown)
    return refuse({ code: 'not_in_conversation' }, { ownerUserId: ownerId });
  const latest = await one(
    ctx.pool,
    `SELECT turn_id, presented_at FROM ada_desk_presentations
      WHERE thread_id=$1 AND presented_at < $2 ORDER BY presented_at DESC LIMIT 1`,
    [turn.thread_id, msg.created_at],
  );
  const inLatest = latest?.turn_id === shown.turn_id;
  if (!inLatest || !anchorOk(verbatim, { position: shown.position, cardRef: item.card_ref }, shown.list_size))
    return refuse({ code: 'item_not_named' }, { ownerUserId: ownerId });
  // 6. The words say this choice.
  const options = (item.options ?? []) as Array<{ id: string; label: string; kind?: string }>;
  const optionId = req.choice.startsWith('option:') ? req.choice.slice('option:'.length) : undefined;
  const option = optionId ? options.find((o) => o.id === optionId) : undefined;
  if (optionId && !option)
    return refuse({ code: 'choice_not_in_words', message: 'not an option of this item' });
  // The advice the list showed (recorded with the list, never a later recommendation): a plain yes accepts only that
  // answer option.
  const advisedChoice = shown.advised_choice
    ? deskDecisionOf(item)?.choices.find((c) => c.id === shown.advised_choice)
    : undefined;
  const recommendedOptionId =
    advisedChoice?.effect.via === 'answer' ? (advisedChoice.effect.optionId ?? null) : null;
  const said = choiceInWords(verbatim, req.choice, {
    ...(option ? { option } : {}),
    recommendedOptionId,
    approve: options
      .filter((o) => /approve|accept|yes|finish|merge|do it/i.test(o.label))
      .map((o) => o.label),
    reject: options.filter((o) => /reject|not now|keep|send back|no\b/i.test(o.label)).map((o) => o.label),
  });
  if (!said.ok) return refuse({ code: said.code }, { ownerUserId: ownerId });
  if (req.choice === 'answer' && !req.text?.trim())
    return refuse({ code: 'choice_not_in_words', message: 'give the answer to file (--text)' });
  // 7. The gate: what always needs the owner's passkey, for a yes and a no alike.
  const resolution = resolutionOf(item, req.choice);
  const gate = ownerWordGate({
    kind: item.kind,
    subkind: item.subkind,
    data: item.data,
    dismissOnlyCloses: dismissOnlyCloses(item),
    resolution,
    mayApproveBoundMerges: OWNER_WORD_MAY_APPROVE_BOUND_MERGES,
  });
  if (!gate.ok)
    return refuse(
      {
        code: 'needs_passkey',
        category: gate.category,
        message: ownerWordPasskeyText(item.title, gate.category, item.id),
      },
      { ownerUserId: ownerId },
    );
  let boundSha: string | undefined;
  if (gate.boundMerge) {
    const bound = await boundMergeSha(ctx.pool, item, shown.version);
    if (!bound)
      return refuse(
        {
          code: 'needs_passkey',
          category: 'merge_passkey',
          message: ownerWordPasskeyText(item.title, 'merge_passkey', item.id),
        },
        { ownerUserId: ownerId },
      );
    boundSha = bound;
  }

  // Carry it out: the owner's own command, as the owner, with the record in the same transaction.
  const decisionId = randomUUID();
  const mark: OwnerWordMark = {
    decisionId,
    ownerUserId: ownerId,
    threadId: turn.thread_id,
    messageId: req.message,
    turnId: turn.id,
    words: verbatim.slice(0, 500),
    carriedByAgentId: call.agent.id,
  };
  const owner = (await sessionOfUser(ctx, ownerId)).user;
  const choice = {
    choice: req.choice,
    resolution,
    ...(option ? { optionId: option.id, optionLabel: option.label } : {}),
    ...(req.text ? { answer: req.text } : {}),
  };
  const withinTx = async (tx: Tx) => {
    await writeRecord(tx, {
      id: decisionId,
      orgId: call.orgId,
      outcome: 'decided',
      code: null,
      category: null,
      ownerUserId: ownerId,
      words: mark.words,
      threadId: turn.thread_id,
      messageId: req.message as string,
      turnId: turn.id,
      deskItemId: item.id,
      cardId: item.card_id ?? null,
      cardRef: item.card_ref ?? null,
      choice,
      agentId: call.agent.id,
      at: ctx.clock.now(),
    });
    if (item.card_id) {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [item.card_id]);
      if (card)
        await ctx.store.append(
          [
            cardMessage(
              card,
              { kind: 'agent', agentId: call.agent.id },
              'answer',
              `${decidedByLine(owner.displayName, mark.words)} (${choiceWords(choice)}). Message: ${viaAdaMessageLink(mark)}`,
              {
                deskItemId: item.id,
                ownerWord: { decisionId, threadId: mark.threadId, messageId: mark.messageId },
              },
            ),
          ],
          { tx },
        );
    }
  };
  try {
    if (item.subkind === 'approval_step') {
      if (resolution !== 'approved' && resolution !== 'rejected')
        return refuse({ code: 'choice_not_in_words', message: 'an approval is approved or sent back' });
      const stale = await decideStepOnOwnersWord(
        ctx,
        owner,
        item.card_id,
        resolution === 'approved' ? 'approved' : 'sent_back',
        req.note,
        resolution === 'approved' ? (shown.version ?? undefined) : undefined,
        { ownerWord: mark, boundSha, withinTx },
      );
      if (stale)
        return refuse({
          code: 'command:stale',
          message: 'the code changed after you showed it: show it again',
        });
    } else if (resolution === 'answered') {
      await answerDeskItem(
        ctx,
        owner,
        item.id,
        {
          answer: (req.text ?? option?.label ?? verbatim).trim(),
          ...(option ? { optionId: option.id } : {}),
          ledger: { scope: 'decision' },
          remember: false,
        },
        { ownerWord: mark, withinTx },
      );
    } else if (resolution === 'dismissed') {
      await dismissDeskItem(ctx, owner, item.id, req.note, { ownerWord: mark, withinTx });
    } else {
      await resolveDeskItem(
        ctx,
        owner,
        item.id,
        {
          resolution: resolution as 'approved' | 'rejected' | 'acknowledged',
          ...(req.note ? { note: req.note } : {}),
        },
        { ownerWord: mark, withinTx, ownerWordBoundSha: boundSha },
      );
    }
  } catch (err) {
    if (err instanceof HttpError) return refuse({ code: `command:${err.code}`, message: err.message });
    throw err;
  }
  return { status: 'decided', decisionId, message: `${decidedByLine(owner.displayName, mark.words)}` };
}

/** The resolution a choice makes on this item. */
function resolutionOf(item: Row, choice: OwnerWordChoice): string {
  // An approval step is asked as a question with Approve / Send back; it is decided on its card, never answered.
  if (item.subkind === 'approval_step') {
    if (choice === 'approve' || choice === 'option:approve') return 'approved';
    if (choice === 'reject' || choice === 'option:send_back') return 'rejected';
    return 'dismissed';
  }
  const isQuestion = item.kind === 'question' || item.kind === 'escalation';
  if (isQuestion) return choice === 'dismiss' ? 'dismissed' : 'answered';
  if (choice === 'approve' || choice.startsWith('option:') || choice === 'answer') return 'approved';
  if (choice === 'reject') return 'rejected';
  if (choice === 'acknowledge') return 'acknowledged';
  return 'dismissed';
}

/**
 * D1: a passkey-bound merge on the owner's word only into the project's working branch (never the main branch) and only at
 * the commit Ada showed, which must still be the card's head. Returns that commit, or null.
 */
async function boundMergeSha(db: Queryable, item: Row, shownSha: string | null): Promise<string | null> {
  if (!item.card_id || !shownSha) return null;
  const card = await one(db, 'SELECT project_id, repo_id, base_branch, head_sha FROM cards WHERE id=$1', [
    item.card_id,
  ]);
  if (!card?.base_branch || !card.repo_id || card.head_sha !== shownSha) return null;
  // The card's own repository: in a project with several, another repository's working branch does not count.
  const repo = await one(
    db,
    `SELECT 1 FROM project_repos WHERE id=$1 AND project_id=$2 AND working_branch=$3
        AND (main_branch IS NULL OR main_branch <> working_branch)`,
    [card.repo_id, card.project_id, card.base_branch],
  );
  return repo ? shownSha : null;
}

export const decidedByLine = viaAdaLine;

function choiceWords(c: { resolution: string; optionLabel?: string }): string {
  if (c.optionLabel) return c.optionLabel;
  const words: Record<string, string> = {
    approved: 'approved',
    rejected: 'not now',
    dismissed: 'dismissed',
    acknowledged: 'noted',
    answered: 'answered',
  };
  return words[c.resolution] ?? c.resolution;
}

interface RecordRow {
  id?: string;
  orgId: string;
  outcome: 'decided' | 'refused';
  code: string | null;
  category: string | null;
  ownerUserId?: string | null;
  words: string;
  threadId?: string | null;
  messageId?: string | null;
  turnId?: string | null;
  deskItemId: string;
  cardId?: string | null;
  cardRef?: string | null;
  choice: Record<string, unknown>;
  agentId: string;
  at: Date;
}

async function writeRecord(db: Queryable, r: RecordRow): Promise<void> {
  await db.query(
    `INSERT INTO owner_word_decisions (id, org_id, outcome, code, category, owner_user_id, words, thread_id, message_id,
       turn_id, desk_item_id, card_id, card_ref, choice, carried_by_agent_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16)`,
    [
      r.id ?? randomUUID(),
      r.orgId,
      r.outcome,
      r.code,
      r.category,
      r.ownerUserId ?? null,
      r.words,
      r.threadId ?? null,
      r.messageId ?? null,
      r.turnId ?? null,
      r.deskItemId,
      r.cardId ?? null,
      r.cardRef ?? null,
      JSON.stringify(r.choice),
      r.agentId,
      r.at,
    ],
  );
}
