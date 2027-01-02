import { randomUUID } from 'node:crypto';
import {
  compileSetup,
  DEPLOY_SETUP_CAPABILITY,
  type DevopsScan,
  type NeedsConfirmation,
  type ProposalDto,
  RunPlanSchema,
  resolvePointer,
  SCAN_REQUEST_KIND,
  type ScanStateDto,
  SENSITIVE_ANSWER_PATH,
  SETUP_SCAN_CAPABILITY,
  type SetupArea,
  type SetupProposal,
  SetupProposalSchema,
  type SetupScanRequest,
  setPointer,
  streamId,
  validateRunPlan,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import { agentActor, projectScope, userActor } from './common.ts';
import { createDevOpsRequestIn } from './devops.ts';

/**
 * "Scan with DevOps" (docs/design/deploy-run-ux-design.md section 5): a read-only DevOps request of kind `run_scan` (v1b:
 * `deploy_scan`) that ends with a schema-checked proposal. The proposal is stored as an event and reviewed by a person;
 * nothing it names is saved until they confirm. The machinery is shared by both areas: only the proposal body differs.
 */

/** A scan that never reported is not "open" any more after this long, so the user can start another one. */
export const SCAN_OPEN_MS = 45 * 60_000;

const KINDS = Object.values(SCAN_REQUEST_KIND);

/** The scan that is queued or running for this project and area, else null. */
export async function openScan(
  db: Queryable,
  projectId: string,
  area: SetupArea,
  now: Date,
): Promise<ScanStateDto | null> {
  const r = await one(
    db,
    `SELECT q.id, q.status, q.workstation_id, q.created_at, w.name AS workstation_name
       FROM devops_requests q JOIN workstations w ON w.id = q.workstation_id
      WHERE q.context->>'projectId' = $1 AND q.context->>'requestKind' = $2
        AND q.status IN ('queued','running','needs_approval') AND q.created_at > $3
      ORDER BY q.created_at DESC LIMIT 1`,
    [projectId, SCAN_REQUEST_KIND[area], new Date(now.getTime() - SCAN_OPEN_MS)],
  );
  return r
    ? {
        requestId: r.id,
        area,
        status: r.status,
        workstationId: r.workstation_id,
        workstationName: r.workstation_name,
        startedAt: iso(r.created_at) as string,
      }
    : null;
}

/** Why the last scan ended with no proposal (its DevOps request failed, or finished without submitting one). */
export async function scanProblemFor(
  db: Queryable,
  projectId: string,
  area: SetupArea,
): Promise<string | null> {
  const r = await one(
    db,
    `SELECT q.id, q.status, q.result_summary, q.created_at,
            EXISTS (SELECT 1 FROM setup_proposals sp WHERE sp.request_id = q.id) AS has_proposal
       FROM devops_requests q
      WHERE q.context->>'projectId' = $1 AND q.context->>'requestKind' = $2
      ORDER BY q.created_at DESC LIMIT 1`,
    [projectId, SCAN_REQUEST_KIND[area]],
  );
  if (!r || r.has_proposal) return null;
  if (r.status === 'failed')
    return `The scan did not finish${r.result_summary ? `: ${String(r.result_summary).slice(0, 300)}` : '.'}`;
  if (r.status === 'done')
    return `DevOps looked at the project but could not suggest steps${r.result_summary ? `: ${String(r.result_summary).slice(0, 300)}` : '.'}`;
  return null;
}

const toDto = (r: Row): ProposalDto => ({
  id: r.id,
  area: r.area,
  status: r.status,
  requestId: r.request_id,
  workstationId: r.workstation_id,
  workstationName: r.workstation_name ?? 'a computer',
  proposal: SetupProposalSchema.parse(r.proposal),
  submittedAt: iso(r.submitted_at) as string,
});

export async function listProposalDtos(
  db: Queryable,
  projectId: string,
  area: SetupArea | undefined,
  openOnly: boolean,
): Promise<ProposalDto[]> {
  const list = await rows(
    db,
    `SELECT sp.*, w.name AS workstation_name FROM setup_proposals sp LEFT JOIN workstations w ON w.id = sp.workstation_id
      WHERE sp.project_id=$1 AND ($2::text IS NULL OR sp.area=$2) AND (NOT $3::boolean OR sp.status='open')
      ORDER BY sp.submitted_at DESC LIMIT 20`,
    [projectId, area ?? null, openOnly],
  );
  return list.map(toDto);
}

export async function listProposals(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  area: SetupArea | undefined,
): Promise<ProposalDto[]> {
  await loadVisibleProject(ctx.pool, user.id, projectId);
  return listProposalDtos(ctx.pool, projectId, area, false);
}

// --------------------------------------------------------------------------------------------------- starting

export interface ScanCandidate {
  name: string;
  connected: boolean;
  capabilities: string[] | null;
  has_devops: boolean;
  clones: number;
}

/**
 * Why a computer cannot run a scan now (null: it can), in one sentence for the page; the same rule starts a scan and
 * fills the "Scan with DevOps" button's tooltip.
 */
export function scanBlockedReason(
  w: ScanCandidate,
  area: SetupArea = 'run',
): { code: string; message: string } | null {
  if (!w.connected)
    return {
      code: 'workstation_offline',
      message: `${w.name} is offline. Scans run on a computer that has the project's code.`,
    };
  if (!(w.capabilities ?? []).includes(SETUP_SCAN_CAPABILITY))
    return {
      code: 'scan_not_supported',
      message: `Guildwise on ${w.name} is too old for scans: update the Guildwise app on that computer`,
    };
  if (area === 'deploy' && !(w.capabilities ?? []).includes(DEPLOY_SETUP_CAPABILITY))
    return {
      code: 'scan_not_supported',
      message: `Guildwise on ${w.name} is too old for deploy scans: update the Guildwise app on that computer`,
    };
  if (!w.has_devops) return { code: 'no_devops', message: `${w.name} has no DevOps engineer.` };
  if (w.clones === 0)
    return { code: 'no_workstation', message: `${w.name} has no copy of the project's code.` };
  return null;
}

/** `POST /api/projects/:id/scan`: files the read-only DevOps request on a workstation that has the project's code. */
export async function startScan(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  req: SetupScanRequest,
): Promise<{ requestId: string }> {
  const now = ctx.clock.now();
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    if (p.status !== 'active') throw conflict('project_archived', 'this project is archived');
    // One open scan per project and area: a second press shows the running one.
    const open = await openScan(tx, projectId, req.area, now);
    if (open) return { requestId: open.requestId, workstationId: open.workstationId, created: false };

    const candidates = await rows(
      tx,
      `SELECT w.id, w.name, w.connected, c.capabilities,
              EXISTS (SELECT 1 FROM agents a WHERE a.workstation_id = w.id AND a.is_devops AND a.status='active') AS has_devops,
              (SELECT count(*)::int FROM workstation_repos wr JOIN project_repos pr ON pr.id = wr.project_repo_id
                WHERE wr.workstation_id = w.id AND pr.project_id=$3 AND pr.removed_at IS NULL) AS clones
         FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id
        WHERE w.user_id=$1 AND w.status='active' AND ($2::uuid IS NULL OR w.id=$2)
        ORDER BY w.connected DESC, w.paired_at, w.id`,
      [user.id, req.workstationId ?? null, projectId],
    );
    if (candidates.length === 0)
      throw conflict(
        'no_workstation',
        req.workstationId ? 'that computer is not yours' : 'you have no computer paired yet',
      );
    const ws = candidates.find((c) => !scanBlockedReason(c as unknown as ScanCandidate, req.area));
    if (!ws) {
      const why = scanBlockedReason(candidates[0] as unknown as ScanCandidate, req.area) as {
        code: string;
        message: string;
      };
      throw conflict(why.code, why.message);
    }
    const { requestId } = await createDevOpsRequestIn(ctx, tx, {
      workstationId: ws.id,
      orgId: p.org_id,
      summary:
        req.area === 'deploy'
          ? `Scan ${p.name} to find out how it is deployed (read-only). Suggest the deploy setup for the user to review.${req.note ? `\n\nThe user says: ${req.note}` : ''}`
          : `Scan ${p.name} to find out how to run it (read-only). Suggest the steps for the user to review.${req.note ? `\n\nThe user says: ${req.note}` : ''}`,
      requestedBy: { kind: 'user', id: user.id, name: user.displayName },
      origin: 'app',
      context: {
        projectId,
        workstationId: ws.id,
        requestKind: SCAN_REQUEST_KIND[req.area],
        scanArea: req.area,
        projectKey: p.key,
        ...(req.note ? { scanNote: req.note } : {}),
      },
    });
    return { requestId, workstationId: ws.id as string, created: true };
  });
  if (out.created) ctx.services.dispatcher.trigger();
  return { requestId: out.requestId };
}

// --------------------------------------------------------------------------------------------------- brief

/** The `scan` part of a DevOps shift for a scan request (undefined: not a scan request). */
export async function scanBriefFor(ctx: Ctx, req: Row): Promise<DevopsScan | undefined> {
  const c = (req.context ?? {}) as { requestKind?: string; projectId?: string; scanNote?: string };
  if (!c.requestKind || !(KINDS as string[]).includes(c.requestKind) || !c.projectId) return undefined;
  const area: SetupArea = c.requestKind === SCAN_REQUEST_KIND.deploy ? 'deploy' : 'run';
  const project = await one(
    ctx.pool,
    'SELECT key, name, run_instructions, working_branch FROM projects WHERE id=$1',
    [c.projectId],
  );
  if (!project) return undefined;
  const repos = await rows(
    ctx.pool,
    `SELECT id, name, remote_url_normalized, project_path, working_branch, run_instructions
       FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name, id`,
    [c.projectId],
  );
  const plan = await one(
    ctx.pool,
    `SELECT plan FROM run_plans WHERE project_id=$1 AND workstation_id IS NULL AND status <> 'superseded'`,
    [c.projectId],
  );
  const deploy = area === 'deploy' ? await deployScanSection(ctx, c.projectId) : undefined;
  return {
    area,
    ...(deploy ? { deploy } : {}),
    projectKey: project.key,
    projectName: project.name,
    repos: repos.map((r) => ({
      repoId: r.id,
      name: r.name,
      remoteUrlNormalized: r.remote_url_normalized,
      ...(r.project_path ? { projectPath: r.project_path } : {}),
      workingBranch: r.working_branch ?? project.working_branch,
    })),
    runInstructions: project.run_instructions ?? '',
    repoInstructions: repos
      .filter((r) => (r.run_instructions ?? '').trim())
      .map((r) => ({ repoId: r.id, name: r.name, text: r.run_instructions })),
    currentPlan: plan ? RunPlanSchema.parse(plan.plan) : null,
    ...(c.scanNote ? { note: c.scanNote } : {}),
  };
}

/** What a deploy scan starts from: the targets, the setup or recipe in force, and the latest probes (shapes only). */
async function deployScanSection(ctx: Ctx, projectId: string): Promise<NonNullable<DevopsScan['deploy']>> {
  const targets = await rows(
    ctx.pool,
    `SELECT t.name, t.kind, t.host, t.app_url, t.production, w.name AS workstation_name
       FROM deploy_targets t LEFT JOIN workstations w ON w.id = t.workstation_id
      WHERE t.project_id=$1 AND t.removed_at IS NULL ORDER BY lower(t.name)`,
    [projectId],
  );
  const recipe = await one(
    ctx.pool,
    'SELECT setup, parsed, present FROM delivery_recipes WHERE project_id=$1',
    [projectId],
  );
  const probes = await rows(
    ctx.pool,
    `SELECT p.scope, p.host, p.report, p.at, w.name AS workstation_name FROM deploy_probes p JOIN workstations w ON w.id = p.workstation_id
      WHERE p.project_id=$1 AND p.report IS NOT NULL ORDER BY p.at DESC LIMIT 4`,
    [projectId],
  );
  return {
    targets: targets.map((t) => ({
      name: t.name,
      kind: t.kind,
      host: t.host ?? null,
      appUrl: t.app_url ?? null,
      production: !!t.production,
      workstationName: t.workstation_name ?? null,
    })),
    currentSetup: recipe?.setup ? JSON.stringify(recipe.setup, null, 2) : null,
    currentRecipe:
      recipe?.present && !recipe.setup && recipe.parsed ? JSON.stringify(recipe.parsed, null, 2) : null,
    probes: probes.map((p) => ({
      label: `${p.scope}${p.host ? ` ${p.host}` : ''} (from ${p.workstation_name}, stored ${iso(p.at) ?? 'earlier'})`,
      json: JSON.stringify(p.report),
    })),
  };
}

// --------------------------------------------------------------------------------------------------- DevOps submits

type Reply = [boolean, unknown?, string?];

const issuesText = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
  e.issues
    .slice(0, 8)
    .map((i) => `${i.path.map(String).join('.') || 'proposal'}: ${i.message}`)
    .join('; ');

/**
 * IPC `setup.propose` (`aom setup propose --area run --file <json>`): the DevOps engineer of a scan request submits what it
 * found. Refused with the schema's message so it can fix the file and send again within the shift.
 */
export async function setupProposeRpc(ctx: Ctx, shift: Row, params: Record<string, unknown>): Promise<Reply> {
  if (shift.kind !== 'devops') return [false, undefined, 'only the DevOps engineer submits a setup proposal'];
  const req = await one(
    ctx.pool,
    `SELECT id, org_id, workstation_id, context FROM devops_requests WHERE shift_id=$1 AND status IN ('running','needs_approval')`,
    [shift.id],
  );
  const c = (req?.context ?? {}) as { requestKind?: string; projectId?: string };
  if (!req || !c.projectId || !c.requestKind || !(KINDS as string[]).includes(c.requestKind))
    return [false, undefined, 'a setup proposal belongs to a "Scan with DevOps" request'];
  const area: SetupArea = c.requestKind === SCAN_REQUEST_KIND.deploy ? 'deploy' : 'run';
  const parsed = SetupProposalSchema.safeParse(params.proposal);
  if (!parsed.success) return [false, undefined, `invalid proposal: ${issuesText(parsed.error)}`];
  const proposal: SetupProposal = parsed.data;
  if (proposal.area !== area)
    return [false, undefined, `this is a ${area} scan: the proposal must have "area": "${area}"`];
  if (area === 'run' && proposal.run) {
    const problems = validateRunPlan(proposal.run);
    if (problems.length) return [false, undefined, `invalid run plan: ${problems.slice(0, 8).join('; ')}`];
    const repoIds = new Set(
      (
        await rows<{ id: string }>(
          ctx.pool,
          'SELECT id FROM project_repos WHERE project_id=$1 AND removed_at IS NULL',
          [c.projectId],
        )
      ).map((r) => r.id),
    );
    for (const x of [...proposal.run.setup, ...proposal.run.services])
      if (!repoIds.has(x.repoId))
        return [
          false,
          undefined,
          `"${x.name}" has repoId ${x.repoId}, which is not a repository of this project (use the repo ids listed in the request)`,
        ];
  }
  if (area === 'deploy' && proposal.deploy) {
    const compiled = compileSetup(proposal.deploy);
    if (!compiled.ok)
      return [false, undefined, `invalid deploy setup: ${compiled.issues.slice(0, 8).join('; ')}`];
    const targets = await rows(
      ctx.pool,
      'SELECT name, kind, host FROM deploy_targets WHERE project_id=$1 AND removed_at IS NULL',
      [c.projectId],
    );
    for (const e of proposal.deploy.environments) {
      const t = targets.find((x) => x.name.toLowerCase() === e.target.toLowerCase());
      if (!t)
        return [
          false,
          undefined,
          `environment "${e.name}" names the target "${e.target}", which is not a deploy target of this project (targets: ${targets.map((x) => x.name).join(', ') || 'none'})`,
        ];
      if (e.mode !== 'guided')
        return [
          false,
          undefined,
          `environment "${e.name}": a proposal is always guided (the scripts are generated)`,
        ];
      if (e.hosting === 'ssh' && (t.kind !== 'remote_ssh' || t.host !== e.host))
        return [
          false,
          undefined,
          `environment "${e.name}": "${e.target}" is not a server target with the ssh alias "${e.host}"`,
        ];
      if (e.hosting === 'this_computer' && t.kind !== 'local_docker')
        return [
          false,
          undefined,
          `environment "${e.name}": "${e.target}" is a server target, so hosting must be "ssh"`,
        ];
    }
  }
  const project = await one(ctx.pool, 'SELECT org_id FROM projects WHERE id=$1', [c.projectId]);
  if (!project) return [false, undefined, 'project not found'];
  const proposalId = randomUUID();
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append(
      [
        {
          streamId: streamId.project(c.projectId as string),
          event: {
            type: 'SetupProposalSubmitted',
            payload: {
              proposalId,
              projectId: c.projectId as string,
              area,
              requestId: req.id,
              workstationId: req.workstation_id,
              proposal,
            },
          },
          actor: agentActor(shift.agent_id),
          scope: projectScope(project.org_id, c.projectId as string),
        },
      ],
      { tx },
    );
  });
  return [
    true,
    {
      proposalId,
      message: `Proposal saved (${proposal.items.length} items, ${proposal.questions.length} questions). The user reviews it in Project settings. Now end the request with aom devops-done.`,
    },
  ];
}

// --------------------------------------------------------------------------------------------------- resolve

/** Dismiss (the owner puts the proposal away). Accepting goes through saving the plan, which resolves it. */
export async function resolveProposal(
  ctx: Ctx,
  user: AuthSession['user'],
  proposalId: string,
  outcome: 'dismissed' | 'accepted',
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const sp = await one(tx, 'SELECT * FROM setup_proposals WHERE id=$1 FOR UPDATE', [proposalId]);
    if (!sp) throw notFound('proposal not found');
    const p = await loadVisibleProject(tx, user.id, sp.project_id);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    if (outcome === 'accepted')
      throw badRequest(
        'use_save',
        'a proposal is accepted by saving its steps (PUT run-plan with the proposalId)',
      );
    const ws = await one(tx, 'SELECT user_id FROM workstations WHERE id=$1', [sp.workstation_id]);
    if (ws && ws.user_id !== user.id)
      throw forbidden('only the owner of the computer that scanned can put this proposal away');
    if (sp.status !== 'open') return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(sp.project_id),
          event: { type: 'SetupProposalResolved', payload: { proposalId, outcome, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, sp.project_id),
        },
      ],
      { tx },
    );
  });
}

// --------------------------------------------------------------------------------------------------- answers

/** A proposal's unanswered questions that block using it: no answer, no default, not optional. */
export const openQuestionsOf = (p: SetupProposal): SetupProposal['questions'] =>
  p.questions.filter((q) => q.answer === undefined && q.default === undefined && !q.optional);

/** The value to store at the question's path: a number where a number is, yes/no where a boolean is. */
function coerceAnswer(
  current: unknown,
  raw: string,
): { ok: true; value: unknown } | { ok: false; why: string } {
  if (typeof current === 'number') {
    const n = Number(raw);
    return raw.trim() !== '' && Number.isFinite(n)
      ? { ok: true, value: n }
      : { ok: false, why: 'a number is needed' };
  }
  if (typeof current === 'boolean') {
    if (/^(yes|true|y)$/i.test(raw.trim())) return { ok: true, value: true };
    if (/^(no|false|n)$/i.test(raw.trim())) return { ok: true, value: false };
    return { ok: false, why: 'answer yes or no' };
  }
  return { ok: true, value: raw };
}

/**
 * `POST /api/setup-proposals/:id/answers`: stores each answer on its question and applies it to the proposed plan or setup at
 * the question's path; the whole proposal is re-checked (a bad answer is refused with the question named). Nothing is saved
 * from the proposal until the person uses it.
 */
export async function answerProposal(
  ctx: Ctx,
  user: AuthSession['user'],
  proposalId: string,
  answers: Array<{ path: string; value: string }>,
  confirmed: string[] = [],
): Promise<ProposalDto & { needsConfirmation: NeedsConfirmation[] }> {
  const needsConfirmation: NeedsConfirmation[] = [];
  await withAppendTx(ctx.pool, async (tx) => {
    const sp = await one(tx, 'SELECT * FROM setup_proposals WHERE id=$1 FOR UPDATE', [proposalId]);
    if (!sp) throw notFound('proposal not found');
    const p = await loadVisibleProject(tx, user.id, sp.project_id);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can answer');
    if (sp.status !== 'open')
      throw conflict('proposal_resolved', 'this proposal was already used or dismissed');
    const ws = await one(tx, 'SELECT user_id FROM workstations WHERE id=$1', [sp.workstation_id]);
    if (ws && ws.user_id !== user.id)
      throw forbidden('only the owner of the computer that scanned can answer this proposal');
    let proposal = SetupProposalSchema.parse(sp.proposal);
    for (const a of answers) {
      const qi = proposal.questions.findIndex((q) => q.path === a.path);
      const q = proposal.questions[qi];
      if (!q) throw badRequest('unknown_question', `there is no question about ${a.path}`);
      const text = a.value.trim();
      const fail = (why: string) => unprocessable('bad_answer', `"${q.question}": ${why}`);
      if (!text && !q.optional && q.default === undefined) throw fail('an answer is needed');
      const kind = q.kind ?? (q.options?.length ? 'choice' : 'text');
      if (kind === 'choice' && q.options?.length && text && !q.options.includes(text))
        throw fail(`pick one of: ${q.options.join(', ')}`);
      if (kind === 'confirm' && !/^(yes|no)$/i.test(text)) throw fail('answer yes or no');
      const root = proposal.area === 'run' ? proposal.run : proposal.deploy;
      const value = text || q.default || '';
      if (value !== '') {
        const c = coerceAnswer(resolvePointer(root, a.path), value);
        if (!c.ok) throw fail(c.why);
        // turning on sudo or the move of a folder is not decided by one click on a form: it waits for its own confirmation
        const sensitive = SENSITIVE_ANSWER_PATH.exec(a.path)?.[1];
        if (
          sensitive &&
          c.value === true &&
          resolvePointer(root, a.path) !== true &&
          !confirmed.includes(a.path)
        ) {
          needsConfirmation.push({
            path: a.path,
            kind: sensitive === 'sudo' ? 'sudo' : 'adopt_folder',
            text:
              sensitive === 'sudo'
                ? 'Guildwise will restart the app with administrator rights (sudo). It never types a password: sudo must already allow this without one. Confirm that you want this.'
                : 'The first update will move the app folder to a new place and put a link with the same name where it was. Nothing is deleted. Confirm that you want this.',
          });
          continue;
        }
        const next = setPointer(root, a.path, c.value);
        proposal = { ...proposal, [proposal.area === 'run' ? 'run' : 'deploy']: next };
      }
      proposal = {
        ...proposal,
        questions: proposal.questions.map((x, i) => (i === qi ? { ...x, answer: text || value } : x)),
      };
    }
    // nothing was stored (every answer waits for its confirmation): the proposal stays as it was
    if (needsConfirmation.length === answers.length) return;
    const checked = SetupProposalSchema.safeParse(proposal);
    if (!checked.success)
      throw unprocessable('bad_answer', `that answer does not fit: ${issuesText(checked.error)}`);
    if (proposal.area === 'deploy' && proposal.deploy) {
      const compiled = compileSetup(proposal.deploy);
      if (!compiled.ok)
        throw unprocessable(
          'bad_answer',
          `that answer does not fit: ${compiled.issues.slice(0, 4).join('; ')}`,
        );
    }
    if (proposal.area === 'run' && proposal.run) {
      const problems = validateRunPlan(proposal.run);
      if (problems.length)
        throw unprocessable('bad_answer', `that answer does not fit: ${problems.slice(0, 4).join('; ')}`);
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.project(sp.project_id),
          event: {
            type: 'SetupProposalAnswered',
            payload: { proposalId, proposal: checked.data, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, sp.project_id),
        },
      ],
      { tx },
    );
  });
  const row = await one(
    ctx.pool,
    `SELECT sp.*, w.name AS workstation_name FROM setup_proposals sp LEFT JOIN workstations w ON w.id = sp.workstation_id WHERE sp.id=$1`,
    [proposalId],
  );
  return { ...toDto(row as Row), needsConfirmation };
}
