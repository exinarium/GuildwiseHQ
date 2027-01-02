import { randomUUID } from 'node:crypto';
import { DESK_SUBKIND, streamId, TESTER_BOTTLENECK_MINUTES } from '@aom/shared';
import { cardMessage, orgScope, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';

const ONLINE_WINDOW_MS = 45_000;

/** Work the dispatcher does after claiming (docs/ARCHITECTURE.md section 9.5): unpark tester cards, bottleneck alert. */
export async function testingPass(ctx: Ctx): Promise<void> {
  try {
    await unparkPass(ctx);
    await conflictNoticePass(ctx);
    await testGapResultPass(ctx);
    await testerBottleneckCheck(ctx);
  } catch (err) {
    ctx.log.error({ err }, 'testing pass failed');
  }
}

/**
 * A card's "DevOps is resolving a conflict" notice closes once the card has no open conflict request any more, at
 * every involvement level and whatever ended it (done, failed, cancelled, retired, timed out). Repository conflict
 * notices have no card and are left to hygiene. Idempotent (row lock, `status='open'`).
 */
export async function conflictNoticePass(ctx: Ctx): Promise<number> {
  const OPEN_CONFLICT = `EXISTS (SELECT 1 FROM devops_requests r WHERE r.card_id = d.card_id AND r.origin='conflict'
                                 AND r.status IN ('queued','running','needs_approval'))`;
  const ended = await rows(
    ctx.pool,
    `SELECT d.id, d.org_id, d.project_id FROM desk_items d
      WHERE d.status='open' AND d.subkind=$1 AND d.card_id IS NOT NULL AND NOT ${OPEN_CONFLICT}`,
    [DESK_SUBKIND.conflictAttempt],
  );
  let closed = 0;
  for (const d of ended) {
    await withAppendTx(ctx.pool, async (tx) => {
      const cur = await tx.query(
        `SELECT 1 FROM desk_items d WHERE d.id=$1 AND d.status='open' AND NOT ${OPEN_CONFLICT} FOR UPDATE`,
        [d.id],
      );
      if (cur.rowCount === 0) return;
      await ctx.store.append(
        [
          {
            streamId: streamId.desk(d.id),
            event: {
              type: 'DeskItemResolved',
              payload: {
                deskItemId: d.id,
                resolution: 'acknowledged',
                note: 'The DevOps conflict attempt ended.',
                by: { kind: 'system' },
              },
            },
            actor: SYSTEM_ACTOR,
            scope: d.project_id ? projectScope(d.org_id, d.project_id) : orgScope(d.org_id),
          },
        ],
        { tx },
      );
      closed++;
    });
  }
  return closed;
}

/**
 * The DevOps request of a builder's test gap completed: post the result on the card thread and mark the gap. The card's
 * stage, status and claim do not change, whatever stage it is in by now. Idempotent (row lock, `result_at IS NULL`).
 */
export async function testGapResultPass(ctx: Ctx): Promise<number> {
  const done = await rows(
    ctx.pool,
    `SELECT g.card_id, g.request_id, r.status, r.result_summary, c.org_id, c.project_id, c.ref
       FROM card_test_gaps g JOIN devops_requests r ON r.id = g.request_id JOIN cards c ON c.id = g.card_id
      WHERE g.result_at IS NULL AND r.status IN ('done','failed','cancelled')`,
  );
  let posted = 0;
  for (const g of done) {
    await withAppendTx(ctx.pool, async (tx) => {
      const cur = await tx.query(
        'SELECT 1 FROM card_test_gaps WHERE card_id=$1 AND request_id=$2 AND result_at IS NULL FOR UPDATE',
        [g.card_id, g.request_id],
      );
      if (cur.rowCount === 0) return;
      const summary = String(g.result_summary ?? '');
      const ok = g.status === 'done';
      const cancelled = g.status === 'cancelled';
      const resultStatus = ok ? 'done' : 'failed';
      await ctx.store.append(
        [
          {
            streamId: streamId.card(g.card_id),
            event: {
              type: 'BuilderTestsResultArrived',
              payload: { cardId: g.card_id, requestId: g.request_id, status: resultStatus, summary },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(g.org_id, g.project_id),
          },
          cardMessage(
            { id: g.card_id, org_id: g.org_id, project_id: g.project_id },
            { kind: 'system' },
            'system',
            `DevOps ${ok ? 'finished' : cancelled ? 'was cancelled before running' : 'could not run'} the DB-backed tests the builder did not run (request ${g.request_id}): ${summary || 'no summary'}`,
            { requestId: g.request_id, status: g.status },
          ),
        ],
        { tx },
      );
      posted++;
    });
  }
  return posted;
}

/** A tester card parked on a DevOps request returns to the Test queue once the request completed (or failed: the next check decides). */
export async function unparkPass(ctx: Ctx): Promise<number> {
  const parked = await rows(
    ctx.pool,
    `SELECT c.id, c.org_id, c.project_id, c.ref, c.parked_request_id, c.park_problem, r.status AS request_status,
            r.result_summary, c.stage, c.head_sha, r.context->'conflictMove' AS conflict_move,
            EXISTS (SELECT 1 FROM workflow_stages ms WHERE ms.workflow_version_id = c.workflow_version_id
                      AND ms.stage_id = 'merge_review') AS has_merge_review FROM cards c
       JOIN devops_requests r ON r.id = c.parked_request_id
      WHERE c.status='waiting' AND r.status IN ('done','failed','cancelled')`,
  );
  for (const c of parked) {
    await withAppendTx(ctx.pool, async (tx) => {
      const cur = await tx.query(
        `SELECT 1 FROM cards WHERE id=$1 AND status='waiting' AND parked_request_id=$2 FOR UPDATE`,
        [c.id, c.parked_request_id],
      );
      if (cur.rowCount === 0) return;
      // GWP-164: the runner's measurement of what it did with the resolution (absent for older requests)
      const move = (c.conflict_move ?? null) as {
        status?: string;
        checksNotRun?: Array<{ name: string; command: string; reason: string }>;
      } | null;
      const checksNotRun = (move?.checksNotRun ?? []).slice(0, 20);
      const notRunText = checksNotRun.length
        ? ` Checks that did not run before the move (review and test run them again): ${checksNotRun.map((n) => `${n.name} (${n.reason})`).join('; ')}.`
        : '';
      // lean team: a reviewed card held in Finalize for a merge conflict. A resolved conflict goes to a merge review (the
      // earlier approvals stand unless the reviewer finds the resolution touched more than the merge); an unresolved one
      // goes back to Build as the older flow does.
      if (c.park_problem === 'conflict' && c.has_merge_review && c.stage === 'finalize') {
        const scope = projectScope(c.org_id, c.project_id);
        const resolved = c.request_status === 'done';
        await ctx.store.append(
          [
            {
              streamId: streamId.card(c.id),
              event: {
                type: 'TestEnvironmentReady',
                payload: { cardId: c.id, requestId: c.parked_request_id },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
            ...(resolved
              ? [
                  {
                    streamId: streamId.card(c.id),
                    event: {
                      type: 'ConflictResolutionRecorded' as const,
                      payload: {
                        cardId: c.id,
                        requestId: c.parked_request_id,
                        touched: [] as string[],
                        ...(c.head_sha ? { oldHead: c.head_sha as string } : {}),
                        ...(checksNotRun.length ? { checksNotRun } : {}),
                      },
                    },
                    actor: SYSTEM_ACTOR,
                    scope,
                  },
                  {
                    streamId: streamId.card(c.id),
                    event: {
                      type: 'StageCompleted' as const,
                      payload: {
                        cardId: c.id,
                        fromStage: 'finalize',
                        toStage: 'merge_review',
                        outcome: 'conflict_resolved',
                      },
                    },
                    actor: SYSTEM_ACTOR,
                    scope,
                  },
                  cardMessage(
                    c,
                    { kind: 'system' },
                    'system',
                    `DevOps resolved the merge conflict of ${c.ref} in a scratch worktree (${c.result_summary ?? 'no summary'}). A merge review reads the resolution; the earlier approvals stand unless it touched more than the merge.${notRunText}`,
                  ),
                ]
              : [
                  {
                    streamId: streamId.card(c.id),
                    event: {
                      type: 'RebaseConflict' as const,
                      payload: {
                        cardId: c.id,
                        stage: 'finalize',
                        baseBranch: '',
                        conflictedFiles: [],
                        // A held finalize conflict is a real one (applyFinalizeResult holds only on isRealConflict), so
                        // the builder pass that combines the branches is free, like any rebase-conflict rework (GWP-411).
                        realConflict: true,
                      },
                    },
                    actor: SYSTEM_ACTOR,
                    scope,
                  },
                  cardMessage(
                    c,
                    { kind: 'system' },
                    'system',
                    `DevOps could not resolve the merge conflict of ${c.ref} (${c.result_summary ?? 'it failed'}). The card goes back to Build.`,
                  ),
                ]),
          ],
          { tx },
        );
        return;
      }
      await ctx.store.append(
        [
          // G-Q2: say on the card what DevOps' conflict attempt came to; the card then goes on to Rework.
          ...(c.park_problem === 'conflict'
            ? [
                cardMessage(
                  c,
                  { kind: 'system' },
                  'system',
                  c.request_status === 'done'
                    ? `${move?.status === 'applied' ? "The Guildwise app applied DevOps's resolution" : 'DevOps finished its conflict attempt'}: ${c.result_summary ?? 'no summary'}. The card goes on to Rework, then review and test run again.${notRunText}`
                    : `DevOps could not finish its conflict attempt (${c.result_summary ?? 'it failed'}). The card goes on to Rework.`,
                ),
              ]
            : []),
          {
            streamId: streamId.card(c.id),
            event: {
              type: 'TestEnvironmentReady',
              payload: { cardId: c.id, requestId: c.parked_request_id },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(c.org_id, c.project_id),
          },
        ],
        { tx },
      );
    });
  }
  return parked.length;
}

/**
 * E2E work waiting longer than 5 minutes while every tester is busy: one pinned desk alert per project with a
 * hire recommendation (only when testers exist). Resolved automatically once the tester queue of the project drained.
 */
export async function testerBottleneckCheck(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const cutoff = new Date(now.getTime() - TESTER_BOTTLENECK_MINUTES * 60_000);
  const onlineSince = new Date(now.getTime() - ONLINE_WINDOW_MS);

  const waiting = await rows(
    ctx.pool,
    `SELECT c.id, c.project_id, c.org_id, c.queued_at FROM cards c
       JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
      WHERE c.status='queued' AND c.claim_id IS NULL AND st.kind='agent' AND st.claim_role='tester'
        AND NOT EXISTS (SELECT 1 FROM projects pp WHERE pp.id = c.project_id AND pp.paused_at IS NOT NULL)
      ORDER BY c.queued_at`,
  );
  const byProject = new Map<string, typeof waiting>();
  for (const c of waiting) byProject.set(c.project_id, [...(byProject.get(c.project_id) ?? []), c]);

  const open = await rows(
    ctx.pool,
    `SELECT id, project_id, org_id FROM desk_items WHERE subkind=$1 AND status='open'`,
    [DESK_SUBKIND.testerBottleneck],
  );
  const openByProject = new Map(open.map((d) => [d.project_id as string, d]));

  // Auto-resolve: nothing waits for a tester any more.
  for (const d of open) {
    if (byProject.has(d.project_id)) continue;
    await withAppendTx(ctx.pool, async (tx) => {
      const still = await tx.query(`SELECT 1 FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`, [
        d.id,
      ]);
      if (still.rowCount === 0) return;
      await ctx.store.append(
        [
          {
            streamId: streamId.desk(d.id),
            event: {
              type: 'DeskItemResolved',
              payload: {
                deskItemId: d.id,
                resolution: 'acknowledged',
                note: 'The tester queue drained.',
                by: { kind: 'system' },
              },
            },
            actor: SYSTEM_ACTOR,
            scope: d.project_id ? projectScope(d.org_id, d.project_id) : orgScope(d.org_id),
          },
        ],
        { tx },
      );
    });
  }

  for (const [projectId, cards] of byProject) {
    if (openByProject.has(projectId)) continue;
    const overdue = cards.filter((c) => c.queued_at && new Date(c.queued_at) < cutoff);
    if (overdue.length === 0) continue;
    const first = overdue[0] as { org_id: string };
    const testers = await rows(
      ctx.pool,
      `SELECT a.id, ws.connected AND ws.last_seen_at > $3 AS online,
              (SELECT count(*)::int FROM cards c WHERE c.claimed_by_agent_id = a.id AND c.claim_id IS NOT NULL) AS active,
              a.capacity
         FROM agents a LEFT JOIN workstations ws ON ws.id = a.workstation_id
        WHERE a.status='active' AND a.role_key='tester' AND NOT a.is_devops
          AND a.org_id = $2 AND (a.allowed_project_ids IS NULL OR $1::uuid = ANY (a.allowed_project_ids))
          AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = $1::uuid AND pm.user_id = ws.user_id
                       AND pm.status = 'active')`,
      [projectId, first.org_id, onlineSince],
    );
    // Spec: "all testers are busy". A project that never hired a tester has no tester pool to be a bottleneck of.
    if (testers.length === 0) continue;
    const free = testers.some((t) => t.online && Number(t.active) < Number(t.capacity));
    if (free) continue;
    const busy = testers.filter((t) => Number(t.active) >= Number(t.capacity)).map((t) => t.id as string);
    const deskItemId = randomUUID();
    const scope = projectScope(first.org_id, projectId);
    const events: AppendInput[] = [
      {
        streamId: streamId.project(projectId),
        event: {
          type: 'TesterBottleneck',
          payload: {
            projectId,
            deskItemId,
            waitingCardIds: overdue.map((c) => c.id as string),
            busyTesterIds: busy,
            recommendation: { hire: 'tester', count: 1 },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: DESK_SUBKIND.testerBottleneck,
            title: `${overdue.length} card${overdue.length === 1 ? '' : 's'} waiting for a tester for over ${TESTER_BOTTLENECK_MINUTES} minutes`,
            body: `All ${testers.length} tester${testers.length === 1 ? ' is' : 's are'} busy or offline. Hiring one more tester clears the E2E queue sooner.`,
            options: [{ id: 'hire_tester', label: 'Hire a tester' }],
            recommendation: 'hire_tester',
            blocking: false,
            pinned: true,
            projectId,
            affectedCardIds: overdue.map((c) => c.id as string),
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    ];
    await withAppendTx(ctx.pool, async (tx) => {
      const dup = await tx.query(
        `SELECT 1 FROM desk_items WHERE subkind=$1 AND project_id=$2 AND status='open'`,
        [DESK_SUBKIND.testerBottleneck, projectId],
      );
      if (dup.rowCount) return;
      await ctx.store.append(events, { tx });
    });
  }
}
