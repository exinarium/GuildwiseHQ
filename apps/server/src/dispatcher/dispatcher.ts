import { UNLIMITED_SHIFTS } from '@aom/shared';
import pg from 'pg';
import { bootstrapPass } from '../bootstrap/pass.ts';
import { toolHoldPass } from '../bootstrap/tool-holds.ts';
import { ceoPass } from '../ceo/pass.ts';
import { sweepCeoReviews } from '../ceo/review.ts';
import { withCommitAs } from '../commands/commit-as.ts';
import { rebuildRetryPass, stackCancelledPass } from '../commands/dependency-decisions.ts';
import { blockedRoles } from '../commands/runner-telemetry.ts';
import { stackPass } from '../commands/stack.ts';
import { suiteJobPass } from '../commands/suite-jobs.ts';
import { testEnvironmentPass } from '../commands/test-environments.ts';
import { consultChainPass } from '../consultations/chain.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { DISPATCH_LOCK_ID } from '../db/tx.ts';
import { deliveryPass } from '../delivery/triggers.ts';
import type { StoredEvent } from '../eventstore/types.ts';
import { platformPass } from '../platform-team/detectors.ts';
import { orgCapPaused, type ProviderCapState } from '../provider-keys/caps.ts';
import { setupAttentionPass } from '../push/notifier.ts';
import { releasePrepTaskPass } from '../release/docs-prep-tasks.ts';
import { buildShiftStart } from '../runner-gateway/brief.ts';
import { dispatchShiftLimit, freshReportedShifts, takesSlotSql } from '../runner-gateway/shift-limit.ts';
import { sendShiftStartMessage } from '../runner-gateway/shift-start.ts';
import { delegationSpecFor } from '../sessions/delegate-grants.ts';
import { playbookGrantKeys } from '../sessions/playbooks.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow, shiftRouteOf } from '../workstations/model-route.ts';
import { accountForAgent, loadProjectAccounts, runtimeUsable, accountScope as scopeOf } from './accounts.ts';
import { baTaskPass } from './ba-tasks.ts';
import { testingPass } from './bottleneck.ts';
import {
  agentView,
  candidateCards,
  isCandidate,
  ONLINE_WINDOW_MS,
  previousBuilderSql,
} from './candidates.ts';
import { type ClaimResult, claim } from './claim.ts';
import { consultationPass } from './consultations.ts';
import { devopsPass } from './devops.ts';
import { EndpointLoad } from './endpoint-load.ts';
import { orderGatePass } from './order-gate.ts';
import { phasePass } from './phases.ts';
import { blockedQuestionPass, questionPass } from './questions.ts';
import { regressionLoopPass } from './regression-loop.ts';
import { staffingPass } from './staffing.ts';
import { reservedPass } from './waiting-work.ts';

/** Events that make a dispatch pass worthwhile (docs/ARCHITECTURE.md section 9.1). */
const TRIGGER_TYPES = new Set([
  'CardSpecified',
  'CardCreated',
  'ClaimReleased',
  'ShiftEnded',
  'DevOpsWorkResumed',
  'ReviewRequested',
  'ChangesRequested',
  'ReviewApproved',
  'TestPassed',
  'TestFailed',
  'TestDeployReviewLapsed',
  'StageCompleted',
  'ChildCardResolved',
  'TestReworkRequested',
  'QuestionRaised',
  'QuestionEscalated',
  'QuestionAnswered',
  'DeskItemResolved',
  'AgentHired',
  'AgentResumed',
  'CeoEnabled',
  'CeoResumed',
  'AgentChanged',
  'AgentRehomed',
  'AgentPermissionsRebased',
  'WorkstationConnected',
  'WorkstationRuntimesChanged',
  'ScheduleFired',
  'OrgStatusChanged',
  'OrgMemberAdded',
  'RebaseConflict',
  'InternalRefInHistory',
  'RequirementGapKeptOpen',
  'DependencyRecheckDue',
  'CardRestacked',
  'CardRestackFailed',
  'DependencyDecisionTaken',
  'DependencyDecisionSuperseded',
  'CardBranchRebuilt',
  'DependencyDecisionReopened',
  'CardMovedByManager',
  'CardReopened',
  'CardFinalized',
  'QaOpened',
  'QaSentBack',
  'DevOpsRequested',
  'DevOpsRequestRequeued',
  'DevOpsRequestReopened',
  'DevOpsApprovalResolved',
  'DevOpsRequestCompleted',
  'FinalizeFailed',
  'TestEnvironmentReady',
  'CardCancelled',
  'CardPhaseChanged',
  'CardMergeVerified',
  'PhaseConfirmed',
  'PhaseReopened',
  'PhaseFollowupsApproved',
  'PhaseFollowupBriefed',
  'PhaseFollowupFinished',
  'BaTaskQueued',
  'BaTaskItemsAdded',
  'BaTaskCompleted',
  'BaTaskRequeued',
  'FullSuitePassed',
  'FullSuiteFailed',
  'ProjectRegressionLoopSet',
]);

const REJECT_COOLDOWN_MS = 30_000;
const LATE_SCHEDULED_MS = 30_000;
const MAX_CONSECUTIVE_PASSES = 20;

/** An agent the dispatcher may offer work: its row, capabilities, active shifts, and whether its organization's key cap is reached. */
interface FreeAgent {
  row: Row;
  caps: string[];
  active: number;
  /** The organization's monthly cap for the provider the agent's model spends is reached (S-A: decides per account). */
  capped: boolean;
}

export class Dispatcher {
  private lockClient: pg.Client | null = null;
  private hasLock = false;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private stopped = false;
  /** Event/timer-driven passes (production). Off, a pass runs only when `run()` is called: tests drive it by hand. */
  private auto = false;
  /** agentId -> epoch ms until which the agent is skipped (after a runner rejection). */
  readonly cooldown = new Map<string, number>();
  /** cardId -> the agent that should take the card again right after a "stop, keep the card with this agent". */
  readonly preferred = new Map<string, { agentId: string; until: number }>();

  constructor(private readonly ctx: Ctx) {}

  /** Turns on the debounced passes `trigger()` asks for (the background mode of `start()`, or a test that wants them). */
  enableAuto(): void {
    this.auto = true;
  }

  /** The card goes to this agent first when it is queued again (for two minutes). */
  prefer(cardId: string, agentId: string): void {
    this.preferred.set(cardId, { agentId, until: this.ctx.clock.now().getTime() + 120_000 });
  }

  start(): void {
    this.auto = true;
    this.unsubscribe = this.ctx.store.subscribe((e: StoredEvent) => {
      if (TRIGGER_TYPES.has(e.event.type)) this.trigger();
    });
    this.timer = setInterval(() => this.trigger(), 10_000);
    this.timer.unref();
  }

  trigger(): void {
    if (!this.auto || this.stopped || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.run().catch((err) => this.ctx.log.error({ err }, 'dispatch failed'));
    }, 250);
    this.debounce.unref();
  }

  /** Passes are serialized in-process. Repeats while claims keep being made (up to 20). */
  run(): Promise<ClaimResult[]> {
    const next = this.chain.then(async () => {
      const all: ClaimResult[] = [];
      for (let i = 0; i < MAX_CONSECUTIVE_PASSES; i++) {
        const made = await this.pass();
        all.push(...made);
        if (made.length === 0) break;
      }
      return all;
    });
    this.chain = next.catch(() => {});
    return next;
  }

  /** A single pass (tests use this for deterministic ordering assertions). */
  runPass(): Promise<ClaimResult[]> {
    const next = this.chain.then(() => this.pass());
    this.chain = next.catch(() => {});
    return next;
  }

  private async ensureLock(): Promise<boolean> {
    if (this.hasLock && this.lockClient) return true;
    if (!this.lockClient) {
      const c = new pg.Client({ connectionString: this.ctx.config.databaseUrl });
      // Postgres releases a session lock when its session ends: reconnect and try for the lock again on the next pass.
      c.on('error', (err) => {
        this.ctx.log.warn({ err }, 'dispatcher lock connection lost: it reconnects on the next pass');
        if (this.lockClient === c) {
          this.lockClient = null;
          this.hasLock = false;
        }
        c.end().catch(() => {});
      });
      await c.connect();
      this.lockClient = c;
    }
    const r = await this.lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [
      DISPATCH_LOCK_ID,
    ]);
    this.hasLock = r.rows[0]?.ok === true;
    return this.hasLock;
  }

  private async freeAgents(): Promise<Array<FreeAgent>> {
    const now = this.ctx.clock.now();
    const onlineSince = new Date(now.getTime() - ONLINE_WINDOW_MS);
    const list = await rows(
      this.ctx.pool,
      `SELECT a.*, ws.runtimes, ws.user_id AS ws_user_id, ws.share_accounts, ws.model_override AS ws_model_override,
              (SELECT count(*)::int FROM cards c WHERE c.claimed_by_agent_id = a.id AND c.claim_id IS NOT NULL) AS active
         FROM agents a JOIN workstations ws ON ws.id = a.workstation_id
                 JOIN users wu ON wu.id = ws.user_id AND wu.status = 'active'
        WHERE a.status='active' AND a.paused_at IS NULL AND a.role_key <> 'ceo' AND NOT a.is_devops AND ws.status='active' AND ws.connected AND ws.last_seen_at > $1
          AND ${wsServesOrgSql('ws', 'a.org_id')}
        ORDER BY a.last_shift_ended_at NULLS FIRST, a.hired_at, a.id`,
      [onlineSince],
    );
    // A card back at a build stage goes to the builder who worked it last: free previous builders pick before the others.
    const previousBuilders = new Set(
      (
        await rows<{ id: string | null }>(
          this.ctx.pool,
          `SELECT DISTINCT ${previousBuilderSql('c')} AS id
             FROM cards c JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
            WHERE c.status='queued' AND c.claim_id IS NULL AND st.claim_role = 'builder'`,
        )
      )
        .map((r) => r.id)
        .filter((id): id is string => !!id),
    );
    list.sort((x, y) => Number(previousBuilders.has(y.id)) - Number(previousBuilders.has(x.id)));
    // Roles whose smoke test failed on a workstation get no work there (runner 0.1.24, role.smoke).
    const blocked = await blockedRoles(this.ctx);
    // An agent whose model would spend the organization's key of a provider whose monthly cap is reached gets no work on that key
    // (provider_cap_reached); the cards stay queued, the agents on a workstation's own key or a subscription go on. Since accounts
    // (S-A) this is decided per card: `capped` makes the organization's key unusable for the account resolver, so a project on a
    // named account or the workstation's own key still runs.
    const capCache = new Map<string, ProviderCapState>();
    const out: FreeAgent[] = [];
    for (const own of list) {
      // While the workstation's switch is on, the gates see the switch's runtime and model, never the agent's own (GWP-462).
      const a = effectiveAgentRow(own as Row & { runtime: string; model: string });
      if (blocked.has(`${a.workstation_id}|${a.role_key}`)) continue;
      const capped = await orgCapPaused(this.ctx.pool, a as never, now, capCache);
      const rt = (
        a.runtimes as Array<{ id: string; available: boolean; capabilities: string[]; auth?: string }>
      ).find((r) => r.id === a.runtime);
      // An expired login (Claude Code `/login`) or a hit model usage limit (backlog #73) pauses an account; the
      // workstation is offered work while any account of the runtime is usable (which account a card runs on is
      // decided per card: docs/design/claude-accounts.md).
      if (!rt || !runtimeUsable(a.runtimes, a.runtime, now, a.model)) continue;
      out.push({ row: a, caps: rt.capabilities, active: Number(a.active), capped });
    }
    return out;
  }

  /**
   * Agent shifts that are not finished and take a slot, per workstation (`takesShiftSlot`: chats and the CEO shift are
   * not counted, as on the runner and the Workstations page). A shift the server already ended but the workstation's
   * recent heartbeat still lists counts too: the runner holds its slot until its end-of-shift cleanup is done, and a
   * shift offered in that window is refused as busy. Paired by workstation, so a runner only makes itself look fuller.
   */
  private async shiftLoad(nowMs: number): Promise<Map<string, number>> {
    const wsIds: string[] = [];
    const shiftIds: string[] = [];
    for (const conn of this.ctx.services.runners.all())
      for (const id of freshReportedShifts(conn, nowMs)) {
        wsIds.push(conn.workstationId);
        shiftIds.push(id);
      }
    const list = await rows<{ workstation_id: string; n: number }>(
      this.ctx.pool,
      `SELECT s.workstation_id, count(*)::int AS n FROM shifts s
        WHERE ${takesSlotSql('s')}
          AND (s.status <> 'ended' OR (s.workstation_id, s.id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[])))
        GROUP BY s.workstation_id`,
      [wsIds, shiftIds],
    );
    return new Map(list.map((r) => [r.workstation_id, r.n]));
  }

  private skip(a: Row, nowMs: number): boolean {
    const until = this.cooldown.get(a.id);
    if (until && until > nowMs) return true;
    // A reconnecting runner is not dispatched to until its reconciliation finished.
    const conn = this.ctx.services.runners.get(a.workstation_id);
    return !!conn && !conn.reconciled;
  }

  private async pass(): Promise<ClaimResult[]> {
    if (this.stopped || !(await this.ensureLock())) return [];
    const nowMs = this.ctx.clock.now().getTime();
    // Phases first: the requests, cards and tasks it creates are dispatched in this same pass.
    await this.safely('phase', () => phasePass(this.ctx), undefined);
    // Build ahead: cards built on another card's branch follow that card's new head, or move onto the working branch.
    await this.safely('stack', () => stackPass(this.ctx), 0);
    await this.safely('stack-cancelled', () => stackCancelledPass(this.ctx), 0);
    // A rebuild without a cancelled dependency's commit that the runner answered busy (once the shift ends) or did not
    // answer in time is asked again.
    await this.safely('dependency-rebuild', () => rebuildRetryPass(this.ctx), 0);
    // 'Only the order' cards whose dependency landed after they were verified go back to be checked again with it.
    await this.safely('order-gate', () => orderGatePass(this.ctx), 0);
    // A tool request whose hold ended on the computer with no answer heard here: checked again and closed from evidence.
    await this.safely('tool-holds', () => toolHoldPass(this.ctx), undefined);
    await this.safely('bootstrap', () => bootstrapPass(this.ctx), undefined);
    await this.safely('setup-attention', () => setupAttentionPass(this.ctx), undefined);
    // The regression loop files its DevOps requests and reruns before the claims, so they are dispatched in this pass.
    await this.safely('regression-loop', () => regressionLoopPass(this.ctx), undefined);
    // Every suite card gets its regression suite job (the runner runs the suite, the tester reads the results).
    await this.safely('suite-jobs', () => suiteJobPass(this.ctx), undefined);
    // Small crews: design skipped without an architect, and one Desk notice per project for a step nobody can take.
    await this.safely('staffing', () => staffingPass(this.ctx), 0);
    const made: ClaimResult[] = [];
    const agents = await this.freeAgents();
    // The account each project names for the provider or runtime the agent spends (docs/design/claude-accounts.md, S-A): chosen
    // again for every claim.
    const settings = await loadProjectAccounts(this.ctx.pool);
    const at = new Date(nowMs);
    const accountOf = (row: Row, projectId: string, capped = false) =>
      accountForAgent(settings, projectId, row as never, at, capped);
    const accountScope = (row: Row, capped = false) => scopeOf(settings, row as never, at, capped);
    // Shifts each workstation runs now against the limit its owner set (backlog #76): a full workstation is not offered more.
    const load = await this.shiftLoad(nowMs);
    // What the runner reports it enforces counts too, so a runner that would turn a shift away is not offered it. A
    // runner that just answered busy is full until a heartbeat shows a free slot (or the hold runs out).
    const slotsFull = (workstationId: string): boolean => {
      const conn = this.ctx.services.runners.get(workstationId);
      if (!conn) return false;
      if (conn.busyUntil !== undefined && conn.busyUntil > nowMs) return true;
      const limit = dispatchShiftLimit(conn);
      return limit < UNLIMITED_SHIFTS && (load.get(workstationId) ?? 0) >= limit;
    };
    // Low disk: the runner starts no new shift until there is room again; the card stays queued. DevOps is exempt (the
    // runner starts DevOps shifts on a low disk too), so it gets `slotsFull` only.
    const full = (workstationId: string): boolean =>
      this.ctx.services.runners.get(workstationId)?.disk?.hold === true || slotsFull(workstationId);
    // Shifts on each local model endpoint against its limit (default 1): a single-slot server shared by several shifts thrashes its
    // prompt cache. Cloud backends map to no endpoint. A held card is simply not claimed this pass: it stays queued.
    const endpoints = await this.safely(
      'endpoint-load',
      () => EndpointLoad.load(this.ctx.pool),
      EndpointLoad.empty(),
    );
    const identOf = (row: Row, override: unknown, accountKey: string) => ({
      ...shiftRouteOf(row as never, override as { model: string; runtime?: string } | null, at),
      accountKey,
      orgId: row.org_id as string,
    });
    // The DevOps, question and BA passes respect the workstation's shift limit like the card passes do (each shift they
    // start counts, so the next pass sees it). An overflow claim takes a slot too.
    const counted = <T extends { workstationId: string }>(started: T[]): void => {
      for (const s of started) load.set(s.workstationId, (load.get(s.workstationId) ?? 0) + 1);
    };
    const cooling = (agentId: string) => (this.cooldown.get(agentId) ?? 0) > nowMs;
    // Waiting work that waited too long (a BA task, a question, a DevOps request) gets one reserved shift per
    // workstation before the cards claim the free slots (GWP-694). With nothing overdue it starts nothing.
    await this.safely(
      'reserved',
      () => reservedPass(this.ctx, cooling, full, slotsFull, endpoints, counted),
      0,
    );
    for (const [cardId, p] of [...this.preferred]) {
      if (p.until < nowMs) {
        this.preferred.delete(cardId);
        continue;
      }
      const a = agents.find((x) => x.row.id === p.agentId);
      const card = await one(this.ctx.pool, 'SELECT stage, status, model_override FROM cards WHERE id=$1', [
        cardId,
      ]);
      if (
        !a ||
        !card ||
        card.status !== 'queued' ||
        a.active >= a.row.capacity ||
        this.skip(a.row, nowMs) ||
        full(a.row.workstation_id)
      )
        continue;
      const pcard = await one(this.ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [cardId]);
      const acct = accountOf(a.row, pcard?.project_id, a.capped);
      if (!acct) continue;
      const ident = identOf(a.row, card.model_override, acct.key);
      if (endpoints.held(a.row.workstation_id, ident)) continue;
      const r = await claim(this.ctx, {
        cardId,
        agentId: a.row.id,
        expectedStage: card.stage,
        accountKey: acct.key,
      });
      this.preferred.delete(cardId);
      if (r) {
        made.push(r);
        a.active++;
        load.set(a.row.workstation_id, (load.get(a.row.workstation_id) ?? 0) + 1);
        endpoints.add(a.row.workstation_id, ident);
      }
    }
    // The previous builder of a card back at a build stage is its preferred pick (a tie-breaker, not a reservation): an
    // agent whose turn comes first skips such a card only when its previous builder is free, still has its turn ahead in
    // this same loop and will take that card first. Nothing is held across passes.
    const pending = new Set(agents.map((a) => a.row.id));
    const firstPicks = new Map<string, Promise<string | null>>();
    const offers = (a: FreeAgent) =>
      candidateCards(this.ctx.pool, agentView(a.row, a.caps), new Date(nowMs), accountScope(a.row, a.capped));
    const firstPickOf = (a: FreeAgent): Promise<string | null> => {
      let pick = firstPicks.get(a.row.id);
      if (!pick) {
        pick = (async () => {
          if (a.active >= a.row.capacity || this.skip(a.row, nowMs) || full(a.row.workstation_id))
            return null;
          const cands = await offers(a);
          return (
            cands.find((c) => {
              const acct = accountOf(a.row, c.project_id, a.capped);
              return (
                !!acct && !endpoints.held(a.row.workstation_id, identOf(a.row, c.model_override, acct.key))
              );
            })?.id ?? null
          );
        })();
        firstPicks.set(a.row.id, pick);
      }
      return pick;
    };
    const yieldsTo = async (agentId: string, c: { id: string; prev_builder_id: string | null }) => {
      const prevId = c.prev_builder_id;
      if (!prevId || prevId === agentId || !pending.has(prevId)) return false;
      const prev = agents.find((x) => x.row.id === prevId);
      return !!prev && (await firstPickOf(prev)) === c.id;
    };
    for (const agent of agents) {
      const { row, active, capped } = agent;
      pending.delete(row.id);
      if (active >= row.capacity || this.skip(row, nowMs) || full(row.workstation_id)) continue;
      const cands = await offers(agent);
      for (const c of cands) {
        const acct = accountOf(row, c.project_id, capped);
        if (!acct) continue;
        const ident = identOf(row, c.model_override, acct.key);
        if (endpoints.held(row.workstation_id, ident)) continue; // its local model endpoint is at its limit
        if (await yieldsTo(row.id, c)) continue; // its previous builder takes it later in this pass
        const r = await claim(this.ctx, {
          cardId: c.id,
          agentId: row.id,
          expectedStage: c.stage,
          accountKey: acct.key,
        });
        if (r) {
          made.push(r);
          load.set(row.workstation_id, (load.get(row.workstation_id) ?? 0) + 1);
          endpoints.add(row.workstation_id, ident);
          firstPicks.clear(); // a claim changes what the others can take (workstation load, project limits)
          break;
        }
      }
    }
    // Every sub-pass below is isolated: a throw in one is logged and the others (and `sendShiftStart` for the claims
    // already made above) still run. Without this a throw released claims that never got their `shift.start`.
    const overflow = await this.safely(
      'overflow',
      () => this.overflowPass(agents, nowMs, full, accountOf, endpoints),
      [],
    );
    counted(overflow);
    made.push(...overflow);
    counted(await this.safely('devops', () => devopsPass(this.ctx, cooling, slotsFull), []));
    await this.safely('blocked-questions', () => blockedQuestionPass(this.ctx), undefined);
    counted(await this.safely('question', () => questionPass(this.ctx, cooling, full, endpoints), []));
    counted(await this.safely('ba-task', () => baTaskPass(this.ctx, cooling, full, endpoints), []));
    counted(
      await this.safely(
        'release-prep-task',
        () => releasePrepTaskPass(this.ctx, cooling, full, endpoints),
        [],
      ),
    );
    await this.safely('ceo', () => ceoPass(this.ctx), undefined);
    // Consultations run in their own reserved capacity: never given the build limit (`full`) and never counted.
    // The chain's time limit per step: a colleague step nobody took up goes on to Ada, then the owner.
    await this.safely('consultation-chain', () => consultChainPass(this.ctx), []);
    await this.safely('consultation', () => consultationPass(this.ctx, cooling, endpoints), []);
    // Delivery: merge triggers that are due become deploy requests; deploys nobody collected expire (never throws).
    await deliveryPass(this.ctx).catch((err) => this.ctx.log.error({ err }, 'delivery pass failed'));
    // A CEO decision review the CEO never answered continues without it after the timeout.
    await sweepCeoReviews(this.ctx).catch((err) => this.ctx.log.error({ err }, 'ceo review sweep failed'));
    await this.safely('testing', () => testingPass(this.ctx), undefined);
    // Platform team: bug intake from the detectors, pauses of fixed bugs end, grants expire, fix stop-loss.
    await this.safely('platform', () => platformPass(this.ctx), undefined);
    // Test environments for cards waiting at an environment stage (the tester can claim them once healthy).
    await this.safely('test-environment', () => testEnvironmentPass(this.ctx), undefined);
    for (const r of made) await this.sendShiftStart(r);
    return made;
  }

  /** Runs one sub-pass; a throw is logged (as `deliveryPass` already is) and `fallback` stands in for its result. */
  private async safely<T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.ctx.log.error({ err, pass: name }, `${name} pass failed`);
      return fallback;
    }
  }

  /** Spec rule 1: a late scheduled card with no free agent gets one extra shift at a time per organization. */
  private async overflowPass(
    agents: FreeAgent[],
    nowMs: number,
    full: (workstationId: string) => boolean = () => false,
    accountOf: (row: Row, projectId: string, capped?: boolean) => { key: string } | null = () => ({
      key: 'main',
    }),
    endpoints: EndpointLoad = EndpointLoad.empty(),
  ): Promise<ClaimResult[]> {
    const late = await rows(
      this.ctx.pool,
      `SELECT id, org_id, stage, project_id, model_override FROM cards WHERE status='queued' AND scheduled AND claim_id IS NULL AND queued_at < $1
        ORDER BY queued_at, created_at, number`,
      [new Date(nowMs - LATE_SCHEDULED_MS)],
    );
    const made: ClaimResult[] = [];
    for (const card of late) {
      const busy = await rows(
        this.ctx.pool,
        'SELECT 1 FROM cards WHERE org_id=$1 AND claim_overflow AND claim_id IS NOT NULL LIMIT 1',
        [card.org_id],
      );
      if (busy.length || made.some((m) => m.cardId === card.id)) continue;
      const atCapacity = agents
        .filter(
          (a) =>
            a.row.org_id === card.org_id &&
            a.active >= a.row.capacity &&
            !this.skip(a.row, nowMs) &&
            !full(a.row.workstation_id),
        )
        .sort((x, y) => x.active - y.active);
      for (const a of atCapacity) {
        if (!(await isCandidate(this.ctx.pool, agentView(a.row, a.caps), card.id, new Date(nowMs)))) continue;
        const acct = accountOf(a.row, card.project_id, a.capped);
        if (!acct) continue;
        const ident = {
          ...shiftRouteOf(a.row as never, card.model_override, new Date(nowMs)),
          accountKey: acct.key,
          orgId: a.row.org_id as string,
        };
        if (endpoints.held(a.row.workstation_id, ident)) continue;
        const r = await claim(this.ctx, {
          cardId: card.id,
          agentId: a.row.id,
          expectedStage: card.stage,
          accountKey: acct.key,
          overflow: true,
        });
        if (r) {
          made.push(r);
          endpoints.add(a.row.workstation_id, ident);
          break;
        }
      }
    }
    return made;
  }

  async sendShiftStart(c: ClaimResult): Promise<boolean> {
    const built = await buildShiftStart(this.ctx, c);
    if (!built) return false;
    const withCommit = await withCommitAs(this.ctx, built, c.workstationId);
    const playbookGrants = await playbookGrantKeys(this.ctx.pool, withCommit.agent.agentId);
    // R3b: delegation is off unless the agent was granted targets (never for the CEO or the DevOps engineer)
    const delegation =
      withCommit.agent.isDevops || withCommit.agent.roleKey === 'ceo'
        ? undefined
        : await delegationSpecFor(this.ctx.pool, 'agent', withCommit.agent.agentId);
    const payload = {
      ...withCommit,
      ...(playbookGrants.length ? { playbookGrants } : {}),
      ...(delegation ? { delegation } : {}),
    };
    const sent = await sendShiftStartMessage(this.ctx, c.workstationId, payload, this.ctx.clock.now());
    if (!sent)
      this.ctx.log.warn(
        { shiftId: c.shiftId, workstationId: c.workstationId },
        'runner offline: shift.start not sent',
      );
    return sent;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.unsubscribe?.();
    await this.chain.catch(() => {});
    if (this.lockClient) {
      try {
        await this.lockClient.end();
      } catch {
        // ignore
      }
    }
  }
}
