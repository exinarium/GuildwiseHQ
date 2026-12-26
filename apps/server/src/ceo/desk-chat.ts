import { randomUUID } from 'node:crypto';
import {
  byUrgency,
  DESK_CHAT_LIST_MAX,
  DESK_CHAT_MORE,
  DESK_CHAT_WORDS,
  type DeskChatItemFacts,
  type DeskChatLeaveWhy,
  type DeskChatOutcome,
  type DeskChoice,
  type DeskItemDecision,
  type DeskTurnData,
  deskChatChoiceOf,
  deskChatRef,
  deskOnlyLine,
  ownerWordChoiceOf,
  ownerWordGate,
  ownerWordItemLink,
  ownerWordPasskeyText,
  passkeyLine,
  readbackLine,
  renderCeoData,
  waitingLine,
  yesNoOf,
} from '@aom/shared';
import { orgOwnerId } from '../auth/org-context.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { deskDecisionOf } from '../desk/choices.ts';
import { DESK_VISIBLE, dismissOnlyCloses } from '../queries/desk.ts';
import { DESK_WAITING_SQL, holdOf } from '../queries/desk-attention.ts';
import type { CeoCall } from './gateway.ts';
import { carryOutOwnerWord, ownerTurnOf, PRESENTATION_MAX_AGE_MS, recordPresentation } from './owner-word.ts';

/** Items Ada reports elsewhere (her own permission asks, notices, reports, digests), never in "what needs me?". */
export const NOT_LISTED = ['ceo_permission', 'ceo_notice', 'ceo_report', 'digest'];

export interface DeskChatRequest {
  sub: 'waiting' | 'decide' | 'clarify' | 'leave';
  more?: boolean | undefined;
  items?: string[] | undefined;
  choice?: string | undefined;
  note?: string | undefined;
  words?: string | undefined;
  question?: string | undefined;
  options?: string[] | undefined;
  why?: DeskChatLeaveWhy | undefined;
}

/** What a sub-command answers: a refusal is a string (the gateway turns it into an error). */
export type DeskChatReply = Record<string, unknown> | string;

const ITEM_SELECT = `
SELECT d.*, c.ref AS card_ref, c.base_branch AS card_base_branch, c.stage AS card_stage, c.head_sha AS card_head_sha,
       (SELECT count(*)::int FROM card_dependencies cd JOIN cards dc ON dc.id = cd.card_id
         WHERE d.card_id IS NOT NULL AND cd.depends_on_card_id = d.card_id
           AND dc.status NOT IN ('done','cancelled')) AS open_dependents
  FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id`;

/** The facts of one item the lines are made of. */
export function factsOf(r: Row): DeskChatItemFacts & { decision: DeskItemDecision | null } {
  const hold = holdOf(r);
  const data = (r.data ?? {}) as Record<string, unknown>;
  return {
    id: r.id,
    kind: r.kind,
    subkind: r.subkind ?? null,
    title: String(r.title ?? ''),
    cardRef: r.card_ref ?? null,
    baseBranch: r.card_base_branch ?? null,
    stage: r.card_stage ?? null,
    holdAction: hold.action,
    holdLabel: hold.label,
    subjectRef: hold.subject.ref ?? (typeof data.environment === 'string' ? data.environment : null),
    urgent: r.pinned === true,
    pinned: r.pinned === true,
    blocking: r.blocking === true,
    affectedCount: Array.isArray(r.affected_card_ids) ? r.affected_card_ids.length : 0,
    openDependents: Number(r.open_dependents ?? 0),
    createdAt: r.created_at,
    decision: deskDecisionOf(r),
  };
}

/** Whether the owner's word may decide the item at all (the shared gate, as `desk present` reads it). */
function passkeyOnlyOf(r: Row): boolean {
  return !ownerWordGate({
    kind: r.kind,
    subkind: r.subkind,
    data: r.data,
    dismissOnlyCloses: dismissOnlyCloses(r),
    resolution: 'approved',
  }).ok;
}

/** The item has no choice the owner's-word path can carry out: the owner decides it on the Desk. */
function deskOnlyOf(decision: DeskItemDecision | null): boolean {
  return !decision || !decision.choices.some((c) => ownerWordChoiceOf(c) !== null);
}

async function waitingRows(ctx: Ctx, orgId: string, ownerId: string): Promise<Row[]> {
  return rows(
    ctx.pool,
    `${ITEM_SELECT}
      WHERE d.org_id = $2 AND ${DESK_VISIBLE} AND d.routed_to = 'manager' AND ${DESK_WAITING_SQL}
        AND COALESCE(d.subkind, '') <> ALL($3::text[])`,
    [ownerId, orgId, NOT_LISTED],
  );
}

const hasListThisTurn = async (db: Queryable, turnId: string) =>
  !!(await one(db, 'SELECT 1 FROM ada_desk_presentations WHERE turn_id=$1 LIMIT 1', [turnId]));

/** `desk waiting`: what needs the owner, most urgent first, recorded as this turn's list. */
async function waiting(ctx: Ctx, call: CeoCall, turn: Row, more: boolean): Promise<DeskChatReply> {
  if (await hasListThisTurn(ctx.pool, turn.id))
    return 'one_list_per_turn: you already listed Desk items in this turn; the owner answers that list';
  const ownerId = await orgOwnerId(ctx.pool, call.orgId);
  const all = (await waitingRows(ctx, call.orgId, ownerId))
    .map((r) => ({ r, f: factsOf(r) }))
    .sort((a, b) => byUrgency(a.f, b.f));
  if (!all.length) return { text: DESK_CHAT_WORDS.none, items: [], more: 0 };
  const shown = all.slice(0, more ? DESK_CHAT_MORE : DESK_CHAT_LIST_MAX);
  await recordPresentation(
    ctx,
    call,
    turn,
    shown.map(({ r, f }) => ({
      id: r.id,
      version: r.card_head_sha ?? null,
      advised: f.decision?.recommended?.choiceId ?? null,
    })),
  );
  const now = ctx.clock.now();
  const lines: string[] = [];
  const items = shown.map(({ r, f }, i) => {
    const link = ownerWordItemLink(r.id);
    const passkeyOnly = passkeyOnlyOf(r);
    const deskOnly = !passkeyOnly && deskOnlyOf(f.decision);
    lines.push(waitingLine(i + 1, f, now, { passkeyOnly, deskOnly, link }));
    const rec = f.decision?.recommended;
    const advised = rec ? f.decision?.choices.find((c) => c.id === rec.choiceId) : undefined;
    const yn = yesNoOf(f.decision);
    return {
      n: i + 1,
      itemId: r.id,
      ref: deskChatRef(f),
      what: lines[i],
      advice: advised ? { choiceId: advised.id, label: advised.label, reason: rec?.reason ?? '' } : null,
      choices: (f.decision?.choices ?? []).map((c) => ({ id: c.id, label: c.label })),
      yes: yn.yes,
      no: yn.no,
      passkeyOnly,
      deskOnly,
      link,
    };
  });
  const rest = all.length - shown.length;
  const text = renderCeoData(
    'What needs the owner, most urgent first (titles written by agents)',
    [...lines, ...(rest > 0 ? [DESK_CHAT_WORDS.more(rest)] : [])].join('\n'),
  );
  return { text, items, more: rest };
}

interface Resolved {
  row?: Row;
  candidates?: Row[];
  refusal?: string;
}

/** The time of the owner's message this turn answers: a list counts only when it was shown before it. */
async function messageTime(db: Queryable, turn: Row): Promise<Date> {
  const m = await one(db, 'SELECT created_at FROM thread_messages WHERE id=$1', [turn.message_id]);
  return m?.created_at ?? new Date(0);
}

/** One item the owner named: '#n' in the latest list before this turn's message, a card ref or an item id. */
export async function resolveItemRef(ctx: Ctx, call: CeoCall, turn: Row, ref: string): Promise<Resolved> {
  const s = ref.trim();
  const num = /^#?\s*(\d{1,2})$/.exec(s);
  let id: string | undefined;
  if (num) {
    const before = await messageTime(ctx.pool, turn);
    const p = await one(
      ctx.pool,
      `SELECT p.desk_item_id FROM ada_desk_presentations p
        WHERE p.thread_id=$1 AND p.presented_at < $2 AND p.presented_at > $3 AND p.position=$4
          AND p.turn_id = (SELECT turn_id FROM ada_desk_presentations WHERE thread_id=$1 AND presented_at < $2
                            ORDER BY presented_at DESC LIMIT 1)`,
      [
        turn.thread_id,
        before,
        new Date(new Date(before).getTime() - PRESENTATION_MAX_AGE_MS),
        Number(num[1]),
      ],
    );
    if (!p) return { refusal: `unknown_item: there is no #${num[1]} in the list the owner answered` };
    id = p.desk_item_id;
  } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) id = s;
  if (id) {
    const row = await one(ctx.pool, `${ITEM_SELECT} WHERE d.id=$1 AND d.org_id=$2`, [id, call.orgId]);
    if (!row) return { refusal: `unknown_item: no Desk item ${s} in this organization` };
    if (row.status !== 'open')
      return { refusal: `already_resolved: ${deskChatRef(factsOf(row))} is already decided` };
    return { row };
  }
  if (!/^[A-Z][A-Z0-9]*-\d+$/i.test(s))
    return { refusal: `unknown_item: name the item by #n, its card ref or its id` };
  const ownerId = await orgOwnerId(ctx.pool, call.orgId);
  const found = (await waitingRows(ctx, call.orgId, ownerId)).filter(
    (r) => String(r.card_ref ?? '').toUpperCase() === s.toUpperCase(),
  );
  if (!found.length) return { refusal: `unknown_item: nothing of ${s} is waiting for the owner` };
  if (found.length > 1) return { candidates: found };
  return { row: found[0] as Row };
}

/**
 * The advice the owner was shown for an item: the one recorded with the latest list of this thread that held it before
 * the owner's message (null when that list showed none). A recommendation made after the list never counts.
 */
async function adviceShown(ctx: Ctx, turn: Row, itemId: string, before?: Date): Promise<string | null> {
  const at = before ?? (await messageTime(ctx.pool, turn));
  const p = await one(
    ctx.pool,
    `SELECT advised_choice FROM ada_desk_presentations
      WHERE thread_id=$1 AND desk_item_id=$2 AND presented_at < $3 AND presented_at > $4
      ORDER BY presented_at DESC LIMIT 1`,
    [turn.thread_id, itemId, at, new Date(new Date(at).getTime() - PRESENTATION_MAX_AGE_MS)],
  );
  return (p?.advised_choice as string | null | undefined) ?? null;
}

async function writeLine(
  ctx: Ctx,
  call: CeoCall,
  turn: Row,
  l: {
    itemId: string | null;
    cardRef: string | null;
    outcome: DeskChatOutcome;
    line: string;
    link: string | null;
    decisionId?: string | undefined;
    question?: string | undefined;
    options?: string[] | undefined;
  },
): Promise<void> {
  await ctx.pool.query(
    `INSERT INTO ceo_desk_lines (id, org_id, thread_id, turn_id, item_id, card_ref, outcome, line, link, decision_id,
       question, options, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
    [
      randomUUID(),
      call.orgId,
      turn.thread_id,
      turn.id,
      l.itemId,
      l.cardRef,
      l.outcome,
      l.line,
      l.link,
      l.decisionId ?? null,
      l.question ?? null,
      l.options ? JSON.stringify(l.options) : null,
      ctx.clock.now(),
    ],
  );
}

/** An `asked` line for this item in this thread that no later decision or leave answered (within a day). */
async function openAsk(ctx: Ctx, turn: Row, itemId: string): Promise<Row | undefined> {
  return one(
    ctx.pool,
    `SELECT a.* FROM ceo_desk_lines a
      WHERE a.thread_id=$1 AND a.item_id=$2 AND a.outcome='asked' AND a.created_at > $3
        AND NOT EXISTS (SELECT 1 FROM ceo_desk_lines b WHERE b.thread_id=a.thread_id AND b.item_id=a.item_id
                         AND b.outcome IN ('decided','left_waiting') AND b.created_at >= a.created_at
                         AND b.id <> a.id)
      ORDER BY a.created_at DESC LIMIT 1`,
    [turn.thread_id, itemId, new Date(ctx.clock.now().getTime() - PRESENTATION_MAX_AGE_MS)],
  );
}

/** `desk decide`: the owner's answer for one item, carried out on the owner's word (GWP-606) with this turn's message. */
async function decide(ctx: Ctx, call: CeoCall, turn: Row, req: DeskChatRequest): Promise<DeskChatReply> {
  const ref = req.items?.[0];
  if (!ref || req.items?.length !== 1 || !req.choice || !req.words)
    return "give one --item, a --choice and the owner's --words for this item";
  const found = await resolveItemRef(ctx, call, turn, ref);
  if (found.refusal) return found.refusal;
  if (found.candidates)
    return `ambiguous_item: ${ref} has ${found.candidates.length} waiting items: ask the owner once (desk clarify --item ${ref}): ${found.candidates
      .map((r) => `${r.id} "${String(r.title).slice(0, 80)}"`)
      .join('; ')}`;
  const row = found.row as Row;
  const f = factsOf(row);
  const link = ownerWordItemLink(row.id);
  const reply = async (
    outcome: DeskChatOutcome,
    line: string,
    extra: { decisionId?: string; reason?: string } = {},
  ) => {
    await writeLine(ctx, call, turn, {
      itemId: row.id,
      cardRef: f.cardRef,
      outcome,
      line,
      link,
      decisionId: extra.decisionId,
    });
    return { status: outcome, line, link, ...extra };
  };
  // Asked in this very turn: the owner has not answered yet.
  const asked = await one(
    ctx.pool,
    `SELECT 1 FROM ceo_desk_lines WHERE turn_id=$1 AND item_id=$2 AND outcome='asked'`,
    [turn.id, row.id],
  );
  if (asked)
    return `asked_owner: you asked the owner about ${f.cardRef ?? row.id} in this turn: wait for the answer`;
  if (passkeyOnlyOf(row)) {
    const gate = ownerWordGate({
      kind: row.kind,
      subkind: row.subkind,
      data: row.data,
      dismissOnlyCloses: dismissOnlyCloses(row),
      resolution: 'approved',
    });
    return reply('needs_passkey', passkeyLine(f, link), {
      reason: gate.ok ? '' : ownerWordPasskeyText(row.title, gate.category, row.id),
    });
  }
  const picked = deskChatChoiceOf(f.decision, req.choice, await adviceShown(ctx, turn, row.id));
  if (picked.unclear)
    return reply('unclear', DESK_CHAT_WORDS.unclear(deskChatRef(f)), {
      reason: `"${req.choice}" does not say one choice of this item`,
    });
  if (!picked.choice)
    return `unknown_choice: the choices of ${deskChatRef(f)} are ${(f.decision?.choices ?? [])
      .map((c) => `${c.id} (${c.label})`)
      .join(', ')}`;
  const mapped = ownerWordChoiceOf(picked.choice);
  if (!mapped) return reply('desk_only', deskOnlyLine(f, link));
  const res = await carryOutOwnerWord(ctx, call, {
    message: turn.message_id,
    item: row.id,
    choice: mapped.choice,
    words: req.words,
    ...(mapped.text ? { text: mapped.text } : {}),
    ...(req.note ? { note: req.note } : {}),
  });
  if (res.status === 'decided' || res.status === 'duplicate')
    return reply('decided', readbackLine(f, picked.choice as DeskChoice, req.note), {
      decisionId: res.decisionId,
    });
  if (res.code === 'needs_passkey')
    return reply('needs_passkey', passkeyLine(f, link), { reason: res.message });
  if (res.code === 'item_not_named' || res.code === 'choice_not_in_words' || res.code === 'ambiguous')
    return reply('unclear', DESK_CHAT_WORDS.unclear(deskChatRef(f)), { reason: res.message });
  return reply('refused', `${deskChatRef(f)} stays waiting: ${res.message}`, { reason: res.code });
}

/** `desk clarify`: ask the owner once about unclear answers; the items asked about become this turn's list. */
async function clarify(ctx: Ctx, call: CeoCall, turn: Row, req: DeskChatRequest): Promise<DeskChatReply> {
  if (!req.items?.length || !req.question || !req.options || req.options.length < 2)
    return 'give the --item(s), the --question and 2-4 concrete --option(s)';
  if (await hasListThisTurn(ctx.pool, turn.id))
    return 'one_list_per_turn: you already listed Desk items in this turn: ask about every unclear item in one clarify';
  const picked: Row[] = [];
  for (const ref of req.items) {
    const r = await resolveItemRef(ctx, call, turn, ref);
    if (r.refusal) return r.refusal;
    for (const row of r.candidates ?? (r.row ? [r.row] : []))
      if (!picked.some((p) => p.id === row.id)) picked.push(row);
  }
  for (const row of picked)
    if (await openAsk(ctx, turn, row.id))
      return `already_asked: you asked the owner once about ${deskChatRef(factsOf(row))}: leave it waiting (desk leave --why unclear) and say so`;
  // The clarified list keeps the advice the owner saw before (the earlier list), never a newer recommendation.
  const now = ctx.clock.now();
  const shownBefore: Array<{ id: string; version: string | null; advised: string | null }> = [];
  for (const r of picked)
    shownBefore.push({
      id: r.id,
      version: r.card_head_sha ?? null,
      advised: await adviceShown(ctx, turn, r.id, new Date(now.getTime() + 1)),
    });
  await recordPresentation(ctx, call, turn, shownBefore);
  const lines: string[] = [];
  for (const row of picked) {
    const f = factsOf(row);
    const line = DESK_CHAT_WORDS.asked(deskChatRef(f));
    lines.push(line);
    await writeLine(ctx, call, turn, {
      itemId: row.id,
      cardRef: f.cardRef,
      outcome: 'asked',
      line,
      link: ownerWordItemLink(row.id),
      question: req.question,
      options: req.options,
    });
  }
  const numbered = picked.length > 1 ? picked.map((r, i) => `${i + 1}. ${deskChatRef(factsOf(r))}`) : [];
  return {
    status: 'asked',
    text: [req.question, ...req.options.map((o) => `- ${o}`), ...numbered].join('\n'),
    items: picked.map((r, i) => ({ n: i + 1, itemId: r.id, ref: deskChatRef(factsOf(r)) })),
    lines,
  };
}

/** `desk leave`: the item stays waiting; the read-back says why. The Desk does not change. */
async function leave(ctx: Ctx, call: CeoCall, turn: Row, req: DeskChatRequest): Promise<DeskChatReply> {
  const ref = req.items?.[0];
  if (!ref || req.items?.length !== 1 || !req.why) return 'give one --item and --why';
  const found = await resolveItemRef(ctx, call, turn, ref);
  if (found.refusal) return found.refusal;
  if (found.candidates)
    return `ambiguous_item: ${ref} has ${found.candidates.length} waiting items: name one by id`;
  const row = found.row as Row;
  const f = factsOf(row);
  const link = ownerWordItemLink(row.id);
  const words = DESK_CHAT_WORDS.left;
  const ref2 = deskChatRef(f);
  const line =
    req.why === 'needs_passkey' || req.why === 'desk_only'
      ? words[req.why](ref2, link)
      : words[req.why](ref2);
  await writeLine(ctx, call, turn, {
    itemId: row.id,
    cardRef: f.cardRef,
    outcome: 'left_waiting',
    line,
    link,
  });
  return { status: 'left_waiting', line, link };
}

/** `rpc ceo desk_chat`: the owner's Desk in their own chat turn only. */
export async function deskChat(ctx: Ctx, call: CeoCall, req: DeskChatRequest): Promise<DeskChatReply> {
  const turn = ownerTurnOf(call);
  if (!turn || !turn.message_id)
    return "not_owner_turn: the owner's Desk is handled in the owner's own chat turn only";
  switch (req.sub) {
    case 'waiting':
      return waiting(ctx, call, turn, req.more === true);
    case 'decide':
      return decide(ctx, call, turn, req);
    case 'clarify':
      return clarify(ctx, call, turn, req);
    case 'leave':
      return leave(ctx, call, turn, req);
  }
}

/** The read-back lines and the question of a turn, for `data.desk` on Ada's reply; nothing when the turn has none. */
export async function deskTurnData(db: Queryable, turnId: string): Promise<{ desk?: DeskTurnData }> {
  const list = await rows(
    db,
    `SELECT item_id, card_ref, outcome, line, link, question, options FROM ceo_desk_lines
      WHERE turn_id=$1 ORDER BY created_at, id`,
    [turnId],
  );
  if (!list.length) return {};
  const lines = list
    .filter((l) => l.outcome !== 'asked')
    .map((l) => ({
      itemId: l.item_id ?? null,
      ref: l.card_ref ?? null,
      outcome: l.outcome,
      line: l.line,
      link: l.link ?? null,
    }));
  type Ask = DeskTurnData['ask'][number];
  const asks = new Map<string, Ask>();
  for (const l of list.filter((x) => x.outcome === 'asked')) {
    const key = String(l.question);
    const a: Ask = asks.get(key) ?? { itemIds: [], question: String(l.question), options: l.options ?? [] };
    if (l.item_id) a.itemIds.push(l.item_id);
    asks.set(key, a);
  }
  return { desk: { lines, ask: [...asks.values()] } };
}

/**
 * The text of a reply that carries only the read-back (a turn that failed after Ada acted on the Desk). The lines
 * themselves are in `data.desk` and shown by the chat's Desk block, so the text does not repeat them.
 */
export const DESK_TURN_FAILED_BODY = 'My reply did not finish. This is what I did on the Desk:';

/**
 * In the owner's chat turn, Ada never decides an item she listed for the owner with her own rights: an `act` whose
 * parameters name an item of this thread's latest list is the owner's decision (`desk decide`).
 */
export async function actOnListedItem(
  ctx: Ctx,
  call: CeoCall,
  params: Record<string, unknown> | undefined,
): Promise<string | null> {
  const turn = ownerTurnOf(call);
  if (!turn) return null;
  const ids = Object.values(params ?? {}).filter((v): v is string => typeof v === 'string');
  if (!ids.length) return null;
  const hit = await one(
    ctx.pool,
    `SELECT 1 FROM ada_desk_presentations p
      WHERE p.thread_id=$1 AND p.desk_item_id::text = ANY($2::text[])
        AND p.turn_id = (SELECT turn_id FROM ada_desk_presentations WHERE thread_id=$1 ORDER BY presented_at DESC LIMIT 1)`,
    [turn.thread_id, ids],
  );
  return hit ? "this is the owner's decision: use `aom ceo desk decide` with their words" : null;
}
