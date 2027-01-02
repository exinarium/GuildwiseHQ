/**
 * Bring in existing code (2.0 B6). The runner reads a repository on the user's own computer (runner command
 * `repo.inspect`) and says what it is built with and which tools that needs. The server only relays the request and stores
 * the answer: it makes no model call and holds no git, AI or database sign-in. Every body is strict, so a token sent along
 * is refused; an address with a user name or password is refused; only the normalized address is stored, and the command
 * that carried the address to the runner is blanked once the runner answers.
 */
import { randomUUID } from 'node:crypto';
import {
  canCreateProject,
  type InspectFailure,
  normalizeRemoteUrl,
  type OrgRole,
  REPO_INSPECT_CAPABILITY,
  type RepoInspectionCreate,
  type RepoInspectionDto,
  RepoInspectResultSchema,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Row, rows } from '../db/sql.ts';
import { forbidden, notFound, unprocessable } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { workstationRepoCandidates } from '../runner-gateway/workstation-repos.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';

type User = AuthSession['user'];
export type InspectOrg = { id: string; role: OrgRole | null };

/** A request the runner has not answered in this long is a timeout (the runner's own clone limit is 5 minutes). */
export const INSPECT_TIMEOUT_MS = 6 * 60_000;
const KEEP_MS = 7 * 24 * 3_600_000;

const assertManager = (org: InspectOrg): void => {
  if (!canCreateProject({ orgRole: org.role }))
    throw forbidden('only the organization Owner and Admins can create projects');
};

/** A readable name for a repository: the last part of its address or folder key, without `.git`. */
function nameOf(s: string): string {
  const last = s
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .split(/[/:]/)
    .pop();
  return (last ?? '').replace(/\.git$/i, '').slice(0, 200) || 'repository';
}

async function toDto(ctx: Ctx, r: Row): Promise<RepoInspectionDto> {
  const w = await one<{ name: string }>(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [
    r.workstation_id,
  ]);
  const parsed = r.result ? RepoInspectResultSchema.safeParse(r.result) : null;
  return {
    id: r.id as string,
    workstationId: r.workstation_id as string,
    workstationName: w?.name ?? '',
    state: r.state as RepoInspectionDto['state'],
    source: r.source_kind as 'git' | 'local',
    repoName: r.repo_name as string,
    remoteUrl: (r.remote_url_normalized as string | null) ?? null,
    result: parsed?.success ? parsed.data : null,
    failure: (r.failure as InspectFailure | null) ?? null,
    message: (r.message as string | null) ?? null,
    createdAt: iso(r.created_at as Date) ?? '',
  };
}

/** Starts reading a repository on one of the caller's own computers. Never calls a model. */
export async function startRepoInspection(
  ctx: Ctx,
  user: User,
  org: InspectOrg,
  body: RepoInspectionCreate,
): Promise<RepoInspectionDto> {
  assertManager(org);
  const ws = await one<{ id: string }>(
    ctx.pool,
    `SELECT w.id FROM workstations w
      WHERE w.id=$1 AND w.user_id=$2 AND w.status='active' AND ${wsServesOrgSql('w', '$3::uuid')}`,
    [body.workstationId, user.id, org.id],
  );
  if (!ws) throw notFound('computer not found');
  const src = body.source;
  if (src.kind === 'local') {
    const own = await workstationRepoCandidates(ctx.pool, user.id, org.id);
    if (!own.some((c) => c.workstationId === ws.id && c.localKey === src.localKey))
      throw unprocessable('unknown_local_repo', 'that folder is not one this computer reported');
  }
  const now = ctx.clock.now();
  await exec(ctx.pool, `DELETE FROM repo_inspections WHERE created_at < $1`, [
    new Date(now.getTime() - KEEP_MS),
  ]);
  const id = randomUUID();
  const remote = src.kind === 'git' ? normalizeRemoteUrl(src.url) : null;
  const repoName = nameOf(src.kind === 'git' ? src.url : src.localKey);
  const insert = (state: 'pending' | 'failed', failure: InspectFailure | null) =>
    exec(
      ctx.pool,
      `INSERT INTO repo_inspections
         (id, org_id, user_id, workstation_id, source_kind, remote_url_normalized, local_key, repo_name, state, failure, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
      [
        id,
        org.id,
        user.id,
        ws.id,
        src.kind,
        remote,
        src.kind === 'local' ? src.localKey : null,
        repoName,
        state,
        failure,
        now,
      ],
    );
  const caps = await one<{ capabilities: string[] }>(
    ctx.pool,
    'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
    [ws.id],
  );
  if (caps && !caps.capabilities.includes(REPO_INSPECT_CAPABILITY)) {
    await insert('failed', 'outdated');
  } else if (!ctx.services.runners.get(ws.id)) {
    await insert('failed', 'offline');
  } else {
    await insert('pending', null);
    // the address goes to the runner as typed (it needs it to clone); it is blanked from the queue once answered
    const commandId = await enqueueRunnerCommand(ctx.pool, ws.id, 'repo.inspect', {
      requestId: id,
      source: src,
    });
    await exec(ctx.pool, 'UPDATE repo_inspections SET command_id=$2 WHERE id=$1', [id, commandId]);
    void Promise.resolve(ctx.services.gateway.deliverPending(ws.id)).catch(() => undefined);
  }
  return toDto(ctx, (await one(ctx.pool, 'SELECT * FROM repo_inspections WHERE id=$1', [id])) as Row);
}

/** The caller's own inspection. A request nobody answered in six minutes is a timeout. */
export async function getRepoInspection(
  ctx: Ctx,
  user: User,
  org: InspectOrg,
  id: string,
): Promise<RepoInspectionDto> {
  const r = await one(ctx.pool, 'SELECT * FROM repo_inspections WHERE id=$1 AND org_id=$2 AND user_id=$3', [
    id,
    org.id,
    user.id,
  ]);
  if (!r) throw notFound('inspection not found');
  if (
    r.state === 'pending' &&
    ctx.clock.now().getTime() - (r.created_at as Date).getTime() > INSPECT_TIMEOUT_MS
  ) {
    await finish(ctx, r, 'failed', 'timeout');
    return toDto(ctx, (await one(ctx.pool, 'SELECT * FROM repo_inspections WHERE id=$1', [id])) as Row);
  }
  return toDto(ctx, r);
}

/** Clones on the caller's own computers, for the "On this computer" list of the picker. */
export async function listWorkstationRepos(ctx: Ctx, user: User, org: InspectOrg) {
  assertManager(org);
  return workstationRepoCandidates(ctx.pool, user.id, org.id);
}

/** Ends a pending inspection and blanks the command that carried the address. */
async function finish(
  ctx: Ctx,
  r: Row,
  state: 'done' | 'failed',
  failure: InspectFailure | null,
  extra: { result?: unknown; message?: string | null } = {},
): Promise<void> {
  await exec(
    ctx.pool,
    `UPDATE repo_inspections SET state=$2, failure=$3, message=$4, result=$5, updated_at=$6
      WHERE id=$1 AND state='pending'`,
    [
      r.id,
      state,
      failure,
      extra.message ?? null,
      extra.result === undefined ? null : JSON.stringify(extra.result),
      ctx.clock.now(),
    ],
  );
  if (r.command_id)
    await exec(ctx.pool, `UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [r.command_id]);
}

/** `command.result` of `repo.inspect`. A late or malformed answer never overwrites a finished row. */
export async function applyRepoInspectResult(
  ctx: Ctx,
  payload: Record<string, unknown>,
  ok: boolean,
  result: unknown,
): Promise<void> {
  const id = String(payload.requestId ?? '');
  const r = id ? await one(ctx.pool, 'SELECT * FROM repo_inspections WHERE id=$1', [id]) : null;
  if (!r || r.state !== 'pending') return;
  const parsed = ok ? RepoInspectResultSchema.safeParse(result) : null;
  if (!parsed?.success) return finish(ctx, r, 'failed', 'bad_answer');
  const d = parsed.data;
  if (!d.ok) return finish(ctx, r, 'failed', d.failure ?? 'clone_failed', { message: d.message ?? null });
  await finish(ctx, r, 'done', null, { result: d });
}

/** A runner that went away ends what it was reading: the pages say "offline" now, not after the timeout. */
export async function failInspectionsOfWorkstation(ctx: Ctx, workstationId: string): Promise<void> {
  const pending = await rows(
    ctx.pool,
    `SELECT * FROM repo_inspections WHERE workstation_id=$1 AND state='pending'`,
    [workstationId],
  );
  for (const r of pending) await finish(ctx, r, 'failed', 'offline');
}
