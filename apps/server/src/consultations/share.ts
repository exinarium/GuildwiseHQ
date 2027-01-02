import { randomUUID } from 'node:crypto';
import { clipLine, redactSecretShapes, streamId } from '@aom/shared';
import { orgScope, projectScope } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { outcomeTextOf, touchedProjects } from './read.ts';

/**
 * A consultation outcome others need goes to the ledger, with a link back (`source_consultation_id`), so the same
 * question is not asked twice. Never for `no_answer`; one entry per project (checked first, so it is idempotent).
 *
 * - `end`: flagged shared by the one who ended it (`--share`, Ada's `consult-close share`) or an agreed file order.
 *   Written only when exactly one project is touched: a member of one project must not read, through the ledger, text
 *   about another project whose consultation is hidden from them. Otherwise nothing is written (an admin decides).
 * - `admin`: an Owner or Admin chose "Record in the ledger": one entry per touched project (an organization-wide entry
 *   when it touches none).
 */
export type ShareMode = 'end' | 'admin';

export type ShareResult = { entryIds: string[]; refused?: 'no_outcome' | 'many_projects' };

export async function shareConsultationOutcomeIn(
  ctx: Ctx,
  tx: Tx,
  consultationId: string,
  actor: { kind: 'user' | 'agent'; id: string } | { kind: 'system'; id: null },
  mode: ShareMode,
): Promise<ShareResult> {
  const c = await one(
    tx,
    `SELECT c.*,
            (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = c.id AND t.kind = 'question'
              ORDER BY t.event_seq LIMIT 1) AS question,
            (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = c.id AND t.role = 'answerer'
                AND t.kind IN ('answer','decision','no_answer') ORDER BY t.event_seq DESC LIMIT 1) AS answer,
            (SELECT name FROM agents WHERE id = c.asker_agent_id) AS asker_name,
            (SELECT string_agg(a.name, ', ' ORDER BY ca.position) FROM consultation_answerers ca
               JOIN agents a ON a.id = ca.agent_id WHERE ca.consultation_id = c.id) AS answerer_names,
            EXISTS (SELECT 1 FROM consultation_turns t WHERE t.consultation_id = c.id
                     AND t.parts @> '[{"kind":"untrusted"}]'::jsonb) AS untrusted
       FROM consultations c WHERE c.id = $1`,
    [consultationId],
  );
  if (!c || c.status !== 'ended' || !c.outcome || c.outcome === 'no_answer')
    return { entryIds: [], refused: 'no_outcome' };
  const projects = (
    await rows(
      tx,
      `SELECT tp.project_id FROM consultations c, LATERAL ${touchedProjects('c')} tp WHERE c.id = $1
        ORDER BY tp.project_id`,
      [consultationId],
    )
  ).map((r) => r.project_id as string);
  if (mode === 'end' && projects.length !== 1) return { entryIds: [], refused: 'many_projects' };
  const targets: (string | null)[] = projects.length ? projects : [null];
  const existing = await rows(
    tx,
    'SELECT id, project_id FROM ledger_entries WHERE source_consultation_id = $1',
    [consultationId],
  );
  const question = ((c.question ?? []) as Array<{ text: string }>).map((p) => p.text).join('\n');
  const outcome = outcomeTextOf(c).text;
  const cards = (
    await rows(tx, 'SELECT id, project_id FROM cards WHERE id = ANY($1::uuid[])', [
      [c.card_id, c.asker_card_id].filter(Boolean),
    ])
  ).map((r) => ({ id: r.id as string, projectId: r.project_id as string }));
  const at = new Date(c.ended_at as string | Date).toISOString().slice(0, 10);
  const between = `Agreed in a consultation between ${c.asker_name ?? 'an agent'} and ${c.answerer_names ?? 'colleagues'} on ${at}.`;
  const order = c.order_applied as { applied?: boolean; reason?: string } | null;
  const orderLine =
    c.kind === 'order' && order
      ? order.applied
        ? '\nThe order was applied as a card dependency.'
        : `\nThe order was not applied${order.reason ? `: ${order.reason}` : ''}.`
      : '';
  const body = `${redactSecretShapes(outcome || '(no text)')}\n\n${between}${orderLine}`.slice(0, 20000);
  const title = clipLine(redactSecretShapes(question || `Consultation ${consultationId}`), 300);
  const entryIds = existing.map((r) => r.id as string);
  const events = [];
  for (const projectId of targets) {
    if (existing.some((r) => (r.project_id ?? null) === projectId)) continue;
    const entryId = randomUUID();
    const projectCards = cards.filter((k) => k.projectId === projectId);
    const cardId = projectCards.length === 1 ? projectCards[0]!.id : undefined;
    events.push({
      streamId: streamId.ledger(entryId),
      event: {
        type: 'LedgerEntryAdded',
        payload: {
          entryId,
          scope: cardId ? 'feature' : 'decision',
          ...(projectId ? { projectId } : {}),
          ...(cardId ? { cardId } : {}),
          title,
          body,
          tags: ['consultation', c.outcome as string],
          sourceConsultationId: consultationId,
          ...(c.untrusted ? { outside: { source: 'consultation', consultationId } } : {}),
        },
      } as never,
      actor: actor as never,
      scope: projectId ? projectScope(c.org_id as string, projectId) : orgScope(c.org_id as string),
    });
    entryIds.push(entryId);
  }
  if (events.length) await ctx.store.append(events, { tx });
  return { entryIds };
}
