import { randomUUID } from 'node:crypto';
import {
  type ComputerWaitComputer,
  DESK_SUBKIND,
  type DeskDecisionDevice,
  type HeldItem,
  localCommandOk,
  PASSKEY_APPROVABLE_KINDS,
  streamId,
  type WorkstationHoldDto,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { setupPageOpenSql } from '../bootstrap/question-sql.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { currentDecisionDevice } from '../desk/decision-device.ts';
import { conflict, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { heldItemsOf } from '../runner-gateway/held-items.ts';
import type { RunnerRegistry } from '../runner-gateway/registry.ts';
import { orgScope, SYSTEM_ACTOR } from './common.ts';
import { agentOrgs, heldDenyCommand } from './workstation-notices.ts';

/*
 * A24: what a workstation holds until a local yes, kept as one row per hold on the server (the runner's list lives in
 * memory and is empty while the workstation is offline) and shown as ONE Desk item per hold. The server never decides:
 * a hold is approved on the workstation or with a passkey assertion the runner verifies; the only thing relayed from the
 * Desk is a refusal.
 */

const KIND_LABELS: Record<string, string> = {
  group: 'setting up a project (several steps)',
  'devops.task': 'a DevOps task',
  'devops.request': 'a DevOps request',
  'env.ensure': 'preparing an environment',
  'deploy.exec': 'a deploy',
  'deploy.commit_redeploy': 'a redeploy of a new commit',
  'recipe.write': 'writing a recipe',
  'test.recipe_egress': 'a test recipe that reaches the network',
  sudo: 'a sudo step',
};
export const holdKindLabel = (kind: string): string => KIND_LABELS[kind] ?? kind;

/**
 * The runner's summary as a person reads it: the project's name in place of its id (an `env.ensure` summary names the
 * project by id). The stored summary stays as the runner reported it.
 */
export function plainHoldSummary(
  summary: string,
  projectId: string | null,
  projectName: string | null,
): string {
  if (!projectId || !projectName) return summary;
  return summary.split(projectId).join(projectName);
}

/** The Desk text of a hold: its summary, and for a grouped approval every step it runs and what runs without a yes. */
export function holdBody(item: Pick<HeldItem, 'summary' | 'group'>): string {
  if (!item.group) return item.summary;
  const lines = [item.summary, '', 'What it runs (one yes for exactly these steps):'];
  item.group.actions.forEach((a, i) => {
    lines.push(`${i + 1}. ${a}`);
  });
  if (item.group.ranWithout.length) {
    lines.push('', 'Runs without your yes:');
    for (const l of item.group.ranWithout) lines.push(`- ${l}`);
  }
  return lines.join('\n').slice(0, 8000);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The DevOps requests waiting in a grouped hold (each gets its own Cancel on the Desk item). */
export function groupRequestIds(item: HeldItem): string[] {
  const ids = (item.group?.members ?? []).map((m) => m.requestId).filter((x): x is string => !!x);
  return [...new Set(ids)].slice(0, 50);
}

/** The server commands the members of a grouped hold hold (for example the setup's environment check). */
export function groupCommandIds(item: HeldItem): string[] {
  const ids = (item.group?.members ?? []).map((m) => m.commandId).filter((x): x is string => !!x);
  return [...new Set(ids)].slice(0, 50);
}

interface Subject {
  cardId: string | null;
  devopsRequestId: string | null;
  projectId: string | null;
  orgId: string | null;
}

/** The card, DevOps request and project a held item belongs to (when it names a shift or a server command). */
async function holdSubject(tx: Tx, workstationId: string, item: HeldItem): Promise<Subject> {
  const out: Subject = { cardId: null, devopsRequestId: null, projectId: null, orgId: null };
  if (item.shiftId) {
    const shift = await one<{ card_id: string | null; desk_item_id: string | null }>(
      tx,
      'SELECT card_id, desk_item_id FROM shifts WHERE id=$1',
      [item.shiftId],
    );
    let cardId = shift?.card_id ?? null;
    if (!cardId && shift?.desk_item_id) {
      const d = await one<{ card_id: string | null }>(tx, 'SELECT card_id FROM desk_items WHERE id=$1', [
        shift.desk_item_id,
      ]);
      cardId = d?.card_id ?? null;
    }
    const req = await one<{ id: string; card_id: string | null; org_id: string }>(
      tx,
      'SELECT id, card_id, org_id FROM devops_requests WHERE shift_id=$1 ORDER BY created_at DESC LIMIT 1',
      [item.shiftId],
    );
    if (req) {
      out.devopsRequestId = req.id;
      out.orgId = req.org_id;
      cardId = cardId ?? req.card_id;
    }
    out.cardId = cardId;
  } else if (item.commandId && UUID.test(item.commandId)) {
    const cmd = await one<{ payload: Record<string, unknown> | null }>(
      tx,
      'SELECT payload FROM runner_commands WHERE id=$1 AND workstation_id=$2',
      [item.commandId, workstationId],
    );
    const p = cmd?.payload ?? {};
    if (typeof p.cardId === 'string' && UUID.test(p.cardId)) out.cardId = p.cardId;
    if (typeof p.projectId === 'string' && UUID.test(p.projectId)) out.projectId = p.projectId;
  }
  // a grouped hold whose first step is not the DevOps run still belongs to the DevOps request waiting in it
  const grouped = groupRequestIds(item)[0];
  if (!out.devopsRequestId && grouped) {
    const req = await one<{ id: string; card_id: string | null; org_id: string }>(
      tx,
      'SELECT id, card_id, org_id FROM devops_requests WHERE id=$1 AND workstation_id=$2',
      [grouped, workstationId],
    );
    if (req) {
      out.devopsRequestId = req.id;
      out.orgId = out.orgId ?? req.org_id;
      out.cardId = out.cardId ?? req.card_id;
    }
  }
  if (out.cardId) {
    const c = await one<{ org_id: string; project_id: string }>(
      tx,
      'SELECT org_id, project_id FROM cards WHERE id=$1',
      [out.cardId],
    );
    if (c) {
      out.orgId = c.org_id;
      out.projectId = out.projectId ?? c.project_id;
    } else out.cardId = null;
  }
  if (!out.orgId && out.projectId) {
    const p = await one<{ org_id: string }>(tx, 'SELECT org_id FROM projects WHERE id=$1', [out.projectId]);
    out.orgId = p?.org_id ?? null;
  }
  return out;
}

/** Exactly one organization carries the Desk item of a hold. */
async function orgForHold(tx: Tx, workstationId: string, subject: Subject): Promise<string | null> {
  if (subject.orgId) return subject.orgId;
  const own = [...(await agentOrgs(tx, workstationId))].sort();
  if (own[0]) return own[0];
  const serving = await rows<{ org_id: string }>(
    tx,
    `SELECT org_id FROM workstation_org_serving WHERE workstation_id=$1 AND serving ORDER BY org_id LIMIT 1`,
    [workstationId],
  );
  return serving[0]?.org_id ?? null;
}

interface HoldRow {
  id: string;
  hold_id: string;
  desk_item_id: string | null;
  org_id: string | null;
  deny_requested_at: Date | null;
  deny_device: DeskDecisionDevice | null;
  shift_id: string | null;
  command_id: string | null;
}

/** Whether a tool request of this computer still has its open `tool` Desk item. */
async function openToolItemOf(
  tx: Tx,
  workstationId: string,
  requestId: string | undefined,
): Promise<boolean> {
  if (!requestId) return false;
  return !!(await one<{ x: number }>(
    tx,
    `SELECT 1 AS x FROM desk_items
      WHERE kind='tool' AND status='open' AND data->>'requestId' = $1 AND data->>'workstationId' = $2 LIMIT 1`,
    [requestId, workstationId],
  ));
}

/**
 * `approvals.held`: the runner's full list. A new hold gets a row and one Desk item; one that is still reported only
 * updates its row (the Desk shows the row's live values); one that is no longer reported (decided anywhere, withdrawn,
 * expired) is closed together with its Desk item. Nothing happens on a disconnect: an open hold is never silently lost.
 * Returns the Desk items created.
 */
export async function syncWorkstationHolds(
  ctx: Ctx,
  ws: { id: string; userId: string },
  items: HeldItem[],
): Promise<string[]> {
  const w = await one<{ name: string }>(
    ctx.pool,
    `SELECT name FROM workstations WHERE id=$1 AND status='active'`,
    [ws.id],
  );
  if (!w) return [];
  const now = ctx.clock.now();
  const created: string[] = [];
  // withAppendTx holds the global append lock, so two reports never interleave; the unique index is the backstop.
  await withAppendTx(ctx.pool, async (tx) => {
    const open = await rows<HoldRow>(
      tx,
      `SELECT id, hold_id, desk_item_id, org_id, deny_requested_at, deny_device, shift_id::text, command_id
         FROM workstation_holds WHERE workstation_id=$1 AND closed_at IS NULL`,
      [ws.id],
    );
    const byHold = new Map(open.map((r) => [r.hold_id, r]));
    const reported = new Set<string>();
    const events: AppendInput[] = [];
    for (const item of items) {
      if (reported.has(item.id)) continue;
      reported.add(item.id);
      const row = byHold.get(item.id);
      const command = item.command && localCommandOk(item.command) ? item.command : null;
      if (row) {
        const changed =
          (item.shiftId ?? null) !== row.shift_id || (item.commandId ?? null) !== row.command_id;
        const subject = changed ? await holdSubject(tx, ws.id, item) : null;
        await exec(
          tx,
          `UPDATE workstation_holds SET kind=$2, summary=$3, command_hash=$4, command_id=$5, shift_id=$6,
                  approve_command=$7, expires_at=$8, last_seen_at=$9, member_command_ids=$10
                  ${subject ? ', card_id=$11, devops_request_id=$12, project_id=$13' : ''}
            WHERE id=$1`,
          [
            row.id,
            item.kind,
            item.summary,
            item.commandHash,
            item.commandId ?? null,
            item.shiftId ?? null,
            command,
            item.expiresAt,
            now,
            groupCommandIds(item),
            ...(subject ? [subject.cardId, subject.devopsRequestId, subject.projectId] : []),
          ],
        );
        continue;
      }
      const subject = await holdSubject(tx, ws.id, item);
      const orgId = await orgForHold(tx, ws.id, subject);
      if (!orgId) continue; // a workstation that serves no organization has no Desk to show it on
      const rowId = randomUUID();
      // one question, one place: a tool request already has its tool item, which shows how to approve it here
      const onToolItem = item.kind === 'tool.approve' && (await openToolItemOf(tx, ws.id, item.commandId));
      const deskItemId = onToolItem ? null : randomUUID();
      const project = subject.projectId
        ? await one<{ name: string }>(tx, 'SELECT name FROM projects WHERE id=$1', [subject.projectId])
        : null;
      const shown = {
        ...item,
        summary: plainHoldSummary(item.summary, subject.projectId, project?.name ?? null),
      };
      await exec(
        tx,
        `INSERT INTO workstation_holds (id, workstation_id, user_id, org_id, hold_id, kind, summary, command_hash,
           command_id, shift_id, card_id, devops_request_id, project_id, approve_command, held_at, expires_at,
           first_seen_at, last_seen_at, desk_item_id, member_command_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17,$18,$19)`,
        [
          rowId,
          ws.id,
          ws.userId,
          orgId,
          item.id,
          item.kind,
          item.summary,
          item.commandHash,
          item.commandId ?? null,
          item.shiftId ?? null,
          subject.cardId,
          subject.devopsRequestId,
          subject.projectId,
          command,
          item.createdAt,
          item.expiresAt,
          now,
          deskItemId,
          groupCommandIds(item),
        ],
      );
      if (!deskItemId) continue;
      events.push({
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: DESK_SUBKIND.workstationHold,
            title: `Waiting for your approval on ${w.name}: ${holdKindLabel(item.kind)}`.slice(0, 200),
            body: holdBody(shown),
            options: [],
            blocking: false,
            pinned: true,
            // no cardId / projectId on purpose: a hold never blocks a card and never shows to project members
            affectedCardIds: subject.cardId ? [subject.cardId] : [],
            askedBy: { kind: 'system' },
            addresseeUserId: ws.userId,
            subjectKey: `workstation_hold:${rowId}`,
            data: {
              key: `hold:${ws.id}:${item.id}`,
              workstationId: ws.id,
              workstationName: w.name,
              holdRowId: rowId,
              holdId: item.id,
              ...(item.group
                ? { actions: item.group.actions.slice(0, 50), ranWithout: item.group.ranWithout.slice(0, 20) }
                : {}),
              ...(groupRequestIds(item).length ? { devopsRequestIds: groupRequestIds(item) } : {}),
            },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(orgId),
      });
      created.push(deskItemId);
    }
    for (const row of open) {
      if (reported.has(row.hold_id)) continue;
      await exec(tx, `UPDATE workstation_holds SET closed_at=$2, close_reason=$3 WHERE id=$1`, [
        row.id,
        now,
        row.deny_requested_at ? 'denied_from_desk' : 'gone',
      ]);
      if (row.desk_item_id && row.org_id)
        events.push(
          resolvedEvent(
            row.desk_item_id,
            row.org_id,
            w.name,
            !!row.deny_requested_at,
            await holdCloseDevice(tx, ws.id, row),
          ),
        );
    }
    if (events.length) await ctx.store.append(events, { tx });
  });
  return created;
}

/**
 * Where a hold that stopped being reported was decided: the device it was refused from on the Desk, the passkey when the
 * runner took a passkey approval for it, else the computer itself (approved, refused or withdrawn there).
 */
export async function holdCloseDevice(
  db: Queryable,
  workstationId: string,
  row: Pick<HoldRow, 'hold_id' | 'deny_requested_at' | 'deny_device'>,
): Promise<DeskDecisionDevice> {
  if (row.deny_requested_at) return row.deny_device ?? 'computer';
  const passkey = await one<{ id: string }>(
    db,
    `SELECT id FROM runner_commands
      WHERE workstation_id=$1 AND type='approval.passkey' AND status='done' AND payload->>'itemId' = $2
      LIMIT 1`,
    [workstationId, row.hold_id],
  );
  return passkey ? 'passkey' : 'computer_itself';
}

function resolvedEvent(
  deskItemId: string,
  orgId: string,
  wsName: string,
  denied: boolean,
  /** Where it was decided; absent when nobody decided (expired, workstation removed). */
  device?: DeskDecisionDevice,
): AppendInput {
  return {
    streamId: streamId.desk(deskItemId),
    event: {
      type: 'DeskItemResolved',
      payload: {
        deskItemId,
        resolution: 'acknowledged',
        note: denied
          ? `Refused from the Desk on ${wsName}.`
          : `No longer waiting on ${wsName}: it was approved, refused or withdrawn there.`,
        by: { kind: 'system' },
        ...(device ? { device } : {}),
      },
    },
    actor: SYSTEM_ACTOR,
    scope: orgScope(orgId),
  };
}

/** Reaper: close holds whose 24 h ran out or whose workstation was retired, and their Desk items. */
export async function expireWorkstationHolds(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  return withAppendTx(ctx.pool, async (tx) => {
    const due = await rows<{
      id: string;
      desk_item_id: string | null;
      org_id: string | null;
      name: string;
      active: boolean;
    }>(
      tx,
      `SELECT h.id, h.desk_item_id, h.org_id, w.name, (w.status='active') AS active
         FROM workstation_holds h JOIN workstations w ON w.id = h.workstation_id
        WHERE h.closed_at IS NULL AND (h.expires_at <= $1 OR w.status <> 'active')`,
      [now],
    );
    if (!due.length) return 0;
    const events: AppendInput[] = [];
    for (const r of due) {
      await exec(tx, `UPDATE workstation_holds SET closed_at=$2, close_reason=$3 WHERE id=$1`, [
        r.id,
        now,
        r.active ? 'expired' : 'workstation_removed',
      ]);
      if (r.desk_item_id && r.org_id) events.push(resolvedEvent(r.desk_item_id, r.org_id, r.name, false));
    }
    if (events.length) await ctx.store.append(events, { tx });
    return due.length;
  });
}

/** Open holds of the user's own active workstations that have not run out. */
export async function openHoldCount(db: Queryable, userId: string, now: Date): Promise<number> {
  const r = await one<{ n: string }>(
    db,
    `SELECT count(*)::text AS n FROM workstation_holds h JOIN workstations w ON w.id = h.workstation_id
      WHERE h.closed_at IS NULL AND h.expires_at > $2 AND h.user_id = $1 AND w.status='active'
        AND NOT EXISTS (SELECT 1 FROM desk_items d WHERE d.id = h.desk_item_id AND ${setupPageOpenSql('$1', '$2::timestamptz')})`,
    [userId, now],
  );
  return Number(r?.n ?? 0);
}

/** Open holds per workstation (the row badge on the Workstations page). */
export async function heldCountsFor(
  db: Queryable,
  workstationIds: string[],
  now: Date,
): Promise<Map<string, number>> {
  if (!workstationIds.length) return new Map();
  const list = await rows<{ workstation_id: string; n: string }>(
    db,
    `SELECT workstation_id, count(*)::text AS n FROM workstation_holds
      WHERE closed_at IS NULL AND expires_at > $2 AND workstation_id = ANY($1::uuid[]) GROUP BY workstation_id`,
    [workstationIds, now],
  );
  return new Map(list.map((r) => [r.workstation_id, Number(r.n)]));
}

const HOLD_DTO_SELECT = `SELECT h.*, w.name AS ws_name, w.user_id AS ws_user_id, c.ref AS card_ref, c.title AS card_title,
            p.name AS project_name,
            (SELECT rc.last_error FROM runner_commands rc WHERE rc.id = h.deny_command_id AND rc.status = 'failed') AS deny_error
       FROM workstation_holds h
       JOIN workstations w ON w.id = h.workstation_id
       LEFT JOIN cards c ON c.id = h.card_id
       LEFT JOIN projects p ON p.id = h.project_id`;

/** One hold row (with {@link HOLD_DTO_SELECT}'s joins) as the Desk shows it, live. */
function holdDtoOf(r: Row, runners: RunnerRegistry): WorkstationHoldDto {
  const online = runners.isOnline(r.workstation_id);
  const conn = online ? runners.get(r.workstation_id) : undefined;
  const denyCommand = r.approve_command ? heldDenyCommand(`held:${r.hold_id}`, r.approve_command) : null;
  const denyError = r.deny_error as string | null;
  return {
    id: r.id,
    holdId: r.hold_id,
    workstationId: r.workstation_id,
    workstationName: r.ws_name,
    kind: r.kind,
    kindLabel: holdKindLabel(r.kind),
    summary: plainHoldSummary(r.summary, r.project_id ?? null, r.project_name ?? null),
    heldAt: iso(r.held_at) as string,
    expiresAt: iso(r.expires_at) as string,
    online,
    open: r.closed_at == null,
    closeReason: r.close_reason ?? null,
    card: r.card_id ? { id: r.card_id, ref: r.card_ref, title: r.card_title } : null,
    devopsRequestId: r.devops_request_id ?? null,
    approveCommand: r.approve_command ?? null,
    denyCommand,
    passkeyKind: isPasskeyKindName(r.kind),
    canRelayDeny: online && conn?.relaysHeldDeny === true && r.closed_at == null,
    denyRequestedAt: denyError ? null : iso(r.deny_requested_at),
    denyError: denyError ?? null,
  };
}

/** The live DTOs of holds by Desk item id (for the Desk). */
export async function holdDtosByDeskItem(
  db: Queryable,
  runners: RunnerRegistry,
  deskItemIds: string[],
): Promise<Map<string, WorkstationHoldDto>> {
  const out = new Map<string, WorkstationHoldDto>();
  if (!deskItemIds.length) return out;
  const list = await rows(db, `${HOLD_DTO_SELECT} WHERE h.desk_item_id = ANY($1::uuid[])`, [deskItemIds]);
  for (const r of list) out.set(r.desk_item_id, holdDtoOf(r, runners));
  return out;
}

/**
 * The open hold that waits on the computer for each tool request (by request id), for the computer's owner only: the
 * tool item then shows how to approve it there. Other viewers get nothing (the approve command is the owner's).
 */
export async function toolHoldDtosByRequest(
  db: Queryable,
  runners: RunnerRegistry,
  viewerId: string,
  tools: Array<{ workstationId: string; requestId: string }>,
): Promise<Map<string, WorkstationHoldDto>> {
  const out = new Map<string, WorkstationHoldDto>();
  if (!tools.length) return out;
  const list = await rows(
    db,
    `${HOLD_DTO_SELECT}
      WHERE h.kind = 'tool.approve' AND h.closed_at IS NULL
        AND (h.workstation_id::text, h.command_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))
      ORDER BY h.first_seen_at`,
    [tools.map((t) => t.workstationId), tools.map((t) => t.requestId)],
  );
  for (const r of list)
    if (maySeeComputerHolds(viewerId, r.ws_user_id)) out.set(r.command_id, holdDtoOf(r, runners));
  return out;
}

/** The rule of every hold view (Desk, card page, approvals page): only the computer's owner sees what it holds. */
export const maySeeComputerHolds = (
  viewerId: string | null | undefined,
  ownerId: string | null | undefined,
): boolean => !!viewerId && !!ownerId && viewerId === ownerId;

/** The newest hold of a command, as a page that waits on it may show it. */
export interface CommandHold {
  open: boolean;
  closeReason: string | null;
  /** When the hold was closed (ISO); null while it is open. */
  closedAt: string | null;
  /** Null unless the viewer may see that computer's holds. */
  computer: ComputerWaitComputer | null;
}

/** The first-time questions on that computer are not finished (its runner reported the `setup` local step). */
export const setupPendingOn = (runners: RunnerRegistry, workstationId: string): boolean =>
  runners.isOnline(workstationId) &&
  !!runners.get(workstationId)?.localSteps?.some((s) => s.kind === 'setup');

/** What a page may show of the computer a command waits on when it holds nothing for it (name, connected). */
export async function waitComputer(
  db: Queryable,
  runners: RunnerRegistry,
  viewerId: string | null,
  workstationId: string | null,
): Promise<ComputerWaitComputer | null> {
  if (!workstationId) return null;
  const w = await one<{ id: string; name: string; user_id: string | null }>(
    db,
    `SELECT id, name, user_id FROM workstations WHERE id=$1`,
    [workstationId],
  );
  if (!w || !maySeeComputerHolds(viewerId, w.user_id)) return null;
  return {
    workstationId: w.id,
    name: w.name,
    online: runners.isOnline(w.id),
    holdId: null,
    reason: setupPendingOn(runners, w.id) ? 'setup' : null,
    approveCommand: null,
    deskItemId: null,
    expiresAt: null,
  };
}

/**
 * The newest hold of each command (an open one first), with what the page may show. The computer's name, the approve
 * command and the Desk item go only to that computer's owner ({@link maySeeComputerHolds}); everyone else gets null.
 */
export async function holdsForCommands(
  db: Queryable,
  runners: RunnerRegistry,
  viewerId: string | null,
  commandIds: string[],
): Promise<Map<string, CommandHold>> {
  const out = new Map<string, CommandHold>();
  const ids = commandIds.filter((id) => typeof id === 'string' && id.length > 0);
  if (!ids.length) return out;
  const list = await rows<{
    command_id: string;
    hold_id: string;
    workstation_id: string;
    closed_at: Date | null;
    close_reason: string | null;
    approve_command: string | null;
    desk_item_id: string | null;
    expires_at: Date;
    ws_name: string;
    ws_user_id: string | null;
  }>(
    db,
    `SELECT DISTINCT ON (h.command_id) h.command_id, h.hold_id, h.workstation_id, h.closed_at, h.close_reason,
            h.approve_command, h.desk_item_id, h.expires_at, w.name AS ws_name, w.user_id AS ws_user_id
       FROM workstation_holds h JOIN workstations w ON w.id = h.workstation_id
      WHERE h.command_id = ANY($1::text[])
      ORDER BY h.command_id, (h.closed_at IS NULL) DESC, h.held_at DESC`,
    [ids],
  );
  for (const r of list) {
    const mine = maySeeComputerHolds(viewerId, r.ws_user_id);
    out.set(r.command_id, {
      open: r.closed_at == null,
      closeReason: r.close_reason ?? null,
      closedAt: iso(r.closed_at),
      computer: mine
        ? {
            workstationId: r.workstation_id,
            name: r.ws_name,
            online: runners.isOnline(r.workstation_id),
            holdId: r.hold_id,
            reason: setupPendingOn(runners, r.workstation_id) ? 'setup' : null,
            approveCommand: r.approve_command && localCommandOk(r.approve_command) ? r.approve_command : null,
            deskItemId: r.desk_item_id ?? null,
            expiresAt: iso(r.expires_at) as string,
          }
        : null,
    });
  }
  return out;
}

const isPasskeyKindName = (kind: string): boolean =>
  (PASSKEY_APPROVABLE_KINDS as readonly string[]).includes(kind);

/**
 * "Deny" from the Desk: relays a refusal to the runner (`approval.deny`). It can only refuse; approving stays a local
 * or passkey decision. The hold closes when the runner's next report no longer lists it.
 */
export async function relayHeldDeny(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  holdId: string,
): Promise<{ relayed: true; commandId: string }> {
  const w = await one<{ name: string; user_id: string }>(
    ctx.pool,
    `SELECT name, user_id FROM workstations WHERE id=$1 AND status='active'`,
    [workstationId],
  );
  if (!w || w.user_id !== user.id) throw notFound('computer not found');
  const held = heldItemsOf(ctx.services.runners, workstationId);
  if (!held.online)
    throw conflict(
      'workstation_offline',
      'This computer is offline. Refuse it when its Guildwise app is connected.',
    );
  const item = held.items.find((i) => i.id === holdId);
  if (!item) throw notFound('This item is no longer held by the computer.', 'held_item_not_found');
  const conn = ctx.services.runners.get(workstationId);
  if (!conn?.relaysHeldDeny) {
    const cmd = item.command ? heldDenyCommand(`held:${item.id}`, item.command) : null;
    throw conflict(
      'deny_not_supported',
      `This Guildwise app is too old to refuse from the web.${cmd ? ` On ${w.name} run: ${cmd}` : ''}`,
    );
  }
  const commandId = await enqueueRunnerCommand(
    ctx.pool,
    workstationId,
    'approval.deny',
    { itemId: holdId },
    new Date(ctx.clock.now().getTime() + 5 * 60_000),
  );
  await exec(
    ctx.pool,
    `UPDATE workstation_holds SET deny_requested_at=$3, deny_command_id=$4, deny_device=$5
      WHERE workstation_id=$1 AND hold_id=$2 AND closed_at IS NULL`,
    [workstationId, holdId, ctx.clock.now(), commandId, currentDecisionDevice() ?? 'computer'],
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(workstationId)).catch(() => undefined);
  return { relayed: true, commandId };
}
