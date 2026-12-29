import {
  type BuildCommandLine,
  blockersFor,
  buildCommandLines,
  buildSecretNames,
  type ChangeItem,
  compileSetup,
  DEPLOY_DIRECT_CAPABILITY,
  DEPLOY_OWN_SCRIPT_CAPABILITY,
  DEPLOY_SETUP_CAPABILITY,
  DEPLOY_SETUP_V2_CAPABILITY,
  type DeliverySetup,
  DeliverySetupSchema,
  DeployScriptsResultSchema,
  findSecret,
  type LintItem,
  ownScriptPathProblem,
  ownScriptPreview,
  type ProbeReport,
  type ProposalMergeInfo,
  type PublishSetupRequest,
  parseRecipe,
  planChanges,
  type Recipe,
  type RecipeWritePayload,
  RecipeWriteResultSchema,
  type SaveSetupDraftRequest,
  SETUP_GENERATOR,
  type SetupPreviewDto,
  SetupProposalSchema,
  type SetupStateDto,
  type SetupTargetDto,
  type SetupWorkstationDto,
  streamId,
  VaultScriptPathSchema,
  type VaultScriptsStatusDto,
  withoutCiFiles,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { projectScope, runnerActor, SYSTEM_ACTOR, userActor } from '../commands/common.ts';
import { listProposalDtos, openQuestionsOf, openScan, scanProblemFor } from '../commands/setup-proposals.ts';
import { holdsForCommands, waitComputer } from '../commands/workstation-holds.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { canonicalJson } from './canonical-json.ts';
import { ciGuardReason } from './ci-checks.ts';
import { rowComputerRemoved } from './computer-removed.ts';
import { connectBlockedReason, listKeyDtos } from './connect.ts';
import { workingSetup } from './environments.ts';
import { modeHistory, releasesPaused } from './mode.ts';
import { moveBlockedReason } from './move.ts';
import { listProbeDtos, setupBlockedReason } from './probes.ts';
import { type PublishView, publishView, type StoredPublish } from './publish-wait.ts';
import {
  guidedEnvsWithoutDryRun,
  loadRecipeRow,
  NO_PROJECT_VAULT,
  observeRecipe,
  projectVault,
  serverLint,
  withCiGateLint,
  workstationForVault,
} from './recipes.ts';
import { requestDeployRun } from './runs.ts';
import { targetSigning } from './signing-gate.ts';

/**
 * The guided deploy setup, server side (docs/design/deploy-run-ux-design.md sections 4 and 7). The server never writes the
 * vault: it compiles the setup with the shared compiler, shows a preview (files, lint, Found / Will change / Will not touch),
 * and on publish sends `recipe.write` to the workstation that holds the vault. What lands in `delivery/` is observed like any
 * other recipe and still needs the Owner's approval of exactly that hash.
 */

export const RECIPE_WRITE_TTL_MS = 3_600_000;

const asLint = (l: LintItem[]) =>
  l.map((x) => ({
    level: x.level,
    code: x.code,
    message: x.message,
    ...(x.env ? { env: x.env } : {}),
    ...(x.path ? { path: x.path } : {}),
  }));

export async function projectOwnerOrThrow(ctx: Ctx, user: AuthSession['user'], projectId: string) {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  if (p.my_role !== 'owner') throw forbidden('only the project owner can set up deploys');
  if (p.status !== 'active') throw conflict('project_archived', 'this project is archived');
  return p;
}

async function targetsOf(db: Queryable, projectId: string): Promise<Array<Record<string, any>>> {
  return rows(
    db,
    `SELECT t.*, w.name AS workstation_name, w.connected AS workstation_connected, w.status AS workstation_status
       FROM deploy_targets t LEFT JOIN workstations w ON w.id = t.workstation_id
      WHERE t.project_id=$1 AND t.removed_at IS NULL ORDER BY lower(t.name)`,
    [projectId],
  );
}

// -------------------------------------------------------------------------------------------------------- state

/**
 * The publish as the page shows it: a held save stays pending (and says so), a refusal or an expiry is a failure with a
 * plain reason, a write nobody picked up in time is never delivered any more. Computer details only for its owner.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function publishOf(ctx: Ctx, viewerId: string, lp: StoredPublish): Promise<PublishView> {
  const runners = ctx.services.runners;
  const lookup = lp.status !== 'written' && typeof lp.commandId === 'string' && UUID_RE.test(lp.commandId);
  const cmd = lookup
    ? await one<{ workstation_id: string; sent_at: Date | null; created_at: Date }>(
        ctx.pool,
        `SELECT workstation_id, sent_at, created_at FROM runner_commands WHERE id=$1`,
        [lp.commandId],
      )
    : null;
  const hold = lookup
    ? ((await holdsForCommands(ctx.pool, runners, viewerId, [lp.commandId])).get(lp.commandId) ?? null)
    : null;
  const wsId = cmd?.workstation_id ?? null;
  const pending = lp.status === 'pending' && !hold;
  return publishView({
    lp,
    command: cmd ? { sentAt: cmd.sent_at, createdAt: cmd.created_at } : null,
    hold,
    online: !!wsId && runners.isOnline(wsId),
    computer: pending ? await waitComputer(ctx.pool, runners, viewerId, wsId) : null,
    now: ctx.clock.now().getTime(),
    ttlMs: RECIPE_WRITE_TTL_MS,
  });
}

export async function getSetupState(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
): Promise<SetupStateDto> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  const org = await orgRoleOf(ctx.pool, user.id, p.org_id);
  const draft = await one(ctx.pool, 'SELECT * FROM delivery_setup_drafts WHERE project_id=$1', [projectId]);
  const recipe = await loadRecipeRow(ctx.pool, projectId);
  const parsedSetup = DeliverySetupSchema.safeParse(recipe?.setup ?? null);
  const targets = await targetsOf(ctx.pool, projectId);
  const conns = await rows(ctx.pool, 'SELECT * FROM deploy_target_connections WHERE project_id=$1', [
    projectId,
  ]);
  const keys = await listKeyDtos(ctx.pool, projectId);
  const targetDtos: SetupTargetDto[] = targets.map((t) => {
    // the deploying workstation's own answer; for a target with none, the newest answer
    const c = conns
      .filter((x) => x.target_id === t.id && (!t.workstation_id || x.workstation_id === t.workstation_id))
      .sort((a, b) => +b.at - +a.at)[0];
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      production: !!t.production,
      workstationId: t.workstation_id ?? null,
      workstationName: t.workstation_name ?? null,
      workstationOnline: t.workstation_id ? !!t.workstation_connected : null,
      computerRemoved: rowComputerRemoved(t),
      host: t.host ?? null,
      appUrl: t.app_url ?? null,
      connection: c
        ? { state: c.state, at: iso(c.at) as string, detail: c.detail ?? null, method: c.method }
        : null,
      keys: keys.filter((k) => k.targetId === t.id),
      role: (t.role ?? 'active') as 'active' | 'standby' | 'retired',
      signing: targetSigning(t),
    };
  });
  const stations = await rows(
    ctx.pool,
    `SELECT w.id, w.name, w.connected, w.user_id, c.capabilities
       FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id
       JOIN project_members pm ON pm.user_id = w.user_id AND pm.project_id=$1 AND pm.status='active'
      WHERE w.status='active' AND ${wsServesOrgSql('w', '$3::uuid')}
      ORDER BY (w.user_id = $2) DESC, w.connected DESC, w.name, w.id`,
    [projectId, user.id, p.org_id],
  );
  const workstations: SetupWorkstationDto[] = [];
  for (const w of stations) {
    const blocked = await setupBlockedReason(ctx.pool, w.id);
    const connectBlocked = await connectBlockedReason(ctx.pool, w.id);
    workstations.push({
      canConnect: connectBlocked === null,
      canMove: (await moveBlockedReason(ctx.pool, w.id)) === null,
      id: w.id,
      name: w.name,
      connected: !!w.connected,
      mine: w.user_id === user.id,
      canProbe: blocked === null,
      blocked,
      canNewMethods: (w.capabilities ?? []).includes(DEPLOY_SETUP_V2_CAPABILITY),
      canDirect: (w.capabilities ?? []).includes(DEPLOY_DIRECT_CAPABILITY),
    });
  }
  const lp = draft?.last_publish as
    | {
        setupHash: string;
        commandId: string;
        status: 'pending' | 'written' | 'failed';
        error?: string | null;
        at: string;
      }
    | null
    | undefined;
  // A draft is "unfinished" only while it differs from what was published: a save appends DraftSaved and then Published, so a
  // draft that was not touched after its newest publish (pending or written) is just the saved setup. A failed publish, or an
  // edit after it, keeps the draft. (Derived here, so replay needs nothing new.)
  const publish = lp ? await publishOf(ctx, user.id, lp) : null;
  const draftIsPublished =
    !!lp &&
    !!publish &&
    (publish.status === 'written' || publish.status === 'pending') &&
    !!draft?.updated_at &&
    +new Date(lp.at) >= +new Date(draft.updated_at);
  const dryRunOk: string[] = [];
  let dryRunMissing: string[] = [];
  if (recipe?.observed_hash) {
    dryRunMissing = await guidedEnvsWithoutDryRun(ctx.pool, projectId, recipe);
    if (parsedSetup.success)
      for (const e of parsedSetup.data.environments)
        if (!dryRunMissing.includes(e.name)) dryRunOk.push(e.name);
  }
  const vault = await projectVault(ctx.pool, projectId);
  const writeWs = vault ? await workstationForVault(ctx.pool, projectId, vault, p.org_id) : null;
  const writeBlocked = !vault
    ? NO_PROJECT_VAULT
    : !writeWs
      ? vault.storage === 'local'
        ? "The project's vault was on a computer that was removed. Connect your main computer so the vault moves to it, or give the project a git vault in Vaults, then save again."
        : 'No computer of the project can read the project files.'
      : await setupBlockedReason(ctx.pool, writeWs);
  const proposals = await listProposalDtos(ctx.pool, projectId, 'deploy', true);
  const scan = await openScan(ctx.pool, projectId, 'deploy', ctx.clock.now());
  return {
    canEdit: p.my_role === 'owner',
    canApprove: org === 'owner',
    canRelease: org === 'owner' || org === 'admin',
    draft:
      draft?.setup && !draftIsPublished
        ? {
            setup: draft.setup,
            customScripts: draft.custom_scripts ?? {},
            proposalId: draft.proposal_id ?? null,
            updatedAt: iso(draft.updated_at) as string,
          }
        : null,
    current: {
      setup: parsedSetup.success ? parsedSetup.data : null,
      handEdited: (recipe?.hand_edited ?? []) as string[],
      recipePresent: !!recipe?.present,
      recipeStatus: recipe?.status ?? null,
      observedHash: recipe?.observed_hash ?? null,
      approvedHash: recipe?.approved_hash ?? null,
      lint: asLint(
        await withCiGateLint(
          ctx.pool,
          projectId,
          (recipe?.parsed ?? null) as Recipe | null,
          (recipe?.lint ?? []) as LintItem[],
        ),
      ),
      dryRunOk,
      dryRunMissing,
      custom: !!recipe?.present && !parsedSetup.success,
      envNames: parsedSetup.success
        ? parsedSetup.data.environments.map((e) => e.name)
        : ((recipe?.parsed as { environments?: Array<{ name: string }> } | null)?.environments ?? []).map(
            (e) => e.name,
          ),
    },
    publish:
      lp && publish
        ? {
            setupHash: lp.setupHash,
            commandId: lp.commandId,
            status: publish.status,
            error: publish.error,
            at: lp.at,
            wait: publish.wait,
          }
        : null,
    targets: targetDtos,
    workstations,
    probes: await listProbeDtos(ctx.pool, projectId, {
      userId: user.id,
      projectOwner: p.my_role === 'owner',
    }),
    writeBlocked,
    scan,
    scanProblem: scan || proposals[0] ? null : await scanProblemFor(ctx.pool, projectId, 'deploy'),
    proposal: proposals[0] ?? null,
    generator: SETUP_GENERATOR,
    // an older generator in the setup, or scripts that an earlier release of this generator wrote (guidedState)
    improvedAvailable:
      parsedSetup.success &&
      (parsedSetup.data.generator !== SETUP_GENERATOR ||
        ((recipe?.lint ?? []) as LintItem[]).some((l) => l.code === 'generator_outdated')),
    deliveryMode: p.delivery_mode === 'recipe' ? 'recipe' : 'instructions',
    releasesPaused: await releasesPaused(ctx.pool, projectId),
    modeHistory: await modeHistory(ctx.pool, projectId),
  };
}

// -------------------------------------------------------------------------------------------------------- draft

/** A draft keeps hand-written scripts as text: a credential in one is refused here, not discovered later. */
function refuseSecretsIn(customScripts: Record<string, string> | undefined): void {
  for (const [env, text] of Object.entries(customScripts ?? {})) {
    const hit = findSecret(text);
    if (hit)
      throw unprocessable(
        'secret_in_script',
        `the script of ${env} contains ${hit}: a script names its secrets and never holds them`,
      );
  }
}

export async function saveSetupDraft(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  req: SaveSetupDraftRequest,
  proposalId?: string,
): Promise<void> {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  if (JSON.stringify(req.setup ?? null).length > 400_000) throw badRequest('too_big', 'the setup is too big');
  refuseSecretsIn(req.customScripts);
  await ctx.store.append([
    {
      streamId: streamId.project(projectId),
      event: {
        type: 'DeliverySetupDraftSaved',
        payload: {
          projectId,
          setup: req.setup ?? null,
          ...(req.customScripts ? { customScripts: req.customScripts } : {}),
          ...(proposalId ? { proposalId } : {}),
          by: user.id,
        },
      },
      actor: userActor(user.id),
      scope: projectScope(p.org_id, projectId),
    },
  ]);
}

// -------------------------------------------------------------------------------------------------------- preview

/** The report that applies to an environment: its target's, from the deploying workstation, newest first. */
async function reportsFor(
  db: Queryable,
  projectId: string,
  setup: ReturnType<typeof DeliverySetupSchema.parse>,
) {
  const targets = await targetsOf(db, projectId);
  const out: Record<string, ProbeReport | null> = {};
  for (const e of setup.environments) {
    const t = targets.find((x) => x.name.toLowerCase() === e.target.toLowerCase());
    const scope = e.hosting === 'ssh' ? 'ssh_target' : 'local';
    const r = await one(
      db,
      `SELECT report FROM deploy_probes WHERE project_id=$1 AND scope=$2 AND report IS NOT NULL
          AND ($3::uuid IS NULL OR target_id = $3 OR target_id IS NULL)
          AND ($4::text IS NULL OR host = $4)
          AND ($5::uuid IS NULL OR workstation_id = $5)
        ORDER BY (target_id IS NOT NULL) DESC, at DESC LIMIT 1`,
      [
        projectId,
        scope,
        t?.id ?? null,
        e.hosting === 'ssh' ? (e.host ?? null) : null,
        t?.workstation_id ?? null,
      ],
    );
    out[e.name] = (r?.report as ProbeReport | undefined) ?? null;
  }
  return out;
}

/** Does this setup use what only a runner with `deploy-setup:2` writes: the override file or the registry / build-on-server steps? */
export function needsV2(setup: DeliverySetup): boolean {
  const newKinds = new Set([
    'write_override',
    'push_image_registry',
    'pull_image_ssh',
    'ship_source_ssh',
    'build_image_server',
  ]);
  return setup.environments.some(
    (e) =>
      e.mode === 'guided' &&
      e.runtime !== 'direct' &&
      e.hosting === 'ssh' &&
      // several rebuilt services: the multi-service script (and a `.env` line per part) needs it too
      (!e.app.imageVar || !!e.app.alsoRebuild || e.steps.some((x) => newKinds.has(x.kind))),
  );
}

/** Does this setup have an environment whose app runs directly on the machine (capability `deploy-direct:1`)? */
export function needsDirect(setup: DeliverySetup): boolean {
  return setup.environments.some((e) => e.mode === 'guided' && e.runtime === 'direct');
}

/** Does this setup have an environment that runs the project's own deploy script (capability `deploy-own-script:1`)? */
export function needsOwnScript(setup: DeliverySetup): boolean {
  return setup.environments.some((e) => e.mode === 'guided' && !!e.ownScript);
}

export async function ownScriptBlockedReason(db: Queryable, workstationId: string): Promise<string | null> {
  const w = await one(
    db,
    `SELECT w.name, c.capabilities FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
    [workstationId],
  );
  if (!w) return null;
  return (w.capabilities ?? []).includes(DEPLOY_OWN_SCRIPT_CAPABILITY)
    ? null
    : `Guildwise on ${w.name} needs an update to run your own deploy script.`;
}

/** Why a computer cannot write the newer update methods (null: it can). */
export async function v2BlockedReason(db: Queryable, workstationId: string): Promise<string | null> {
  const w = await one(
    db,
    `SELECT w.name, c.capabilities FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
    [workstationId],
  );
  if (!w) return null;
  return (w.capabilities ?? []).includes(DEPLOY_SETUP_V2_CAPABILITY)
    ? null
    : `Guildwise on ${w.name} needs an update for this way of updating the server.`;
}

export async function directBlockedReason(db: Queryable, workstationId: string): Promise<string | null> {
  const w = await one(
    db,
    `SELECT w.name, c.capabilities FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
    [workstationId],
  );
  if (!w) return null;
  return (w.capabilities ?? []).includes(DEPLOY_DIRECT_CAPABILITY)
    ? null
    : `Guildwise on ${w.name} needs an update for apps that run without Docker.`;
}

export async function previewSetup(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  req: SaveSetupDraftRequest,
): Promise<SetupPreviewDto> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);
  const empty: SetupPreviewDto = {
    ok: false,
    issues: [],
    hash: null,
    files: [],
    keep: [],
    lint: [],
    changes: [],
    differsFromCurrent: false,
    needsDryRun: [],
  };
  refuseSecretsIn(req.customScripts);
  const c = compileSetup(req.setup, { customScripts: req.customScripts ?? {} });
  if (!c.ok) return { ...empty, issues: c.issues };
  const recipeText = c.files.find((f) => f.path === 'recipe.yaml')?.content ?? '';
  const parsed = parseRecipe(recipeText);
  const lint = await serverLint(
    ctx.pool,
    p.org_id,
    projectId,
    parsed.ok ? parsed.recipe : null,
    c.files.map((f) => ({
      path: f.path,
      mode: f.mode,
      sha256: '0'.repeat(64),
      secret: findSecret(f.content),
    })),
    [],
    parsed.ok ? undefined : parsed.error,
  );
  for (const e of c.setup.environments)
    if (e.mode === 'guided' && e.health.kind === 'none')
      lint.push({
        level: 'warn',
        code: 'no_health_check',
        env: e.name,
        message: `${e.name}: there is no address to check after an update, so a broken update is not noticed and nothing is rolled back automatically. Add the address of the site.`,
      });
  if (needsOwnScript(c.setup)) {
    const vault = await projectVault(ctx.pool, projectId);
    for (const e of c.setup.environments) {
      const problem = e.ownScript && vault ? ownScriptPathProblem(e.ownScript.path, vault.folder) : null;
      if (problem) lint.push({ level: 'error', code: 'own_script_path', env: e.name, message: problem });
    }
  }
  if (needsV2(c.setup) || needsDirect(c.setup) || needsOwnScript(c.setup)) {
    const vault = await projectVault(ctx.pool, projectId);
    const wsId = vault ? await workstationForVault(ctx.pool, projectId, vault, p.org_id) : null;
    const why = wsId
      ? ((needsV2(c.setup) ? await v2BlockedReason(ctx.pool, wsId) : null) ??
        (needsDirect(c.setup) ? await directBlockedReason(ctx.pool, wsId) : null) ??
        (needsOwnScript(c.setup) ? await ownScriptBlockedReason(ctx.pool, wsId) : null))
      : null;
    if (why) lint.push({ level: 'error', code: 'runner_update_needed', message: why });
  }
  const reports = await reportsFor(ctx.pool, projectId, c.setup);
  lint.push(...buildSettingsLint(c.setup, reports));
  if (c.setup.environments.some(hasReleaseCopy))
    lint.push(...signedReleaseLint(c.setup, await targetsOf(ctx.pool, projectId)));
  const neededSecrets = c.setup.environments.flatMap((e) =>
    e.mode === 'guided' ? buildSecretNames(e).map((s) => ({ env: e, secret: s })) : [],
  );
  if (neededSecrets.length) {
    const held = new Set(
      (
        await rows(ctx.pool, 'SELECT DISTINCT name FROM deploy_secret_status WHERE project_id=$1', [
          projectId,
        ])
      ).map((r) => r.name as string),
    );
    for (const { env, secret } of neededSecrets)
      if (!held.has(secret))
        lint.push({
          level: 'warn',
          code: 'secret_not_set',
          env: env.name,
          message: `${env.name}: a build setting uses the secret ${secret}, which no computer of this project holds yet: set it under Secrets before the first deploy.`,
        });
  }
  const buildCommands: Record<string, BuildCommandLine[]> = {};
  for (const e of c.setup.environments) {
    const lines = buildCommandLines(e);
    if (lines.length) buildCommands[e.name] = lines;
  }
  const ownScripts: NonNullable<SetupPreviewDto['ownScripts']> = {};
  for (const e of c.setup.environments)
    if (e.mode === 'guided' && e.ownScript)
      ownScripts[e.name] = ownScriptPreview(e.ownScript, e.app.service, e.secrets);
  const changes: ChangeItem[] = planChanges(c.setup, reports);
  const recipe = await loadRecipeRow(ctx.pool, projectId);
  const current = await currentGeneratedHash(recipe);
  const guided = c.setup.environments.filter((e) => e.mode === 'guided').map((e) => e.name);
  // Saving replaces the folder, so a file the setup does not make (a smoke test, an old script) would vanish. It stays unless
  // the Owner names it.
  const generated = new Set(c.files.map((f) => f.path));
  const unmodelled = ((recipe?.files ?? []) as Array<{ path: string }>)
    .map((f) => f.path)
    .filter((path) => !generated.has(path) && !c.keep.includes(path))
    .sort();
  // The script of an environment the person took out goes with it (nothing else is deleted unless they name it)
  const curSetup = DeliverySetupSchema.safeParse(recipe?.setup ?? null);
  const taken = curSetup.success
    ? curSetup.data.environments
        .map((e) => e.name)
        .filter((n) => !c.setup.environments.some((x) => x.name === n))
        .map((n) => `scripts/${n}.sh`)
    : [];
  const removing = [...new Set([...(req.removeFiles ?? []), ...taken])].filter((f) => unmodelled.includes(f));
  const kept = unmodelled.filter((f) => !removing.includes(f));
  return {
    ok: true,
    issues: [],
    hash: c.hash,
    files: c.files,
    keep: [...c.keep, ...kept],
    unmodelled,
    removing,
    lint: asLint(lint),
    changes,
    differsFromCurrent: current !== c.hash,
    needsDryRun: guided,
    buildCommands,
    ...(Object.keys(ownScripts).length ? { ownScripts } : {}),
  };
}

const normComposePath = (p: string) => p.replace(/^~(?=\/)/, '').replace(/^\/home\/[^/]+(?=\/)/, '');

/**
 * Every service a guided Docker environment rebuilds must be in its compose file. When the probe report of the environment
 * has read that file, a missing service is an error (the save is refused); when no report knows the file, a warning (the
 * script checks it again before anything changes).
 */
export function buildSettingsLint(
  setup: DeliverySetup,
  reports: Record<string, ProbeReport | null>,
): Array<{ level: 'error' | 'warn'; code: 'unknown_service'; env: string; message: string }> {
  const out: Array<{ level: 'error' | 'warn'; code: 'unknown_service'; env: string; message: string }> = [];
  for (const e of setup.environments) {
    if (e.mode !== 'guided' || e.runtime === 'direct') continue;
    const companions = e.steps.flatMap((x) => (x.kind === 'compose_up_local' ? (x.companions ?? []) : []));
    if (!e.app.alsoRebuild && companions.length === 0) continue;
    const want = normComposePath(e.app.composeFile);
    const file = (reports[e.name]?.composeFiles ?? []).find(
      (f) => f.path === e.app.composeFile || normComposePath(f.path) === want,
    );
    const names = [e.app.service, ...(e.app.alsoRebuild ?? []).map((x) => x.service), ...companions];
    if (!file) {
      out.push({
        level: 'warn',
        code: 'unknown_service',
        env: e.name,
        message: `${e.name}: could not check that ${names.join(', ')} are in ${e.app.composeFile}; it is checked again before the deploy changes anything.`,
      });
      continue;
    }
    const known = new Set(file.services.map((s) => s.name));
    for (const n of names)
      if (!known.has(n))
        out.push({
          level: 'error',
          code: 'unknown_service',
          env: e.name,
          message: `${e.name}: the compose file has no service called ${n}`,
        });
  }
  return out;
}

const hasReleaseCopy = (e: DeliverySetup['environments'][number]): boolean =>
  e.mode === 'guided' && e.steps.some((s) => s.kind === 'copy_runner_release');

/**
 * Copying the signed runner release belongs to a place that takes only signed runners: elsewhere no release is prepared and
 * checked for the deploy, so the step would always stop it. Target names are compared case-insensitively, as the runner does.
 */
export function signedReleaseLint(
  setup: DeliverySetup,
  targets: Array<{ name?: unknown; signing?: unknown }>,
): Array<{ level: 'error'; code: 'signed_release_unavailable'; env: string; message: string }> {
  const out: Array<{ level: 'error'; code: 'signed_release_unavailable'; env: string; message: string }> = [];
  for (const e of setup.environments) {
    if (!hasReleaseCopy(e)) continue;
    const t = targets.find((x) => String(x.name ?? '').toLowerCase() === e.target.toLowerCase());
    if (targetSigning(t as Record<string, any> | undefined)?.required === true) continue;
    out.push({
      level: 'error',
      code: 'signed_release_unavailable',
      env: e.name,
      message: `${e.name}: copying the signed release of the Guildwise app belongs to a place that takes only signed releases of the Guildwise app; ${e.target} does not. Under Places, press Guildwise app signing for it and choose Only deploy a signed Guildwise app, or remove the step.`,
    });
  }
  return out;
}

/** The hash of the generated files that are in `delivery/` now: recompiled from the stored setup (null when there is none). */
async function currentGeneratedHash(recipe: Record<string, any> | undefined): Promise<string | null> {
  const parsed = DeliverySetupSchema.safeParse(recipe?.setup ?? null);
  if (!parsed.success || (recipe?.hand_edited ?? []).length > 0) return null;
  const c = compileSetup(parsed.data);
  return c.ok ? c.hash : null;
}

// -------------------------------------------------------------------------------------------------------- publish

/**
 * `onlyEnv` when it can be trusted: it names an environment of the submitted setup and every other environment is identical
 * (canonical form) to the stored one. Added, removed or otherwise edited environments make it a whole-setup save (undefined).
 */
async function verifiedOnlyEnv(
  ctx: Ctx,
  projectId: string,
  submitted: DeliverySetup,
  onlyEnv: string | undefined,
): Promise<string | undefined> {
  if (!onlyEnv) return undefined;
  if (!submitted.environments.some((e) => e.name === onlyEnv)) return undefined;
  const recipe = await loadRecipeRow(ctx.pool, projectId);
  const stored = DeliverySetupSchema.safeParse(recipe?.setup ?? null);
  if (!stored.success) return undefined;
  const storedC = compileSetup(stored.data);
  const storedSetup = storedC.ok ? storedC.setup : stored.data;
  const others = (s: DeliverySetup) =>
    s.environments
      .filter((e) => e.name !== onlyEnv)
      .map((e) => canonicalJson(e))
      .sort();
  const a = others(submitted);
  const b = others(storedSetup);
  return a.length === b.length && a.every((x, i) => x === b[i]) ? onlyEnv : undefined;
}

const VAULT_SCRIPTS_TTL_MS = 5 * 60_000;

/**
 * The own deploy script picker: asks the computer that holds the project vault for its script files (`deploy.scripts`,
 * read-only), and with `path` for that one file with its content. Project owner only; the answer is polled by id.
 */
export async function requestVaultScripts(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  path?: string,
): Promise<{ commandId: string }> {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  const vault = await projectVault(ctx.pool, projectId);
  if (!vault) throw conflict('no_vault', NO_PROJECT_VAULT);
  if (path !== undefined) {
    const problem = VaultScriptPathSchema.safeParse(path).success
      ? ownScriptPathProblem(path, vault.folder)
      : 'a file inside the project vault (no leading /, no .., no hidden folders)';
    if (problem) throw badRequest('bad_path', problem);
  }
  const wsId = await workstationForVault(ctx.pool, projectId, vault, p.org_id);
  if (!wsId) throw conflict('no_workstation', 'no computer of the project can read the project files');
  const why = await ownScriptBlockedReason(ctx.pool, wsId);
  if (why) throw conflict('runner_outdated', why);
  const commandId = await enqueueRunnerCommand(
    ctx.pool,
    wsId,
    'deploy.scripts',
    {
      projectId,
      vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
      ...(path !== undefined ? { path } : {}),
    },
    new Date(ctx.clock.now().getTime() + VAULT_SCRIPTS_TTL_MS),
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(wsId)).catch(() => undefined);
  return { commandId };
}

/** The answer of `requestVaultScripts` (pending until the computer answers). */
export async function vaultScriptsResult(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  commandId: string,
): Promise<VaultScriptsStatusDto> {
  await projectOwnerOrThrow(ctx, user, projectId);
  const r = await one(
    ctx.pool,
    `SELECT status, result, expires_at FROM runner_commands
      WHERE id=$1 AND type='deploy.scripts' AND payload->>'projectId' = $2`,
    [commandId, projectId],
  );
  if (!r) throw notFound('not_found', 'no such listing (it expires after five minutes)');
  if (r.status === 'failed') return { commandId, status: 'failed', result: null };
  if (r.status === 'done') {
    const parsed = DeployScriptsResultSchema.safeParse(r.result);
    return { commandId, status: 'done', result: parsed.success ? parsed.data : null };
  }
  if (r.expires_at && new Date(r.expires_at as string).getTime() < ctx.clock.now().getTime())
    return { commandId, status: 'expired', result: null };
  return { commandId, status: 'pending', result: null };
}

const ownScriptNote = (setup: DeliverySetup): string => {
  const paths = [...new Set(setup.environments.flatMap((e) => (e.ownScript ? [e.ownScript.path] : [])))];
  return paths.length ? `, own script ${paths.join(', ')}` : '';
};

export async function publishSetup(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  req: PublishSetupRequest,
): Promise<{ commandId: string; hash: string }> {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  const c = compileSetup(req.setup, { customScripts: req.customScripts ?? {} });
  if (!c.ok) throw unprocessable('invalid_setup', c.issues.join('; ').slice(0, 400));
  if (c.hash !== req.setupHash)
    throw conflict('preview_changed', 'the setup changed since you previewed it: preview it again');
  const preview = await previewSetup(ctx, user, projectId, {
    setup: req.setup,
    ...(req.customScripts ? { customScripts: req.customScripts } : {}),
    ...(req.removeFiles ? { removeFiles: req.removeFiles } : {}),
  });
  // runner_update_needed is left out here only so that the check below answers it with its own code (409 runner_outdated):
  // the publish is refused either way, and the web shows Save off for it too.
  const errors = preview.lint.filter((l) => l.level === 'error' && l.code !== 'runner_update_needed');
  if (errors.length)
    throw unprocessable(
      'setup_lint_errors',
      errors
        .map((e) => e.message)
        .join('; ')
        .slice(0, 400),
    );
  // A save of one environment is stopped only by that environment's own blockers; a whole-setup publish by every one.
  // `onlyEnv` is a claim by the caller: it is honoured only when it names an environment of this setup and every other
  // environment is exactly what is stored now. Otherwise the save touches more than one environment and all blockers count.
  const onlyEnv = await verifiedOnlyEnv(ctx, projectId, c.setup, req.onlyEnv);
  const blockers = blockersFor(preview.changes, onlyEnv);
  if (blockers.length)
    throw unprocessable(
      'setup_needs_work',
      blockers
        .map((b) => b.text)
        .join(' ')
        .slice(0, 400),
    );
  const vault = await projectVault(ctx.pool, projectId);
  if (!vault) throw conflict('no_vault', NO_PROJECT_VAULT);
  const wsId = await workstationForVault(ctx.pool, projectId, vault, p.org_id);
  if (!wsId)
    throw conflict(
      'no_workstation',
      vault.storage === 'local'
        ? "The project's vault was on a computer that was removed. Connect your main computer so the vault moves to it, or give the project a git vault in Vaults, then save again."
        : 'no computer of the project can read the project files',
    );
  const blocked =
    (await setupBlockedReason(ctx.pool, wsId)) ??
    // an older runner would delete delivery/ci/ (the CI checks) with the recipe folder
    (await ciGuardReason(ctx.pool, projectId, wsId)) ??
    (needsV2(c.setup) ? await v2BlockedReason(ctx.pool, wsId) : null) ??
    (needsDirect(c.setup) ? await directBlockedReason(ctx.pool, wsId) : null) ??
    (needsOwnScript(c.setup) ? await ownScriptBlockedReason(ctx.pool, wsId) : null);
  if (blocked)
    throw conflict(blocked.includes('update') ? 'runner_outdated' : 'workstation_offline', blocked);
  const payload: RecipeWritePayload = {
    projectId,
    vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
    files: c.files,
    keep: preview.keep,
    commitMessage: `delivery setup for ${p.key} (guided, ${c.setup.generator}${ownScriptNote(c.setup)})`,
    expectedHash: c.hash,
    setupHash: c.hash,
  };
  const commandId = await withAppendTx(ctx.pool, async (tx) => {
    // The newest save wins: an older write that has not been picked up yet is cancelled, and a write nobody picks up within
    // an hour is never delivered (a computer that comes back next week must not overwrite newer files).
    await exec(
      tx,
      `UPDATE runner_commands SET status='failed', last_error='superseded', payload='{}'::jsonb
        WHERE type='recipe.write' AND status IN ('pending','sent') AND payload->>'projectId' = $1`,
      [projectId],
    );
    const id = await enqueueRunnerCommand(
      tx,
      wsId,
      'recipe.write',
      payload as unknown as Record<string, unknown>,
      new Date(ctx.clock.now().getTime() + RECIPE_WRITE_TTL_MS),
    );
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'DeliverySetupDraftSaved',
            payload: { projectId, setup: c.setup, customScripts: req.customScripts ?? {}, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'DeliverySetupPublished',
            payload: {
              projectId,
              setupHash: c.hash,
              commandId: id,
              generator: c.setup.generator,
              by: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    return id;
  });
  void Promise.resolve(ctx.services.gateway.deliverPending(wsId)).catch(() => undefined);
  return { commandId, hash: c.hash };
}

/** `command.result` of `recipe.write`: observe what was written (so the Owner can approve it), and record the outcome. */
export async function applyWriteResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  commandId: string,
  error?: string,
): Promise<void> {
  const projectId = typeof payload.projectId === 'string' ? payload.projectId : null;
  if (!projectId) return;
  const project = await one(ctx.pool, `SELECT id, org_id FROM projects WHERE id=$1 AND kind='project'`, [
    projectId,
  ]);
  if (!project) return;
  const parsed = ok ? RecipeWriteResultSchema.safeParse(result) : undefined;
  const r = parsed?.success
    ? parsed.data
    : { ok: false as const, error: error ?? 'the computer could not write the files' };
  // an older runner counts delivery/ci/ into the recipe: drop it, so CI checks never change the recipe hash
  if (r.ok) await observeRecipe(ctx, projectId, withoutCiFiles(r.inspected), workstationId);
  await ctx.store.append([
    {
      streamId: streamId.project(projectId),
      event: {
        type: 'DeliverySetupPublishResult',
        payload: {
          projectId,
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

// -------------------------------------------------------------------------------------------------------- dry run

/** "Try it without changing anything": a trial of the observed version that only checks (never changes the target). */
export async function requestSetupDryRun(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  env: string,
): Promise<ReturnType<typeof requestDeployRun>> {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  // A dry run RUNS the script on the deploying computer, as that computer's user: the same people who may deploy may try.
  const role = await orgRoleOf(ctx.pool, user.id, p.org_id);
  if (role !== 'owner' && role !== 'admin')
    throw forbidden('only an Owner or an Admin can try a deploy setup');
  // A script that a person wrote or edited may not honour "only check": only the Owner may run it, even as a trial.
  const recipe = await loadRecipeRow(ctx.pool, projectId);
  const parsedSetup = DeliverySetupSchema.safeParse(recipe?.setup ?? null);
  const envDef = parsedSetup.success ? parsedSetup.data.environments.find((e) => e.name === env) : undefined;
  const handWritten =
    !parsedSetup.success ||
    envDef?.mode === 'custom' ||
    // the wrapper never runs an own script in a trial, but the script is still the customer's: Owner only
    !!envDef?.ownScript ||
    ((recipe?.hand_edited ?? []) as string[]).includes(env);
  if (handWritten && role !== 'owner')
    throw forbidden(
      'this script was written or edited by hand and may not stop at "only check": only the Owner can try it',
    );
  return requestDeployRun(ctx, {
    projectId,
    env,
    trigger: 'request',
    trial: true,
    dryRun: true,
    requester: { kind: role, id: user.id, name: user.displayName, provenance: 'session' },
  });
}

// -------------------------------------------------------------------------------------------------------- proposals

/**
 * A deploy scan proposal MERGES into the wizard's draft (else the saved setup) by environment name: an environment the
 * proposal names replaces the one with that name, every other one stays as it was. The person still reviews Found / Will
 * change before saving. Unanswered questions block it (409 `questions_open`).
 */
export async function useDeployProposal(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  proposalId: string,
): Promise<ProposalMergeInfo> {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  return withAppendTx(ctx.pool, async (tx) => {
    const sp = await one(
      tx,
      `SELECT * FROM setup_proposals WHERE id=$1 AND project_id=$2 AND area='deploy' FOR UPDATE`,
      [proposalId, projectId],
    );
    if (!sp) throw notFound('proposal not found');
    if (sp.status !== 'open')
      throw conflict('proposal_resolved', 'this proposal was already used or dismissed');
    const ws = await one(tx, 'SELECT user_id FROM workstations WHERE id=$1', [sp.workstation_id]);
    if (ws && ws.user_id !== user.id)
      throw forbidden('only the owner of the computer that scanned can use this proposal');
    const proposal = SetupProposalSchema.parse(sp.proposal);
    const open = openQuestionsOf(proposal);
    if (open.length > 0)
      throw conflict(
        'questions_open',
        `answer ${open.length === 1 ? 'the question' : `the ${open.length} questions`} first: ${open
          .slice(0, 3)
          .map((q) => `"${q.question}"`)
          .join(', ')}`,
      );
    const proposed = (proposal.deploy ?? { environments: [] }) as Record<string, any> & {
      environments: Array<Record<string, any>>;
    };
    const { setup: base } = await workingSetup(tx, projectId);
    const existing = ((base?.environments ?? []) as Array<Record<string, any>>).slice();
    const merge: ProposalMergeInfo = { added: [], replaced: [], notCovered: [] };
    const merged = existing.map((e) => {
      const np = proposed.environments.find((x) => x.name === e.name);
      if (!np) {
        merge.notCovered.push(e.name);
        return e;
      }
      merge.replaced.push(e.name);
      return np;
    });
    for (const np of proposed.environments)
      if (!existing.some((e) => e.name === np.name)) {
        merged.push(np);
        merge.added.push(np.name);
      }
    const setup = { ...(base ?? proposed), environments: merged };
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'DeliverySetupDraftSaved',
            payload: { projectId, setup, proposalId, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
        {
          streamId: streamId.project(projectId),
          event: { type: 'SetupProposalResolved', payload: { proposalId, outcome: 'accepted', by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    return merge;
  });
}

void SYSTEM_ACTOR;
void DEPLOY_SETUP_CAPABILITY;
void notFound;
