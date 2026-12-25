import type {
  BacklogItemDto,
  BoardCard,
  CeoActionDto,
  DependencyWait,
  DeskItemDto,
  NeverReason,
  ThreadMessageDto,
} from '@aom/shared';
import {
  NEVER_REASON_TEXT,
  NOT_PUBLIC_FIELDS,
  PUBLIC_BODY_MAX,
  type PublicBacklogItem,
  type PublicCard,
  type PublicCardSummary,
  type PublicCardThreadMessage,
  type PublicCardWaiting,
  type PublicDecision,
  type PublicDeployRun,
  type PublicDeskItem,
  type PublicProjectSummary,
  publicOperatorName,
} from '@aom/shared';
import type { Ctx } from '../../context.ts';
import { one, type Row } from '../../db/sql.ts';
import { toRunDto } from '../../delivery/queries.ts';
import { getCardDetail } from '../../queries/cards.ts';

/** Projections of the web DTOs into the public ones: explicit picks, so an internal field never leaks into v1. */

export const cut = (s: string, max: number): { text: string; cut: boolean } =>
  s.length > max ? { text: s.slice(0, max), cut: true } : { text: s, cut: false };

/** One card as the key's operator sees it (`GET /api/v1/cards/{card}` and the card writes). */
export async function toPublicCard(ctx: Ctx, operatorUserId: string, cardId: string): Promise<PublicCard> {
  const detail = await getCardDetail(ctx, operatorUserId, cardId);
  const c = detail.card;
  const f = (c.fields ?? {}) as Record<string, unknown>;
  const str = (k: string): string | null => (typeof f[k] === 'string' ? (f[k] as string) : null);
  const row = await one(
    ctx.pool,
    `SELECT c.finalize_result, u.fields AS untrusted_fields, u.title AS untrusted_title
       FROM cards c LEFT JOIN card_untrusted u ON u.card_id = c.id WHERE c.id=$1`,
    [cardId],
  );
  const prUrl = (row?.finalize_result as { prUrl?: unknown } | null)?.prUrl;
  return {
    id: c.id,
    ref: c.ref,
    title: c.title,
    status: c.status,
    stage: c.stage,
    priority: c.priority,
    repoId: c.repoId,
    assignee: c.claimedByAgentId ? { agentId: c.claimedByAgentId, name: c.claimedByAgentName ?? '' } : null,
    blocked: c.status === 'blocked',
    updatedAt: c.updatedAt,
    description: str('context'),
    requirements: str('requirements'),
    acceptanceCriteria: Array.isArray(f.acceptanceCriteria) ? (f.acceptanceCriteria as string[]) : [],
    affectedAreas: str('affectedAreas'),
    constraints: str('constraints'),
    testPlan: str('testPlan'),
    type: c.cardType,
    riskTier: c.riskTier,
    completionAction: c.completionAction,
    groupId: c.lean?.groupId ?? null,
    dependencies: c.dependencies.map((d) => ({
      cardId: d.cardId,
      ref: d.ref,
      title: d.title,
      status: d.status,
    })),
    blockers: detail.blockers?.map((b) => ({ deskItemId: b.deskItemId, title: b.title })) ?? [],
    branch: c.branchName,
    pullRequestUrl: typeof prUrl === 'string' ? prUrl : null,
    createdBy: c.ownerUserId,
    createdAt: c.createdAt,
    outsideContent: {
      fields: ((row?.untrusted_fields as string[] | null | undefined) ?? []).length > 0,
      title: row?.untrusted_title === true,
    },
    fields: Object.fromEntries(Object.entries(f).filter(([k]) => !NOT_PUBLIC_FIELDS.has(k))),
    docsNeeded: c.docsNeeded === true,
    designNeeded: c.designNeeded === true,
    investigationOnly: c.investigationOnly === true,
    mergeMainFirst: c.mergeMainFirst ?? null,
    integrationTests: typeof f.integrationTests === 'boolean' ? f.integrationTests : null,
    waiting: toPublicWaiting(detail.workability?.dependencyWait),
  };
}

/** On what a card waits and since when, as the public API carries it (null: it does not wait on a dependency). */
export function toPublicWaiting(w: DependencyWait | undefined): PublicCardWaiting | null {
  if (!w) return null;
  return {
    since: w.since,
    reason: w.reason,
    on: w.on.map((l) => ({
      cardId: l.cardId,
      ref: l.ref,
      title: l.title,
      kind: l.kind,
      awaited: l.awaited,
      since: l.since,
      ...(l.deskItemId ? { deskItemId: l.deskItemId } : {}),
    })),
  };
}

/** One thread message of a card; `outside` when a key's operator wrote it or it is marked as outside text. */
export function toPublicCardMessage(m: ThreadMessageDto, byOperator: boolean): PublicCardThreadMessage {
  const b = cut(m.body, PUBLIC_BODY_MAX);
  const data = (m.data ?? null) as { untrusted?: unknown; outside?: { source?: unknown } } | null;
  return {
    id: m.id,
    kind: m.kind,
    authorKind: m.authorKind,
    authorName: byOperator && m.authorName ? publicOperatorName(m.authorName) : (m.authorName ?? null),
    body: b.text,
    createdAt: m.createdAt,
    outside: byOperator || data?.untrusted === true || data?.outside?.source === 'api_key',
    ...(b.cut ? { truncated: true as const, bodyLength: m.body.length } : {}),
  };
}

export function toProjectSummary(
  p: { id: string; key: string; name: string; status: string; workingBranch: string | null },
  repos: Array<{ id: string; name: string }>,
): PublicProjectSummary {
  return {
    id: p.id,
    key: p.key,
    name: p.name,
    status: p.status,
    workingBranch: p.workingBranch,
    repos: repos.map((r) => ({ id: r.id, name: r.name })),
  };
}

export function toCardSummary(c: BoardCard, repoId: string | null): PublicCardSummary {
  return {
    id: c.id,
    ref: c.ref,
    title: c.title,
    status: c.status,
    stage: c.stage,
    priority: c.priority,
    repoId,
    assignee: c.assignee ? { agentId: c.assignee.agentId, name: c.assignee.name } : null,
    blocked: c.blocked,
    updatedAt: c.updatedAt,
  };
}

/** The summary fields of a card, from the web's card detail (`GET /cards/{card}` and the regression start). */
export function cardSummaryOfDetail(detail: Awaited<ReturnType<typeof getCardDetail>>): PublicCardSummary {
  const c = detail.card;
  return {
    id: c.id,
    ref: c.ref,
    title: c.title,
    status: c.status,
    stage: c.stage,
    priority: c.priority,
    repoId: c.repoId,
    assignee: c.claimedByAgentId ? { agentId: c.claimedByAgentId, name: c.claimedByAgentName ?? '' } : null,
    blocked: c.status === 'blocked',
    updatedAt: c.updatedAt,
  };
}

/** A `deploy_runs` row of `listDeployRuns` (with `target_production`) as the public deploy run. */
export function toPublicDeployRun(row: Row): PublicDeployRun {
  const r = toRunDto(row);
  return {
    id: r.id,
    env: r.env,
    production: row.target_production === true,
    commit: r.commit,
    status: r.status,
    waitingFor: r.waitingFor,
    requestedBy:
      r.requestedBy?.kind === 'operator' && r.requestedBy.name
        ? publicOperatorName(r.requestedBy.name)
        : (r.requestedBy?.name ?? null),
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
  };
}

export function toDeskItem(
  d: DeskItemDto,
  refusal: { reason: NeverReason; scope: boolean } | null,
): PublicDeskItem {
  const body = cut(d.body, PUBLIC_BODY_MAX);
  return {
    id: d.id,
    kind: d.kind,
    subkind: d.subkind,
    title: d.title,
    body: body.text,
    ...(body.cut ? { bodyTruncated: true as const } : {}),
    options: d.options.map((o) => ({ ...o })),
    level: d.level ?? null,
    levelReason: d.levelReason ?? null,
    cardRef: d.card?.ref ?? null,
    projectId: d.projectId,
    createdAt: d.createdAt,
    status: d.status,
    keyMayAct: refusal === null,
    keyRefusal: refusal ? NEVER_REASON_TEXT[refusal.reason] : null,
  };
}

export function toBacklogItem(b: BacklogItemDto): PublicBacklogItem {
  return {
    id: b.id,
    title: b.title,
    description: b.description,
    status: b.status,
    priority: String(b.priority),
    tags: b.tags,
    flagged: b.flagged,
    source: {
      kind: b.source.kind,
      ...('operatorName' in b.source && b.source.operatorName
        ? { operatorName: publicOperatorName(b.source.operatorName) }
        : {}),
      ...('cardRef' in b.source ? { cardRef: b.source.cardRef ?? null } : {}),
    },
    linkedCards: (b.linkedCards ?? []).map((l) => ({ id: l.cardId, ref: l.ref, status: l.status })),
    createdAt: b.createdAt,
  };
}

export function toDecision(a: CeoActionDto): PublicDecision {
  return {
    id: a.id,
    what: a.subjectLabel ?? null,
    why: a.reason ?? null,
    how: a.action ?? null,
    undoable: a.undo.available,
    correctable: a.mode === 'decided',
    cantBeUndone: a.status === 'done' && !a.undo.available,
    showChangeUrl: null,
    at: a.at,
  };
}
