import { randomUUID } from 'node:crypto';
import {
  BA_TASK_MAX_ATTEMPTS,
  BA_TASK_MAX_SHIFT_MINUTES,
  BA_TASK_STALL_MS,
  BATCH_MAX_IN_FLIGHT,
  MAIN_ACCOUNT,
  MIN_RUNNER_FOR_NEEDS_SPLIT,
  MIN_RUNNER_FOR_REPO_SCOPING,
  runnerAtLeast,
  streamId,
} from '@aom/shared';
import { endBaTaskShift, runBaTaskFallback } from '../commands/ba-tasks.ts';
import { needsRepoScoping } from '../commands/card-repo.ts';
import { withCommitAs } from '../commands/commit-as.ts';
import { projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { scopingPlan } from '../commands/spec-card.ts';
import { vaultForProject } from '../commands/vaults.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { agentCapBlocked, type ProviderCapState } from '../provider-keys/caps.ts';
import { prepRunEnded } from '../release/docs-prep-changelog.ts';
import { buildBaTaskShiftStart } from '../runner-gateway/ba-task-brief.ts';
import { sendShiftStartMessage } from '../runner-gateway/shift-start.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { accountForAgent, loadProjectAccounts } from './accounts.ts';
import { BA_TASK_AGENT_FROM, baTaskAgentEligibleSql } from './ba-agent-sql.ts';
import { type EndpointGate, NO_ENDPOINT_GATE } from './endpoint-load.ts';
import { projectHeldSql } from './project-hold.ts';
import type { WaitingWorkOpts } from './waiting-work.ts';

const ONLINE_WINDOW_MS = 45_000;
const OVERRUN_SLACK_MS = 10 * 60_000;

export interface BaTaskDispatch {
  taskId: string;
  shiftId: string;
  agentId: string;
  workstationId: string;
}

/**
 * BA background queue (docs/design/phases.md A5.5), the structure of `questionPass`: queued `ba_tasks` oldest first, one
 * `ba_task` shift at a time per BA agent, outside card capacity (a BA in a Finalize shift can still take one). The
 * intake's BA is preferred, else the least recently busy BA of the organization that is online. A task waits while a BA
 * can work, however long the queue is: a BA that is busy with other tasks is not a missing BA. A task is done by the
 * server from a template only when no BA can work (none hired at once; all paused or offline for BA_TASK_STALL_MS,
 * measured from when the last of them became unable to work), or after two failed attempts. No agent ever blocks, and
 * the manager is never left uninformed.
 */
/** Closes a task that is still queued as cancelled, with the reason. */
async function cancelQueued(ctx: Ctx, t: Row, note: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const cur = await one(tx, `SELECT 1 FROM ba_tasks WHERE id=$1 AND status='queued' FOR UPDATE`, [t.id]);
    if (!cur) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.baTask(t.id),
          event: { type: 'BaTaskCompleted', payload: { taskId: t.id, status: 'cancelled', note } },
          actor: SYSTEM_ACTOR,
          scope: t.project_id
            ? projectScope(t.org_id, t.project_id)
            : { orgId: t.org_id, projectId: null, audience: 'org' },
        },
      ],
      { tx },
    );
  });
}

export async function baTaskPass(
  ctx: Ctx,
  skipAgent: (agentId: string) => boolean = () => false,
  /** The workstation already runs as many shifts as its owner allows (backlog #76): nothing more is offered to it. */
  workstationFull: (workstationId: string) => boolean = () => false,
  /** The local model endpoint limit (default: never held). */
  endpoints: EndpointGate = NO_ENDPOINT_GATE,
  /** Only these tasks, as the reserved shift (`reservedPass`); the normal pass takes every queued task. */
  opts: WaitingWorkOpts = {},
): Promise<BaTaskDispatch[]> {
  const now = ctx.clock.now();
  const only = opts.only ?? [];
  // The normal pass (run in the same dispatcher pass) ends stale shifts and records why a task waits.
  const normal = only.length === 0;
  if (normal) await endStaleShifts(ctx, now);
  const onlineSince = new Date(now.getTime() - ONLINE_WINDOW_MS);
  const queued = await rows(
    ctx.pool,
    `SELECT t.* FROM ba_tasks t JOIN projects p ON p.id = t.project_id AND p.status = 'active'
       JOIN organizations po ON po.id = p.org_id AND po.status IN ('trial','active')
      WHERE t.status = 'queued' AND NOT ${projectHeldSql('p', '$1')}
        AND (cardinality($2::uuid[]) = 0 OR t.id = ANY($2::uuid[]))
      ORDER BY (t.kind = 'batch_intake'), t.created_at,
               (SELECT i.position FROM intake_batch_items i WHERE i.id = t.batch_item_id) NULLS LAST, t.id`,
    [now, only],
  );
  const started: BaTaskDispatch[] = [];
  const capCache = new Map<string, ProviderCapState>();
  const busy = new Set<string>();
  for (const t of queued) {
    // Batch intake: at most BATCH_MAX_IN_FLIGHT items of one batch are with a BA at once. Batch work also queues behind
    // all other BA tasks (see the ORDER BY), so normal BA work still flows.
    if (t.batch_id) {
      const running = await one(
        ctx.pool,
        `SELECT count(*)::int AS n FROM ba_tasks WHERE batch_id=$1 AND status='running'`,
        [t.batch_id],
      );
      if ((running?.n ?? 0) >= BATCH_MAX_IN_FLIGHT) continue;
    }
    // A `spec_card` task for a card that was cancelled (or deleted) while it waited is dropped, never dispatched.
    if (t.kind === 'spec_card') {
      const card = t.card_id
        ? await one(ctx.pool, 'SELECT status FROM cards WHERE id=$1', [t.card_id])
        : undefined;
      if (!card || card.status === 'cancelled') {
        await cancelQueued(ctx, t, 'the card was cancelled before the task started');
        continue;
      }
    }
    // A retired `release_changelog` task of a release prep run that has ended is closed, never dispatched or given to
    // the fallback. A task of a running run goes on as before.
    if (t.kind === 'release_changelog' && t.prep_run_id) {
      const why = await prepRunEnded(ctx.pool, t.prep_run_id);
      if (why) {
        await cancelQueued(ctx, t, why);
        continue;
      }
    }
    // Repository scoping (a `spec_card` task for a card with no repository in a project with several): the BA, or an
    // architect when the graph or the vault cannot serve the BA (or none is hired). Derived from the card, as at the brief.
    let scoping: Awaited<ReturnType<typeof scopingPlan>> = null;
    let needsSplit = false;
    if (t.kind === 'spec_card' && t.card_id) {
      const sc = await one(ctx.pool, 'SELECT * FROM cards WHERE id=$1', [t.card_id]);
      if (sc && (await needsRepoScoping(ctx.pool, sc))) scoping = await scopingPlan(ctx, ctx.pool, sc);
      needsSplit = (sc?.needs_split as { state?: string } | null)?.state === 'with_ba';
    }
    const scopingRole = scoping?.role ?? null;
    const bas = await rows(
      ctx.pool,
      `SELECT a.*, ws.id AS ws_id, ws.user_id AS ws_user_id, ws.share_accounts, ws.runner_version, ws.runtimes, ws.model_override AS ws_model_override, ws.connected, ws.last_seen_at
         FROM ${BA_TASK_AGENT_FROM}
        WHERE a.role_key = $5 AND ${baTaskAgentEligibleSql({ org: '$1', project: '$2', orgLevel: '$4', includePaused: true })}
        ORDER BY (a.id = $3::uuid) DESC,
                 (SELECT count(*) FROM workstation_repos wr JOIN project_repos pr ON pr.id = wr.project_repo_id
                   WHERE wr.workstation_id = ws.id AND pr.project_id = $2::uuid AND pr.removed_at IS NULL
                     AND $6::boolean) DESC,
                 a.last_shift_ended_at NULLS FIRST, a.hired_at, a.id`,
      [
        t.org_id,
        t.project_id,
        t.preferred_agent_id,
        t.org_level === true,
        scopingRole ?? 'ba',
        scopingRole !== null,
      ],
    );
    // No BA hired (a batch: every BA paused as well; a batch never waits on a clock), or two failed attempts: the server
    // does the task at once. Paused BAs are in `bas` now, so they count as hired and are waited for below.
    const batch = t.kind === 'batch_intake';
    if ((batch ? bas.every((b) => b.paused_at) : bas.length === 0) || t.attempts >= BA_TASK_MAX_ATTEMPTS) {
      await withAppendTx(ctx.pool, async (tx) => {
        const cur = await one(tx, `SELECT * FROM ba_tasks WHERE id=$1 AND status='queued' FOR UPDATE`, [
          t.id,
        ]);
        if (cur) await runBaTaskFallback(ctx, tx, cur);
      });
      continue;
    }
    // Claude account: a task about one ticket runs on its project's account; a task without a card uses main.
    let accounts: Awaited<ReturnType<typeof loadProjectAccounts>> | undefined;
    let accountProject: string | null = null;
    if (t.card_id) {
      accountProject = await cardProject(ctx, t.card_id, t.project_id);
      accounts = await loadProjectAccounts(ctx.pool, [accountProject]);
    }
    // Whether some BA could work this task now (a busy one counts): decides the fallback below.
    let anyCanWork = false;
    // BAs that could work it, and those of them held back only by a workstation at its shift limit.
    let capable = 0;
    let heldByLimit = 0;
    let dispatched = false;
    for (const own of bas) {
      const a = effectiveAgentRow(own as typeof own & { runtime: string; model: string });
      const account = accountForAgent(accounts, accountProject, a as never, now);
      // Cannot work now: paused, its computer offline, or no usable account. The fallback wait runs while none can work.
      const online = a.connected && a.last_seen_at && new Date(a.last_seen_at) > onlineSince;
      if (a.paused_at || !online || account === null) continue;
      // The agent's model would spend the organization's key of a provider whose monthly cap is reached.
      if (await agentCapBlocked(ctx.pool, a as never, now, capCache, account?.key)) continue;
      // The needs-split prompt is rendered on the runner too: an older runner would brief a plain specify task.
      if (needsSplit && !runnerAtLeast(a.runner_version, MIN_RUNNER_FOR_NEEDS_SPLIT)) continue;
      if (scopingRole !== null) {
        // The prompt of a scoping task is rendered on the runner: an older runner would not know the mode.
        if (!runnerAtLeast(a.runner_version, MIN_RUNNER_FOR_REPO_SCOPING)) continue;
        // The BA works from the project vault: a workstation whose user cannot reach it is no use.
        if (scoping?.vaultRequired && !(await vaultForProject(ctx.pool, t.project_id, a.ws_user_id)))
          continue;
      }
      anyCanWork = true;
      capable++;
      // Busy now, so the task waits for it: it has the task of this pass already, it works another task, it was
      // refused a shift lately, its computer is at its shift limit, or the runner is not ready yet.
      if (busy.has(a.id) || skipAgent(a.id)) continue;
      if (workstationFull(a.ws_id)) {
        heldByLimit++;
        continue;
      }
      const ident = { runtime: a.runtime, model: a.model, accountKey: account?.key ?? null, orgId: t.org_id };
      if (endpoints.held(a.ws_id, ident)) continue;
      const conn = ctx.services.runners.get(a.ws_id);
      if (!conn || !conn.reconciled) continue;
      const shiftId = randomUUID();
      const ok = await withAppendTx(ctx.pool, async (tx) => {
        const task = await one(tx, `SELECT * FROM ba_tasks WHERE id=$1 AND status='queued' FOR UPDATE`, [
          t.id,
        ]);
        if (!task) return false;
        const open = await one(
          tx,
          `SELECT 1 FROM shifts WHERE agent_id=$1 AND kind='ba_task' AND status <> 'ended' LIMIT 1`,
          [a.id],
        );
        if (open) return false;
        await ctx.store.append(
          [
            {
              streamId: streamId.baTask(t.id),
              event: {
                type: 'BaTaskDispatched',
                payload: {
                  taskId: t.id,
                  shiftId,
                  agentId: a.id,
                  workstationId: a.ws_id,
                  ...(account && account.key !== MAIN_ACCOUNT ? { accountKey: account.key } : {}),
                  ...(opts.reserved ? { reserved: true } : {}),
                },
              },
              actor: SYSTEM_ACTOR,
              scope: t.project_id
                ? projectScope(t.org_id, t.project_id)
                : { orgId: t.org_id, projectId: null, audience: 'org' },
            },
          ],
          { tx },
        );
        return true;
      });
      busy.add(a.id);
      if (!ok) continue;
      dispatched = true;
      started.push({ taskId: t.id, shiftId, agentId: a.id, workstationId: a.ws_id });
      endpoints.add(a.ws_id, ident);
      const built = await buildBaTaskShiftStart(ctx, t.id, shiftId);
      if (built)
        await sendShiftStartMessage(ctx, a.ws_id, await withCommitAs(ctx, built, a.ws_id), ctx.clock.now());
      break;
    }
    // No BA can work the task (all paused, offline or without a usable account): after the wait the server does it.
    // A task behind a busy BA is not reached here, so it stays queued however long the queue is.
    if (
      !anyCanWork &&
      !batch &&
      now.getTime() - noBaSince(t, bas, onlineSince).getTime() > BA_TASK_STALL_MS
    ) {
      await withAppendTx(ctx.pool, async (tx) => {
        const cur = await one(tx, `SELECT * FROM ba_tasks WHERE id=$1 AND status='queued' FOR UPDATE`, [
          t.id,
        ]);
        if (cur) await runBaTaskFallback(ctx, tx, cur);
      });
      continue;
    }
    // Why it waits: every BA that could work it is on a workstation at its shift limit. Recorded only on a change.
    if (normal && !dispatched) {
      const reason = capable > 0 && heldByLimit === capable ? 'shift_limit' : null;
      if ((t.wait_reason ?? null) !== reason) await recordWait(ctx, t, reason);
    }
  }
  return started;
}

async function recordWait(ctx: Ctx, t: Row, reason: 'shift_limit' | null): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const cur = await one(tx, `SELECT wait_reason FROM ba_tasks WHERE id=$1 AND status='queued' FOR UPDATE`, [
      t.id,
    ]);
    if (!cur || (cur.wait_reason ?? null) === reason) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.baTask(t.id),
          event: { type: 'BaTaskWaiting', payload: { taskId: t.id, reason } },
          actor: SYSTEM_ACTOR,
          scope: t.project_id
            ? projectScope(t.org_id, t.project_id)
            : { orgId: t.org_id, projectId: null, audience: 'org' },
        },
      ],
      { tx },
    );
  });
}

/**
 * When no BA could work the task last became unable to: the task's own queueing, or the latest moment of a paused BA's
 * pause or of an offline BA's last sighting. Derived from rows the dispatcher already reads, so nothing is stored and a
 * projection rebuild gives the same answer.
 */
function noBaSince(t: Row, bas: Row[], onlineSince: Date): Date {
  let since = new Date(t.updated_at);
  for (const a of bas) {
    const at: Date[] = [];
    if (a.paused_at) at.push(new Date(a.paused_at));
    if (a.last_seen_at && (!a.connected || new Date(a.last_seen_at) <= onlineSince))
      at.push(new Date(a.last_seen_at));
    for (const d of at) if (d > since) since = d;
  }
  return since;
}

/** The project of the ticket a BA task is about (the task's own project when the card is gone). */
async function cardProject(ctx: Ctx, cardId: string, fallback: string): Promise<string> {
  const c = await one(ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [cardId]);
  return c?.project_id ?? fallback;
}

/** BA task shifts the runner never reported on (a lost connection) end after their maximum duration plus slack. */
async function endStaleShifts(ctx: Ctx, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - BA_TASK_MAX_SHIFT_MINUTES * 60_000 - OVERRUN_SLACK_MS);
  const stale = await rows(
    ctx.pool,
    `SELECT id FROM shifts WHERE kind='ba_task' AND status <> 'ended' AND started_at < $1`,
    [cutoff],
  );
  for (const s of stale) {
    await withAppendTx(ctx.pool, async (tx) => {
      const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
      if (shift) await ctx.store.append(await endBaTaskShift(tx, shift, 'lost'), { tx });
    });
  }
}
