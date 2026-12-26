import { randomUUID } from 'node:crypto';
import {
  CI_CHECKS_CAPABILITY,
  CI_IMPORTERS,
  type CiChecksDto,
  type CiDefinition,
  type CiImportedFrom,
  type CiInspectResult,
  CiInspectResultSchema,
  type CiRepoChecksDto,
  type CiWritePayload,
  CiWriteResultSchema,
  ciDiff,
  ciFileHash,
  ciFilePath,
  findSecret,
  lintCiDefinition,
  type RunCiRequest,
  type SaveCiDefinitionRequest,
  serializeCiDefinition,
  streamId,
  validateCiDefinition,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { projectScope, runnerActor, SYSTEM_ACTOR, userActor } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import {
  type CiRunAnswer,
  ciRepo,
  ciRunDto,
  ciRunWorkstation,
  latestCiRunsByPath,
  NO_CI_WORKSTATION,
  requestCiRun,
} from './ci-runs.ts';
import { NO_PROJECT_VAULT, projectVault, workstationForVault } from './recipes.ts';

/**
 * CI checks per repository (`delivery/ci/<slug>.yml` in the project vault). The workstation reads and writes the files
 * (`ci.inspect`, `ci.write`); the server keeps what it saw and what the Owner approved, one sha256 per file. Nothing runs here.
 */

const CI_WRITE_TTL_MS = 60 * 60 * 1000;

interface ProjectRepo {
  id: string;
  name: string;
}

const reposOf = (db: Queryable, projectId: string) =>
  rows<ProjectRepo>(
    db,
    `SELECT id, name FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY lower(name)`,
    [projectId],
  );

export async function repoOrThrow(db: Queryable, projectId: string, repoId: string): Promise<ProjectRepo> {
  const r = await one<ProjectRepo>(
    db,
    'SELECT id, name FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
    [repoId, projectId],
  );
  if (!r) throw notFound('this repository is not attached to the project');
  return r;
}

/** Edit: the project owner, or an Owner or Admin of the organization. */
export async function canEditCi(ctx: Ctx, user: AuthSession['user'], p: Row): Promise<boolean> {
  if (p.my_role === 'owner') return true;
  const role = await orgRoleOf(ctx.pool, user.id, p.org_id);
  return role === 'owner' || role === 'admin';
}

export async function editorOrThrow(ctx: Ctx, user: AuthSession['user'], projectId: string): Promise<Row> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  if (!(await canEditCi(ctx, user, p)))
    throw forbidden('only the project owner or an Owner or Admin of the organization edits CI checks');
  if (p.status !== 'active') throw conflict('project_archived', 'this project is archived');
  return p;
}

/** Approve, remove and grant: the Owner of the organization only (the same rule as a recipe approval). */
async function ciOwnerOrThrow(ctx: Ctx, user: AuthSession['user'], projectId: string): Promise<Row> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  if ((await orgRoleOf(ctx.pool, user.id, p.org_id)) !== 'owner')
    throw forbidden(
      'only the Owner of the organization approves CI checks, removes them or grants their secrets',
    );
  return p;
}

/** Why a CI checks command cannot go to this workstation now, in plain words; null when it can. */
export async function ciBlockedReason(db: Queryable, workstationId: string): Promise<string | null> {
  const w = await one(
    db,
    `SELECT w.name, w.connected, w.status, c.capabilities
       FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
    [workstationId],
  );
  if (!w || w.status !== 'active') return 'That computer is gone.';
  if (!(w.capabilities ?? []).includes(CI_CHECKS_CAPABILITY))
    return `Guildwise on ${w.name} needs an update for CI checks.`;
  if (!w.connected) return `${w.name} is offline.`;
  return null;
}

/** Does the project have a CI checks file in its vault? (Old runners would delete or hash it: see the guards.) */
export async function projectHasCiFiles(db: Queryable, projectId: string): Promise<boolean> {
  return !!(await one(db, 'SELECT 1 FROM ci_definitions WHERE project_id=$1 AND present LIMIT 1', [
    projectId,
  ]));
}

/**
 * A recipe write or a deploy goes to a runner that does not know `delivery/ci/` while the project has CI checks: it would
 * delete them (a recipe write) or count them into the recipe hash (a deploy). The reason to refuse, or null.
 */
export async function ciGuardReason(
  db: Queryable,
  projectId: string,
  workstationId: string,
): Promise<string | null> {
  if (!(await projectHasCiFiles(db, projectId))) return null;
  const w = await one(
    db,
    `SELECT w.name, c.capabilities FROM workstations w
       LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
    [workstationId],
  );
  if (!w) return null;
  return (w.capabilities ?? []).includes(CI_CHECKS_CAPABILITY)
    ? null
    : `Guildwise on ${w.name} needs an update: this project has CI checks, which that version does not know about.`;
}

/** Asks a workstation to read the CI checks files of the project vault (once: a pending request is not repeated). */
export async function requestCiInspect(
  ctx: Ctx,
  projectId: string,
): Promise<{ queued: boolean; reason?: string }> {
  const vault = await projectVault(ctx.pool, projectId);
  if (!vault) return { queued: false, reason: NO_PROJECT_VAULT };
  const ws = await workstationForVault(ctx.pool, projectId, vault, vault.orgId);
  if (!ws) return { queued: false, reason: 'no workstation can read the project vault' };
  const blocked = await ciBlockedReason(ctx.pool, ws);
  if (blocked && !blocked.endsWith('is offline.')) return { queued: false, reason: blocked };
  const pending = await one(
    ctx.pool,
    `SELECT 1 FROM runner_commands WHERE type='ci.inspect' AND status IN ('pending','sent')
        AND workstation_id=$1 AND payload->>'projectId'=$2`,
    [ws, projectId],
  );
  if (pending) return { queued: true };
  await enqueueRunnerCommand(ctx.pool, ws, 'ci.inspect', {
    projectId,
    vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
  });
  void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
  return { queued: true };
}

/** Records what the workstation read: one observation per file whose (present, sha256) changed, and files now gone. */
export async function observeCi(
  ctx: Ctx,
  projectId: string,
  result: CiInspectResult,
  workstationId?: string,
): Promise<void> {
  if (!result.ok) return;
  const project = await one(ctx.pool, `SELECT id, org_id FROM projects WHERE id=$1 AND kind='project'`, [
    projectId,
  ]);
  if (!project) return;
  const existing = await rows(ctx.pool, 'SELECT * FROM ci_definitions WHERE project_id=$1', [projectId]);
  const byPath = new Map(existing.map((r) => [r.path as string, r]));
  const repos = await reposOf(ctx.pool, projectId);
  const repoFor = (path: string) => repos.find((r) => ciFilePath(r.name) === path)?.name ?? null;
  const grants = await rows(ctx.pool, 'SELECT path, job, secret FROM ci_secret_grants WHERE project_id=$1', [
    projectId,
  ]);
  const scope = projectScope(project.org_id, projectId);
  const actor = workstationId ? runnerActor(workstationId) : SYSTEM_ACTOR;
  const events: AppendInput[] = [];
  const seen = new Set<string>();
  for (const f of result.files) {
    seen.add(f.path);
    const cur = byPath.get(f.path);
    const parsed = f.definition ? validateCiDefinition(f.definition) : null;
    const definition: CiDefinition | null = parsed?.ok ? parsed.definition : null;
    if (cur?.present && cur.observed_sha256 === f.sha256) continue;
    const repoName = repoFor(f.path);
    const lint = lintCiDefinition({
      path: f.path,
      definition,
      parseError: f.parseError ?? (parsed && !parsed.ok ? parsed.error : null),
      secret: f.secret ?? null,
      repoName,
      grants: grants.filter((g) => g.path === f.path).map((g) => ({ job: g.job, secret: g.secret })),
    });
    events.push({
      streamId: streamId.project(projectId),
      event: {
        type: 'CiDefinitionObserved',
        payload: {
          definitionId: cur?.id ?? randomUUID(),
          orgId: project.org_id,
          projectId,
          path: f.path,
          repo: repoName ?? definition?.repo ?? f.path,
          present: true,
          sha256: f.sha256,
          vaultCommit: result.vaultCommit,
          definition,
          ...(f.parseError ? { parseError: f.parseError.slice(0, 1000) } : {}),
          lint,
          ...(workstationId ? { workstationId } : {}),
        },
      },
      actor,
      scope,
    });
  }
  for (const cur of existing) {
    if (seen.has(cur.path) || !cur.present) continue;
    events.push({
      streamId: streamId.project(projectId),
      event: {
        type: 'CiDefinitionObserved',
        payload: {
          definitionId: cur.id,
          orgId: project.org_id,
          projectId,
          path: cur.path,
          repo: cur.repo_name,
          present: false,
          sha256: null,
          vaultCommit: result.vaultCommit,
          definition: null,
          lint: [],
          ...(workstationId ? { workstationId } : {}),
        },
      },
      actor,
      scope,
    });
  }
  if (events.length) await ctx.store.append(events);
}

/** `command.result` of `ci.inspect`. */
export async function applyCiInspectResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
): Promise<void> {
  if (!ok || typeof payload.projectId !== 'string') return;
  const parsed = CiInspectResultSchema.safeParse(result);
  if (parsed.success) await observeCi(ctx, payload.projectId, parsed.data, workstationId);
}

/** `command.result` of `ci.write`: observe what is there now, and record the outcome. */
export async function applyCiWriteResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  commandId: string,
  error?: string,
): Promise<void> {
  const projectId = typeof payload.projectId === 'string' ? payload.projectId : null;
  const path = typeof payload.path === 'string' ? payload.path : null;
  if (!projectId || !path) return;
  const project = await one(ctx.pool, `SELECT id, org_id FROM projects WHERE id=$1 AND kind='project'`, [
    projectId,
  ]);
  if (!project) return;
  const parsed = ok ? CiWriteResultSchema.safeParse(result) : undefined;
  const r = parsed?.success
    ? parsed.data
    : { ok: false as const, error: error ?? 'the computer could not write the CI checks' };
  if (r.ok) await observeCi(ctx, projectId, r.inspected, workstationId);
  await ctx.store.append([
    {
      streamId: streamId.project(projectId),
      event: {
        type: 'CiDefinitionSaveResult',
        payload: {
          projectId,
          orgId: project.org_id,
          path,
          commandId,
          ok: r.ok,
          error: r.ok ? null : r.error.slice(0, 480),
          vaultCommit: r.ok ? r.vaultCommit : null,
        },
      },
      actor: runnerActor(workstationId),
      scope: projectScope(project.org_id, projectId),
    },
  ]);
}

async function sendCiWrite(
  ctx: Ctx,
  user: AuthSession['user'],
  p: Row,
  repo: ProjectRepo,
  content: string | null,
  baseSha256: string | null,
  importedFrom?: CiImportedFrom,
): Promise<{ commandId: string; sha256: string | null }> {
  const path = ciFilePath(repo.name);
  const row = await one(ctx.pool, 'SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2', [
    p.id,
    path,
  ]);
  const current = row?.present ? (row.observed_sha256 ?? null) : null;
  if ((baseSha256 ?? null) !== current)
    throw conflict('ci_changed', 'the CI checks changed since you opened them: reload');
  const vault = await projectVault(ctx.pool, p.id);
  if (!vault) throw conflict('no_vault', NO_PROJECT_VAULT);
  const ws = await workstationForVault(ctx.pool, p.id, vault, p.org_id);
  if (!ws) throw conflict('no_workstation', 'no computer of the project can read the project files');
  const blocked = await ciBlockedReason(ctx.pool, ws);
  if (blocked)
    throw conflict(blocked.includes('update') ? 'runner_outdated' : 'workstation_offline', blocked);
  const sha256 = content === null ? null : ciFileHash(content);
  const payload: CiWritePayload = {
    projectId: p.id,
    vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
    path,
    repo: repo.name,
    content,
    expectedSha256: sha256,
    commitMessage:
      content === null
        ? `CI checks for ${repo.name} removed`
        : importedFrom
          ? `CI checks for ${repo.name} imported from ${CI_IMPORTERS[importedFrom.source].label} (${importedFrom.commit.slice(0, 7)})`
          : `CI checks for ${repo.name} (Environments page)`,
  };
  const commandId = await withAppendTx(ctx.pool, async (tx) => {
    // The newest save wins: an older write that was not picked up yet is cancelled; an hour-old one is never delivered.
    await exec(
      tx,
      `UPDATE runner_commands SET status='failed', last_error='superseded', payload='{}'::jsonb
        WHERE type='ci.write' AND status IN ('pending','sent') AND payload->>'projectId' = $1 AND payload->>'path' = $2`,
      [p.id, path],
    );
    const id = await enqueueRunnerCommand(
      tx,
      ws,
      'ci.write',
      payload as unknown as Record<string, unknown>,
      new Date(ctx.clock.now().getTime() + CI_WRITE_TTL_MS),
    );
    await ctx.store.append(
      [
        {
          streamId: streamId.project(p.id),
          event: {
            type: 'CiDefinitionSaveRequested',
            payload: {
              projectId: p.id,
              orgId: p.org_id,
              path,
              repo: repo.name,
              sha256,
              commandId: id,
              by: user.id,
              ...(importedFrom ? { importedFrom } : {}),
            },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, p.id),
        },
      ],
      { tx },
    );
    return id;
  });
  void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
  return { commandId, sha256 };
}

/** Saves a repository's CI checks: validated, serialized here (the web never sends YAML), scanned, sent to the vault. */
export async function saveCiDefinition(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  req: SaveCiDefinitionRequest,
): Promise<{ commandId: string; sha256: string | null }> {
  const p = await editorOrThrow(ctx, user, projectId);
  const repo = await repoOrThrow(ctx.pool, projectId, repoId);
  const input =
    req.definition && typeof req.definition === 'object'
      ? { ...(req.definition as object), repo: repo.name }
      : null;
  const v = validateCiDefinition(input);
  if (!v.ok) throw unprocessable('ci_invalid', v.error);
  const text = serializeCiDefinition(v.definition);
  const secret = findSecret(text);
  if (secret)
    throw unprocessable('ci_secret', `the definition contains ${secret}: name the secret on the job instead`);
  return sendCiWrite(ctx, user, p, repo, text, req.baseSha256, req.importedFrom);
}

/** Removes a repository's CI checks file (the Owner: removing CI lowers what is checked). */
export async function removeCiDefinition(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  baseSha256: string | null,
): Promise<{ commandId: string }> {
  const p = await ciOwnerOrThrow(ctx, user, projectId);
  const repo = await repoOrThrow(ctx.pool, projectId, repoId);
  const r = await sendCiWrite(ctx, user, p, repo, null, baseSha256);
  return { commandId: r.commandId };
}

async function ciRowFor(db: Queryable, projectId: string, repoId: string, forUpdate = false): Promise<Row> {
  const repo = await repoOrThrow(db, projectId, repoId);
  const row = await one(
    db,
    `SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2${forUpdate ? ' FOR UPDATE' : ''}`,
    [projectId, ciFilePath(repo.name)],
  );
  if (!row) throw notFound('this repository has no CI checks');
  return row;
}

/** The Owner approves exactly the sha256 he saw (null: approves that the file is gone). */
export async function approveCiDefinition(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  sha256: string | null,
): Promise<void> {
  await ciOwnerOrThrow(ctx, user, projectId);
  await withAppendTx(ctx.pool, async (tx) => {
    const row = await ciRowFor(tx, projectId, repoId, true);
    if (sha256 === null) {
      if (row.status !== 'removed')
        throw conflict(
          'ci_changed',
          'the CI checks changed since you looked at them: reload and review them again',
        );
    } else {
      if (!row.present || row.observed_sha256 !== sha256)
        throw conflict(
          'ci_changed',
          'the CI checks changed since you looked at them: reload and review them again',
        );
      if (row.status === 'approved') return;
      const errors = ((row.lint ?? []) as Array<{ level: string; message: string }>).filter(
        (l) => l.level === 'error',
      );
      if (errors.length || !row.parsed)
        throw unprocessable(
          'ci_lint_errors',
          `the CI checks have errors: fix them before approving (${errors.map((e) => e.message).join('; ') || 'unreadable'})`.slice(
            0,
            800,
          ),
        );
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'CiDefinitionApproved',
            payload: {
              definitionId: row.id,
              orgId: row.org_id,
              projectId,
              path: row.path,
              sha256,
              vaultCommit: sha256 === null ? null : (row.observed_commit ?? null),
              by: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectScope(row.org_id, projectId),
        },
      ],
      { tx },
    );
  });
  // a new approved hash: older results no longer count, so a held deploy asks for new runs (or resumes)
  const { reconcileCiHolds } = await import('./ci-gate.ts');
  void reconcileCiHolds(ctx, projectId);
}

/** The Owner lets one job have one named secret (or takes it back). The job must ask for it. */
export async function setCiSecretGrant(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  req: { job: string; secret: string; granted: boolean },
): Promise<void> {
  await ciOwnerOrThrow(ctx, user, projectId);
  const row = await ciRowFor(ctx.pool, projectId, repoId);
  const def = row.parsed as CiDefinition | null;
  const job = def?.jobs.find((j) => j.name === req.job);
  if (req.granted && !job?.secrets.includes(req.secret))
    throw unprocessable(
      'ci_secret_not_requested',
      `job "${req.job}" does not ask for the secret ${req.secret}`,
    );
  const has = await one(
    ctx.pool,
    'SELECT 1 FROM ci_secret_grants WHERE project_id=$1 AND path=$2 AND job=$3 AND secret=$4',
    [projectId, row.path, req.job, req.secret],
  );
  if (!!has === req.granted) return;
  await ctx.store.append([
    {
      streamId: streamId.project(projectId),
      event: {
        type: req.granted ? 'CiSecretGranted' : 'CiSecretGrantRevoked',
        payload: {
          projectId,
          orgId: row.org_id,
          path: row.path,
          job: req.job,
          secret: req.secret,
          by: user.id,
        },
      },
      actor: userActor(user.id),
      scope: projectScope(row.org_id, projectId),
    },
  ]);
}

function toRepoDto(
  repoId: string | null,
  repoName: string,
  path: string,
  row: Row | undefined,
  grants: Row[],
  lastRun?: Row,
  canEdit = false,
): CiRepoChecksDto {
  const definition = (row?.parsed ?? null) as CiDefinition | null;
  const approvedDefinition = (row?.approved_parsed ?? null) as CiDefinition | null;
  const status = (row?.status ?? 'none') as CiRepoChecksDto['status'];
  const mine = grants.filter((g) => g.path === path);
  const lint = ((row?.lint ?? []) as CiRepoChecksDto['lint']).filter((l) => l.code !== 'ci_secret_requested');
  return {
    repoId,
    repoName,
    path,
    status,
    covered: status === 'approved',
    observedSha256: row?.present ? (row.observed_sha256 ?? null) : null,
    approvedSha256: row?.approved_sha256 ?? null,
    approvedAt: iso(row?.approved_at),
    approvedBy: row?.approved_by ?? null,
    definition,
    approvedDefinition,
    parseError: row?.parse_error ?? null,
    lint: lint.map((l) => ({ level: l.level, code: l.code, message: l.message })),
    changes: status === 'changed' || status === 'removed' ? ciDiff(approvedDefinition, definition) : [],
    secrets: (definition?.jobs ?? []).flatMap((j) =>
      j.secrets.map((name) => ({
        job: j.name,
        name,
        granted: mine.some((g) => g.job === j.name && g.secret === name),
      })),
    ),
    pendingWrite: row?.pending_command
      ? { commandId: row.pending_command, since: iso(row.pending_since) ?? '' }
      : null,
    lastWriteError: row?.last_write_error ?? null,
    lastRun: lastRun ? ciRunDto(lastRun, row?.approved_sha256 ?? null) : null,
    canRun: canEdit && repoId !== null && status === 'approved',
  };
}

/** The CI checks block of the Environments page: one entry per attached repository, then files of detached ones. */
export async function ciChecksDto(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
): Promise<CiChecksDto> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  const [repos, defs, grants, runs] = await Promise.all([
    reposOf(ctx.pool, projectId),
    rows(ctx.pool, 'SELECT * FROM ci_definitions WHERE project_id=$1', [projectId]),
    rows(ctx.pool, 'SELECT path, job, secret FROM ci_secret_grants WHERE project_id=$1', [projectId]),
    latestCiRunsByPath(ctx.pool, projectId),
  ]);
  const canEdit = p.status === 'active' && (await canEditCi(ctx, user, p));
  const byPath = new Map(defs.map((d) => [d.path as string, d]));
  const out: CiRepoChecksDto[] = repos.map((r) => {
    const path = ciFilePath(r.name);
    return toRepoDto(r.id, r.name, path, byPath.get(path), grants, runs.get(path), canEdit);
  });
  const attached = new Set(out.map((r) => r.path));
  for (const d of defs)
    if (!attached.has(d.path) && (d.present || d.approved_sha256))
      out.push(toRepoDto(null, d.repo_name, d.path, d, grants, runs.get(d.path)));
  const canApprove = (await orgRoleOf(ctx.pool, user.id, p.org_id)) === 'owner';
  let workstationProblem: string | null = null;
  if (canEdit) {
    const vault = await projectVault(ctx.pool, projectId);
    const ws = vault ? await workstationForVault(ctx.pool, projectId, vault, p.org_id) : null;
    workstationProblem = !vault
      ? NO_PROJECT_VAULT
      : !ws
        ? 'no computer of the project can read the project files'
        : await ciBlockedReason(ctx.pool, ws);
  }
  // Never read yet: ask once, so a file added by hand in the vault shows up.
  if (!defs.length) void requestCiInspect(ctx, projectId).catch(() => undefined);
  return { repos: out, canEdit, canApprove, workstationProblem };
}

/** For the later cards: the approved definitions only (status `approved`). */
export async function approvedCiDefinitions(
  db: Queryable,
  projectId: string,
): Promise<
  Array<{
    repoId: string | null;
    repoName: string;
    path: string;
    sha256: string;
    vaultCommit: string | null;
    definition: CiDefinition;
  }>
> {
  const [repos, defs] = await Promise.all([
    reposOf(db, projectId),
    rows(db, `SELECT * FROM ci_definitions WHERE project_id=$1 AND status='approved'`, [projectId]),
  ]);
  return defs.map((d) => ({
    repoId: repos.find((r) => ciFilePath(r.name) === d.path)?.id ?? null,
    repoName: d.repo_name,
    path: d.path,
    sha256: d.approved_sha256,
    vaultCommit: d.approved_commit ?? null,
    definition: d.approved_parsed as CiDefinition,
  }));
}

/**
 * 'Run CI now' (the project owner, an org Owner or Admin): the repository's approved CI checks on the head of its working
 * branch (read on the workstation that runs CI), or on the given full sha.
 */
export async function runCiNow(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  req: RunCiRequest,
): Promise<CiRunAnswer> {
  const p = await editorOrThrow(ctx, user, projectId);
  return startRepoCiRun(ctx, p, repoId, req, user.id);
}

/**
 * The body of "Run CI now" for one repository, once the caller is known to be allowed: on the given full sha, or on the
 * head of the working branch (`branch` names another one) read on the computer that runs CI. The maintenance
 * permission's CI re-run uses it too, with the computer owner as `byUserId`.
 */
export async function startRepoCiRun(
  ctx: Ctx,
  p: Row,
  repoId: string,
  req: RunCiRequest & { branch?: string },
  byUserId: string,
): Promise<CiRunAnswer> {
  const projectId = String(p.id);
  await repoOrThrow(ctx.pool, projectId, repoId);
  let commit = req.commit ?? null;
  if (!commit) {
    const repo = await ciRepo(ctx.pool, projectId, repoId);
    const row = await one(ctx.pool, 'SELECT * FROM ci_definitions WHERE project_id=$1 AND path=$2', [
      projectId,
      ciFilePath(repo?.name ?? ''),
    ]);
    // not checked / not approved answer before anything is asked of a workstation
    if (!row || row.status !== 'approved')
      return requestCiRun(ctx, {
        projectId,
        repoId,
        commit: '0'.repeat(40),
        trigger: 'manual',
        by: byUserId,
      });
    const ws = await ciRunWorkstation(ctx.pool, projectId, p.org_id);
    if (!ws) throw conflict('ci_unavailable', NO_CI_WORKSTATION);
    const branch = req.branch ?? repo?.working_branch ?? (p.working_branch as string | null) ?? null;
    const a = await ctx.services.commitProbe.probe(ws, {
      remoteUrlNormalized: repo?.remote_url_normalized ?? '',
      branch,
    });
    if (a.kind !== 'commit') {
      const w = await one(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [ws]);
      const name = w?.name ?? 'the computer';
      const message =
        a.kind === 'failed'
          ? a.message
          : a.kind === 'offline'
            ? `${name} is offline`
            : a.kind === 'outdated'
              ? `Guildwise on ${name} needs an update`
              : `${name} did not answer in time`;
      throw conflict(
        'ci_head_unknown',
        `the head of ${branch ?? 'the working branch'} could not be read: ${message}`,
      );
    }
    commit = a.sha;
  }
  return requestCiRun(ctx, {
    projectId,
    repoId,
    commit,
    trigger: 'manual',
    ...(req.force ? { force: true } : {}),
    by: byUserId,
  });
}
