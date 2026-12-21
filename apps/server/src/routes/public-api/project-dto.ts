import type { BacklogItemDto, BoardCard, CeoActionDto, DeskItemDto, NeverReason } from '@aom/shared';
import {
  NEVER_REASON_TEXT,
  PUBLIC_BODY_MAX,
  type PublicBacklogItem,
  type PublicCardSummary,
  type PublicDecision,
  type PublicDeskItem,
  type PublicProjectSummary,
} from '@aom/shared';

/** Projections of the web DTOs into the public ones: explicit picks, so an internal field never leaks into v1. */

export const cut = (s: string, max: number): { text: string; cut: boolean } =>
  s.length > max ? { text: s.slice(0, max), cut: true } : { text: s, cut: false };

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
      ...('operatorName' in b.source && b.source.operatorName ? { operatorName: b.source.operatorName } : {}),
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
