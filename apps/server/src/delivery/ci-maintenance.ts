import { canRunCiManually } from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { insertMaintenanceAudit } from '../commands/runner-telemetry.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { canEditCi, startRepoCiRun } from './ci-checks.ts';
import { startEnvCiCheck } from './ci-manual.ts';
import type { CiRunAnswer } from './ci-runs.ts';

/**
 * `maintenance.ci_rerun`: a DevOps shift re-runs the CI checks of its own organization under the computer's maintenance
 * permission (the runner checked it first; this is the second check). The run goes through the normal CI path ("Run CI
 * now", always fresh), on behalf of the computer's owner and only when that person could run it by hand. Nothing marks
 * a check as passed: the result comes only from the CI computer's answer. The request and the result go into the
 * DevOps log of the workstation and of the organization.
 */

export const MAINTENANCE_CI_RULE = 'maintenance:ci.rerun';
const VIA = /^maintenance:([0-9a-f-]{36}):([^:]{1,100}):([0-9a-f-]{36})$/i;

type Answer = [boolean, unknown?, string?];
type Target =
  | { target: 'card'; card: string }
  | { target: 'env'; env: string; project?: string }
  | { target: 'repo'; repo: string; project?: string; commit?: string; branch?: string };

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;

function targetOf(p: Record<string, unknown>): Target | null {
  if (p.target === 'card' && str(p.card, 40)) return { target: 'card', card: str(p.card, 40) as string };
  const project = str(p.project, 40);
  if (p.target === 'env' && str(p.env, 100))
    return { target: 'env', env: str(p.env, 100) as string, ...(project ? { project } : {}) };
  if (p.target === 'repo' && str(p.repo, 200)) {
    const commit = str(p.commit, 40);
    if (commit && !/^[0-9a-f]{40}$/i.test(commit)) return null;
    const branch = str(p.branch, 250);
    return {
      target: 'repo',
      repo: str(p.repo, 200) as string,
      ...(project ? { project } : {}),
      ...(commit ? { commit: commit.toLowerCase() } : {}),
      ...(branch ? { branch } : {}),
    };
  }
  return null;
}

/** Whether this computer reported the maintenance permission on for the organization (never reported: off). */
export async function maintenanceReportedOn(
  db: Queryable,
  workstationId: string,
  orgId: string,
): Promise<boolean> {
  const r = await one<{ on: string | null }>(
    db,
    `SELECT w.safety_state->'maintenance'->>$2 AS on FROM workstations w
      JOIN workstation_org_serving s ON s.workstation_id = w.id AND s.org_id = $3::uuid AND s.serving
     WHERE w.id = $1`,
    [workstationId, orgId.toLowerCase(), orgId],
  );
  return r?.on === 'true';
}

/** The project of the organization by key; without a key, the organization's only active project. */
async function projectIn(db: Queryable, orgId: string, key: string | undefined): Promise<Row | undefined> {
  if (key)
    return one(
      db,
      `SELECT id, key FROM projects WHERE org_id=$1 AND upper(key)=upper($2) AND status='active'`,
      [orgId, key],
    );
  const r = await db.query(`SELECT id, key FROM projects WHERE org_id=$1 AND status='active' LIMIT 2`, [
    orgId,
  ]);
  return r.rows.length === 1 ? (r.rows[0] as Row) : undefined;
}

const short = (sha: string) => String(sha).slice(0, 7);

function answerText(projectKey: string, repo: string, a: CiRunAnswer): string {
  if (a.kind === 'started') return `${projectKey}/${repo} at ${short(a.run.commit)}: started run ${a.run.id}`;
  if (a.kind === 'in_flight')
    return `${projectKey}/${repo} at ${short(a.run.commit)}: joined the run already going (${a.run.id})`;
  if (a.kind === 'reused') return `${projectKey}/${repo} at ${short(a.run.commit)}: ${a.run.status}`;
  return `${projectKey}/${repo}: ${'message' in a ? a.message : a.kind}`;
}

export async function maintenanceCiRerun(
  ctx: Ctx,
  workstationId: string,
  shift: Record<string, any>,
  params: Record<string, unknown> | undefined,
): Promise<Answer> {
  if (shift.kind !== 'devops' || !shift.org_id) return [false, undefined, 'only a DevOps shift asks this'];
  const orgId = String(shift.org_id);
  const shiftId = String(shift.id);
  const log = (decision: 'allowed' | 'refused', command: string) =>
    insertMaintenanceAudit(ctx.pool, {
      workstationId,
      orgId,
      sessionRef: shiftId,
      decision,
      rule: MAINTENANCE_CI_RULE,
      command,
    });
  const refuse = async (why: string): Promise<Answer> => {
    await log('refused', `CI re-run: ${why}`);
    return [false, undefined, why];
  };
  if (!(await maintenanceReportedOn(ctx.pool, workstationId, orgId)))
    return refuse('the maintenance permission is off for this organization on this computer');
  const t = targetOf(params ?? {});
  if (!t) return [false, undefined, 'name a card, an environment or a repository'];
  const owner = await one<{ user_id: string | null }>(
    ctx.pool,
    'SELECT user_id FROM workstations WHERE id=$1',
    [workstationId],
  );
  if (!owner?.user_id) return refuse('this computer has no owner');
  const by = owner.user_id;

  // resolve the target in the shift's organization only (another organization's card or project: not found)
  let projectId: string | undefined;
  let env: string | undefined;
  let repoName: string | undefined;
  let cardRepoId: string | undefined;
  let cardCommit: string | undefined;
  let cardBranch: string | undefined;
  if (t.target === 'card') {
    const fix = await one(
      ctx.pool,
      `SELECT f.project_id, f.env FROM cards c JOIN projects p ON p.id = c.project_id
         JOIN ci_fix_cards f ON f.card_id = c.id
        WHERE p.org_id = $1 AND upper(c.ref) = upper($2) ORDER BY f.created_at DESC LIMIT 1`,
      [orgId, t.card],
    );
    if (fix) {
      // a CI-fix card: the checks of the environment it waits on
      projectId = String(fix.project_id);
      env = String(fix.env);
    } else {
      // any other card: its repository at the commit it handed off, else the head of its branch
      const card = await one(
        ctx.pool,
        `SELECT c.project_id, c.repo_id, c.branch_name, c.head_sha, r.name AS repo_name
           FROM cards c JOIN projects p ON p.id = c.project_id
           LEFT JOIN project_repos r ON r.id = c.repo_id AND r.project_id = c.project_id AND r.removed_at IS NULL
          WHERE p.org_id=$1 AND upper(c.ref)=upper($2)`,
        [orgId, t.card],
      );
      if (!card) return refuse(`${t.card} was not found`);
      const sha = typeof card.head_sha === 'string' ? card.head_sha.toLowerCase() : '';
      const branch = typeof card.branch_name === 'string' && card.branch_name ? card.branch_name : '';
      if (!card.repo_id || !card.repo_name || (!/^[0-9a-f]{40}$/.test(sha) && !branch))
        return refuse(
          `${t.card} has no repository or branch to check yet. Name the environment (--env) or the repository (--repo).`,
        );
      projectId = String(card.project_id);
      repoName = String(card.repo_name);
      cardRepoId = String(card.repo_id);
      if (/^[0-9a-f]{40}$/.test(sha)) cardCommit = sha;
      else cardBranch = branch;
    }
  } else {
    const p = await projectIn(ctx.pool, orgId, t.project);
    if (!p) return refuse(t.project ? `project ${t.project} was not found` : 'name the project (--project)');
    projectId = String(p.id);
    if (t.target === 'env') env = t.env;
    else repoName = t.repo;
  }

  // who: the computer's owner, only when they could run it by hand
  let project: Row;
  try {
    project = await loadVisibleProject(ctx.pool, by, projectId);
  } catch {
    return refuse("the computer's owner cannot run CI in this project");
  }
  if (project.status !== 'active') return refuse('this project is archived');
  const orgRole = await orgRoleOf(ctx.pool, by, project.org_id);
  const viaTag = `maintenance:${workstationId}:${shiftId}:${orgId}`;
  try {
    if (env !== undefined) {
      if (!canRunCiManually(project.my_role, orgRole))
        return refuse("the computer's owner cannot run CI by hand in this project");
      const res = await startEnvCiCheck(ctx, project, env, by);
      const lines: string[] = [];
      for (const x of res.targets) {
        lines.push(
          `${project.key}/${x.repoName} at ${x.shortSha}: ${x.state}${x.reason ? ` (${x.reason})` : ''}`,
        );
      }
      await markStarted(ctx.pool, project, res.targets, viaTag);
      const message = res.alreadyRunning
        ? `CI re-run of ${project.key} ${env}: a check is already running; its result comes as usual.`
        : `CI re-run of ${project.key} ${env}${res.commit ? ` at ${short(res.commit)}` : ''}: ${lines.join('; ') || 'nothing to check'}`;
      await log('allowed', message);
      return [true, { message, checkId: res.checkId, targets: res.targets }];
    }
    const repo = cardRepoId
      ? { id: cardRepoId, name: repoName }
      : await one(
          ctx.pool,
          `SELECT id, name FROM project_repos WHERE project_id=$1 AND lower(name)=lower($2) AND removed_at IS NULL`,
          [projectId, repoName],
        );
    if (!repo) return refuse(`repository ${repoName} is not attached to ${project.key}`);
    if (!(await canEditCi(ctx, { id: by } as never, project)))
      return refuse("the computer's owner cannot run CI by hand in this project");
    const commit = cardCommit ?? (t.target === 'repo' ? t.commit : undefined);
    const branch = cardBranch ?? (t.target === 'repo' ? t.branch : undefined);
    const a = await startRepoCiRun(
      ctx,
      project,
      String(repo.id),
      { force: true, ...(commit ? { commit } : {}), ...(branch ? { branch } : {}) },
      by,
    );
    if (a.kind === 'started') await setVia(ctx.pool, a.run.id, viaTag);
    const message = `CI re-run of ${answerText(String(project.key), String(repo.name), a)}`;
    await log(
      a.kind === 'started' || a.kind === 'in_flight' || a.kind === 'reused' ? 'allowed' : 'refused',
      message,
    );
    return [true, { message, answer: a.kind }];
  } catch (err) {
    if (err instanceof HttpError) return refuse(err.message);
    throw err;
  }
}

async function setVia(db: Queryable, runId: string, via: string): Promise<void> {
  await exec(db, 'UPDATE ci_runs SET requested_via=$2 WHERE id=$1 AND requested_via IS NULL', [runId, via]);
}

/** The runs this re-run started (not the joined ones): their result is written to the DevOps log too. */
async function markStarted(
  db: Queryable,
  project: Row,
  targets: Array<{ repoName: string; commit: string; state: string }>,
  via: string,
): Promise<void> {
  for (const t of targets) {
    if (t.state !== 'started') continue;
    const run = await one(
      db,
      `SELECT id FROM ci_runs WHERE project_id=$1 AND repo_name=$2 AND commit=$3 AND status='running'
        ORDER BY requested_at DESC LIMIT 1`,
      [project.id, t.repoName, t.commit],
    );
    if (run) await setVia(db, String(run.id), via);
  }
}

/** After a run finished: one more DevOps log row for a run asked for under the maintenance permission. */
export async function logMaintenanceCiFinish(
  db: Queryable,
  run: Row,
  f: { outcome: 'passed' | 'failed' | 'error'; jobs: unknown[] },
): Promise<void> {
  const m = typeof run.requested_via === 'string' ? VIA.exec(run.requested_via) : null;
  if (!m) return;
  const [, workstationId, shiftId, orgId] = m as unknown as [string, string, string, string];
  const project = await one(db, 'SELECT key FROM projects WHERE id=$1', [run.project_id]);
  const n = f.jobs.length;
  await insertMaintenanceAudit(db, {
    workstationId,
    orgId,
    sessionRef: shiftId,
    decision: 'allowed',
    rule: MAINTENANCE_CI_RULE,
    command: `CI re-run ${project?.key ?? ''}/${run.repo_name} at ${short(run.commit)}: ${f.outcome} (${n} ${n === 1 ? 'job' : 'jobs'})`,
  });
}
