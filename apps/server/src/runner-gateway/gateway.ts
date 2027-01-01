import {
  type EventOf,
  RUNNER_LEAVE_PATH,
  type RunnerToServer,
  RunnerToServerSchema,
  type ServerToRunnerOf,
  SIGNED_RUNNER_CLOSE_CODE,
  type StorageKind,
  streamId,
  UNLIMITED_SHIFTS,
  UNPAIRED_CLOSE_REASON,
  WS_CLOSE,
} from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { securitySetting } from '../auth/security-settings.ts';
import { failAppDraftsOffline } from '../commands/app-drafts.ts';
import { confirmBranchOnEvent } from '../commands/branch-confirm.ts';
import { SYSTEM_ACTOR, userScope } from '../commands/common.ts';
import { writeResearchIndex } from '../commands/convert.ts';
import { onMergeLanded, seedProjectGraphsOfProject } from '../commands/graph.ts';
import { dispatchOrgGraph } from '../commands/org-graph.ts';
import { failPlanDraftsOffline } from '../commands/project-plan.ts';
import { failInspectionsOfWorkstation } from '../commands/repo-inspections.ts';
import { refreshVaultConfig, vaultAudience } from '../commands/vaults.ts';
import type { Ctx } from '../context.ts';
import { exec, one, rows } from '../db/sql.ts';
import { queueCiRecheck, queueMergeTrigger } from '../delivery/triggers.ts';
import type { StoredEvent } from '../eventstore/types.ts';
import { releaseDelegatesOf } from '../sessions/delegate.ts';
import { enqueueRunnerCommand } from './commands-queue.ts';
import { RunnerHandlers, readFrame } from './handlers.ts';
import { handleLeaveSocket } from './leave.ts';
import { lookupRunner } from './lookup.ts';
import { pushOrgFacts } from './org-facts.ts';
import type { RunnerConn } from './registry.ts';
import { platformShiftCap } from './shift-limit.ts';
import { checkHelloRelease } from './signed-sweep.ts';

const PING_MS = 15_000;
/** A sign of life refreshes `workstations.last_seen_at` at most this often (heartbeats, every 15 s, do it themselves). */
const ALIVE_WRITE_MS = 20_000;

type StopReason = ServerToRunnerOf<'shift.stop'>['reason'];

/** `/api/runner/ws`: authentication, supersession, framing and the event-driven reactions toward runners. */
export class RunnerGateway {
  readonly handlers: RunnerHandlers;
  private closing = false;
  private unsubscribe: (() => void) | null = null;
  private pings = new Set<NodeJS.Timeout>();

  constructor(private readonly ctx: Ctx) {
    this.handlers = new RunnerHandlers(ctx);
  }

  register(app: FastifyInstance): void {
    app.get('/api/runner/ws', { websocket: true }, (socket, req) =>
      this.onConnection(socket, req.headers.authorization),
    );
    // The one-shot leave socket (uninstall): never registered, never given work.
    app.get(RUNNER_LEAVE_PATH, { websocket: true }, (socket, req) =>
      handleLeaveSocket(this.ctx, socket, req.headers.authorization),
    );
    this.unsubscribe = this.ctx.store.subscribe((e) => this.onEvent(e));
  }

  /** Sends `shift.stop` for a shift if its runner is connected. */
  stopShift(workstationId: string, shiftId: string, reason: StopReason): boolean {
    return this.ctx.services.runners.send(
      workstationId,
      'shift.stop',
      { shiftId, reason },
      this.ctx.clock.now(),
    );
  }

  /** Sends `shift.kill_tools` ("stop the running command") if the shift's runner is connected. */
  killTools(workstationId: string, shiftId: string): boolean {
    return this.ctx.services.runners.send(
      workstationId,
      'shift.kill_tools',
      { shiftId },
      this.ctx.clock.now(),
    );
  }

  deliverPending(workstationId: string) {
    return this.handlers.deliverPending(workstationId);
  }

  private onConnection(socket: WebSocket, authorization: string | undefined): void {
    const { ctx } = this;
    let conn: RunnerConn | null = null;
    // Messages are processed strictly in order, after authentication.
    let chain: Promise<unknown> = this.authenticate(socket, authorization).then((c) => {
      conn = c;
      return c;
    });
    let ping: NodeJS.Timeout | undefined;
    // "Only signed runners" (R21, R27): nothing but `hello` is handled before its signed-release proof passed, and a
    // refused connection handles nothing at all.
    let proven = false;
    let refused = false;

    socket.on('message', (data) => {
      // A relayed request waits for its answer with a deadline of seconds: `relay.response` must not sit behind slower
      // frames of the in-order chain, so it is handled at once.
      const live = conn as RunnerConn | null;
      // First, before any fast path returns: a frame read from the socket is a sign of life, even while it waits in the chain.
      if (live) this.noteAlive(live);
      if (live && this.relayAnswer(live, data.toString())) return;
      if (live && this.probeAnswer(live, data.toString())) return;
      if (live && this.ciReadAnswer(live, data.toString())) return;
      if (live && this.ciLogAnswer(live, data.toString())) return;
      if (live && this.storageAnswer(live, data.toString())) return;
      chain = chain.then(async () => {
        const c = conn as RunnerConn | null;
        if (!c) return;
        let json: unknown;
        try {
          json = JSON.parse(data.toString());
        } catch {
          return;
        }
        const parsed = RunnerToServerSchema.safeParse(json);
        if (!parsed.success) {
          // A relay frame holds a provider's content: never log what an issue echoes, only where it is.
          const t = (json as { type?: unknown } | null)?.type;
          if (typeof t === 'string' && (t.startsWith('relay.') || t.startsWith('storage.')))
            ctx.log.warn(
              { type: t, paths: parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')) },
              'invalid runner message',
            );
          else ctx.log.warn({ issues: parsed.error.issues.slice(0, 3) }, 'invalid runner message');
          return;
        }
        if (refused) return;
        try {
          if (parsed.data.type === 'hello') {
            // A leave hello belongs on the leave socket only: it never starts a working runner (no write, no sweep).
            if (parsed.data.purpose === 'leave') {
              refused = true;
              socket.close(WS_CLOSE.forbidden, 'leave hello on the runner socket');
              return;
            }
            const check = await checkHelloRelease(ctx, c.workstationId, parsed.data);
            if (!check.allowed) {
              refused = true;
              // The exact unpaired reason: an old runner stops cleanly (exit 0) instead of restart-looping.
              socket.close(SIGNED_RUNNER_CLOSE_CODE, UNPAIRED_CLOSE_REASON);
              return;
            }
            proven = true;
          } else if (!proven && (await securitySetting(ctx, 'requireSignedRunners'))) return;
          await this.handlers.handle(c, parsed.data);
        } catch (err) {
          ctx.log.error({ err, type: parsed.data.type }, 'runner message handler failed');
        }
      });
    });

    socket.on('close', () => {
      if (ping) {
        clearInterval(ping);
        this.pings.delete(ping);
      }
      // Requests waiting on this runner end as "offline" now, not after their timeout.
      const gone = conn as RunnerConn | null;
      if (gone) void ctx.services.webhookRelay.disconnected(gone);
      if (gone) ctx.services.commitProbe.onDisconnect(gone.workstationId);
      if (gone) ctx.services.copyDial?.disconnected(gone.workstationId);
      if (gone) void failInspectionsOfWorkstation(ctx, gone.workstationId).catch(() => undefined);
      if (gone) ctx.services.ciSourceRead.onDisconnect(gone.workstationId);
      if (gone) ctx.services.ciLog.onDisconnect(gone.workstationId);
      if (gone) ctx.services.storage.onDisconnect(gone.workstationId);
      if (gone) ctx.services.storageRead?.onDisconnect(gone.workstationId);
      if (gone) ctx.services.direct.onDisconnect(gone.workstationId);
      // Plan drafts waiting for Ada on this computer fail as "offline" (the user sees Try again).
      if (gone) {
        void failPlanDraftsOffline(ctx.pool, gone.workstationId).catch(() => undefined);
        void failAppDraftsOffline(ctx.pool, gone.workstationId).catch(() => undefined);
      }
      chain = chain.then(async () => {
        const c = conn as RunnerConn | null;
        if (!c || this.closing) return;
        if (!ctx.services.runners.remove(c)) return; // superseded
        await ctx.services.chat.workstationLost(c.workstationId);
        await releaseDelegatesOf(ctx, c.workstationId).catch((err) =>
          ctx.log.error({ err }, 'failed to release delegate slots'),
        );
        try {
          await ctx.store.append([
            {
              streamId: streamId.workstation(c.workstationId),
              event: { type: 'WorkstationDisconnected', payload: { workstationId: c.workstationId } },
              actor: SYSTEM_ACTOR,
              scope: userScope(c.userId),
            },
          ]);
        } catch (err) {
          ctx.log.error({ err }, 'failed to record disconnect');
        }
      });
    });
    socket.on('error', (err) => ctx.log.debug({ err }, 'runner socket error'));
    // A pong answers our ping (every 15 s): the socket and the runner's loop are alive, exactly like a frame.
    socket.on('pong', () => {
      const c = conn as RunnerConn | null;
      if (c) this.noteAlive(c);
    });

    ping = setInterval(() => {
      if (socket.readyState === 1) socket.ping();
    }, PING_MS);
    ping.unref();
    this.pings.add(ping);
  }

  /**
   * A frame or a pong arrived from the runner: it is alive now (the reaper reads `aliveAt`). It also keeps
   * `last_seen_at` fresh for the "online" views when no heartbeat wrote it lately: at most once per ALIVE_WRITE_MS.
   * Only a runner that said `hello` (its release proven) counts: an unproven or superseded socket keeps nothing alive.
   */
  private noteAlive(conn: RunnerConn): void {
    if (!conn.helloAt) return;
    const now = this.ctx.clock.now().getTime();
    conn.aliveAt = now;
    if (now - (conn.seenWrittenAt ?? 0) < ALIVE_WRITE_MS) return;
    conn.seenWrittenAt = now;
    // GREATEST: a write that races the heartbeat's own never moves the column backwards.
    exec(this.ctx.pool, 'UPDATE workstations SET last_seen_at=GREATEST(last_seen_at, $2) WHERE id=$1', [
      conn.workstationId,
      new Date(now),
    ]).catch((err) => this.ctx.log.debug({ err }, 'could not refresh last_seen_at'));
  }

  /** The fast path of `relay.response`. True when the frame was one (valid or not) and needs no further handling. */
  private relayAnswer(conn: RunnerConn, text: string): boolean {
    if (!text.slice(0, 160).includes('"relay.response"')) return false;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return false;
    }
    if ((json as { type?: unknown } | null)?.type !== 'relay.response') return false;
    const parsed = RunnerToServerSchema.safeParse(json);
    if (!parsed.success) {
      this.ctx.log.warn(
        { type: 'relay.response', paths: parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')) },
        'invalid runner message',
      );
      return true;
    }
    if (parsed.data.type === 'relay.response') this.ctx.services.webhookRelay.onResponse(conn, parsed.data);
    return true;
  }

  /**
   * The fast path of `repo.ci.read.result`: an import waits for it. It carries workflow file text: an invalid frame logs
   * issue paths only, never the content.
   */
  private ciReadAnswer(conn: RunnerConn, text: string): boolean {
    if (!text.slice(0, 160).includes('"repo.ci.read.result"')) return false;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return false;
    }
    if ((json as { type?: unknown } | null)?.type !== 'repo.ci.read.result') return false;
    const parsed = RunnerToServerSchema.safeParse(json);
    if (!parsed.success) {
      this.ctx.log.warn(
        { type: 'repo.ci.read.result', paths: parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')) },
        'invalid runner message',
      );
      return true;
    }
    if (parsed.data.type === 'repo.ci.read.result')
      this.ctx.services.ciSourceRead.onResult(conn, parsed.data);
    return true;
  }

  /**
   * The fast path of `ci.log.fetch.result`: the browser waits for it, and it can carry 1 MiB of log text. An invalid frame
   * logs issue paths only, never the content.
   */
  private ciLogAnswer(conn: RunnerConn, text: string): boolean {
    if (!text.slice(0, 160).includes('"ci.log.fetch.result"')) return false;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return false;
    }
    if ((json as { type?: unknown } | null)?.type !== 'ci.log.fetch.result') return false;
    const parsed = RunnerToServerSchema.safeParse(json);
    if (!parsed.success) {
      this.ctx.log.warn(
        { type: 'ci.log.fetch.result', paths: parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')) },
        'invalid runner message',
      );
      return true;
    }
    if (parsed.data.type === 'ci.log.fetch.result') this.ctx.services.ciLog.onResult(conn, parsed.data);
    return true;
  }

  /** The fast path of `repo.commit.probe.result`: a deploy request waits for it, so it does not queue behind slow frames. */
  private probeAnswer(conn: RunnerConn, text: string): boolean {
    if (!text.slice(0, 160).includes('"repo.commit.probe.result"')) return false;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return false;
    }
    if ((json as { type?: unknown } | null)?.type !== 'repo.commit.probe.result') return false;
    const parsed = RunnerToServerSchema.safeParse(json);
    if (!parsed.success) {
      this.ctx.log.warn(
        {
          type: 'repo.commit.probe.result',
          paths: parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')),
        },
        'invalid runner message',
      );
      return true;
    }
    if (parsed.data.type === 'repo.commit.probe.result')
      this.ctx.services.commitProbe.onResult(conn, parsed.data);
    return true;
  }

  /**
   * The fast path of `storage.write.credit` and `storage.write.result`: they free a waiting upload, so they do not queue
   * behind slow handlers. Invalid frames log paths only (a result can carry a path).
   */
  private storageAnswer(conn: RunnerConn, text: string): boolean {
    const head = text.slice(0, 160);
    if (
      !head.includes('"storage.write.') &&
      !head.includes('"storage.read.') &&
      !head.includes('"storage.grant.') &&
      !head.includes('"storage.direct.')
    )
      return false;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return false;
    }
    const type = (json as { type?: unknown } | null)?.type;
    if (
      type !== 'storage.write.credit' &&
      type !== 'storage.write.result' &&
      type !== 'storage.read.meta' &&
      type !== 'storage.read.chunk' &&
      type !== 'storage.read.end' &&
      type !== 'storage.read.result' &&
      type !== 'storage.grant.result' &&
      type !== 'storage.grant.offset' &&
      type !== 'storage.grant.verified' &&
      type !== 'storage.direct.report'
    )
      return false;
    const parsed = RunnerToServerSchema.safeParse(json);
    if (!parsed.success) {
      this.ctx.log.warn(
        { type, paths: parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')) },
        'invalid runner message',
      );
      return true;
    }
    const m = parsed.data;
    if (m.type === 'storage.write.credit')
      this.ctx.services.storage.onCredit(conn.workstationId, m.transferId, m.upTo);
    else if (m.type === 'storage.write.result')
      this.ctx.services.storage.onResult(conn.workstationId, m.transferId, m);
    else if (m.type.startsWith('storage.read.')) readFrame(this.ctx, conn.workstationId, m);
    else this.directFrame(conn, m);
    return true;
  }

  /** The direct upload frames (grant answers and the upload host report). Nothing here is logged: a grant holds a URL. */
  private directFrame(conn: RunnerConn, m: RunnerToServer): void {
    const direct = this.ctx.services.direct;
    switch (m.type) {
      case 'storage.grant.result':
        direct.onResult(conn.workstationId, m);
        break;
      case 'storage.grant.offset':
        direct.onOffset(conn.workstationId, m.grantId, m.offset);
        break;
      case 'storage.grant.verified':
        direct.onVerified(conn.workstationId, m);
        break;
      case 'storage.direct.report':
        void this.reportDirect(conn.workstationId, m.connections);
        break;
      default:
        break;
    }
  }

  private async reportDirect(
    workstationId: string,
    list: Extract<RunnerToServer, { type: 'storage.direct.report' }>['connections'],
  ): Promise<void> {
    const rows = await this.ctx.pool.query(
      `SELECT id, kind FROM storage_connections WHERE workstation_id=$1 AND status='active' AND id = ANY($2::uuid[])`,
      [workstationId, list.map((c) => c.connectionId)],
    );
    const kinds = new Map<string, StorageKind>(rows.rows.map((r) => [r.id as string, r.kind as StorageKind]));
    this.ctx.services.direct.onReport(workstationId, (id) => kinds.get(id), list);
  }

  private async authenticate(
    socket: WebSocket,
    authorization: string | undefined,
  ): Promise<RunnerConn | null> {
    const { ctx } = this;
    const found = await lookupRunner(ctx, authorization);
    if (!found.ok) {
      socket.close(found.code, found.reason);
      return null;
    }
    const { ws } = found;
    const conn: RunnerConn = {
      socket,
      workstationId: ws.id,
      userId: ws.user_id,
      connectedAt: ctx.clock.now(),
      helloAt: null,
      reconciled: false,
      helloShiftIds: [],
      lastRepos: [],
      lastBrokenRepos: [],
      missing: new Map(),
      stopSentAt: new Map(),
      maxShifts: platformShiftCap(ctx) ?? UNLIMITED_SHIFTS,
    };
    const old = ctx.services.runners.set(conn);
    if (old) {
      try {
        old.socket.close(WS_CLOSE.superseded, 'superseded');
      } catch {
        // already closed
      }
    }
    if (socket.readyState !== 1) ctx.services.runners.remove(conn);
    return conn;
  }

  // ----------------------------------------------------------------- event-driven reactions

  private async onEvent(e: StoredEvent): Promise<void> {
    const { ctx } = this;
    switch (e.event.type) {
      case 'TicketMapped':
      case 'PhaseCreated':
      case 'PhaseConfirmed':
        await confirmBranchOnEvent(ctx, e);
        return;
      case 'ProjectConverted':
        await confirmBranchOnEvent(ctx, e);
        await writeResearchIndex(ctx, e).catch((err) =>
          ctx.log.warn({ err }, 'could not write the research index to PROJECT.md'),
        );
        return;
      // The values of the hello changed (organisation or CEO renamed, CEO replaced, involvement level): every connected
      // computer of the organisation learns them at once, an away one when it returns.
      case 'OrganizationRenamed':
      case 'CeoRenamed':
      case 'CeoEnabled':
      case 'CeoDisabled':
      case 'CeoPolicyChanged':
        await pushOrgFacts(ctx, (e.event.payload as { orgId: string }).orgId).catch((err) =>
          ctx.log.warn({ err }, 'org facts not queued'),
        );
        return;
      case 'WorkstationUnlinked': {
        const p = (e.event as EventOf<'WorkstationUnlinked'>).payload;
        ctx.services.runners.close(p.workstationId, WS_CLOSE.forbidden, UNPAIRED_CLOSE_REASON);
        // A CEO turn that ran on the removed computer can never finish there: it ends now (retried once on the CEO's new
        // home, or not answered when it already acted), so the conversation is not busy for ever.
        const ceos = await rows<{ agent_id: string }>(
          ctx.pool,
          `SELECT DISTINCT c.agent_id FROM ceo_turns t JOIN ceo_settings c ON c.org_id = t.org_id
            WHERE t.workstation_id = $1 AND t.status = 'running' AND c.agent_id IS NOT NULL`,
          [p.workstationId],
        );
        if (ceos.length === 0) return;
        await ctx.services.chat
          .reconcileCeoTurns(p.workstationId, [], e.createdAt, { removed: true })
          .catch((err) => ctx.log.error({ err }, 'could not end the CEO turns of a removed computer'));
        for (const c of ceos)
          void ctx.services.chat
            .releaseCeoQueue(c.agent_id)
            .catch((err) => ctx.log.error({ err }, 'ceo queue release failed'));
        return;
      }
      case 'WorkstationOrgServingSet': {
        // On or off, the workstation's local step notices follow the organizations it serves (after the commit, so a
        // sync problem never fails the pairing, hire or invitation that started the serving).
        const p = (e.event as EventOf<'WorkstationOrgServingSet'>).payload;
        void this.handlers.resyncLocalSteps(p.workstationId);
        return;
      }
      case 'AgentHired':
      case 'AgentRehomed': {
        const p = e.event.payload as {
          agentId: string;
          workstationId?: string | null;
          fromWorkstationId?: string | null;
        };
        for (const id of new Set([p.workstationId, p.fromWorkstationId].filter((x): x is string => !!x)))
          void this.handlers.resyncLocalSteps(id);
        // A CEO's waiting messages follow its new home: they start there now when it is online (else on its hello).
        if (e.event.type === 'AgentRehomed' && p.workstationId)
          void ctx.services.chat
            .releaseCeoQueue(p.agentId)
            .catch((err) => ctx.log.error({ err }, 'ceo queue release failed'));
        return;
      }
      case 'ClaimReleased': {
        const p = (e.event as EventOf<'ClaimReleased'>).payload;
        let reason: StopReason | null = null;
        if (p.reason === 'agent_retired' || p.reason === 'member_removed') reason = 'agent_retired';
        else if (p.reason === 'manual') {
          const card = await one(ctx.pool, 'SELECT status FROM cards WHERE id=$1', [p.cardId]);
          reason = card?.status === 'cancelled' ? 'card_cancelled' : 'manager';
        }
        if (!reason) return;
        const open = await rows(
          ctx.pool,
          `SELECT id, workstation_id FROM shifts WHERE card_id=$1 AND agent_id=$2 AND status <> 'ended'`,
          [p.cardId, p.agentId],
        );
        for (const s of open) this.stopShift(s.workstation_id, s.id, reason);
        return;
      }
      case 'ProjectGraphIndexed':
      case 'ProjectGraphUpdated':
      case 'OrgGraphLinkAsserted':
      case 'OrgGraphLinkRetracted':
      case 'ProjectArchived':
      case 'ProjectRestored': {
        // The organization graph is rebuilt from the project graphs and the Owner's links (design section 8).
        const orgId = (e.event.payload as { orgId?: string }).orgId ?? e.scope?.orgId;
        if (orgId)
          await dispatchOrgGraph(ctx, orgId).catch((err) =>
            ctx.log.warn({ err }, 'could not queue the organization graph build'),
          );
        return;
      }
      case 'CardFinalized': {
        // A merge landed: bring the project's code graph to the merge commit (workstation-side, docs/design/project-graphs.md 6).
        const p = (e.event as EventOf<'CardFinalized'>).payload;
        if (p.resultRef.mergeCommit) {
          await onMergeLanded(ctx, p.cardId, p.resultRef.mergeCommit).catch((err) =>
            ctx.log.warn({ err }, 'could not queue the project graph update'),
          );
          // Delivery recipes: an `after_merge` environment deploys once the burst of merges settles.
          await queueMergeTrigger(ctx, p.cardId, p.resultRef.mergeCommit).catch((err) =>
            ctx.log.warn({ err }, 'could not queue the deploy trigger'),
          );
          // A deploy on request held by the CI gate: the new tip is checked once the burst settles.
          await queueCiRecheck(ctx, p.cardId).catch((err) =>
            ctx.log.warn({ err }, 'could not queue the CI re-check'),
          );
        }
        return;
      }
      case 'AgentRetired': {
        const p = (e.event as EventOf<'AgentRetired'>).payload;
        const a = await one(ctx.pool, 'SELECT workstation_id FROM agents WHERE id=$1', [p.agentId]);
        if (a?.workstation_id) await this.deliverPending(a.workstation_id);
        return;
      }
      case 'AgentReset': {
        // A reset DevOps engineer drops whatever it is doing; the request goes back to the queue.
        const p = (e.event as EventOf<'AgentReset'>).payload;
        const open = await rows(
          ctx.pool,
          `SELECT id, workstation_id FROM shifts WHERE agent_id=$1 AND status <> 'ended'`,
          [p.agentId],
        );
        for (const s of open) this.stopShift(s.workstation_id, s.id, 'agent_retired');
        const a = await one(ctx.pool, 'SELECT workstation_id FROM agents WHERE id=$1', [p.agentId]);
        if (a?.workstation_id) await this.deliverPending(a.workstation_id);
        return;
      }
      case 'VaultRegistered':
      case 'VaultUpdated': {
        const v = await one(ctx.pool, 'SELECT org_id, project_id FROM vaults WHERE id=$1', [
          (e.event.payload as { vaultId: string }).vaultId,
        ]);
        if (v) await refreshVaultConfig(ctx, await vaultAudience(ctx.pool, v as never));
        if (v?.project_id) await seedProjectGraphsOfProject(ctx, v.project_id).catch(() => undefined);
        return;
      }
      case 'ProjectShareAccepted':
      case 'ProjectMemberRemoved': {
        const userId = (e.event.payload as { userId: string }).userId;
        await refreshVaultConfig(ctx, [userId]);
        // Repo matching follows membership: a runner that is already connected re-matches what it reported
        // (joining makes the project's repos visible to it, leaving removes them).
        for (const conn of ctx.services.runners.all()) {
          if (conn.userId !== userId) continue;
          await this.handlers.matchRepos(conn);
          await enqueueRunnerCommand(ctx.pool, conn.workstationId, 'repos.rescan', {});
          await this.deliverPending(conn.workstationId);
        }
        return;
      }
      case 'ProjectRepoAdded':
      case 'ProjectRepoRemoved': {
        const projectId = (e.event.payload as { projectId: string }).projectId;
        const members = await rows<{ user_id: string }>(
          ctx.pool,
          `SELECT user_id FROM project_members WHERE project_id=$1 AND status='active'`,
          [projectId],
        );
        for (const conn of ctx.services.runners.all()) {
          if (!members.some((m) => m.user_id === conn.userId)) continue;
          await this.handlers.matchRepos(conn);
          await enqueueRunnerCommand(ctx.pool, conn.workstationId, 'repos.rescan', {});
          await this.deliverPending(conn.workstationId);
        }
        return;
      }
      default:
    }
  }

  async stop(): Promise<void> {
    this.closing = true;
    this.unsubscribe?.();
    for (const p of this.pings) clearInterval(p);
    for (const c of this.ctx.services.runners.all()) {
      try {
        c.socket.close(1001, 'server shutting down');
      } catch {
        // ignore
      }
    }
  }
}
