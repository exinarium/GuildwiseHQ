import {
  ApproveCiDefinitionRequestSchema,
  ApproveRecipeRequestSchema,
  CiImportRequestSchema,
  ConnectRequestSchema,
  CreateCiFixCardRequestSchema,
  DeployCommitPreviewQuerySchema,
  DeployRequestSchema,
  HostKeyScanRequestSchema,
  IdParamsSchema,
  KeyCreateRequestSchema,
  MergePlacesRequestSchema,
  MoveCompleteRequestSchema,
  MoveStartRequestSchema,
  MoveSwitchRequestSchema,
  PrepareRequestSchema,
  PreviewSetupRequestSchema,
  ProbeRequestSchema,
  PublishSetupRequestSchema,
  RecipeDryRunRequestSchema,
  RejectRecipeRequestSchema,
  ReleaseRequestSchema,
  RemoveEnvironmentRequestSchema,
  RemovePlaceRequestSchema,
  RetireRequestSchema,
  RevokeKeyRequestSchema,
  RollbackRequestSchema,
  RunCiRequestSchema,
  SaveCiDefinitionRequestSchema,
  SaveSetupDraftRequestSchema,
  SetCiSecretGrantRequestSchema,
  SetDeliveryModeRequestSchema,
  SetDeploySecretRequestSchema,
  SetEnvironmentPlaceRequestSchema,
  SetGateBindingRequestSchema,
  SetGatePresetRequestSchema,
  SetupDryRunRequestSchema,
  StopGuidedRequestSchema,
  UseProposalRequestSchema,
  VaultScriptsRequestSchema,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOrg, requireUser } from '../auth/guards.ts';
import { orgRoleOf } from '../auth/org-context.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { removeGatePreset, setDeploySecret, setGateBinding, setGatePreset } from '../delivery/admin.ts';
import {
  approveCiDefinition,
  ciChecksDto,
  removeCiDefinition,
  requestCiInspect,
  runCiNow,
  saveCiDefinition,
  setCiSecretGrant,
} from '../delivery/ci-checks.ts';
import { importCiProposal } from '../delivery/ci-import.ts';
import { ciRunLog } from '../delivery/ci-log.ts';
import { createCiFixCard, runEnvCiNow } from '../delivery/ci-manual.ts';
import { listCiRuns } from '../delivery/ci-runs.ts';
import { assertTargetComputerActive } from '../delivery/computer-removed.ts';
import {
  connectBlockedReason,
  forgetKeyAnyway,
  getOp,
  requestConnect,
  requestHostKeyScan,
  requestKey,
  requestPrepare,
  requestRevoke,
} from '../delivery/connect.ts';
import {
  discardDraft,
  earlierReleases,
  environmentsStatus,
  listPlaces,
  mergePlaces,
  orgLive,
  removeEnvironment,
  removePlace,
  requestRollback,
  setEnvironmentPlace,
  stopGuided,
} from '../delivery/environments.ts';
import {
  cancelMove,
  completeMove,
  dnsCheck,
  getMove,
  listMoves,
  retireTarget,
  retryMove,
  startMove,
  switchMove,
} from '../delivery/move.ts';
import { listProbeDtos, requestProbe } from '../delivery/probes.ts';
import { deliverySettings, listBindings, listPresets, releaseQueue, toRunDto } from '../delivery/queries.ts';
import { recipeFilesResult, requestRecipeDryRun, requestRecipeFiles } from '../delivery/recipe-review.ts';
import { approveRecipe, rejectRecipe, requestRecipeInspect, setDeliveryMode } from '../delivery/recipes.ts';
import {
  cancelRun,
  listDeployRuns,
  previewDeployCommit,
  releaseFromQueue,
  requestDeployRun,
} from '../delivery/runs.ts';
import {
  getSetupState,
  previewSetup,
  projectOwnerOrThrow,
  publishSetup,
  requestSetupDryRun,
  requestVaultScripts,
  saveSetupDraft,
  useDeployProposal,
  vaultScriptsResult,
} from '../delivery/setup.ts';
import { conflict, forbidden, HttpError } from '../errors.ts';
import { typed } from './util.ts';

/**
 * Delivery recipes, gates, the release queue and the deploy runs (docs/design/ceo-front-door.md section 9). Approving a
 * recipe is the Owner's button; releasing is the Owner's or an Admin's; nothing here is reachable by relayed text.
 */
export function deliveryRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);

    app.get('/api/projects/:id/delivery', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return deliverySettings(ctx, s.user, req.params.id);
    });

    app.put(
      '/api/projects/:id/delivery/mode',
      { schema: { params: IdParamsSchema, body: SetDeliveryModeRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setDeliveryMode(ctx, s.user, req.params.id, req.body.mode);
        return deliverySettings(ctx, s.user, req.params.id);
      },
    );

    /** "Check for changes": asks a workstation to read `delivery/` of the project vault again. */
    app.post(
      '/api/projects/:id/delivery/inspect',
      { schema: { params: IdParamsSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await loadVisibleProject(ctx.pool, s.user.id, req.params.id);
        const r = await requestRecipeInspect(ctx, req.params.id);
        reply.code(202);
        return r;
      },
    );

    app.post(
      '/api/projects/:id/delivery/approve',
      { schema: { params: IdParamsSchema, body: ApproveRecipeRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await approveRecipe(ctx, s.user, req.params.id, req.body.hash);
        return deliverySettings(ctx, s.user, req.params.id);
      },
    );

    app.post(
      '/api/projects/:id/delivery/reject',
      { schema: { params: IdParamsSchema, body: RejectRecipeRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await rejectRecipe(ctx, s.user, req.params.id, req.body.hash, req.body.reason);
        return deliverySettings(ctx, s.user, req.params.id);
      },
    );

    // ------------------------------------------------------------------------------ CI checks per repository
    const CiRepoParamsSchema = z.object({ id: z.uuid(), repoId: z.uuid() });
    const CiRunsQuerySchema = z.object({
      repoId: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
    });
    const CiRunLogParamsSchema = z.object({
      id: z.uuid(),
      runId: z.uuid(),
      job: z.coerce.number().int().min(0).max(19),
    });

    app.get('/api/projects/:id/ci-checks', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return ciChecksDto(ctx, s.user, req.params.id);
    });

    /** 'Run CI now': the repository's approved CI checks on the head of its working branch (or a given full sha). */
    app.post(
      '/api/projects/:id/ci-checks/:repoId/run',
      { schema: { params: CiRepoParamsSchema, body: RunCiRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const a = await runCiNow(ctx, s.user, req.params.id, req.params.repoId, req.body ?? {});
        if (a.kind === 'not_checked') throw conflict('ci_not_checked', a.message);
        if (a.kind === 'not_approved') throw conflict('ci_not_approved', a.message);
        if (a.kind === 'unavailable') throw conflict('ci_unavailable', a.message);
        reply.code(202);
        return a;
      },
    );

    /** CI run history, newest first. */
    app.get(
      '/api/projects/:id/ci-runs',
      { schema: { params: IdParamsSchema, querystring: CiRunsQuerySchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await loadVisibleProject(ctx.pool, s.user.id, req.params.id);
        return listCiRuns(ctx.pool, req.params.id, req.query.repoId ?? null, req.query.limit ?? 20);
      },
    );

    /** The full masked log of one job of a CI run, read live from the workstation that ran it. Nothing is stored. */
    app.get(
      '/api/projects/:id/ci-runs/:runId/jobs/:job/log',
      { schema: { params: CiRunLogParamsSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return ciRunLog(ctx, s.user, req.params.id, req.params.runId, req.params.job);
      },
    );

    /** "Check for changes": asks a workstation to read `delivery/ci/` of the project vault again. */
    app.post(
      '/api/projects/:id/ci-checks/inspect',
      { schema: { params: IdParamsSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const dto = await ciChecksDto(ctx, s.user, req.params.id);
        if (!dto.canEdit) throw forbidden('only an editor of the CI checks asks for a new check');
        reply.code(202);
        return requestCiInspect(ctx, req.params.id);
      },
    );

    app.put(
      '/api/projects/:id/ci-checks/:repoId',
      { schema: { params: CiRepoParamsSchema, body: SaveCiDefinitionRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await saveCiDefinition(ctx, s.user, req.params.id, req.params.repoId, req.body);
        reply.code(202);
        return r;
      },
    );

    /** A proposal from the repository's own CI (GitHub Actions). It writes nothing: the reviewed result is saved with PUT. */
    app.post(
      '/api/projects/:id/ci-checks/:repoId/import',
      { schema: { params: CiRepoParamsSchema, body: CiImportRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return importCiProposal(ctx, s.user, req.params.id, req.params.repoId, req.body.source);
      },
    );

    app.delete(
      '/api/projects/:id/ci-checks/:repoId',
      {
        schema: {
          params: CiRepoParamsSchema,
          querystring: z.object({ baseSha256: z.string().length(64).optional() }),
        },
      },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await removeCiDefinition(
          ctx,
          s.user,
          req.params.id,
          req.params.repoId,
          req.query.baseSha256 ?? null,
        );
        reply.code(202);
        return r;
      },
    );

    app.post(
      '/api/projects/:id/ci-checks/:repoId/approve',
      { schema: { params: CiRepoParamsSchema, body: ApproveCiDefinitionRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await approveCiDefinition(ctx, s.user, req.params.id, req.params.repoId, req.body.sha256);
        return ciChecksDto(ctx, s.user, req.params.id);
      },
    );

    app.post(
      '/api/projects/:id/ci-checks/:repoId/grants',
      { schema: { params: CiRepoParamsSchema, body: SetCiSecretGrantRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setCiSecretGrant(ctx, s.user, req.params.id, req.params.repoId, req.body);
        return ciChecksDto(ctx, s.user, req.params.id);
      },
    );

    // ------------------------------------------------------------------------------ the guided deploy setup
    app.get('/api/projects/:id/delivery/setup', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return getSetupState(ctx, s.user, req.params.id);
    });

    app.put(
      '/api/projects/:id/delivery/setup',
      { schema: { params: IdParamsSchema, body: SaveSetupDraftRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await saveSetupDraft(ctx, s.user, req.params.id, req.body);
        return getSetupState(ctx, s.user, req.params.id);
      },
    );

    app.post(
      '/api/projects/:id/delivery/setup/preview',
      { schema: { params: IdParamsSchema, body: PreviewSetupRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return previewSetup(ctx, s.user, req.params.id, req.body);
      },
    );

    app.post(
      '/api/projects/:id/delivery/setup/publish',
      { schema: { params: IdParamsSchema, body: PublishSetupRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await publishSetup(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return r;
      },
    );

    /** "Try it without changing anything": a dry run of the saved version (the Owner's approval needs one). */
    app.post(
      '/api/projects/:id/delivery/setup/dry-run',
      { schema: { params: IdParamsSchema, body: SetupDryRunRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return requestSetupDryRun(ctx, s.user, req.params.id, req.body.env);
      },
    );

    /** The own deploy script picker: list the project vault's script files (or read one), answered by the vault's computer. */
    app.post(
      '/api/projects/:id/delivery/setup/vault-scripts',
      { schema: { params: IdParamsSchema, body: VaultScriptsRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestVaultScripts(ctx, s.user, req.params.id, req.body.path);
        reply.code(202);
        return r;
      },
    );

    app.get(
      '/api/projects/:id/delivery/setup/vault-scripts/:commandId',
      { schema: { params: z.object({ id: z.uuid(), commandId: z.uuid() }) } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return vaultScriptsResult(ctx, s.user, req.params.id, req.params.commandId);
      },
    );

    /** A recipe written by hand: the text of delivery/ for review, read by the vault's computer (any project member). */
    app.post(
      '/api/projects/:id/delivery/recipe/files',
      { schema: { params: IdParamsSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestRecipeFiles(ctx, s.user, req.params.id);
        reply.code(202);
        return r;
      },
    );

    app.get(
      '/api/projects/:id/delivery/recipe/files/:commandId',
      { schema: { params: z.object({ id: z.uuid(), commandId: z.uuid() }) } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return recipeFilesResult(ctx, s.user, req.params.id, req.params.commandId);
      },
    );

    /** A recipe written by hand: dry run one environment of the version the Owner looked at (Owner only). */
    app.post(
      '/api/projects/:id/delivery/recipe/dry-run',
      { schema: { params: IdParamsSchema, body: RecipeDryRunRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return requestRecipeDryRun(ctx, s.user, req.params.id, req.body.env, req.body.hash);
      },
    );

    app.post(
      '/api/projects/:id/delivery/setup/use-proposal',
      { schema: { params: IdParamsSchema, body: UseProposalRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const merge = await useDeployProposal(ctx, s.user, req.params.id, req.body.proposalId);
        return { ...(await getSetupState(ctx, s.user, req.params.id)), merge };
      },
    );

    // ------------------------------------------------------------------------------ the Environments page
    const PlaceParams = z.object({ id: z.uuid(), placeId: z.uuid() });
    const EnvParams = z.object({ id: z.uuid(), env: z.string().min(1).max(40) });

    app.get('/api/projects/:id/places', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return listPlaces(ctx, s.user, req.params.id);
    });

    app.post(
      '/api/projects/:id/places/:placeId/remove',
      { schema: { params: PlaceParams, body: RemovePlaceRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return removePlace(ctx, s.user, req.params.id, req.params.placeId, req.body);
      },
    );

    app.post(
      '/api/projects/:id/places/merge',
      { schema: { params: IdParamsSchema, body: MergePlacesRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return mergePlaces(ctx, s.user, req.params.id, req.body);
      },
    );

    app.put(
      '/api/projects/:id/delivery/setup/environments/:env/place',
      { schema: { params: EnvParams, body: SetEnvironmentPlaceRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await setEnvironmentPlace(ctx, s.user, req.params.id, req.params.env, req.body.placeId);
        return getSetupState(ctx, s.user, req.params.id);
      },
    );

    app.post(
      '/api/projects/:id/delivery/setup/remove-environment',
      { schema: { params: IdParamsSchema, body: RemoveEnvironmentRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const r = await removeEnvironment(ctx, s.user, req.params.id, req.body.env);
        return { ...(await getSetupState(ctx, s.user, req.params.id)), ...r };
      },
    );

    app.post(
      '/api/projects/:id/delivery/setup/discard-draft',
      { schema: { params: IdParamsSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await discardDraft(ctx, s.user, req.params.id);
        return getSetupState(ctx, s.user, req.params.id);
      },
    );

    app.post(
      '/api/projects/:id/delivery/setup/stop-guided',
      { schema: { params: IdParamsSchema, body: StopGuidedRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        await stopGuided(ctx, s.user, req.params.id);
        return getSetupState(ctx, s.user, req.params.id);
      },
    );

    app.get('/api/projects/:id/environments/status', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return environmentsStatus(ctx, s.user, req.params.id);
    });

    /** "Run CI now" for an environment: fresh CI runs on the commits the next deploy would use. */
    app.post(
      '/api/projects/:id/delivery/environments/:env/ci/run',
      { schema: { params: EnvParams } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await runEnvCiNow(ctx, s.user, req.params.id, req.params.env);
        reply.code(202);
        return r;
      },
    );

    /** "Create a card to fix CI": one card per failing streak; a second press returns the same card. */
    app.post(
      '/api/projects/:id/delivery/environments/:env/ci/fix-card',
      { schema: { params: EnvParams, body: CreateCiFixCardRequestSchema.optional() } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await createCiFixCard(ctx, s.user, req.params.id, req.params.env, req.body?.split ?? 'one');
        reply.code(r.created ? 201 : 200);
        return r;
      },
    );

    app.get(
      '/api/projects/:id/environments/:env/releases',
      {
        schema: {
          params: EnvParams,
          querystring: z.object({ limit: z.coerce.number().int().min(1).max(20).optional() }),
        },
      },
      async (req) => {
        const s = await requireUser(ctx, req);
        return earlierReleases(ctx, s.user, req.params.id, req.params.env, req.query.limit ?? 5);
      },
    );

    app.post(
      '/api/projects/:id/releases/rollback',
      { schema: { params: IdParamsSchema, body: RollbackRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return requestRollback(ctx, s.user, req.params.id, req.body);
      },
    );

    /** What is live: one row per project and environment the viewer can see (read-only, any member). */
    app.get('/api/org/live', async (req) => {
      const a = await requireOrg(ctx, req);
      return orgLive(ctx, a.session.user, a.orgId);
    });

    /** The read-only look at Docker here, the servers this computer can reach, or one server (a durable command). */
    app.post(
      '/api/projects/:id/delivery/probe',
      { schema: { params: IdParamsSchema, body: ProbeRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestProbe(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return r;
      },
    );

    // ------------------------------------------------------------------------------ guided connect (design v2)
    const OpParams = z.object({ id: z.uuid(), commandId: z.uuid() });
    const TargetParams = z.object({ id: z.uuid(), targetId: z.uuid() });

    /** The server's fingerprint, as seen from the chosen computer (nothing is trusted or written). */
    app.post(
      '/api/projects/:id/delivery/hostkey',
      { schema: { params: IdParamsSchema, body: HostKeyScanRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestHostKeyScan(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return r;
      },
    );

    /** This computer's dedicated key for a server (the panel's copy-paste text); the private key stays on the computer. */
    app.post(
      '/api/projects/:id/delivery/key',
      { schema: { params: IdParamsSchema, body: KeyCreateRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestKey(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return r;
      },
    );

    /** Connect: a password or key file (sealed in the browser), a pasted key, or an existing sign-in; then the test. */
    app.post(
      '/api/projects/:id/delivery/connect',
      { schema: { params: IdParamsSchema, body: ConnectRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestConnect(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return r;
      },
    );

    /** Removes one key that Guildwise added (by its fingerprint), signing in from the chosen computer. */
    app.post(
      '/api/projects/:id/delivery/targets/:targetId/revoke-key',
      { schema: { params: TargetParams, body: RevokeKeyRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestRevoke(ctx, s.user, req.params.id, req.params.targetId, req.body);
        reply.code(202);
        return r;
      },
    );

    /** Prepare a server (or a folder on a computer): the confirmed list of actions. */
    app.post(
      '/api/projects/:id/delivery/prepare',
      { schema: { params: IdParamsSchema, body: PrepareRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await requestPrepare(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return r;
      },
    );

    // ------------------------------------------------------------------------------ moving to a new server (design v3)
    const MoveParams = z.object({ id: z.uuid(), moveId: z.uuid() });

    app.get('/api/projects/:id/delivery/moves', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      return { moves: await listMoves(ctx, s.user, req.params.id) };
    });

    /** Start moving the environment that deploys to one server onto another (looks at both; nothing changes on the old one). */
    app.post(
      '/api/projects/:id/delivery/moves',
      { schema: { params: IdParamsSchema, body: MoveStartRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await startMove(ctx, s.user, req.params.id, req.body);
        reply.code(201);
        return r;
      },
    );

    app.get('/api/projects/:id/delivery/moves/:moveId', { schema: { params: MoveParams } }, async (req) => {
      const s = await requireUser(ctx, req);
      return getMove(ctx, s.user, req.params.id, req.params.moveId);
    });

    /** "A short downtime is fine": stop the old app, take the last backup, restore, start and check the new app. */
    app.post(
      '/api/projects/:id/delivery/moves/:moveId/switch',
      { schema: { params: MoveParams, body: MoveSwitchRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await switchMove(ctx, s.user, req.params.id, req.params.moveId);
        reply.code(202);
        return r;
      },
    );

    app.post(
      '/api/projects/:id/delivery/moves/:moveId/retry',
      { schema: { params: MoveParams } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await retryMove(ctx, s.user, req.params.id, req.params.moveId);
        reply.code(202);
        return r;
      },
    );

    app.post(
      '/api/projects/:id/delivery/moves/:moveId/cancel',
      { schema: { params: MoveParams } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await cancelMove(ctx, s.user, req.params.id, req.params.moveId);
        reply.code(202);
        return r;
      },
    );

    /** The live check: does the domain point to the new server yet? */
    app.get(
      '/api/projects/:id/delivery/moves/:moveId/dns',
      { schema: { params: MoveParams } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return dnsCheck(ctx, s.user, req.params.id, req.params.moveId);
      },
    );

    /** The Owner makes the new server live (it takes the name the approved deploy files use); the old one becomes the standby. */
    app.post(
      '/api/projects/:id/delivery/moves/:moveId/complete',
      { schema: { params: MoveParams, body: MoveCompleteRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return completeMove(ctx, s.user, req.params.id, req.params.moveId, req.body);
      },
    );

    /** The Owner lets the standby go: Guildwise's keys are removed from it. Nothing else there is touched. */
    app.post(
      '/api/projects/:id/delivery/targets/:targetId/retire',
      { schema: { params: TargetParams, body: RetireRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        const r = await retireTarget(ctx, s.user, req.params.id, req.params.targetId, req.body);
        reply.code(202);
        return r;
      },
    );

    app.get('/api/projects/:id/delivery/ops/:commandId', { schema: { params: OpParams } }, async (req) => {
      const s = await requireUser(ctx, req);
      return getOp(ctx, s.user, req.params.id, req.params.commandId);
    });

    /** "Forget it anyway": delete this computer's key for a removed server that could not be reached (the person confirmed). */
    app.post(
      '/api/projects/:id/delivery/ops/:commandId/forget-key',
      { schema: { params: OpParams } },
      async (req) => {
        const s = await requireUser(ctx, req);
        return forgetKeyAnyway(ctx, s.user, req.params.id, req.params.commandId);
      },
    );

    /** "Check connection": can the computer that deploys this server sign in to it now? */
    app.post(
      '/api/projects/:id/delivery/targets/:targetId/check',
      { schema: { params: TargetParams } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await projectOwnerOrThrow(ctx, s.user, req.params.id);
        const t = await one(
          ctx.pool,
          'SELECT name, workstation_id, computer_removed_at FROM deploy_targets WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
          [req.params.targetId, req.params.id],
        );
        // the computer that deploys this server was removed: nothing to check until the Owner chooses another one
        if (t) await assertTargetComputerActive(ctx.pool, t);
        // one check a minute per server: the button cannot be used to hammer a customer's server
        const last = await one(
          ctx.pool,
          `SELECT max(at) AS at FROM deploy_target_connections WHERE target_id=$1`,
          [req.params.targetId],
        );
        const pending = await one(
          ctx.pool,
          `SELECT 1 AS x FROM runner_commands WHERE type='deploy.probe' AND status IN ('pending','sent')
              AND payload->>'targetId'=$1 AND created_at > $2`,
          [req.params.targetId, new Date(ctx.clock.now().getTime() - 120_000)],
        );
        if (pending || (last?.at && ctx.clock.now().getTime() - new Date(last.at).getTime() < 60_000))
          throw new HttpError(429, 'too_soon', 'a check was done a moment ago: wait a minute');
        const cheap = t?.workstation_id && (await connectBlockedReason(ctx.pool, t.workstation_id)) === null;
        const r = await requestProbe(ctx, s.user, req.params.id, {
          scope: cheap ? 'ssh_check' : 'ssh_target',
          targetId: req.params.targetId,
        });
        reply.code(202);
        return r;
      },
    );

    app.get('/api/projects/:id/delivery/probes', { schema: { params: IdParamsSchema } }, async (req) => {
      const s = await requireUser(ctx, req);
      const project = await loadVisibleProject(ctx.pool, s.user.id, req.params.id);
      return {
        probes: await listProbeDtos(ctx.pool, req.params.id, {
          userId: s.user.id,
          projectOwner: project.my_role === 'owner',
        }),
      };
    });

    /**
     * The Deploy button (and the fallback for a CEO whose `aom deploy run` call was blocked): the same server path, from the
     * Owner's or an Admin's session, with no model involved.
     */
    app.post(
      '/api/projects/:id/delivery/deploy',
      { schema: { params: IdParamsSchema, body: DeployRequestSchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const project = await loadVisibleProject(ctx.pool, s.user.id, req.params.id);
        const role = await orgRoleOf(ctx.pool, s.user.id, project.org_id);
        if (role !== 'owner' && role !== 'admin') throw forbidden('only an Owner or an Admin deploys');
        return requestDeployRun(ctx, {
          projectId: project.id,
          env: req.body.env,
          commit: req.body.commit,
          expectCommit: req.body.expectCommit,
          targets: req.body.targets,
          trigger: 'request',
          requester: { kind: role, id: s.user.id, name: s.user.displayName, provenance: 'session' },
        });
      },
    );

    /**
     * The commit a deploy of this environment would build right now, before anyone presses Deploy: read-only (no run, no
     * event, no queued command), through the same resolution the deploy itself uses.
     */
    app.get(
      '/api/projects/:id/delivery/deploy/preview',
      { schema: { params: IdParamsSchema, querystring: DeployCommitPreviewQuerySchema } },
      async (req) => {
        const s = await requireUser(ctx, req);
        const project = await loadVisibleProject(ctx.pool, s.user.id, req.params.id);
        const role = await orgRoleOf(ctx.pool, s.user.id, project.org_id);
        if (role !== 'owner' && role !== 'admin') throw forbidden('only an Owner or an Admin deploys');
        return previewDeployCommit(ctx, project.id, req.query);
      },
    );

    app.put(
      '/api/workstations/:id/deploy-secrets',
      { schema: { params: IdParamsSchema, body: SetDeploySecretRequestSchema } },
      async (req, reply) => {
        const s = await requireUser(ctx, req);
        await setDeploySecret(ctx, s.user, req.params.id, req.body);
        reply.code(202);
        return { queued: true };
      },
    );

    // ------------------------------------------------------------------------------ the queue and the runs
    app.get('/api/delivery/queue', async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return { items: await releaseQueue(ctx, a.orgId) };
    });

    app.post('/api/delivery/release', { schema: { body: ReleaseRequestSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return releaseFromQueue(ctx, a.session.user, a.orgId, req.body.runIds);
    });

    app.post('/api/delivery/runs/:id/cancel', { schema: { params: IdParamsSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      await cancelRun(ctx, a.session.user, a.orgId, req.params.id);
      return { ok: true };
    });

    app.get(
      '/api/delivery/runs',
      {
        schema: {
          querystring: z.object({
            projectId: z.uuid().optional(),
            limit: z.coerce.number().int().min(1).max(200).optional(),
          }),
        },
      },
      async (req) => {
        const a = await requireOrg(ctx, req, { min: 'admin' });
        const list = await listDeployRuns(ctx.pool, {
          orgId: a.orgId,
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          limit: req.query.limit ?? 60,
        });
        return { runs: list.map(toRunDto) };
      },
    );

    // ------------------------------------------------------------------------------ gate presets and bindings
    app.get('/api/delivery/gates', async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      return {
        presets: await listPresets(ctx.pool, a.orgId),
        bindings: await listBindings(ctx.pool, a.orgId),
      };
    });

    app.put('/api/delivery/presets', { schema: { body: SetGatePresetRequestSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      await setGatePreset(ctx, a.session.user, a.orgId, req.body.name, req.body.gate);
      return {
        presets: await listPresets(ctx.pool, a.orgId),
        bindings: await listBindings(ctx.pool, a.orgId),
      };
    });

    app.delete(
      '/api/delivery/presets/:name',
      { schema: { params: z.object({ name: z.string().min(1).max(60) }) } },
      async (req) => {
        const a = await requireOrg(ctx, req, { min: 'admin' });
        await removeGatePreset(ctx, a.session.user, a.orgId, req.params.name);
        return {
          presets: await listPresets(ctx.pool, a.orgId),
          bindings: await listBindings(ctx.pool, a.orgId),
        };
      },
    );

    app.put('/api/delivery/bindings', { schema: { body: SetGateBindingRequestSchema } }, async (req) => {
      const a = await requireOrg(ctx, req, { min: 'admin' });
      await setGateBinding(ctx, a.session.user, a.orgId, req.body);
      return {
        presets: await listPresets(ctx.pool, a.orgId),
        bindings: await listBindings(ctx.pool, a.orgId),
      };
    });
  };
}
