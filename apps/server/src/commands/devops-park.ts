import { randomUUID } from 'node:crypto';
import {
  DEVOPS_FIX_PLACE,
  localCommandOk,
  type RunnerToServerOf,
  runnerCommandText,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { orgScope, SYSTEM_ACTOR } from './common.ts';
import { threadMessage } from './devops.ts';

/**
 * A20: DevOps work of one (workstation, organisation, DevOps engineer) waits while the DevOps grant or the box setup is
 * missing on the workstation. The requests stay `queued` (same place, same content); the dispatcher skips them except for
 * one backed-off probe. The park ends when the runner reports the grant or box back, or when a probe is accepted. One Desk
 * item per park, addressed to the workstation owner, closes itself with a note that the work resumed.
 */

/** The refusal's first words; older Guildwise apps say "workstation", so both are accepted. */
const GRANT_TEXTS = [
  'DevOps is not granted to this agent on this computer',
  'DevOps is not granted to this agent on this workstation',
] as const;
const BOX_TEXT = 'DevOps cannot work on this computer yet:';

export interface DevopsBlock {
  cause: string;
  orgId: string;
  agentId: string;
  missing: string;
  command?: string | undefined;
}

type Rejection = Pick<
  RunnerToServerOf<'shift.rejected'>,
  'reason' | 'detail' | 'devopsBlocked' | 'refusedLocally'
>;

const KNOWN_CAUSES = new Set(['grant', 'box']);
const COMMAND_RE = /`([^`]+)`/;

/**
 * Is this refusal one that fixes itself once a local step is done? The runner's structured field wins; an older runner
 * (reason `internal`, text only) is recognised by its text. A local "no" and every other reason: null (handled as before).
 */
export function classifyDevopsRejection(
  msg: Rejection,
  shift: { org_id: string; agent_id: string },
): DevopsBlock | null {
  if (msg.refusedLocally) return null;
  const b = msg.devopsBlocked;
  if (b) {
    if (!KNOWN_CAUSES.has(b.cause)) return null;
    if (b.orgId !== shift.org_id || b.agentId !== shift.agent_id) return null;
    return { cause: b.cause, orgId: b.orgId, agentId: b.agentId, missing: b.missing, command: b.command };
  }
  if (msg.reason !== 'internal') return null;
  const detail = msg.detail ?? '';
  if (GRANT_TEXTS.some((t) => detail.startsWith(t))) {
    const cmd = COMMAND_RE.exec(detail)?.[1];
    return {
      cause: 'grant',
      orgId: shift.org_id,
      agentId: shift.agent_id,
      missing: 'the DevOps grant for this organisation',
      command: cmd && localCommandOk(cmd) ? cmd : undefined,
    };
  }
  if (detail.startsWith(BOX_TEXT)) {
    const rest = detail.slice(BOX_TEXT.length).trim();
    const end = rest.indexOf('. Nothing was run');
    const missing = (end >= 0 ? rest.slice(0, end) : rest).slice(0, 300);
    const cmd = COMMAND_RE.exec(detail)?.[1];
    return {
      cause: 'box',
      orgId: shift.org_id,
      agentId: shift.agent_id,
      missing: missing || 'the DevOps box cannot start',
      command: cmd && localCommandOk(cmd) ? cmd : undefined,
    };
  }
  return null;
}

/**
 * How long the park waits before the next probe, after `attempt` probes (1 = the first wait). A runner that pushes its
 * state resumes by itself, so the probe is only a safety net: 4 min doubling to 30 min. An older runner can only resume
 * through a probe: 3 min doubling to 15 min.
 */
export function devopsParkBackoffMs(attempt: number, runnerPushesState: boolean): number {
  const [base, cap] = runnerPushesState ? [4, 30] : [3, 15];
  const n = Math.max(1, Math.min(attempt, 20));
  return Math.min(base * 2 ** (n - 1), cap) * 60_000;
}

/** Where to fix it, in words. */
function fixText(block: DevopsBlock, ws: string): string {
  if (block.cause === 'grant')
    return block.command
      ? `run \`${block.command}\` once in a terminal on ${ws}`
      : `grant DevOps for this organisation once in a terminal on ${ws} (\`${runnerCommandText(null, 'devops grant').text}\`)`;
  return block.command
    ? `fix it on ${ws}, then run \`${block.command}\``
    : `fix it on ${ws}, then run \`${runnerCommandText(null, 'setup').text}\``;
}

export function parkedText(
  ws: string,
  block: DevopsBlock,
  requests: { summary: string }[],
): { title: string; body: string } {
  const fix = fixText(block, ws);
  const list = requests
    .slice(0, 10)
    .map((r) => `- ${r.summary.replace(/\s+/g, ' ').slice(0, 120)}`)
    .join('\n');
  const more = requests.length > 10 ? `\n- and ${requests.length - 10} more` : '';
  return {
    title: `DevOps cannot work on ${ws}: ${block.missing}. Fix: ${fix}`.slice(0, 300),
    body: [
      `DevOps cannot work on ${ws}: ${block.missing}. Fix: ${fix}.`,
      requests.length
        ? `${requests.length} DevOps request${requests.length === 1 ? ' is' : 's are'} parked and keep${requests.length === 1 ? 's its' : ' their'} place in the queue:\n${list}${more}`
        : 'No request is parked yet.',
      'They continue by themselves within a minute of the fix; nothing is lost.',
    ].join('\n\n'),
  };
}

const parkKeySql = `workstation_id=$1 AND org_id=$2 AND agent_id=$3 AND resumed_at IS NULL`;

async function keyRequests(db: Queryable, ws: string, orgId: string, agentId: string, shiftId?: string) {
  return rows<{ id: string; summary: string }>(
    db,
    `SELECT id, summary FROM devops_requests
      WHERE workstation_id=$1 AND org_id=$2 AND devops_agent_id=$3 AND (status='queued' OR shift_id=$4)
      ORDER BY created_at, id`,
    [ws, orgId, agentId, shiftId ?? null],
  );
}

/**
 * Parks the work of the rejected shift's key, or counts the repeat on its Desk item. Returns whether this rejection began
 * the park (the request's thread gets one message then and none for later probes). Call before `endDevopsShift`.
 */
export async function parkOnRejection(
  ctx: Ctx,
  tx: Tx,
  ws: { id: string; userId: string },
  shift: { id: string; org_id: string; agent_id: string },
  block: DevopsBlock,
  runnerPushesState: boolean,
): Promise<{ first: boolean; text: string }> {
  const w = await one<{ name: string }>(tx, 'SELECT name FROM workstations WHERE id=$1', [ws.id]);
  const wsName = w?.name ?? 'this computer';
  let active = await one(tx, `SELECT * FROM devops_parks WHERE ${parkKeySql} FOR UPDATE`, [
    ws.id,
    block.orgId,
    block.agentId,
  ]);
  if (active && active.cause !== block.cause) {
    await resumePark(ctx, tx, active, 'cause_changed', wsName);
    active = undefined;
  }
  if (active) {
    // Same cause again (a probe, or a shift that was already on its way): count it on the item while it is open.
    const item = active.desk_item_id
      ? await one(tx, `SELECT repeat_count FROM desk_items WHERE id=$1 AND status='open'`, [
          active.desk_item_id,
        ])
      : undefined;
    if (item)
      await ctx.store.append(
        [
          {
            streamId: streamId.desk(active.desk_item_id),
            event: {
              type: 'DeskItemRepeated',
              payload: { deskItemId: active.desk_item_id, count: Number(item.repeat_count) + 1 },
            },
            actor: SYSTEM_ACTOR,
            scope: orgScope(shift.org_id),
          },
        ],
        { tx },
      );
    ctx.log.info(
      `DevOps work on ${wsName} is still parked (${block.missing}); next probe ${new Date(active.next_probe_at).toISOString()}`,
    );
    return { first: false, text: '' };
  }
  const parkId = randomUUID();
  const deskItemId = randomUUID();
  const requests = await keyRequests(tx, ws.id, block.orgId, block.agentId, shift.id);
  const { title, body } = parkedText(wsName, block, requests);
  const nextProbeAt = new Date(ctx.clock.now().getTime() + devopsParkBackoffMs(1, runnerPushesState));
  const scope = orgScope(shift.org_id);
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: 'devops_parked',
            title,
            body,
            options: [],
            blocking: false,
            pinned: false,
            affectedCardIds: [],
            data: {
              workstationId: ws.id,
              workstationName: wsName,
              cause: block.cause,
              missing: block.missing,
              fixPlace:
                block.cause === 'grant' || block.cause === 'box' ? DEVOPS_FIX_PLACE[block.cause] : 'terminal',
              parkedCount: requests.length,
              ...(block.command ? { command: block.command } : {}),
            },
            askedBy: { kind: 'system' },
            addresseeUserId: ws.userId,
            subjectKey: `devops_park:${parkId}`,
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      {
        streamId: streamId.workstation(ws.id),
        event: {
          type: 'DevOpsWorkParked',
          payload: {
            parkId,
            workstationId: ws.id,
            orgId: block.orgId,
            agentId: block.agentId,
            cause: block.cause,
            missing: block.missing,
            ...(block.command ? { command: block.command } : {}),
            deskItemId,
            nextProbeAt: nextProbeAt.toISOString(),
            shiftId: shift.id,
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    ],
    { tx },
  );
  ctx.log.info(`DevOps work on ${wsName} parked: ${block.missing}`);
  return {
    first: true,
    text: `Parked: DevOps cannot work on ${wsName}: ${block.missing}. Fix: ${fixText(block, wsName)}. The request keeps its place and continues by itself once that is done.`,
  };
}

/** The thread message of the request whose rejection began the park (none for later probes). */
export function parkThreadMessage(
  req: { thread_id: string },
  orgId: string,
  text: string,
): ReturnType<typeof threadMessage> {
  return threadMessage(req.thread_id, orgId, { kind: 'system' }, 'system', text);
}

/** Ends a park: the requests are offered again, the Desk item closes with a note, one log line. */
export async function resumePark(
  ctx: Ctx,
  tx: Tx,
  park: Record<string, any>,
  how: 'runner_state' | 'shift_accepted' | 'cause_changed',
  wsName?: string,
): Promise<void> {
  const name =
    wsName ??
    (await one<{ name: string }>(tx, 'SELECT name FROM workstations WHERE id=$1', [park.workstation_id]))
      ?.name ??
    'the computer';
  const queued = await one<{ n: string }>(
    tx,
    `SELECT count(*)::text AS n FROM devops_requests
      WHERE workstation_id=$1 AND org_id=$2 AND devops_agent_id=$3 AND status='queued'`,
    [park.workstation_id, park.org_id, park.agent_id],
  );
  const resumed = Number(queued?.n ?? 0);
  const scope = orgScope(park.org_id);
  const events: Parameters<Ctx['store']['append']>[0] = [
    {
      streamId: streamId.workstation(park.workstation_id),
      event: { type: 'DevOpsWorkResumed', payload: { parkId: park.id, how, resumed } },
      actor: SYSTEM_ACTOR,
      scope,
    },
  ];
  const open = park.desk_item_id
    ? await one(tx, `SELECT id FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`, [park.desk_item_id])
    : undefined;
  if (open)
    events.push({
      streamId: streamId.desk(park.desk_item_id),
      event: {
        type: 'DeskItemResolved',
        payload: {
          deskItemId: park.desk_item_id,
          resolution: 'acknowledged',
          note:
            how === 'cause_changed'
              ? `The cause changed: ${name} has a different DevOps problem now (see the new item).`
              : `DevOps can work on ${name} again: ${resumed} parked request${resumed === 1 ? '' : 's'} resumed.`,
          by: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope,
    });
  await ctx.store.append(events, { tx });
  ctx.log.info(`DevOps work on ${name} resumed (${how}): ${resumed} parked request(s)`);
}

/** `devops.state` from the runner: ends every park of this workstation whose grant or box is back. */
export async function resumeFromState(
  ctx: Ctx,
  ws: { id: string },
  msg: RunnerToServerOf<'devops.state'>,
): Promise<number> {
  return withAppendTx(ctx.pool, async (tx) => {
    const parks = await rows(
      tx,
      `SELECT p.*, a.runtime FROM devops_parks p LEFT JOIN agents a ON a.id = p.agent_id
        WHERE p.workstation_id=$1 AND p.resumed_at IS NULL FOR UPDATE OF p`,
      [ws.id],
    );
    let n = 0;
    for (const p of parks) {
      const back =
        p.cause === 'grant'
          ? msg.grants.some((g) => g.orgId === p.org_id && g.agentId === p.agent_id)
          : msg.boxes.some((b) => b.runtime === p.runtime && b.missing === null);
      if (!back) continue;
      await resumePark(ctx, tx, p, 'runner_state');
      n++;
    }
    return n;
  });
}

/** An accepted or started DevOps shift proves the probe passed: the park of its key ends. */
export async function resumeOnAccepted(ctx: Ctx, ws: { id: string }, shiftId: string): Promise<void> {
  const s = await one(
    ctx.pool,
    `SELECT org_id, agent_id FROM shifts WHERE id=$1 AND workstation_id=$2 AND kind='devops'`,
    [shiftId, ws.id],
  );
  if (!s) return;
  const park = await one(ctx.pool, `SELECT id FROM devops_parks WHERE ${parkKeySql}`, [
    ws.id,
    s.org_id,
    s.agent_id,
  ]);
  if (!park) return;
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await one(tx, `SELECT * FROM devops_parks WHERE id=$1 AND resumed_at IS NULL FOR UPDATE`, [
      park.id,
    ]);
    if (p) await resumePark(ctx, tx, p, 'shift_accepted');
  });
}

/** The local-step keys a workstation's active parks already explain (the notice would be a second Desk item). */
export async function parkedStepKeys(db: Queryable, workstationId: string): Promise<Set<string>> {
  const parks = await rows<{ org_id: string; cause: string }>(
    db,
    `SELECT org_id, cause FROM devops_parks WHERE workstation_id=$1 AND resumed_at IS NULL`,
    [workstationId],
  );
  const keys = new Set<string>();
  for (const p of parks) keys.add(p.cause === 'grant' ? `devops.grant:${p.org_id}` : 'devops.box');
  return keys;
}
