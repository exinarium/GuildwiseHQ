import { randomUUID } from 'node:crypto';
import {
  DEFAULT_TOOL_POLICY,
  InstalledToolInfoSchema,
  MAX_TOOLS_REPORTED,
  streamId,
  TOOL_MANAGER_CAPABILITY,
  type ToolPolicy,
  ToolPolicySchema,
  type ToolsOverview,
} from '@aom/shared';
import { z } from 'zod';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { forbidden } from '../errors.ts';
import { projectScope, SYSTEM_ACTOR } from './common.ts';

/*
 * Tool manager, server side. The server stores the organization's policy, one Desk item per tool request and the facts a
 * computer reports about what it has installed. It never installs anything, never calls a model and keeps no URL, path
 * or sign-in: the runner enforces the policy locally and re-checks every approval.
 */

/** The organization's policy; `trusted` until the Owner or an Admin changes it. */
export async function orgToolPolicy(db: Queryable, orgId: string): Promise<ToolPolicy> {
  const r = await one<{ policy: string }>(db, 'SELECT policy FROM org_tool_policy WHERE org_id=$1', [orgId]);
  const p = ToolPolicySchema.safeParse(r?.policy);
  return p.success ? p.data : DEFAULT_TOOL_POLICY;
}

export async function setOrgToolPolicy(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  policy: ToolPolicy,
): Promise<void> {
  const role = await orgRoleOf(ctx.pool, user.id, orgId);
  if (role !== 'owner' && role !== 'admin')
    throw forbidden('only an Owner or Admin can change the tool policy');
  await exec(
    ctx.pool,
    `INSERT INTO org_tool_policy (org_id, policy, changed_by, changed_at) VALUES ($1,$2,$3,$4)
     ON CONFLICT (org_id) DO UPDATE SET policy=EXCLUDED.policy, changed_by=EXCLUDED.changed_by, changed_at=EXCLUDED.changed_at`,
    [orgId, policy, user.id, ctx.clock.now()],
  );
}

/** Does this runner carry the tool manager? Only then is a policy sent and a `tool` item raised for it. */
export async function runnerHasToolManager(db: Queryable, workstationId: string): Promise<boolean> {
  const r = await one<{ capabilities: string[] }>(
    db,
    'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
    [workstationId],
  );
  return (r?.capabilities ?? []).includes(TOOL_MANAGER_CAPABILITY);
}

const ToolRequestBody = z.object({
  requestId: z.uuid(),
  projectId: z.uuid(),
  orgId: z.uuid(),
  cardId: z.uuid().optional(),
  agentId: z.uuid().optional(),
  toolId: z.string().min(1).max(80),
  label: z.string().min(1).max(80),
  version: z.string().max(40),
  sizeBytes: z.number().int().min(0),
  onList: z.boolean(),
  needsPasskey: z.boolean(),
  why: z.string().max(300).optional(),
});

/** A known download size in MB; an unknown size (0 bytes) is not shown at all. */
const sizeWords = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;

/**
 * `tool.request`: one Desk item per tool, project and computer. A repeat while the item is open adds nothing (the
 * subject key dedupes it). Returns the Desk item id, or null when the request names a project of another
 * organization or a computer that is not active.
 */
export async function applyToolRequest(
  ctx: Ctx,
  workstationId: string,
  raw: unknown,
): Promise<string | null> {
  const p = ToolRequestBody.safeParse(raw);
  if (!p.success) return null;
  const q = p.data;
  const ws = await one<{ name: string; user_id: string | null }>(
    ctx.pool,
    `SELECT name, user_id FROM workstations WHERE id=$1 AND status='active'`,
    [workstationId],
  );
  const project = await one<{ org_id: string }>(ctx.pool, 'SELECT org_id FROM projects WHERE id=$1', [
    q.projectId,
  ]);
  if (!ws || !project || project.org_id !== q.orgId) return null;
  // the computer must serve this organization: its owner is a member, or the organization is switched on for it
  const serves =
    !!(await one<{ x: number }>(
      ctx.pool,
      'SELECT 1 AS x FROM workstation_org_serving WHERE workstation_id=$1 AND org_id=$2 AND serving',
      [workstationId, q.orgId],
    )) || (ws.user_id ? !!(await orgRoleOf(ctx.pool, ws.user_id, q.orgId)) : false);
  if (!serves) return null;
  const agent = q.agentId
    ? await one<{ name: string }>(ctx.pool, 'SELECT name FROM agents WHERE id=$1 AND org_id=$2', [
        q.agentId,
        q.orgId,
      ])
    : null;
  const subjectKey = `tool:${workstationId}:${q.projectId}:${q.toolId}@${q.version}`.slice(0, 300);
  return withAppendTx(ctx.pool, async (tx) => {
    const open = await one<{ id: string }>(
      tx,
      `SELECT id FROM desk_items WHERE status='open' AND subject_key=$1 LIMIT 1`,
      [subjectKey],
    );
    if (open) return open.id;
    const deskItemId = randomUUID();
    const who = agent?.name ?? 'An agent';
    const body = `${who} needs it${q.why ? ` so ${q.why}` : ''}. ${
      q.onList ? 'From the trusted list' : 'Not on the trusted list'
    }${q.sizeBytes > 0 ? `, ${sizeWords(q.sizeBytes)}` : ''}.`;
    await ctx.store.append(
      [
        {
          streamId: streamId.desk(deskItemId),
          event: {
            type: 'DeskItemCreated',
            payload: {
              deskItemId,
              kind: 'tool',
              subkind: q.onList ? 'on_list' : 'off_list',
              title: `Install ${q.label} on ${ws.name}`.slice(0, 200),
              body,
              options: [
                { id: 'approve', label: 'Approve' },
                { id: 'decline', label: 'Not now' },
              ],
              ...(q.onList ? { recommendation: 'approve' } : {}),
              blocking: false,
              pinned: false,
              ...(q.cardId ? { cardId: q.cardId } : {}),
              affectedCardIds: q.cardId ? [q.cardId] : [],
              projectId: q.projectId,
              askedBy: q.agentId ? { kind: 'agent', agentId: q.agentId } : { kind: 'system' },
              subjectKey,
              data: {
                workstationId,
                workstationName: ws.name,
                requestId: q.requestId,
                toolId: q.toolId,
                toolLabel: q.label,
                toolVersion: q.version,
                toolSizeBytes: q.sizeBytes,
                onList: q.onList,
                needsPasskey: q.needsPasskey,
                ...(q.why ? { toolWhy: q.why } : {}),
                ...(agent ? { agentName: agent.name } : {}),
              },
            },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(q.orgId, q.projectId),
        },
      ],
      { tx },
    );
    return deskItemId;
  });
}

/** `tools.report`: replaces what the computer reported before. Invalid entries are dropped. */
export async function applyToolsReport(ctx: Ctx, workstationId: string, report: unknown): Promise<void> {
  const parsed = z.object({ tools: z.array(z.unknown()).max(MAX_TOOLS_REPORTED) }).safeParse(report);
  if (!parsed.success) return;
  const items = parsed.data.tools.flatMap((t) => {
    const p = InstalledToolInfoSchema.safeParse(t);
    return p.success ? [p.data] : [];
  });
  const now = ctx.clock.now();
  await withAppendTx(ctx.pool, async (tx) => {
    await exec(tx, 'DELETE FROM workstation_tools WHERE workstation_id=$1', [workstationId]);
    for (const t of items) {
      await exec(
        tx,
        `INSERT INTO workstation_tools (workstation_id, tool_id, version, label, source, project_ids, state,
           failure_code, failure_percent, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (workstation_id, tool_id, version) DO NOTHING`,
        [
          workstationId,
          t.toolId,
          t.version,
          t.label,
          t.source,
          t.projectIds,
          t.state,
          t.failure?.code ?? null,
          t.failure?.percent ?? null,
          now,
        ],
      );
    }
  });
}

/** What Settings > Tools shows: the policy, each of the user's computers with its tools, and the waiting requests. */
export async function toolsOverview(ctx: Ctx, userId: string, orgId: string): Promise<ToolsOverview> {
  const role = await orgRoleOf(ctx.pool, userId, orgId);
  const policy = await orgToolPolicy(ctx.pool, orgId);
  const projects = new Map(
    (
      await rows<{ id: string; name: string }>(ctx.pool, 'SELECT id, name FROM projects WHERE org_id=$1', [
        orgId,
      ])
    ).map((r) => [r.id, r.name]),
  );
  const serving = await rows<{ id: string; name: string }>(
    ctx.pool,
    `SELECT w.id, w.name FROM workstations w
      WHERE w.status='active' AND (w.user_id=$1 OR EXISTS (
        SELECT 1 FROM workstation_org_serving s WHERE s.workstation_id=w.id AND s.org_id=$2 AND s.serving))
      ORDER BY w.name`,
    [userId, orgId],
  );
  const computers: ToolsOverview['computers'] = [];
  for (const w of serving) {
    const t = await rows<{
      tool_id: string;
      label: string;
      version: string;
      source: 'trusted' | 'approved' | 'found';
      project_ids: string[];
      state: 'installed' | 'installing' | 'failed';
      failure_code: 'download_failed' | 'checksum_failed' | 'unsupported' | null;
      failure_percent: number | null;
    }>(
      ctx.pool,
      `SELECT tool_id, label, version, source, project_ids::text[] AS project_ids, state, failure_code, failure_percent
         FROM workstation_tools WHERE workstation_id=$1 ORDER BY label, version`,
      [w.id],
    );
    computers.push({
      workstationId: w.id,
      name: w.name,
      tools: t.map((r) => ({
        toolId: r.tool_id,
        label: r.label,
        version: r.version,
        source: r.source,
        // only this organization's projects are named: another organization's projects on a shared computer show as nothing
        projects: r.project_ids.flatMap((id) => (projects.has(id) ? [projects.get(id) as string] : [])),
        state: r.state,
        ...(r.failure_code
          ? {
              failure: {
                code: r.failure_code,
                ...(r.failure_percent !== null ? { percent: r.failure_percent } : {}),
              },
            }
          : {}),
      })),
    });
  }
  const waiting = await rows<{
    id: string;
    title: string;
    data: { toolLabel?: string; onList?: boolean } | null;
  }>(
    ctx.pool,
    `SELECT id, title, data FROM desk_items WHERE org_id=$1 AND kind='tool' AND status='open' ORDER BY created_at`,
    [orgId],
  );
  return {
    policy,
    canChange: role === 'owner' || role === 'admin',
    computers,
    waiting: waiting.map((r) => ({
      deskItemId: r.id,
      title: r.title,
      label: r.data?.toolLabel ?? r.title,
      onList: r.data?.onList === true,
    })),
  };
}
