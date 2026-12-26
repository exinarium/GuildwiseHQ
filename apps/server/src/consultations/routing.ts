import { capSkipped, type RoutingCode, type RoutingReason, type RoutingSkipped } from '@aom/shared';
import { onlineAgents } from '../commands/escalation.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';

/**
 * Who knows most about a question (docs/investigations/GWP-615-*.md section 4.3): the agent who designed, built,
 * reviewed or tested the card, branch or file it is about; else the previous holder of the asker's card; else a senior
 * of the fitting role. Reads only; the caller stores the reason with the consultation (or the desk item).
 */

export interface RouteSubject {
  cardId?: string | undefined;
  branch?: string | undefined;
  file?: string | undefined;
}

export interface ConsultRouteInput {
  orgId: string;
  askerAgentId: string | null;
  askerRole: string | null;
  askerCardId: string | null;
  subject: RouteSubject;
  topic?: string | null | undefined;
  /** An active CEO decides in the BA's place: a `requirements` question is not routed to the BA then. */
  ceoDecides?: boolean;
  /** Agents already tried (escalation trail); the asker and the CEO are never candidates. */
  exclude: string[];
}

export interface ConsultRoute {
  agentId: string;
  agentName: string;
  agentRole: string;
  reason: RoutingReason;
}

type HolderRole = 'builder' | 'reviewer' | 'architect' | 'tester' | 'ba';

const HOLDER_CODE: Record<HolderRole, RoutingCode> = {
  builder: 'subject_builder',
  reviewer: 'subject_reviewer',
  architect: 'subject_architect',
  tester: 'subject_tester',
  ba: 'subject_ba',
};

const HOLDER_VERB: Record<HolderRole, string> = {
  builder: 'built',
  reviewer: 'reviewed',
  architect: 'designed',
  tester: 'tested',
  ba: 'planned',
};

/** Which holders of the subject card are asked, in order, by topic. */
export function holderOrder(topic: string | null | undefined, ceoDecides = false): HolderRole[] {
  switch (topic) {
    case 'design':
    case 'dependency':
    case 'order':
      return ['architect', 'builder', 'reviewer'];
    case 'tests':
      return ['tester', 'builder'];
    case 'requirements':
      return ceoDecides ? ['architect'] : ['ba', 'architect'];
    default:
      return ['builder', 'reviewer', 'architect'];
  }
}

/** The role a question fits when no holder of the subject can take it. */
export function fittingRole(topic: string | null | undefined, askerRole: string | null): string | null {
  switch (topic) {
    case 'design':
    case 'dependency':
    case 'order':
      return 'architect';
    case 'tests':
      return 'tester';
    case 'code':
      return 'builder';
    case 'requirements':
      return 'ba';
    default:
      return askerRole && askerRole !== 'ceo' ? askerRole : null;
  }
}

const GWP_REF = /\b([a-z][a-z0-9]*)-(\d+)\b/i;

/**
 * The open cards a subject names, of the asker's organization (projects the asker may see). The asker's own card is
 * left out when another card matches.
 */
export async function subjectCards(
  db: Queryable,
  orgId: string,
  askerAgentId: string | null,
  askerCardId: string | null,
  subject: RouteSubject,
): Promise<Row[]> {
  const base = `SELECT c.*, p.key AS project_key FROM cards c JOIN projects p ON p.id = c.project_id
                 LEFT JOIN agents asker ON asker.id = $2::uuid
                WHERE p.org_id = $1 AND c.status NOT IN ('done','cancelled')
                  AND (asker.id IS NULL OR asker.allowed_project_ids IS NULL OR c.project_id = ANY (asker.allowed_project_ids))`;
  let found: Row[] = [];
  if (subject.cardId) {
    found = await rows(db, `${base} AND c.id = $3`, [orgId, askerAgentId, subject.cardId]);
  } else if (subject.branch) {
    found = await rows(db, `${base} AND c.branch_name = $3`, [orgId, askerAgentId, subject.branch]);
    const ref = GWP_REF.exec(subject.branch);
    if (found.length === 0 && ref)
      found = await rows(db, `${base} AND upper(p.key) = upper($3) AND c.number = $4::int`, [
        orgId,
        askerAgentId,
        ref[1],
        ref[2],
      ]);
  } else if (subject.file) {
    found = await rows(
      db,
      `${base} AND EXISTS (SELECT 1 FROM card_diffs d WHERE d.card_id = c.id AND d.paths ? $3)
        ORDER BY (SELECT d.created_at FROM card_diffs d WHERE d.card_id = c.id) DESC NULLS LAST`,
      [orgId, askerAgentId, subject.file],
    );
  } else if (askerCardId) {
    found = await rows(db, `${base} AND c.id = $3`, [orgId, askerAgentId, askerCardId]);
  }
  const others = found.filter((c) => c.id !== askerCardId);
  return others.length > 0 ? others : found;
}

/** The agents that held the card in a role, newest first: the recorded builder, then handoffs, then running shifts. */
export async function knowledgeHolders(db: Queryable, cardId: string, role: HolderRole): Promise<string[]> {
  const ids: string[] = [];
  if (role === 'builder') {
    const c = await one(db, 'SELECT original_builder_agent_id FROM cards WHERE id=$1', [cardId]);
    if (c?.original_builder_agent_id) ids.push(c.original_builder_agent_id as string);
  }
  const handed = await rows(
    db,
    `SELECT h.agent_id FROM card_handoffs h JOIN agents a ON a.id = h.agent_id
      WHERE h.card_id=$1 AND a.role_key=$2 ORDER BY h.created_at DESC, h.event_seq DESC`,
    [cardId, role],
  );
  const working = await rows(
    db,
    `SELECT s.agent_id FROM shifts s JOIN agents a ON a.id = s.agent_id
      WHERE s.card_id=$1 AND s.kind='card' AND a.role_key=$2 ORDER BY s.started_at DESC`,
    [cardId, role],
  );
  for (const r of [...handed, ...working])
    if (!ids.includes(r.agent_id as string)) ids.push(r.agent_id as string);
  return ids;
}

const refOf = (card: Row): string =>
  card.project_key && card.number != null
    ? `${card.project_key}-${card.number}`
    : String(card.title ?? card.id);

export interface HolderRoutes {
  /** The first open card the subject names. */
  subject: Row | undefined;
  /** The reachable holders in `holderOrder(topic)`, each agent once; each reason carries the skipped list as it was. */
  routes: ConsultRoute[];
  /** Every holder skipped: the asker, already asked, or offline / may not see the project. */
  skipped: RoutingSkipped[];
  /** The online, visible agents of the subject's project (steps 4 and 5 of the routing reuse them). */
  online: Row[];
}

/**
 * Step 3 of the routing: the reachable knowledge holders of the subject card, in order. `first` stops at the first one
 * (what `routeConsultation` needs); without it every reachable holder is listed.
 */
export async function subjectHolderRoutes(
  ctx: Ctx,
  db: Queryable,
  i: ConsultRouteInput,
  opts: { first?: boolean } = {},
): Promise<HolderRoutes> {
  const skipped: RoutingSkipped[] = [];
  const routes: ConsultRoute[] = [];
  const exclude = new Set([...i.exclude, ...(i.askerAgentId ? [i.askerAgentId] : [])]);
  const cards = await subjectCards(db, i.orgId, i.askerAgentId, i.askerCardId, i.subject);
  const subject = cards[0];
  const projectId = (subject?.project_id as string | undefined) ?? null;
  // Online, visible candidates (workstation connected, project allowed, runtime available; no DevOps, no CEO).
  const online = await onlineAgents(ctx, db, { orgId: i.orgId, projectId, tried: [], askerAgentId: null });
  const onlineById = new Map(online.map((a) => [a.id as string, a]));
  const skip = async (agentId: string, why: string) => {
    if (skipped.some((s) => s.agentId === agentId)) return;
    const a = await one(db, 'SELECT name FROM agents WHERE id=$1', [agentId]);
    skipped.push({ agentId, name: (a?.name as string | undefined) ?? 'an agent', why });
  };
  if (subject) {
    const ref = refOf(subject);
    const about = i.subject.file
      ? `${ref}, which changes ${i.subject.file}`
      : subject.branch_name
        ? `${ref} (branch ${subject.branch_name})`
        : ref;
    for (const role of holderOrder(i.topic, i.ceoDecides)) {
      for (const id of await knowledgeHolders(db, subject.id as string, role)) {
        if (routes.some((r) => r.agentId === id)) continue;
        if (id === i.askerAgentId) {
          await skip(id, 'is the asker');
          continue;
        }
        if (exclude.has(id)) {
          await skip(id, 'was already asked');
          continue;
        }
        const a = onlineById.get(id);
        if (!a) {
          await skip(id, 'offline or may not see the project');
          continue;
        }
        routes.push({
          agentId: a.id as string,
          agentName: a.name as string,
          agentRole: a.role_key as string,
          reason: {
            code: HOLDER_CODE[role],
            text: `${a.name} ${HOLDER_VERB[role]} ${about}, which the question is about`,
            subjectCardId: subject.id as string,
            subjectRef: ref,
            ...(i.subject.file ? { file: i.subject.file } : {}),
            role,
            ...(skipped.length ? { skipped: capSkipped(skipped) } : {}),
          },
        });
        if (opts.first) return { subject, routes, skipped, online };
      }
    }
  }
  return { subject, routes, skipped, online };
}

/**
 * The agents that may take the other side of a file order about `otherCardId`: its reachable holders (architect,
 * builder, reviewer). Always topic `order`, so a `--topic` cannot widen the set; no previous-holder or role fallback.
 */
export function orderParticipants(
  ctx: Ctx,
  db: Queryable,
  i: { orgId: string; askerAgentId: string; askerCardId: string; otherCardId: string },
): Promise<HolderRoutes> {
  return subjectHolderRoutes(ctx, db, {
    orgId: i.orgId,
    askerAgentId: i.askerAgentId,
    askerRole: null,
    askerCardId: i.askerCardId,
    subject: { cardId: i.otherCardId },
    topic: 'order',
    exclude: [],
  });
}

/** Routes a question to the colleague who knows most, or null when nobody can take it (the chain goes to Ada). */
export async function routeConsultation(
  ctx: Ctx,
  db: Queryable,
  i: ConsultRouteInput,
): Promise<ConsultRoute | null> {
  const h = await subjectHolderRoutes(ctx, db, i, { first: true });
  if (h.routes[0]) return h.routes[0];
  const { skipped, online } = h;
  const exclude = new Set([...i.exclude, ...(i.askerAgentId ? [i.askerAgentId] : [])]);
  const pick = (a: Row, reason: Omit<RoutingReason, 'skipped'>): ConsultRoute => ({
    agentId: a.id as string,
    agentName: a.name as string,
    agentRole: a.role_key as string,
    reason: { ...reason, ...(skipped.length ? { skipped: capSkipped(skipped) } : {}) },
  });

  if (i.askerCardId) {
    const prev = await one(
      db,
      `SELECT agent_id FROM card_handoffs WHERE card_id=$1 AND agent_id IS NOT NULL AND agent_id IS DISTINCT FROM $2
        ORDER BY created_at DESC, event_seq DESC LIMIT 1`,
      [i.askerCardId, i.askerAgentId],
    );
    const a = prev ? online.find((o) => o.id === prev.agent_id) : undefined;
    if (a && !exclude.has(a.id as string) && a.role_key !== 'ba')
      return pick(a, {
        code: 'previous_holder',
        text: `${a.name} held the asking card before`,
        role: a.role_key as string,
      });
  }

  const role = fittingRole(i.topic, i.askerRole);
  if (role) {
    const candidates = online.filter((a) => a.role_key === role && !exclude.has(a.id as string));
    const senior = candidates.find((a) => a.seniority === 'senior');
    if (senior)
      return pick(senior, {
        code: 'senior_of_role',
        text: `nobody who worked on the subject could take it; ${senior.name} is a senior ${role}`,
        role,
      });
    const any = candidates[0];
    if (any)
      return pick(any, {
        code: 'any_of_role',
        text: `nobody who worked on the subject could take it and no senior ${role} is free; ${any.name} is a ${role}`,
        role,
      });
  }
  return null;
}
