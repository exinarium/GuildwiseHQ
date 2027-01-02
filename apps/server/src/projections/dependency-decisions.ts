import type { EventOf, EventType } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';

const ev = <T extends EventType>(e: StoredEvent): EventOf<T> => e.event as EventOf<T>;

/**
 * Decisions on a cancelled dependency (`dependency_decisions`): one row per (dependent card, cancelled card). The row
 * holds the dependent card while it is open or its branch rebuild is pending (dispatcher `decisionHoldSql`).
 */
export const dependencyDecisionProjectors: Record<string, Projector> = {
  DependencyDecisionOpened: async (tx, e) => {
    const p = ev<'DependencyDecisionOpened'>(e).payload;
    await exec(
      tx,
      `INSERT INTO dependency_decisions (id, org_id, project_id, card_id, cancelled_card_id, dep_kind, built_on_sha,
                                         via_card_id, state, opened_at)
       SELECT $1, c.org_id, c.project_id, c.id, $3, $4, $5, $6, $7, $8 FROM cards c WHERE c.id = $2
       ON CONFLICT DO NOTHING`,
      [
        p.decisionId,
        p.cardId,
        p.cancelledCardId,
        p.kind,
        p.builtOnSha,
        p.viaCardId,
        p.exclusionOnly ? 'superseded' : 'open',
        e.createdAt,
      ],
    );
  },

  DependencyDecisionTaken: async (tx, e) => {
    const p = ev<'DependencyDecisionTaken'>(e).payload;
    await exec(
      tx,
      `UPDATE dependency_decisions SET state='decided', choice=$2, replacement_card_id=$3, decided_by=$4::jsonb,
              decided_at=$5
        WHERE id=$1`,
      [p.decisionId, p.choice, p.replacementCardId ?? null, JSON.stringify(p.by), e.createdAt],
    );
  },

  DependencyDecisionSuperseded: async (tx, e) => {
    const p = ev<'DependencyDecisionSuperseded'>(e).payload;
    await exec(
      tx,
      `UPDATE dependency_decisions SET state='superseded', decided_at=$2,
              rebuild_state = CASE WHEN rebuild_state = 'pending' THEN NULL ELSE rebuild_state END,
              rebuild_busy_at = NULL
        WHERE id=$1 AND state='open'`,
      [p.decisionId, e.createdAt],
    );
  },

  CardBranchRebuildRequested: async (tx, e) => {
    const p = ev<'CardBranchRebuildRequested'>(e).payload;
    await exec(
      tx,
      `UPDATE dependency_decisions SET rebuild_state='pending', rebuild_requested_at=$2, rebuild_busy_at=NULL
        WHERE id=$1`,
      [p.decisionId, e.createdAt],
    );
  },

  // The runner answered busy (a shift works in the card's worktree): the request stays pending and the retry pass asks
  // again once that shift has ended. A new request, a result or a reopen clears the marker.
  CardBranchRebuildBusy: async (tx, e) => {
    const p = ev<'CardBranchRebuildBusy'>(e).payload;
    await exec(
      tx,
      `UPDATE dependency_decisions SET rebuild_busy_at=$2 WHERE id=$1 AND rebuild_state='pending'`,
      [p.decisionId, e.createdAt],
    );
  },

  CardBranchRebuilt: async (tx, e) => {
    const p = ev<'CardBranchRebuilt'>(e).payload;
    await exec(
      tx,
      `UPDATE dependency_decisions SET rebuild_state=$2, rebuild_result=$3::jsonb, rebuild_busy_at=NULL WHERE id=$1`,
      [
        p.decisionId,
        p.outcome === 'failed' ? 'failed' : 'done',
        JSON.stringify({ outcome: p.outcome, head: p.head ?? null, kept: p.kept, error: p.error ?? null }),
      ],
    );
  },

  // A taken decision that could not be carried out is open again (it holds the card again); the failed rebuild stays
  // recorded in rebuild_state for the wait line and the desk.
  DependencyDecisionReopened: async (tx, e) => {
    const p = ev<'DependencyDecisionReopened'>(e).payload;
    await exec(
      tx,
      `UPDATE dependency_decisions SET state='open', choice=NULL, replacement_card_id=NULL, decided_by=NULL,
              decided_at=NULL, rebuild_state='failed', rebuild_busy_at=NULL,
              rebuild_result = COALESCE(rebuild_result, jsonb_build_object('outcome', 'failed', 'error', $2::text))
        WHERE id=$1 AND state='decided'
          AND NOT EXISTS (SELECT 1 FROM dependency_decisions o
                           WHERE o.card_id = dependency_decisions.card_id
                             AND o.cancelled_card_id = dependency_decisions.cancelled_card_id AND o.state = 'open')`,
      [p.decisionId, p.error ?? p.reason],
    );
  },
};
